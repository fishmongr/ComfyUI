/**
 * Offline dimension test for the LTX-2.3 templates.
 *
 * LTX-2 renders in two stages: stage 1 at half the requested output size, stage 2
 * upscaling it 2x. Stage-1 pixels must be a multiple of 32 (the LTX-2 VAE is 32x
 * spatial), which makes 64 the user-facing output grid — the same rule Lightricks'
 * own reference pipeline enforces (`assert_resolution`: divisor 64 for two-stage,
 * 32 for one-stage) and the same grid every template's `limits.*.step` advertises.
 *
 * Templates carrying a `ref0.5` IC-LoRA need one more factor of two, because that
 * LoRA declares `reference_downscale_factor=2` and LTXAddVideoICLoRAGuide refuses
 * a stage-1 latent with odd spatial dims.
 *
 * This test derives the required grid from each graph's own IC-LoRA rather than
 * from the manifest, so a new template that declares the wrong step fails here
 * instead of failing at render time.
 */
import { readFile } from 'node:fs/promises';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';
import type { WorkflowManifest } from '../src/workflows/templateManager.js';

const MANIFEST = '../workflows/ltx23/manifest.json';

let failures = 0;

function check(cond: unknown, msg: string) {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    console.error(`  ✗ ${msg}`);
    failures++;
  }
}

function job(workflowId: string, width: number, height: number): SogniJobPayload {
  return {
    jobID: `test-ltx-dims-${width}x${height}`,
    workflowId,
    clientParams: {
      positivePrompt: 'dimension test',
      width,
      height,
      frames: 97,
      seed: 1,
      fps: 24,
    },
  } as SogniJobPayload;
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/**
 * Satisfy whatever assets a template declares with the manifest's placeholders,
 * so the build gets far enough to configure dimensions.
 */
function placeholderAssets(
  descriptor: WorkflowManifest['templates'][number],
  defaults: Record<string, string> = {},
): Record<string, { path: string }> {
  const assets: Record<string, { path: string }> = {};
  for (const key of Object.keys(descriptor.assets ?? {})) {
    const lower = key.toLowerCase();
    const kind = lower.includes('video') ? 'video' : lower.includes('audio') ? 'audio' : 'image';
    assets[key] = { path: defaults[kind] ?? defaults.image ?? 'placeholder.png' };
  }
  return assets;
}

/** Stage-1 pixel dims the graph was configured with, read back from the latent node. */
function stage1Size(graph: Graph): { width: number; height: number } | null {
  for (const node of Object.values(graph)) {
    if (node.class_type !== 'EmptyLTXVLatentVideo') continue;
    const { width, height } = node.inputs;
    if (typeof width === 'number' && typeof height === 'number') return { width, height };
  }
  return null;
}

/**
 * Largest `latent_downscale_factor` any IC-LoRA guide in the graph will see at
 * runtime. A linked factor comes from the LoRA's safetensors metadata, where the
 * `ref0.5` family declares 2.
 */
function icLoraDownscaleFactor(graph: Graph): number {
  const loraNames = new Map<string, string>();
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type === 'LTXICLoRALoaderModelOnly') {
      loraNames.set(id, String(node.inputs.lora_name ?? ''));
    }
  }
  let factor = 1;
  for (const node of Object.values(graph)) {
    if (!node.class_type.includes('ICLoRAGuide')) continue;
    const declared = node.inputs.latent_downscale_factor;
    if (Array.isArray(declared)) {
      const name = loraNames.get(String(declared[0])) ?? '';
      factor = Math.max(factor, name.includes('ref0.5') ? 2 : 1);
    } else if (typeof declared === 'number') {
      factor = Math.max(factor, declared);
    }
  }
  return factor;
}

function cropNode(graph: Graph) {
  return Object.entries(graph).find(([, node]) => node.class_type === 'ImageCrop');
}

