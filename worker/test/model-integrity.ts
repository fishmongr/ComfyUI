import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ModelDownloadManager } from '../src/models/downloadManager.js';
import {
  integrityMarkerPath,
  verifyFileIntegrity,
  verifyFileIntegrityMarkerSync,
  verifyFileIntegritySync,
  writeIntegrityMarkerSync,
} from '../src/utils/fileIntegrity.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function sha256(payload: Buffer): string {
  return createHash('sha256').update(payload).digest('hex');
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-integrity-test-'));
  const payload = Buffer.from('verified model bytes\n');
  const wrongPayload = Buffer.from('tampered model bytes\n');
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
    assert(fs.readFileSync(existingWrong).equals(wrongBefore), 'invalid persistent file is not overwritten');
    assert(!fs.existsSync(integrityMarkerPath(existingWrong)), 'invalid existing file gets no marker');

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
    const healthStart = mainSource.indexOf('startHealthServer(getHealthStatus)');
    const startupComplete = mainSource.indexOf('startupComplete = true');
    const cachedVerificationActivity = mainSource.indexOf("'startup-model-integrity-verification'");
    assert(healthStart >= 0, 'worker main starts the health server');
    assert(
      startupComplete > healthStart && cachedVerificationActivity > startupComplete,
      'cached-only full-volume verification starts only after health startup is available',
    );
    assert(
      !mainSource.slice(0, healthStart).includes('getUnverifiedExistingFiles'),
      'worker startup performs no blocking full-volume integrity migration before health binds',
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
