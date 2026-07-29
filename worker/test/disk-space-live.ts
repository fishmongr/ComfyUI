/**
 * Live integration test for the download staging + disk gate.
 *
 * Unlike test/disk-space.ts this performs a real HTTP fetch from R2, because
 * the riskiest change is where an in-flight download is written: it now stages
 * as `<destination>.part` and lands with rename(2), instead of being written to
 * a temp directory on a different mount and copied across.
 *
 * Proves end to end that:
 *   - a refused download writes nothing at all, not even a partial file
 *   - a successful download lands complete and leaves no `.part` behind
 *   - the old temp directory is no longer touched (so no 2x space requirement)
 *   - re-requesting an existing file is a no-op
 *
 * Needs network access to the public R2 bucket. Run: npm run test:disk-space-live
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ModelDownloadManager } from '../src/models/downloadManager.js';

const R2 = 'https://pub-5bc58981af9f42659ff8ada57bfea92c.r2.dev/ComfyUI';
const FIXTURE_URL = `${R2}/models/loras/krea2_afterlight.safetensors`;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-disk-live-'));
  const originalMinFree = process.env.MIN_FREE_DISK_GB;

  try {
    const legacyTempDir = path.join(root, 'legacy-temp');
    const destDir = path.join(root, 'models', 'loras');
    const dest = path.join(destDir, 'krea2_afterlight.safetensors');
    const partPath = `${dest}.part`;

    const manager = new ModelDownloadManager({ tempDir: legacyTempDir, maxRetries: 1 });

    // -----------------------------------------------------------------
    // 1. A refusal must not touch the disk at all.
    // -----------------------------------------------------------------
    process.env.MIN_FREE_DISK_GB = '99999';
    const refused = await manager.downloadFile(FIXTURE_URL, dest, {
      filename: 'krea2_afterlight.safetensors',
      expectedSize: 114324824,
      required: true,
    });

    assert(!refused.success, 'an impossible reserve refuses the download');
    assert(refused.skipped === true, 'the refusal is reported as a skip, not a hard failure');
    assert(
      /Insufficient disk space/.test(refused.error ?? ''),
      `the refusal names the reason: ${refused.error}`
    );
    assert(!fs.existsSync(dest), 'a refused download leaves no destination file');
    assert(!fs.existsSync(partPath), 'a refused download leaves no part file');
    console.log('✓ a refused download writes nothing to disk');

    // -----------------------------------------------------------------
    // 2. A real download lands complete, via a part file that is cleaned up.
    // -----------------------------------------------------------------
    process.env.MIN_FREE_DISK_GB = '1';
    const started = Date.now();
    const ok = await manager.downloadFile(FIXTURE_URL, dest, {
      filename: 'krea2_afterlight.safetensors',
      expectedSize: 114324824,
      required: true,
    });

    assert(ok.success, `the download succeeded: ${ok.error ?? ''}`);
    assert(!ok.skipped, 'it was a real download, not a skip');
    assert(fs.existsSync(dest), 'the file landed at its destination');

    const landed = fs.statSync(dest).size;
    assert(
      landed === 114324824,
      `the whole file arrived: expected 114324824 bytes, got ${landed}`
    );
    assert(!fs.existsSync(partPath), 'the part file was consumed by the rename');
    console.log(
      `✓ downloaded ${(landed / 1024 / 1024).toFixed(1)}MB in ` +
      `${((Date.now() - started) / 1000).toFixed(1)}s, part file cleaned up`
    );

    // -----------------------------------------------------------------
    // 3. The old temp directory must be untouched: staging next to the
    //    destination is what removes the 2x space requirement.
    // -----------------------------------------------------------------
    const strays = listFiles(legacyTempDir);
    assert(
      strays.length === 0,
      `nothing staged in the legacy temp dir (found: ${strays.join(', ')})`
    );
    console.log('✓ the cross-mount temp directory was never used');

    // Only the finished model is left in the destination directory.
    const destContents = listFiles(destDir);
    assert(
      destContents.length === 1 && destContents[0] === 'krea2_afterlight.safetensors',
      `destination holds only the finished file (found: ${destContents.join(', ')})`
    );
    console.log('✓ destination directory holds only the finished model');

    // -----------------------------------------------------------------
    // 4. Asking again is a no-op.
    // -----------------------------------------------------------------
    const again = await manager.downloadFile(FIXTURE_URL, dest, {
      filename: 'krea2_afterlight.safetensors',
      expectedSize: 114324824,
      required: true,
    });
    assert(again.success && again.skipped, 're-requesting an existing file is skipped');
    assert(fs.statSync(dest).size === landed, 'the existing file was left alone');
    console.log('✓ re-requesting an existing file is a no-op');

    console.log('\nAll live download checks passed.');
  } finally {
    if (originalMinFree === undefined) {
      delete process.env.MIN_FREE_DISK_GB;
    } else {
      process.env.MIN_FREE_DISK_GB = originalMinFree;
    }
    fs.rmSync(root, { recursive: true, force: true });

    // See test/disk-space.ts: reclaim the singleton's stray dir only if it is
    // an empty real directory, never a symlink into a live volume.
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
