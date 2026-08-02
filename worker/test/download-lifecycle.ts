/**
 * Offline tests for the model-download lifecycle fixes:
 *
 *  1. A required file that fails every retry must still surface as a failed
 *     result. Previously downloadFile()'s rejection was rethrown inside
 *     downloadModels(), where Promise.allSettled() swallowed it — the file
 *     never appeared in results, and ensureModelsForWorkflowDetailed()
 *     reported "All required models downloaded successfully" with the file
 *     missing.
 *  2. Concurrent callers must serialize one destination within a process.
 *  3. Stale `.part` files are reclaimed at startup — but only files old
 *     enough that no process (including other workers sharing the models
 *     volume) can still be writing them. Previously a crash left one
 *     counting against MAX_MODEL_FOLDER_SIZE_GB until that exact model was
 *     retried.
 *  4. Independent worker processes sharing one models volume must serialize
 *     the same destination and recover a lock orphaned by a crashed process.
 *
 * Run: npm run test:download-lifecycle
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ModelDownloadManager, DownloadResult } from '../src/models/downloadManager.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-download-test-'));
  // Keep the free-space gate out of the way: these tests exercise the
  // network-failure and lifecycle paths, and must not turn into disk
  // refusals on a nearly-full machine.
  const originalMinFree = process.env.MIN_FREE_DISK_GB;
  process.env.MIN_FREE_DISK_GB = '1';

  try {
    // ---------------------------------------------------------------------
    // 1. A required download that exhausts its retries is a visible failure.
    //    Port 9 on loopback refuses the connection immediately — no DNS
    //    involved, so a hijacking resolver cannot black-hole the attempt
    //    (axios runs with timeout: 0 here).
    // ---------------------------------------------------------------------
    fs.mkdirSync(path.join(root, 'models', 'checkpoints'), { recursive: true });
    const manager = new ModelDownloadManager({
      tempDir: path.join(root, 'tmp'),
      maxRetries: 0,
      retryDelayMs: 1,
    });

    const unreachable = {
      tensorFile: 'unreachable.safetensors',
      destinationFolder: 'models/checkpoints',
      tensorDownload: 'https://127.0.0.1:9/unreachable.safetensors',
      bytes: 1024,
    };

    let completions = 0;
    let completionResult: DownloadResult | undefined;
    const results = await manager.downloadModels(root, [unreachable], {
      onFileComplete: (result) => {
        completions++;
        completionResult = result;
      },
    });
    assert(
      results.length === 1,
      `every file yields a result even when its download rejects (got ${results.length})`
    );
    assert(!results[0].success, 'the rejected required download is recorded as failed');
    assert(!!results[0].error, `the failure keeps the underlying error: ${results[0].error}`);
    assert(
      completions === 1 && completionResult === results[0],
      'onFileComplete still fires for the failed file (incremental advertising sees it)'
    );

    const detailed = await manager.ensureModelsForWorkflowDetailed(root, [unreachable]);
    assert(
      !detailed.success,
      'the workflow is NOT reported as fully downloaded when a required file failed'
    );
    console.log('✓ a required download failure is surfaced, not swallowed');

    // ---------------------------------------------------------------------
    // 2. Two callers sharing one manager serialize the destination.
    // ---------------------------------------------------------------------
    const dest = path.join(root, 'models', 'checkpoints', 'shared.safetensors');
    const serializer = new ModelDownloadManager({
      tempDir: path.join(root, 'tmp2'),
      maxRetries: 0,
      retryDelayMs: 1,
    });

    let attempts = 0;
    (serializer as any).performDownload = async (): Promise<DownloadResult> => {
      attempts++;
      // Hold the slot across a few ticks so an unserialized second retry
      // would have time to start (and be counted) before this one lands.
      await new Promise((resolve) => setTimeout(resolve, 20));
      fs.writeFileSync(dest, Buffer.alloc(64, 1));
      return { success: true, path: dest };
    };

    const first = serializer.downloadFile('https://invalid.example/shared', dest, {
      filename: 'shared.safetensors',
    });
    const second = serializer.downloadFile('https://invalid.example/shared', dest, {
      filename: 'shared.safetensors',
    });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert(
      attempts === 1,
      `two callers produce exactly one write, not a parallel .part race (got ${attempts})`
    );
    assert(
      firstResult.success && secondResult.success,
      'both waiters see the single retry succeed'
    );
    assert(fs.existsSync(dest), 'the shared file landed once');
    console.log('✓ same-process callers serialize one destination');

    // ---------------------------------------------------------------------
    // 3. Startup reclaims stale .part files — and only stale ones. A fresh
    //    .part could be another worker process's live download on a shared
    //    models volume, so it must survive.
    // ---------------------------------------------------------------------
    const sweepRoot = path.join(root, 'sweep-models');
    fs.mkdirSync(path.join(sweepRoot, 'loras'), { recursive: true });
    fs.writeFileSync(path.join(sweepRoot, 'loras', 'keep.safetensors'), Buffer.alloc(128));
    fs.writeFileSync(path.join(sweepRoot, 'loras', 'dead.safetensors.part'), Buffer.alloc(256));
    fs.writeFileSync(path.join(sweepRoot, 'top.part'), Buffer.alloc(64));
    fs.writeFileSync(path.join(sweepRoot, 'loras', 'live.safetensors.part'), Buffer.alloc(512));

    // A .part behind a symlinked directory belongs to some other tree; the
    // sweep must not follow the link to it, no matter how old it is.
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'linked.part'), Buffer.alloc(32));
    fs.symlinkSync(outside, path.join(sweepRoot, 'link'), 'dir');

    // Age the dead files past the staleness cutoff; live.safetensors.part
    // keeps its just-written mtime, exactly like an in-flight download.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const stale of [
      path.join(sweepRoot, 'loras', 'dead.safetensors.part'),
      path.join(sweepRoot, 'top.part'),
      path.join(outside, 'linked.part'),
    ]) {
      fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
    }

    // Construction runs cleanup(), which sweeps modelsRoot.
    new ModelDownloadManager({
      tempDir: path.join(root, 'sweep-tmp'),
      modelsRoot: sweepRoot,
    });

    assert(
      !fs.existsSync(path.join(sweepRoot, 'loras', 'dead.safetensors.part')),
      'a stale .part beside its destination is reclaimed at startup'
    );
    assert(
      !fs.existsSync(path.join(sweepRoot, 'top.part')),
      'a stale .part at the tree root is reclaimed at startup'
    );
    assert(
      fs.existsSync(path.join(sweepRoot, 'loras', 'live.safetensors.part')),
      'a fresh .part (possibly another process\'s live download) survives'
    );
    assert(
      fs.existsSync(path.join(sweepRoot, 'loras', 'keep.safetensors')),
      'real model files survive the sweep'
    );
    assert(
      fs.existsSync(path.join(outside, 'linked.part')),
      'the sweep never follows a symlinked directory out of the models tree'
    );
    console.log('✓ startup sweeps only stale .part files');

    // ---------------------------------------------------------------------
    // 4. Two manager instances model two GPU worker processes. Their in-memory
    //    maps are independent, so only the shared lock file can prevent both
    //    from writing the same deterministic .part path.
    // ---------------------------------------------------------------------
    const sharedRoot = path.join(root, 'shared-models');
    const sharedDest = path.join(sharedRoot, 'loras', 'shared-lora.safetensors');
    fs.mkdirSync(path.dirname(sharedDest), { recursive: true });
    const firstManager = new ModelDownloadManager({
      tempDir: path.join(root, 'shared-tmp-1'),
      modelsRoot: sharedRoot,
      maxRetries: 0,
    });
    const secondManager = new ModelDownloadManager({
      tempDir: path.join(root, 'shared-tmp-2'),
      modelsRoot: sharedRoot,
      maxRetries: 0,
    });
    let crossProcessAttempts = 0;
    const landSharedFile = async (): Promise<DownloadResult> => {
      crossProcessAttempts++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      fs.writeFileSync(sharedDest, Buffer.alloc(64, 2));
      return { success: true, path: sharedDest };
    };
    (firstManager as any).performDownload = landSharedFile;
    (secondManager as any).performDownload = landSharedFile;

    const [firstSharedResult, secondSharedResult] = await Promise.all([
      firstManager.downloadFile('https://invalid.example/shared-lora', sharedDest),
      secondManager.downloadFile('https://invalid.example/shared-lora', sharedDest),
    ]);
    assert(crossProcessAttempts === 1, `shared-volume lock permits one writer (got ${crossProcessAttempts})`);
    assert(firstSharedResult.success && secondSharedResult.success, 'both processes observe the one completed file');
    assert(
      !fs.existsSync(`${sharedDest}.sogni-download.lock`),
      'the successful owner releases its shared-volume lock'
    );
    console.log('✓ independent workers serialize one shared destination');

    const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);
    const delayedHeartbeatDest = path.join(sharedRoot, 'loras', 'live-owner.safetensors');
    const delayedHeartbeatLock = `${delayedHeartbeatDest}.sogni-download.lock`;
    const delayedHeartbeatPart = `${delayedHeartbeatDest}.part`;
    fs.writeFileSync(delayedHeartbeatLock, 'live-owner');
    fs.utimesSync(delayedHeartbeatLock, threeMinutesAgo, threeMinutesAgo);
    fs.writeFileSync(delayedHeartbeatPart, Buffer.alloc(16, 4));
    const ownerCompletes = setTimeout(() => {
      fs.renameSync(delayedHeartbeatPart, delayedHeartbeatDest);
      fs.unlinkSync(delayedHeartbeatLock);
    }, 30);
    const waitedForLiveOwner = await secondManager.downloadFile(
      'https://invalid.example/live-owner',
      delayedHeartbeatDest,
    );
    clearTimeout(ownerCompletes);
    assert(waitedForLiveOwner.success, 'a fresh part file prevents reclaiming a delayed owner');
    console.log('✓ a fresh staging file protects a live owner with a delayed heartbeat');

    const orphanDest = path.join(sharedRoot, 'loras', 'orphan-recovery.safetensors');
    const orphanLock = `${orphanDest}.sogni-download.lock`;
    fs.writeFileSync(orphanLock, 'crashed-owner');
    fs.utimesSync(orphanLock, threeMinutesAgo, threeMinutesAgo);
    (firstManager as any).performDownload = async (): Promise<DownloadResult> => {
      fs.writeFileSync(orphanDest, Buffer.alloc(32, 3));
      return { success: true, path: orphanDest };
    };
    const recovered = await firstManager.downloadFile(
      'https://invalid.example/orphan-recovery',
      orphanDest,
    );
    assert(recovered.success && fs.existsSync(orphanDest), 'a stale lock does not strand future jobs');
    assert(!fs.existsSync(orphanLock), 'the recovered download releases its replacement lock');
    console.log('✓ orphaned shared-volume locks are reclaimed safely');

    console.log('\nAll download-lifecycle checks passed.');
  } finally {
    if (originalMinFree === undefined) {
      delete process.env.MIN_FREE_DISK_GB;
    } else {
      process.env.MIN_FREE_DISK_GB = originalMinFree;
    }
    fs.rmSync(root, { recursive: true, force: true });

    // Importing downloadManager.js constructs a module-level singleton, which
    // creates .tmp-downloads under the working directory. Reclaim it only if
    // it is an empty real directory we just caused to appear — inside the
    // worker container that path is a symlink to a live volume.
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

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
