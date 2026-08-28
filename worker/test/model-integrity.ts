import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ModelDownloadManager } from '../src/models/downloadManager.js';
import type { RepairableModelFile } from '../src/models/downloadManager.js';
import type { WorkerConfig } from '../src/config.js';
import {
  integrityMarkerPath,
  verifyFileIntegrity,
  verifyFileIntegrityMarkerSync,
  verifyFileIntegritySync,
  writeIntegrityMarkerSync,
} from '../src/utils/fileIntegrity.js';
import {
  WorkflowConfigLoader,
  type ModelFileDescriptor,
  type WorkflowConfig,
} from '../src/workflows/configLoader.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function sha256(payload: Buffer): string {
  return createHash('sha256').update(payload).digest('hex');
}

function safetensorsPayload(data: Buffer): Buffer {
  const rawHeader = Buffer.from(JSON.stringify({
    value: {
      dtype: 'U8',
      shape: [data.length],
      data_offsets: [0, data.length],
    },
  }));
  const paddedHeaderLength = Math.ceil(rawHeader.length / 8) * 8;
  const header = Buffer.alloc(paddedHeaderLength, 0x20);
  rawHeader.copy(header);
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([length, header, data]);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-integrity-test-'));
  const payload = safetensorsPayload(Buffer.from('verified model bytes\n'));
  const wrongPayload = Buffer.alloc(payload.length, 0x5a);
  assert(payload.length === wrongPayload.length, 'same-size corruption fixture is valid');
  let requests = 0;

  const server = http.createServer((request, response) => {
    requests++;
    if (request.url === '/good') {
      response.writeHead(200, { 'content-length': payload.length });
      response.end(payload);
      return;
    }
    if (request.url === '/wrong-hash') {
      response.writeHead(200, { 'content-length': wrongPayload.length });
      response.end(wrongPayload);
      return;
    }
    if (request.url === '/truncated') {
      response.writeHead(200, { 'content-length': payload.length + 10 });
      response.end(payload);
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string', 'fixture server has a TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const manager = new ModelDownloadManager({
      tempDir: path.join(root, 'tmp'),
      maxRetries: 0,
      retryDelayMs: 1,
    });
    const models = path.join(root, 'models');
    fs.mkdirSync(models, { recursive: true });

    const downloaded = path.join(models, 'downloaded.safetensors');
    const goodResult = await manager.downloadFile(`${baseUrl}/good`, downloaded, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload).toUpperCase(),
    });
    assert(goodResult.success && !goodResult.skipped, 'uppercase digest is normalized and downloaded');
    assert(fs.readFileSync(downloaded).equals(payload), 'verified payload is installed');
    assert(
      verifyFileIntegrityMarkerSync(downloaded, {
        expectedSize: payload.length,
        expectedSizeExact: true,
        expectedSha256: sha256(payload),
      }).valid,
      'verified download receives a current integrity marker',
    );

    const replacedAfterHash = path.join(models, 'replaced-after-hash.safetensors');
    fs.writeFileSync(replacedAfterHash, payload);
    const asynchronouslyVerified = await verifyFileIntegrity(replacedAfterHash, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(
      asynchronouslyVerified.valid && asynchronouslyVerified.verifiedFile,
      'async verification returns the exact hashed file identity',
    );
    const replacement = `${replacedAfterHash}.replacement`;
    fs.writeFileSync(replacement, wrongPayload);
    fs.renameSync(replacement, replacedAfterHash);
    let rejectedReplacementMarker = false;
    try {
      writeIntegrityMarkerSync(
        replacedAfterHash,
        sha256(payload),
        asynchronouslyVerified.verifiedFile,
      );
    } catch {
      rejectedReplacementMarker = true;
    }
    assert(rejectedReplacementMarker, 'a replacement path cannot inherit the prior inode hash');
    assert(
      !fs.existsSync(integrityMarkerPath(replacedAfterHash)),
      'TOCTOU replacement receives no integrity marker',
    );

    const synchronouslyVerified = verifyFileIntegritySync(downloaded, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(
      synchronouslyVerified.valid && synchronouslyVerified.verifiedFile,
      'sync verification also returns the exact hashed file identity',
    );

    const requestsBeforeSkip = requests;
    const skipped = await manager.downloadFile(`${baseUrl}/good`, downloaded, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(skipped.success && skipped.skipped, 'valid existing file is reused');
    assert(requests === requestsBeforeSkip, 'valid existing file performs no GET');

    const constrainedManager = new ModelDownloadManager({
      tempDir: path.join(root, 'constrained-tmp'),
      maxRetries: 0,
      retryDelayMs: 1,
      maxDownloadFileSizeGB: 1,
    });
    const requestsBeforeConstrainedReuse = requests;
    const constrainedReuse = await constrainedManager.downloadFile(
      `${baseUrl}/good`,
      downloaded,
      {
        // Deliberately over the acquisition limit. Legacy catalog bytes are
        // advisory, and a valid preinstalled file must be verified/reused
        // before the worker applies its network-download size policy.
        expectedSize: 2 * 1024 * 1024 * 1024,
        expectedSha256: sha256(payload),
      },
    );
    assert(
      constrainedReuse.success && constrainedReuse.skipped,
      'valid existing file bypasses the VRAM-based network acquisition limit',
    );
    assert(
      requests === requestsBeforeConstrainedReuse,
      'existing file over the acquisition limit performs no GET',
    );

    const cachedOnlyExisting = path.join(models, 'cached-only-existing.safetensors');
    const cachedOnlyMissing = path.join(models, 'cached-only-missing.safetensors');
    fs.writeFileSync(cachedOnlyExisting, payload);
    const requestsBeforeCachedVerification = requests;
    const completedCachedFiles: Array<{ filename: string; success: boolean }> = [];
    const cachedVerification = await manager.verifyExistingModelsDetailed(
      root,
      [
        {
          tensorFile: path.basename(cachedOnlyExisting),
          destinationFolder: 'models',
          tensorDownload: `${baseUrl}/good`,
          bytes: payload.length,
          bytesExact: true,
          sha256: sha256(payload),
        },
        {
          tensorFile: path.basename(cachedOnlyMissing),
          destinationFolder: 'models',
          tensorDownload: `${baseUrl}/good`,
          bytes: payload.length,
          bytesExact: true,
          sha256: sha256(payload),
        },
      ],
      {
        onFileComplete: (result, filename) => {
          completedCachedFiles.push({ filename, success: result.success });
        },
      },
    );
    assert(!cachedVerification.success, 'missing cached-only files fail existing-only verification');
    assert(
      requests === requestsBeforeCachedVerification,
      'cached-only startup verification never issues a GET, even for a disappearing/missing path',
    );
    assert(
      verifyFileIntegrityMarkerSync(cachedOnlyExisting, {
        expectedSize: payload.length,
        expectedSizeExact: true,
        expectedSha256: sha256(payload),
      }).valid,
      'cached-only startup verification records a marker for valid existing bytes',
    );
    assert(
      completedCachedFiles.length === 2 &&
        completedCachedFiles.some(({ filename, success }) =>
          filename === path.basename(cachedOnlyExisting) && success) &&
        completedCachedFiles.some(({ filename, success }) =>
          filename === path.basename(cachedOnlyMissing) && !success),
      'cached-only verification reports each file for incremental workflow reconciliation',
    );

    fs.appendFileSync(downloaded, Buffer.from('x'));
    assert(
      !verifyFileIntegrityMarkerSync(downloaded, {
        expectedSize: payload.length,
        expectedSizeExact: true,
        expectedSha256: sha256(payload),
      }).valid,
      'size/stat change invalidates the marker',
    );

    const existingWrong = path.join(models, 'existing-wrong.safetensors');
    fs.writeFileSync(existingWrong, wrongPayload);
    const wrongBefore = fs.readFileSync(existingWrong);
    const wrongExistingResult = await manager.downloadFile(`${baseUrl}/good`, existingWrong, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(!wrongExistingResult.success, 'same-size wrong digest is rejected');
    assert(
      !wrongExistingResult.repairableExistingFile,
      'a same-size hash mismatch is preserved because stale catalog metadata cannot authorize deletion',
    );
    assert(fs.readFileSync(existingWrong).equals(wrongBefore), 'invalid persistent file is not overwritten');
    assert(!fs.existsSync(integrityMarkerPath(existingWrong)), 'invalid existing file gets no marker');

    const inventoryValid = path.join(models, 'inventory-valid.safetensors');
    const vaeModels = path.join(models, 'vae');
    fs.mkdirSync(vaeModels, { recursive: true });
    const inventoryCorrupt = path.join(vaeModels, 'minimax_h3_video_vae_fp16.safetensors');
    const inventoryMissing = path.join(models, 'inventory-missing.safetensors');
    const inventoryFile = (
      localPath: string,
      destinationFolder = 'models',
    ): ModelFileDescriptor => ({
      tensorFile: path.basename(localPath),
      destinationFolder,
      tensorDownload: `${baseUrl}/good`,
      bytes: payload.length,
      bytesExact: true,
      sha256: sha256(payload),
    });
    const inventoryValidFile = inventoryFile(inventoryValid);
    const inventoryCorruptFile = inventoryFile(inventoryCorrupt, 'models/vae');
    const inventoryMissingFile = inventoryFile(inventoryMissing);

    fs.writeFileSync(inventoryValid, payload);
    const validIdentity = verifyFileIntegritySync(inventoryValid, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(validIdentity.valid && validIdentity.verifiedFile, 'inventory valid fixture is hash-verified');
    writeIntegrityMarkerSync(inventoryValid, sha256(payload), validIdentity.verifiedFile);

    fs.writeFileSync(inventoryCorrupt, payload);
    const corruptOriginalIdentity = verifyFileIntegritySync(inventoryCorrupt, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(
      corruptOriginalIdentity.valid && corruptOriginalIdentity.verifiedFile,
      'inventory corruption fixture begins verified',
    );
    writeIntegrityMarkerSync(
      inventoryCorrupt,
      sha256(payload),
      corruptOriginalIdentity.verifiedFile,
    );
    const corruptReplacementPath = `${inventoryCorrupt}.replacement`;
    fs.writeFileSync(corruptReplacementPath, payload.subarray(0, payload.length - 1));
    fs.renameSync(corruptReplacementPath, inventoryCorrupt);

    let corruptFileFromVerification: RepairableModelFile | undefined;
    const corruptVerification = await manager.verifyExistingModelsDetailed(
      root,
      [inventoryCorruptFile],
      {
        onFileComplete: (result, filename, file) => {
          assert(!result.success, 'corrupt cached file reports a failed verification result');
          assert(
            result.repairableExistingFile,
            'self-proven safetensors truncation is classified separately from hash/config failures',
          );
          assert(filename === inventoryCorruptFile.tensorFile, 'verification reports the corrupt filename');
          corruptFileFromVerification = {
            file,
            identity: result.repairableExistingFile,
          };
        },
      },
    );
    assert(!corruptVerification.success, 'full verification identifies the corrupt catalog file');
    assert(
      corruptFileFromVerification?.file === inventoryCorruptFile,
      'verification returns the exact catalog descriptor eligible for repair',
    );

    const inventoryLoader = new WorkflowConfigLoader({
      defaultWorkflowId: null,
      sogniEnv: 'production',
      hostSpicyModels: true,
    } as unknown as WorkerConfig);
    const inventoryConfig: WorkflowConfig = {
      lastUpdated: 'test',
      downloads: {
        test: {
          description: 'test inventory',
          files: [inventoryValidFile, inventoryCorruptFile, inventoryMissingFile],
        },
      },
      workflowDependencies: { 'test-workflow': ['test'] },
    };
    (inventoryLoader as unknown as { config: WorkflowConfig }).config = inventoryConfig;
    assert(
      inventoryLoader.hasCatalogModelFile('minimax_h3_video_vae_fp16.safetensors', 'models/vae'),
      'the complete catalog lookup includes H3 VAE files under models/vae',
    );
    assert(
      !inventoryLoader.hasCatalogModelFile('minimax_h3_video_vae_fp16.safetensors', 'models/loras'),
      'the complete catalog lookup does not accept a matching filename from the wrong model folder',
    );
    assert(
      !inventoryLoader.hasCatalogModelFile('missing-vae.safetensors', 'models/vae'),
      'the complete catalog lookup rejects absent model files',
    );
    const inventory = inventoryLoader.getLocalModelInventory(root);
    assert(inventory.installedFiles.length === 2, 'inventory counts only installed catalog files');
    assert(inventory.verifiedFiles.length === 1, 'inventory counts the current verified catalog file');
    assert(
      inventory.unverifiedFiles.length === 1 &&
        inventory.unverifiedFiles[0].tensorFile === path.basename(inventoryCorrupt),
      'inventory isolates the installed catalog file that failed full verification',
    );

    fs.writeFileSync(corruptReplacementPath, payload);
    fs.renameSync(corruptReplacementPath, inventoryCorrupt);
    const raceCleanup = await manager.deleteCorruptModels(root, [corruptFileFromVerification]);
    assert(
      raceCleanup.deleted === 0 && raceCleanup.preserved === 1,
      'cleanup preserves a valid file that replaced the proven truncation before deletion',
    );
    assert(fs.readFileSync(inventoryCorrupt).equals(payload), 'replacement race cannot delete valid model bytes');

    fs.writeFileSync(corruptReplacementPath, payload.subarray(0, payload.length - 1));
    fs.renameSync(corruptReplacementPath, inventoryCorrupt);
    let refreshedCandidate: RepairableModelFile | undefined;
    await manager.verifyExistingModelsDetailed(root, [inventoryCorruptFile], {
      onFileComplete: (result, _filename, file) => {
        if (result.repairableExistingFile) {
          refreshedCandidate = { file, identity: result.repairableExistingFile };
        }
      },
    });
    assert(refreshedCandidate, 'cleanup requires a fresh proof for the current truncated inode');
    const cleanup = await manager.deleteCorruptModels(root, [refreshedCandidate]);
    assert(cleanup.deleted === 1 && cleanup.preserved === 0, 'Nosana recovery deletes the exact truncated file');
    assert(cleanup.freedBytes === payload.length - 1, 'truncated cleanup reports the reclaimed bytes');
    assert(!fs.existsSync(inventoryCorrupt), 'corrupt cached H3 VAE bytes are removed before recovery download');
    assert(
      !fs.existsSync(integrityMarkerPath(inventoryCorrupt)),
      'corrupt cleanup also removes its stale integrity marker',
    );
    assert(fs.existsSync(inventoryValid), 'corrupt cleanup preserves verified catalog files');
    const repairedVae = await manager.ensureModelsForWorkflowDetailed(root, [inventoryCorruptFile]);
    assert(repairedVae.success, 'deleted corrupt H3 VAE is reacquired through the normal runtime download path');
    assert(fs.readFileSync(inventoryCorrupt).equals(payload), 'runtime recovery installs the expected H3 VAE bytes');
    assert(
      verifyFileIntegrityMarkerSync(inventoryCorrupt, {
        expectedSize: payload.length,
        expectedSizeExact: true,
        expectedSha256: sha256(payload),
      }).valid,
      'repaired H3 VAE receives the same current integrity marker as every other catalog model',
    );

    const wrongDownload = path.join(models, 'wrong-download.safetensors');
    const wrongDownloadResult = await manager.downloadFile(`${baseUrl}/wrong-hash`, wrongDownload, {
      expectedSize: payload.length,
      expectedSizeExact: true,
      expectedSha256: sha256(payload),
    });
    assert(!wrongDownloadResult.success, 'wrong downloaded digest is rejected');
    assert(!fs.existsSync(wrongDownload), 'wrong digest is never renamed to final');
    assert(!fs.existsSync(`${wrongDownload}.part`), 'wrong digest staging file is reclaimed');

    const truncated = path.join(models, 'truncated.safetensors');
    const truncatedResult = await manager.downloadFile(`${baseUrl}/truncated`, truncated, {
      expectedSha256: sha256(payload),
    });
    assert(!truncatedResult.success, 'truncated HTTP response is rejected');
    assert(!fs.existsSync(truncated), 'truncated response is never renamed to final');
    assert(!fs.existsSync(`${truncated}.part`), 'truncated staging file is reclaimed');

    const advisorySize = path.join(models, 'advisory-size.safetensors');
    const advisoryResult = await manager.downloadFile(`${baseUrl}/good`, advisorySize, {
      expectedSize: payload.length + 1000,
      expectedSha256: sha256(payload),
    });
    assert(advisoryResult.success, 'legacy bytes metadata remains advisory without bytesExact');

    const malformed = path.join(models, 'malformed.safetensors');
    const malformedResult = await manager.downloadFile(`${baseUrl}/good`, malformed, {
      expectedSha256: '1234567890',
    });
    assert(!malformedResult.success, 'malformed non-empty digest fails closed');
    assert(!fs.existsSync(malformed), 'malformed digest never reaches the network/install path');

    const emptyDigest = path.join(models, 'empty-digest.safetensors');
    fs.writeFileSync(emptyDigest, payload);
    const emptyResult = await manager.downloadFile(`${baseUrl}/good`, emptyDigest, {
      expectedSize: payload.length + 1000,
      expectedSha256: '',
    });
    assert(emptyResult.success && emptyResult.skipped, 'empty legacy digest is omitted and size stays advisory');

    const mainPath = fileURLToPath(new URL('../src/main/index.ts', import.meta.url));
    const mainSource = fs.readFileSync(mainPath, 'utf8');
    const healthStart = mainSource.indexOf('startHealthServer(getHealthStatus,');
    const startupComplete = mainSource.indexOf('startupComplete = true');
    const cachedVerificationActivity = mainSource.indexOf("'startup-model-integrity-verification'");
    const cachedVerificationReason = mainSource.indexOf(
      'without current integrity verification',
    );
    const cachedVerificationSuccess = mainSource.indexOf(
      'Cached model integrity verification completed successfully:',
    );
    const cachedVerificationFailure = mainSource.indexOf(
      'Cached model integrity verification completed with failures:',
    );
    const cachedVerificationAbort = mainSource.indexOf(
      'Cached model integrity verification aborted unexpectedly after',
    );
    const nosanaRecoveryDefinition = mainSource.indexOf(
      'const enableNosanaModelInventoryRecovery',
    );
    const nosanaRecoveryAfterVerification = mainSource.indexOf(
      'mustResolveNosanaModelRecovery &&',
      cachedVerificationActivity,
    );
    const zeroDependencyRecoveryGuard = mainSource.indexOf(
      'verified and unverified catalog files, never from the workflow count',
    );
    const onePassRecoveryGuard = mainSource.indexOf('nosanaModelRecoveryAttempted');
    assert(healthStart >= 0, 'worker main starts the health server');
    assert(
      startupComplete > healthStart && cachedVerificationActivity > startupComplete,
      'cached-only full-volume verification starts only after health startup is available',
    );
    assert(
      !mainSource.slice(0, healthStart).includes('getUnverifiedExistingFiles'),
      'worker startup performs no blocking full-volume integrity migration before health binds',
    );
    assert(
      cachedVerificationReason > cachedVerificationActivity,
      'cached verification explains that existing files were selected because their integrity verification is not current',
    );
    assert(
      cachedVerificationSuccess > cachedVerificationReason &&
        cachedVerificationFailure > cachedVerificationReason &&
        cachedVerificationAbort > cachedVerificationReason,
      'every cached verification outcome has an explicit result log after its start log',
    );
    assert(
      nosanaRecoveryDefinition > startupComplete &&
        nosanaRecoveryAfterVerification > cachedVerificationFailure,
      'Nosana corrupt-cache recovery is decided after health startup and full cached verification',
    );
    assert(
      zeroDependencyRecoveryGuard > startupComplete &&
        zeroDependencyRecoveryGuard < cachedVerificationActivity,
      'zero-dependency workflows cannot bypass the Nosana model-inventory recovery decision',
    );
    assert(
      mainSource.indexOf('continue startupModelRouting', nosanaRecoveryAfterVerification) >
        nosanaRecoveryAfterVerification,
      'Nosana cache recovery re-enters the normal startup model-download route',
    );
    assert(
      onePassRecoveryGuard > startupComplete &&
        mainSource.indexOf('nosanaModelRecoveryAttempted = true', onePassRecoveryGuard) >
          onePassRecoveryGuard,
      'Nosana cache repair has a hard one-pass-per-process guard',
    );

    console.log('Model integrity checks passed.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exit(1);
});
