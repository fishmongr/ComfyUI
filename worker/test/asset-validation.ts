/**
 * Offline regression test for rejecting transparent 1x1 context placeholders
 * before ComfyUI turns them into an opaque convolution shape error.
 *
 * Run: npx tsx test/asset-validation.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

import { JobAssetManager } from '../src/assets/manager.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-asset-validation-'));
  const tinyPath = path.join(root, 'tiny.png');
  const validPath = path.join(root, 'valid.png');

  try {
    await sharp({
      create: {
        width: 1,
        height: 1,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    }).png().toFile(tinyPath);
    await sharp({
      create: {
        width: 8,
        height: 8,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 1 },
      },
    }).png().toFile(validPath);

    const manager = new JobAssetManager({} as never, path.join(root, 'downloads'));
    const job = (localPath: string) => ({
      jobID: path.basename(localPath, '.png'),
      assets: [{ type: 'image', jobField: 'contextImage1', localPath }],
    }) as any;

    let tinyError = '';
    try {
      await manager.prepare(job(tinyPath));
    } catch (error) {
      tinyError = (error as Error).message;
    }
    assert(
      /contextImage1.*1x1.*at least 8x8/.test(tinyError),
      `tiny context image has a clear validation error: ${tinyError}`
    );

    const assets = await manager.prepare(job(validPath));
    assert(Boolean(assets.contextImage1?.path), 'an 8x8 image remains accepted');
    assert(
      assets.contextImage1?.width === 8 && assets.contextImage1?.height === 8,
      'validated image dimensions are retained for workflow preflight',
    );
    assert(fs.existsSync(assets.contextImage1.path), 'the accepted asset is written to disk');
    console.log('✓ tiny context placeholders are rejected before ComfyUI');
    console.log('✓ valid image assets remain accepted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
