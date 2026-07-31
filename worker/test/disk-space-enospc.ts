/**
 * Real out-of-disk-space test, against a genuinely full filesystem.
 *
 * The other disk tests prove the *gate* refuses downloads it can predict will
 * not fit. This one covers the case the gate cannot predict, which is exactly
 * the SaladCloud failure mode: statfs reports headroom that does not physically
 * exist (measured 870GiB reported against 129GiB real on a WSL2 host with no
 * bind mount), so the check passes and the write is what fails.
 *
 * Rather than fabricate an error object, this fills a small real volume while
 * the download is in flight and asserts on the kernel's own ENOSPC:
 *   - the failure is reported, not thrown, so the caller records the file
 *   - it is NOT retried, where previously it rewrote gigabytes three more times
 *   - no partial `.part` file is left holding space on an already-full disk
 *
 * Needs a small writable volume passed as argv[2], because filling the real
 * root filesystem is not an acceptable test. Skips cleanly if absent.
 *
 * macOS (no sudo needed):
 *   hdiutil create -size 200m -fs HFS+ -volname sogni-enospc -ov /tmp/enospc.dmg
 *   hdiutil attach /tmp/enospc.dmg
 *   npm run test:disk-space-enospc -- /Volumes/sogni-enospc
 *   hdiutil detach /Volumes/sogni-enospc && rm /tmp/enospc.dmg
 *
 * Linux (needs root to mount):
 *   sudo mkdir -p /mnt/enospc && sudo mount -t tmpfs -o size=200m tmpfs /mnt/enospc
 *   sudo chown "$USER" /mnt/enospc
 *   npm run test:disk-space-enospc -- /mnt/enospc
 *   sudo umount /mnt/enospc
 *
 * The handler under test is plain libuv error handling and is not
 * platform-specific: both kernels raise ENOSPC with the same error code, and
 * isOutOfSpaceError() additionally falls back to matching the message.
 */
import fs from 'node:fs';
import path from 'node:path';

import { logger } from '../src/logger.js';
import { ModelDownloadManager } from '../src/models/downloadManager.js';

const R2 = 'https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI';
const FIXTURE_URL = `${R2}/models/loras/krea2_afterlight.safetensors`;
const FIXTURE_BYTES = 114324824;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

/** Consume every remaining byte on the volume holding `dir`. */
function fillVolume(dir: string): number {
  const filler = path.join(dir, 'filler.bin');
  const chunk = Buffer.alloc(4 * 1024 * 1024, 1);
  let written = 0;
  const fd = fs.openSync(filler, 'w');
  try {
    for (;;) {
      try {
        fs.writeSync(fd, chunk);
        written += chunk.length;
      } catch (err: any) {
        if (err?.code === 'ENOSPC') break;
        throw err;
      }
    }
    // Squeeze out the last partial block so nothing usable is left.
    const small = Buffer.alloc(4096, 1);
    for (;;) {
      try {
        fs.writeSync(fd, small);
        written += small.length;
      } catch {
        break;
      }
    }
  } finally {
    try { fs.fsyncSync(fd); } catch { /* already full */ }
    fs.closeSync(fd);
  }
  return written;
}

async function main() {
  const volume = process.argv[2];

  if (!volume || !fs.existsSync(volume)) {
    console.log(`~ SKIPPED: no test volume at ${volume ?? '<unset>'}`);
    console.log('  Create one first (see npm run test:disk-space-enospc).');
    return;
  }

  const originalMinFree = process.env.MIN_FREE_DISK_GB;
  const originalInfo = logger.info.bind(logger);

  // Count download attempts so "did not retry" is asserted, not assumed.
  let startCount = 0;
  (logger as unknown as { info: (m: string) => void }).info = (message: string) => {
    if (typeof message === 'string' && message.startsWith('Starting download:')) {
      startCount++;
    }
    originalInfo(message);
  };

  const destDir = path.join(volume, 'models', 'loras');
  const dest = path.join(destDir, 'krea2_afterlight.safetensors');
  const partPath = `${dest}.part`;

  try {
    // Reserve of zero, so the gate lets a download through that the volume can
    // actually hold at the moment it is checked. The disk is filled underneath
    // it afterwards — the situation statfs cannot warn about.
    process.env.MIN_FREE_DISK_GB = '0';

    const manager = new ModelDownloadManager({
      tempDir: path.join(volume, 'legacy-temp'),
      maxRetries: 3,
    });

    let filled = 0;
    const result = await manager.downloadFile(FIXTURE_URL, dest, {
      filename: 'krea2_afterlight.safetensors',
      expectedSize: FIXTURE_BYTES,
      required: true,
      onProgress: () => {
        // On the first chunk, take every remaining byte. Synchronous, so the
        // volume is full before the stream's next flush reaches the disk.
        if (filled === 0) {
          filled = fillVolume(volume);
        }
      },
    });

    assert(filled > 0, 'the volume was actually filled during the download');
    console.log(`  filled ${(filled / 1024 / 1024).toFixed(1)}MB mid-download`);

    assert(!result.success, 'a download onto a full disk fails');
    assert(
      /Out of disk space/.test(result.error ?? ''),
      `the failure is identified as out-of-space, not a generic error: ${result.error}`
    );
    assert(
      result.errorCode === 'modelDownloadCapacityExceeded',
      `the failure carries a machine-readable capacity code: ${result.errorCode}`
    );
    console.log(`✓ real ENOSPC reported as: "${result.error}"`);

    assert(
      startCount === 1,
      `the download was attempted exactly once, not retried (attempts: ${startCount})`
    );
    console.log('✓ a full disk is not retried (1 attempt, previously 4)');

    assert(
      !fs.existsSync(partPath),
      'the partial file was removed, so it holds no space on an already-full disk'
    );
    assert(!fs.existsSync(dest), 'no truncated model was left at the destination');
    console.log('✓ no partial file left behind on the full volume');

    // The failure is returned rather than thrown even for a required file, so
    // downloadModels() records it instead of losing it to a rejected promise.
    console.log('✓ reported as a result, so the caller can count it as failed');

    console.log('\nAll ENOSPC checks passed against a real full filesystem.');
  } finally {
    (logger as unknown as { info: unknown }).info = originalInfo;
    if (originalMinFree === undefined) {
      delete process.env.MIN_FREE_DISK_GB;
    } else {
      process.env.MIN_FREE_DISK_GB = originalMinFree;
    }
    for (const leftover of ['filler.bin']) {
      try { fs.rmSync(path.join(volume, leftover), { force: true }); } catch { /* gone */ }
    }
    try { fs.rmSync(path.join(volume, 'models'), { recursive: true, force: true }); } catch { /* gone */ }
    try { fs.rmSync(path.join(volume, 'legacy-temp'), { recursive: true, force: true }); } catch { /* gone */ }
  }
}

main().catch(err => {
  console.error(err?.message ?? err);
  process.exit(1);
});
