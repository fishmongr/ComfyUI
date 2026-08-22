/**
 * Offline tests for the model-download disk gate.
 *
 * These pin the specific failures that made the old gate ineffective:
 *
 *  1. `du -sb` measured the /opt/comfy/models SYMLINK rather than its target,
 *     so the folder cap saw 12 bytes against 547GB of real models and
 *     MAX_MODEL_FOLDER_SIZE_GB never fired in any container.
 *  2. The free-space rule was a flat 30GB that ignored the size of what was
 *     about to be written, so it passed with 31GB free and then pulled 80GB.
 *  3. Staging in a different mount from the destination meant every model
 *     needed 2x its size free, and the volume taking the first write was not
 *     the one being measured.
 *  4. A full disk was retried as if it were a transient network fault.
 *
 * Run: npm run test:disk-space
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  bytesToGB,
  checkDownloadAllowed,
  checkFreeSpaceFor,
  DEFAULT_MIN_FREE_DISK_GB,
  defaultMinFreeDiskGB,
  gbToBytes,
  getAvailableDiskSpace,
  getDirectorySize,
  getMinFreeDiskBytes,
  getModelDownloadCapacity,
  nearestExistingDir,
} from '../src/utils/disk.js';
import { ModelDownloadManager } from '../src/models/downloadManager.js';
import { purgeLegacyWorkerModelDirs } from '../src/utils/legacyModelCleanup.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

/** Available bytes according to df(1), for cross-checking statfs. */
function dfAvailableBytes(target: string): number | null {
  try {
    const out = execFileSync('df', ['-k', target], { encoding: 'utf8' });
    const line = out.trim().split('\n').at(-1) as string;
    const available = Number(line.split(/\s+/)[3]);
    return Number.isFinite(available) ? available * 1024 : null;
  } catch {
    return null;
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-disk-test-'));
  const originalMinFree = process.env.MIN_FREE_DISK_GB;
  const originalLegacyPurge = process.env.PURGE_LEGACY_A1111_MODELS;

  try {
    // ---------------------------------------------------------------------
    // 1. getDirectorySize must follow a symlinked models directory.
    //    This is the exact shape the Dockerfile builds:
    //    /opt/comfy/models -> /data-models
    // ---------------------------------------------------------------------
    const realModels = path.join(root, 'data-models');
    fs.mkdirSync(path.join(realModels, 'checkpoints'), { recursive: true });
    fs.mkdirSync(path.join(realModels, 'loras'), { recursive: true });
    fs.writeFileSync(path.join(realModels, 'checkpoints', 'a.safetensors'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(realModels, 'loras', 'b.safetensors'), Buffer.alloc(2048));
    fs.writeFileSync(path.join(realModels, 'top.safetensors'), Buffer.alloc(1024));

    const linkedModels = path.join(root, 'models');
    fs.symlinkSync(realModels, linkedModels, 'dir');

    const realSize = getDirectorySize(realModels);
    const linkedSize = getDirectorySize(linkedModels);

    assert(realSize === 7168, `walks nested dirs: expected 7168 bytes, got ${realSize}`);
    assert(
      linkedSize === realSize,
      `follows a symlinked models dir: got ${linkedSize} via link vs ${realSize} direct ` +
      `(the old du -sb returned the link's own size here)`
    );
    console.log(`✓ getDirectorySize follows the models symlink (${linkedSize} bytes both ways)`);

    // Nothing in the tree is followed a second time: a symlink to a file is not
    // counted as the file, and a self-referential link cannot loop forever.
    fs.symlinkSync(path.join(realModels, 'top.safetensors'), path.join(realModels, 'alias.safetensors'));
    fs.symlinkSync(realModels, path.join(realModels, 'self'), 'dir');
    assert(
      getDirectorySize(linkedModels) === realSize,
      'inner symlinks are counted as links, never followed'
    );
    console.log('✓ inner symlinks do not double-count or loop');

    assert(getDirectorySize(path.join(root, 'does-not-exist')) === 0, 'missing dir sizes to 0');

    // ---------------------------------------------------------------------
    // 2. statfs must agree with df, on the real filesystem under this test.
    // ---------------------------------------------------------------------
    const statfsBytes = getAvailableDiskSpace(realModels);
    assert(statfsBytes > 0, 'statfs reports positive free space');

    const dfBytes = dfAvailableBytes(realModels);
    if (dfBytes === null) {
      console.log('~ df unavailable, skipped the statfs cross-check');
    } else {
      const drift = Math.abs(statfsBytes - dfBytes) / Math.max(dfBytes, 1);
      assert(
        drift < 0.05,
        `statfs agrees with df within 5%: statfs=${statfsBytes} df=${dfBytes} drift=${(drift * 100).toFixed(2)}%`
      );
      console.log(
        `✓ statfs matches df (${bytesToGB(statfsBytes).toFixed(2)}GB vs ` +
        `${bytesToGB(dfBytes).toFixed(2)}GB, ${(drift * 100).toFixed(3)}% drift)`
      );
    }

    // ---------------------------------------------------------------------
    // 3. The free-space rule must scale with the size of the download.
    // ---------------------------------------------------------------------
    // The platform default is the flat DEFAULT_MIN_FREE_DISK_GB everywhere
    // except macOS, where it is max(20, RAM + 20); test/disk-reserve.ts pins
    // that arithmetic with injected platform + RAM.
    delete process.env.MIN_FREE_DISK_GB;
    assert(
      getMinFreeDiskBytes() === gbToBytes(defaultMinFreeDiskGB()),
      'reserve defaults to the platform default'
    );
    assert(
      defaultMinFreeDiskGB() >= DEFAULT_MIN_FREE_DISK_GB,
      'the platform default never drops below DEFAULT_MIN_FREE_DISK_GB'
    );
    process.env.MIN_FREE_DISK_GB = '1';
    assert(getMinFreeDiskBytes() === gbToBytes(1), 'MIN_FREE_DISK_GB overrides the reserve');
    process.env.MIN_FREE_DISK_GB = 'not-a-number';
    assert(
      getMinFreeDiskBytes() === gbToBytes(defaultMinFreeDiskGB()),
      'a junk MIN_FREE_DISK_GB falls back to the default rather than NaN'
    );

    // With a 1GB reserve, a tiny file fits and an absurd one does not.
    process.env.MIN_FREE_DISK_GB = '1';
    const dest = path.join(realModels, 'checkpoints', 'incoming.safetensors');

    const small = checkFreeSpaceFor(dest, 1024);
    assert(small.allowed, `a 1KB file fits: ${small.reason}`);

    const huge = checkFreeSpaceFor(dest, statfsBytes + gbToBytes(1));
    assert(!huge.allowed, 'a file larger than the whole filesystem is refused');
    assert(/Insufficient disk space/.test(huge.reason), `refusal explains itself: ${huge.reason}`);
    assert(
      huge.errorCode === 'modelDownloadCapacityExceeded',
      'capacity refusals carry a stable machine-readable error code'
    );
    console.log('✓ free-space check scales with the pending file size');

    // The old rule's exact failure: enough free to pass a flat threshold, but
    // not enough for the file that is actually about to be written.
    const justOverFree = statfsBytes - gbToBytes(1) + 1;
    const overshoot = checkFreeSpaceFor(dest, justOverFree);
    assert(
      !overshoot.allowed,
      'a download that would eat into the reserve is refused, even with free space showing'
    );
    console.log('✓ a download that would breach the reserve is refused');

    // A destination whose directory does not exist yet must still be checkable.
    const unborn = path.join(realModels, 'brand', 'new', 'dir', 'x.safetensors');
    assert(checkFreeSpaceFor(unborn, 1024).allowed, 'checks a not-yet-created destination dir');
    // Resolved lexically, not through symlinks: on macOS os.tmpdir() is itself
    // a link, and statfs is happy with either spelling.
    assert(
      nearestExistingDir(path.dirname(unborn)) === path.resolve(realModels),
      'nearestExistingDir walks up to the closest existing ancestor'
    );
    console.log('✓ handles destination directories that do not exist yet');

    const capacity = getModelDownloadCapacity(linkedModels);
    assert(capacity !== null, 'reports model download capacity for an inspectable filesystem');
    assert(
      capacity.downloadHeadroomBytes === Math.max(0, capacity.availableBytes - capacity.reserveBytes),
      'uncapped download headroom is filesystem availability minus the reserve'
    );
    const tinyCapGB = (linkedSize + 1024) / (1024 ** 3);
    const cappedCapacity = getModelDownloadCapacity(linkedModels, tinyCapGB);
    assert(cappedCapacity !== null, 'reports capacity when a model-folder cap is configured');
    assert(
      cappedCapacity.downloadHeadroomBytes <= 1024,
      `folder allowance constrains advertised headroom: ${cappedCapacity.downloadHeadroomBytes}`
    );
    const disabledCapacity = getModelDownloadCapacity(linkedModels, 0);
    assert(disabledCapacity?.downloadHeadroomBytes === 0, 'a zero folder cap advertises no download headroom');
    console.log('✓ advertised download capacity mirrors filesystem reserve and folder cap');

    // ---------------------------------------------------------------------
    // 4. The folder cap must actually bite through the symlink.
    // ---------------------------------------------------------------------
    {
      const disabled = await checkDownloadAllowed(linkedModels, 0);
      assert(!disabled.allowed, 'MAX_MODEL_FOLDER_SIZE_GB=0 disables downloads');

      const missing = await checkDownloadAllowed(path.join(root, 'nope'), undefined);
      assert(!missing.allowed, 'a missing models dir blocks downloads');

      // The tree holds 7168 bytes. A cap below that must block — with the old
      // du -sb the measured size was the symlink's own length, so this passed.
      const overCap = await checkDownloadAllowed(linkedModels, bytesToGB(4096));
      assert(
        !overCap.allowed,
        `a cap below the real tree size blocks: ${overCap.reason}`
      );
      assert(
        (overCap.currentSizeGB ?? 0) > 0,
        'reported folder size reflects the symlink target, not the link'
      );

      const underCap = await checkDownloadAllowed(linkedModels, 1);
      assert(underCap.allowed, `a cap above the tree size allows: ${underCap.reason}`);

      const uncapped = await checkDownloadAllowed(linkedModels, undefined);
      assert(uncapped.allowed, `unlimited allows: ${uncapped.reason}`);
      console.log('✓ MAX_MODEL_FOLDER_SIZE_GB is enforced through the symlink');

      // -------------------------------------------------------------------
      // 5. Staging beside the destination makes the move a rename.
      // -------------------------------------------------------------------
      const partPath = (ModelDownloadManager as any).partPathFor(dest) as string;
      assert(partPath === `${dest}.part`, `part file sits beside the destination: ${partPath}`);
      assert(
        path.dirname(partPath) === path.dirname(dest),
        'part file shares the destination directory, so the move cannot cross filesystems'
      );
      assert(
        !['.safetensors', '.ckpt', '.pt', '.pth', '.bin', '.sft', '.pkl'].includes(
          path.extname(partPath)
        ),
        'an in-flight part file cannot be mistaken for a loadable model'
      );

      const payload = Buffer.alloc(3072, 7);
      fs.writeFileSync(partPath, payload);
      const inodeBefore = fs.statSync(partPath).ino;

      const manager = new ModelDownloadManager({ tempDir: path.join(root, 'unused-temp') });
      await (manager as any).moveFileToDestination(partPath, dest);

      assert(fs.existsSync(dest), 'the file arrived at its destination');
      assert(!fs.existsSync(partPath), 'the part file is gone afterwards');
      assert(fs.readFileSync(dest).equals(payload), 'contents survived the move intact');
      assert(
        fs.statSync(dest).ino === inodeBefore,
        'the move was a rename, not a copy (same inode = no second copy on disk)'
      );
      console.log('✓ staging beside the destination turns the move into a free rename');

      // -------------------------------------------------------------------
      // 6. Runtime downloads honor the model-folder cap too.
      // -------------------------------------------------------------------
      const cappedModels = path.join(root, 'runtime-cap-models');
      const cappedLoras = path.join(cappedModels, 'loras');
      fs.mkdirSync(cappedLoras, { recursive: true });
      fs.writeFileSync(path.join(cappedModels, 'existing.bin'), Buffer.alloc(3072));

      const cappedManager = new ModelDownloadManager({
        tempDir: path.join(root, 'runtime-cap-temp'),
        modelsRoot: cappedModels,
        maxModelFolderSizeGB: 4096 / (1024 ** 3),
      });
      const cappedResult = await cappedManager.downloadFile(
        'https://invalid.example/runtime-lora.safetensors',
        path.join(cappedLoras, 'runtime-lora.safetensors'),
        {
          filename: 'runtime-lora.safetensors',
          expectedSize: 2048,
          required: true,
        }
      );
      assert(!cappedResult.success && cappedResult.skipped, 'runtime download is blocked by folder cap');
      assert(
        /above its .* allowance/.test(cappedResult.error ?? ''),
        `runtime cap explains the projected overflow: ${cappedResult.error}`
      );
      console.log('✓ runtime LoRA-style downloads honor MAX_MODEL_FOLDER_SIZE_GB');

      // -------------------------------------------------------------------
      // 7. Workflow-level capacity refusals preserve their structured code.
      // -------------------------------------------------------------------
      const workflowRoot = path.join(root, 'workflow-capacity');
      fs.mkdirSync(path.join(workflowRoot, 'models'), { recursive: true });
      const workflowManager = new ModelDownloadManager({
        tempDir: path.join(root, 'workflow-capacity-temp'),
        maxModelFolderSizeGB: 0,
      });
      const workflowResult = await workflowManager.ensureModelsForWorkflowDetailed(
        workflowRoot,
        [{
          tensorFile: 'required-model.safetensors',
          destinationFolder: 'models/checkpoints',
          tensorDownload: 'https://invalid.example/required-model.safetensors',
          bytes: 1024,
        }]
      );
      assert(!workflowResult.success, 'workflow download is refused when downloads are disabled');
      assert(
        workflowResult.errorCode === 'modelDownloadCapacityExceeded',
        `workflow capacity refusal preserves the machine-readable code: ${workflowResult.errorCode}`
      );
      console.log('✓ workflow-level capacity refusals preserve their structured code');

      // -------------------------------------------------------------------
      // 8. A full disk is not a retryable network fault.
      // -------------------------------------------------------------------
      const isOutOfSpace = (ModelDownloadManager as any).isOutOfSpaceError as (e: any) => boolean;
      assert(isOutOfSpace({ code: 'ENOSPC' }), 'detects ENOSPC by code');
      assert(isOutOfSpace({ code: 'EDQUOT' }), 'detects a quota overrun by code');
      assert(
        isOutOfSpace({ cause: { code: 'ENOSPC' } }),
        'detects ENOSPC wrapped in a cause chain'
      );
      assert(
        isOutOfSpace({ message: 'ENOSPC: no space left on device, write' }),
        'detects ENOSPC from the message when the code was lost'
      );
      assert(!isOutOfSpace({ code: 'ECONNRESET' }), 'a reset connection is still retryable');
      assert(!isOutOfSpace({ message: 'socket hang up' }), 'a hang-up is still retryable');
      assert(!isOutOfSpace(undefined), 'an absent error is not treated as a full disk');
      console.log('✓ out-of-space failures are distinguished from transient ones');

      // -------------------------------------------------------------------
      // 9. Storage pressure reclaims retired A1111/Forge models once.
      // -------------------------------------------------------------------
      const aliasRoot = path.join(root, 'legacy-alias-models');
      fs.mkdirSync(path.join(aliasRoot, 'controlnet'), { recursive: true });
      fs.mkdirSync(path.join(aliasRoot, 'vae'), { recursive: true });
      fs.writeFileSync(path.join(aliasRoot, 'controlnet', 'active.bin'), Buffer.alloc(1));
      fs.writeFileSync(path.join(aliasRoot, 'vae', 'active.bin'), Buffer.alloc(1));
      fs.symlinkSync(path.join(aliasRoot, 'controlnet'), path.join(aliasRoot, 'ControlNet'), 'dir');
      fs.symlinkSync(path.join(aliasRoot, 'vae'), path.join(aliasRoot, 'VAE'), 'dir');
      fs.mkdirSync(path.join(aliasRoot, 'Stable-diffusion'), { recursive: true });
      fs.writeFileSync(
        path.join(aliasRoot, 'Stable-diffusion', 'flux1-schnell-fp8.safetensors'),
        Buffer.alloc(1)
      );

      const aliasCleanup = purgeLegacyWorkerModelDirs(aliasRoot);
      assert(
        !fs.existsSync(path.join(aliasRoot, 'Stable-diffusion')),
        'the entire retired A1111/Forge checkpoint directory is removed'
      );
      assert(
        fs.existsSync(path.join(aliasRoot, 'controlnet', 'active.bin')) &&
          fs.existsSync(path.join(aliasRoot, 'vae', 'active.bin')),
        'case-insensitive aliases of active ComfyUI directories are preserved'
      );
      assert(
        aliasCleanup.skippedAliasedPaths.length === 2,
        'both active-directory aliases are reported as preserved'
      );

      const pressureRoot = path.join(root, 'legacy-pressure-models');
      const pressureCheckpointDir = path.join(pressureRoot, 'checkpoints');
      const retiredCheckpointDir = path.join(pressureRoot, 'Stable-diffusion');
      fs.mkdirSync(pressureCheckpointDir, { recursive: true });
      fs.mkdirSync(retiredCheckpointDir, { recursive: true });
      fs.writeFileSync(path.join(retiredCheckpointDir, 'old.safetensors'), Buffer.alloc(1));
      const pressureManager = new ModelDownloadManager({
        tempDir: path.join(root, 'legacy-pressure-temp'),
        modelsRoot: pressureRoot,
        allowLegacyModelCleanup: true,
      });
      const impossibleSize = getAvailableDiskSpace(pressureRoot) + gbToBytes(1);
      await pressureManager.downloadFile(
        'https://invalid.example/never-requested.safetensors',
        path.join(pressureCheckpointDir, 'never-requested.safetensors'),
        { expectedSize: impossibleSize }
      );
      assert(
        !fs.existsSync(retiredCheckpointDir),
        'the first free-space refusal triggers retired-worker cleanup'
      );

      fs.mkdirSync(retiredCheckpointDir, { recursive: true });
      fs.writeFileSync(path.join(retiredCheckpointDir, 'later.safetensors'), Buffer.alloc(1));
      await pressureManager.downloadFile(
        'https://invalid.example/still-never-requested.safetensors',
        path.join(pressureCheckpointDir, 'still-never-requested.safetensors'),
        { expectedSize: impossibleSize }
      );
      assert(
        fs.existsSync(retiredCheckpointDir),
        'cleanup is attempted only once per worker process'
      );

      const optedOutRoot = path.join(root, 'legacy-opted-out-models');
      fs.mkdirSync(path.join(optedOutRoot, 'checkpoints'), { recursive: true });
      fs.mkdirSync(path.join(optedOutRoot, 'Stable-diffusion'), { recursive: true });
      process.env.PURGE_LEGACY_A1111_MODELS = '0';
      const optedOutManager = new ModelDownloadManager({
        tempDir: path.join(root, 'legacy-opted-out-temp'),
        modelsRoot: optedOutRoot,
        allowLegacyModelCleanup: true,
      });
      await optedOutManager.downloadFile(
        'https://invalid.example/opted-out.safetensors',
        path.join(optedOutRoot, 'checkpoints', 'opted-out.safetensors'),
        { expectedSize: impossibleSize }
      );
      assert(
        fs.existsSync(path.join(optedOutRoot, 'Stable-diffusion')),
        'setting PURGE_LEGACY_A1111_MODELS exactly to 0 disables cleanup'
      );
      delete process.env.PURGE_LEGACY_A1111_MODELS;
      console.log('✓ disk pressure safely reclaims retired A1111/Forge models once');
    }

    console.log('\nAll disk-space checks passed.');
  } finally {
    if (originalMinFree === undefined) {
      delete process.env.MIN_FREE_DISK_GB;
    } else {
      process.env.MIN_FREE_DISK_GB = originalMinFree;
    }
    if (originalLegacyPurge === undefined) {
      delete process.env.PURGE_LEGACY_A1111_MODELS;
    } else {
      process.env.PURGE_LEGACY_A1111_MODELS = originalLegacyPurge;
    }
    fs.rmSync(root, { recursive: true, force: true });

    // Importing downloadManager.js constructs a module-level singleton, which
    // creates .tmp-downloads under the working directory. Reclaim it only if it
    // is an empty real directory we just caused to appear — inside the worker
    // container that path is a symlink to a live volume, and a recursive
    // force-delete there would take out the running worker's staging area.
    const strayTemp = path.join(process.cwd(), '.tmp-downloads');
    try {
      if (fs.lstatSync(strayTemp).isDirectory() && fs.readdirSync(strayTemp).length === 0) {
        fs.rmdirSync(strayTemp);
      }
    } catch {
      // Not there, or not ours to remove.
    }
  }
}

main().catch(err => {
  console.error(err?.message ?? err);
  process.exit(1);
});