async function main() {
  const manager = await WorkflowTemplateManager.create(MANIFEST);
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf-8')) as WorkflowManifest;
  const sized = manifest.templates.filter((t) => t.parameters?.width && t.parameters?.height);

  // --- Sweep: every sized template at 1920x1088, the shipped default size ---
  console.log(`\nSweep — ${sized.length} sized LTX-2.3 templates at 1920x1088:`);
  for (const descriptor of sized) {
    const template = await manager.getTemplate(descriptor.workflowId, descriptor.variant);
    const { prompt, outputWidth, outputHeight } = buildWorkflowPrompt(
      job(descriptor.workflowId, 1920, 1088),
      template,
      placeholderAssets(descriptor, manifest.defaultAssets),
    );
    const graph = prompt as Graph;
    const stage1 = stage1Size(graph);
    if (!stage1) {
      // in/outpaint derive the latent from the source video via GetImageSize
      console.log(`  – ${descriptor.id}: latent size is source-driven, skipping`);
      continue;
    }

    const required = 32 * icLoraDownscaleFactor(graph);
    const ok =
      stage1.width % required === 0 &&
      stage1.height % required === 0 &&
      outputWidth === 1920 &&
      outputHeight === 1088;
    check(
      ok,
      `${descriptor.id}: stage-1 ${stage1.width}x${stage1.height} on the /${required} grid, ` +
        `delivers ${outputWidth}x${outputHeight}`,
    );
  }

  // --- The reported bug: 1088 must survive, not floor to 1024 ---
  console.log('\nRegression — portrait 1080p (the Clip Mixer case):');
  {
    const template = await manager.getTemplate('ltx23-22b-fp8_i2v_distilled', 'i2v');
    const { prompt, outputWidth, outputHeight } = buildWorkflowPrompt(
      job('ltx23-22b-fp8_i2v_distilled', 1088, 1920),
      template,
      {},
    );
    const graph = prompt as Graph;
    const stage1 = stage1Size(graph)!;
    check(stage1.width === 544 && stage1.height === 960, `stage-1 is 544x960 (got ${stage1.width}x${stage1.height})`);
    check(outputWidth === 1088 && outputHeight === 1920, `delivers 1088x1920 (got ${outputWidth}x${outputHeight})`);
    check(!cropNode(graph), 'no crop needed for a grid-aligned request');
  }

  // --- Off-grid request: generate one grid cell larger, crop back ---
  console.log('\nOff-grid — a true 1080x1920:');
  {
    const template = await manager.getTemplate('ltx23-22b-fp8_i2v_distilled', 'i2v');
    const { prompt, outputWidth, outputHeight } = buildWorkflowPrompt(
      job('ltx23-22b-fp8_i2v_distilled', 1080, 1920),
      template,
      {},
    );
    const graph = prompt as Graph;
    const stage1 = stage1Size(graph)!;
    check(stage1.width === 544 && stage1.height === 960, `stage-1 is 544x960 (got ${stage1.width}x${stage1.height})`);
    check(outputWidth === 1080 && outputHeight === 1920, `delivers exactly 1080x1920 (got ${outputWidth}x${outputHeight})`);

    const crop = cropNode(graph);
    check(!!crop, 'crop node injected');
    if (crop) {
      const [cropId, node] = crop;
      check(
        node.inputs.width === 1080 && node.inputs.height === 1920,
        `crop targets 1080x1920 (got ${node.inputs.width}x${node.inputs.height})`,
      );
      check(node.inputs.x === 4 && node.inputs.y === 0, `crop is centered at x=4,y=0 (got x=${node.inputs.x},y=${node.inputs.y})`);

      const video = Object.values(graph).find((n) => n.class_type === 'CreateVideo');
      const images = video?.inputs.images;
      check(
        Array.isArray(images) && images[0] === cropId,
        'CreateVideo consumes the cropped frames',
      );
      check(
        Array.isArray(node.inputs.image) && (node.inputs.image as string[])[0] === '50',
        'crop consumes what CreateVideo used to consume (the VAE decode)',
      );
    }
  }

  // --- V2V union-control needs the coarser 128 grid ---
  console.log('\nV2V union-control (ref0.5 IC-LoRA, /128 grid):');
  for (const [label, w, h, expectStage1, expectOut] of [
    ['grid-aligned 1152x1920', 1152, 1920, 576, 1152],
    ['off-grid 1088x1920', 1088, 1920, 576, 1088],
  ] as const) {
    const descriptor = manifest.templates.find((t) => t.id === 'ltx23-v2v-pose')!;
    const template = await manager.getTemplate(descriptor.workflowId, descriptor.variant);
    const { prompt, outputWidth } = buildWorkflowPrompt(
      job(descriptor.workflowId, w, h),
      template,
      placeholderAssets(descriptor, manifest.defaultAssets),
    );
    const graph = prompt as Graph;
    const stage1 = stage1Size(graph)!;
    check(
      stage1.width === expectStage1,
      `${label}: stage-1 width ${expectStage1} (got ${stage1.width})`,
    );
    check(
      (stage1.width / 32) % 2 === 0,
      `${label}: stage-1 latent width ${stage1.width / 32} is even, so the IC-LoRA guide accepts it`,
    );
    check(outputWidth === expectOut, `${label}: delivers width ${expectOut} (got ${outputWidth})`);
  }

  console.log(failures === 0 ? '\nAll dimension checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
