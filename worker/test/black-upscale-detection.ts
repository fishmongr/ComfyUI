/**
 * Offline test for the black-upscale guard.
 *
 * RTX VSR can return an entirely black frame with no error on some cards. The
 * pre-existing defence is a file-size floor (MIN_VALID_IMAGE_SIZE), which only
 * works while a black frame stays tiny — true at thumbnail sizes, false at
 * every size this upscaler actually emits. These assertions pin both halves:
 * that the size gate really is blind here, and that the brightness check the
 * runner now performs catches it without rejecting a legitimately dark image.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  maxChannelMean,
  validateImageSize,
  BLACK_IMAGE_MAX_MEAN,
  IMAGE_SIGNAL_MIN_MEAN,
  MIN_VALID_IMAGE_SIZE,
} from '../src/services/metadata.js';
import { isUpscaleWorkflow, WorkflowId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    failures += 1;
    console.error(`  FAIL  ${msg}`);
    return;
  }
  console.log(`  ok    ${msg}`);
}

function solid(width: number, height: number, rgb: [number, number, number]) {
  return sharp({
    create: { width, height, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } },
  });
}

async function main() {
  console.log('\n[the size gate cannot see a large black frame]');
  // 2048 is the manifest default; 4096 and up is ordinary for this workflow.
  const smallBlack = await solid(512, 512, [0, 0, 0]).png().toBuffer();
  const largeBlack = await solid(4096, 4096, [0, 0, 0]).png().toBuffer();
  assert(
    !validateImageSize(smallBlack),
    `512px black PNG is caught by the size gate (${(smallBlack.length / 1024).toFixed(1)}KB)`,
  );
  assert(
    validateImageSize(largeBlack),
    `4096px black PNG passes the size gate (${(largeBlack.length / 1024).toFixed(1)}KB ` +
    `>= ${(MIN_VALID_IMAGE_SIZE / 1024).toFixed(1)}KB) - this is the gap`,
  );

  console.log('\n[brightness measurement]');
  const blackMean = await maxChannelMean(largeBlack);
  assert(blackMean !== null && blackMean <= BLACK_IMAGE_MAX_MEAN, `black frame reads as black (${blackMean})`);

  const photo = await solid(4096, 4096, [128, 96, 64]).png().toBuffer();
  const photoMean = await maxChannelMean(photo);
  assert(
    photoMean !== null && photoMean >= IMAGE_SIGNAL_MIN_MEAN,
    `ordinary image reads as carrying signal (${photoMean})`,
  );

  // The runner only rejects when the SOURCE carried signal, so a deliberately
  // black source upscaled to a black result must not be treated as corruption.
  const darkSource = await solid(1024, 1024, [0, 0, 0]).png().toBuffer();
  const darkMean = await maxChannelMean(darkSource);
  assert(
    darkMean !== null && darkMean < IMAGE_SIGNAL_MIN_MEAN,
    `black source does not count as signal, so its black output is allowed (${darkMean})`,
  );

  // A genuinely dark but valid frame must land in neither bucket: not rejected
  // as black, and still recognised as signal when used as a source.
  const nightScene = await solid(2048, 2048, [12, 12, 14]).png().toBuffer();
  const nightMean = await maxChannelMean(nightScene);
  assert(
    nightMean !== null && nightMean > BLACK_IMAGE_MAX_MEAN && nightMean >= IMAGE_SIGNAL_MIN_MEAN,
    `dark-but-valid night frame is neither black nor signal-less (${nightMean})`,
  );

  console.log('\n[no collateral: every other workflow is untouched]');
  // The guard is reachable only through isUpscaleWorkflow. If that ever became
  // true for a generative workflow, ordinary renders would start being checked
  // for blackness and a deliberately black render could be rejected. Enumerate
  // every shipped workflow id and prove exactly one qualifies.
  const manifestDir = path.join(__dirname, '../../workflows');
  const manifests = fs
    .readdirSync(manifestDir)
    .map(entry => path.join(manifestDir, entry, 'manifest.json'))
    .filter(candidate => fs.existsSync(candidate));
  const workflowIds = new Set<string>();
  for (const manifest of manifests) {
    for (const template of JSON.parse(fs.readFileSync(manifest, 'utf8')).templates ?? []) {
      if (template.workflowId) workflowIds.add(template.workflowId);
    }
  }
  assert(workflowIds.size > 50, `enumerated the shipped workflow inventory (${workflowIds.size} ids)`);
  const upscalers = [...workflowIds].filter(id => isUpscaleWorkflow(id as WorkflowId));
  assert(
    upscalers.length === 1 && upscalers[0] === 'rtx_vsr_pro',
    `only rtx_vsr_pro is gated as an upscaler (matched: ${upscalers.join(', ') || 'none'})`,
  );

  console.log('\n[cost at full upscale size]');
  // The guard decodes the artifact. Confirm that stays cheap at the largest
  // output the manifest allows, so it cannot stall or balloon a real job.
  const huge = await solid(15360, 15360, [0, 0, 0]).png().toBuffer();
  const rssBefore = process.memoryUsage().rss;
  const started = Date.now();
  const hugeMean = await maxChannelMean(huge);
  const elapsed = Date.now() - started;
  const rssDeltaMB = (process.memoryUsage().rss - rssBefore) / 1024 / 1024;
  assert(hugeMean === 0, `15360px black frame measured correctly (${hugeMean})`);
  assert(elapsed < 30000, `15360px measurement completed in ${(elapsed / 1000).toFixed(1)}s`);
  console.log(`  info  RSS delta during 15360px measurement: ${rssDeltaMB.toFixed(0)}MB`);

  console.log('\n[robustness]');
  assert((await maxChannelMean(Buffer.from('not an image'))) === null, 'undecodable buffer returns null (fails open)');

  const alpha = await sharp({
    create: { width: 256, height: 256, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).png().toBuffer();
  assert((await maxChannelMean(alpha)) === 0, 'fully transparent black measures as black, not as an error');

  console.log(failures === 0 ? '\nPASS: black-upscale detection\n' : `\nFAILED: ${failures} assertion(s)\n`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
