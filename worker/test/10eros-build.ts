/**
 * Offline build test for the LTX-2.3 10Eros v1.4 templates.
 *
 * Validates graph construction for both variants (i2v, keyframes), the
 * half-resolution width/height mapping, the fixed DMD sampling recipe, and
 * that user-LoRA injection composes with the baked DMD LoRA when the graph
 * root is CheckpointLoaderSimple instead of UNETLoader.
 */
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const WF_ID = 'ltx23-22b-10eros-v1.4-fp8mixed_i2v' as const;
const CKPT = '10Eros_v1.4_fp8mixed_learned.safetensors';
const PRUNA_VAE = 'pruna_ltx2.3_vae_comfy_bf16.safetensors';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function baseJob(): SogniJobPayload {
  return {
    jobID: 'test-10eros',
    workflowId: WF_ID,
    clientParams: {
      positivePrompt: 'a directive test prompt',
      negativePrompt: 'bad quality',
      width: 1920,
      height: 1088,
      frames: 97,
      seed: 42,
      fps: 24,
      strength: 0.75,
    },
  } as SogniJobPayload;
}

async function main() {
  const manager = await WorkflowTemplateManager.create('../workflows/ltx23/manifest.json');

  // --- i2v variant: plain build ---
  const i2v = await manager.getTemplate(WF_ID, 'i2v');
  assert(i2v, 'i2v template resolves');
  const { prompt } = buildWorkflowPrompt(baseJob(), i2v!, {});

  assert(prompt['11']?.class_type === 'CheckpointLoaderSimple', 'node 11 is CheckpointLoaderSimple');
  assert((prompt['11'].inputs as any).ckpt_name === CKPT, 'checkpoint file wired');
  assert(prompt['12']?.class_type === 'VAELoader', 'standalone Pruna VAE loader present');
  assert((prompt['12'].inputs as any).vae_name === PRUNA_VAE, 'Pruna VAE file wired');
  assert(prompt['11b']?.class_type === 'LoraLoaderModelOnly', 'baked DMD LoRA node present');
  assert((prompt['11b'].inputs as any).strength_model === 1.0, 'DMD strength 1.0');
  for (const guider of ['42', '82']) {
    const model = (prompt[guider].inputs as any).model;
    assert(Array.isArray(model) && model[0] === '11b', `CFGGuider ${guider} consumes DMD-patched model`);
  }
  // Output dims are user-facing; LTX generates at half res then 2x-upscales.
  assert((prompt['30'].inputs as any).width === 960, `stage-1 width halved (got ${(prompt['30'].inputs as any).width})`);
  // 1088/2 = 544, which is a legal stage-1 height (multiple of 32) and matches
  // Lightricks' own LTX-2.3 default of stage_1_height = 1088 // 2.
  assert((prompt['30'].inputs as any).height === 544, `stage-1 height halved (got ${(prompt['30'].inputs as any).height})`);
  assert(prompt['31']?.class_type === 'ManualSigmas', 'stage-1 fixed DMD sigmas');
  assert((prompt['31'].inputs as any).sigmas.startsWith('1.000, 0.955'), 'stage-1 sigma values');
  assert((prompt['43'].inputs as any).sampler_name === 'euler_ancestral', 'stage-1 sampler');
  assert((prompt['66'].inputs as any).sampler_name === 'euler_ancestral_cfg_pp', 'stage-2 sampler');
  assert((prompt['73'].inputs as any).sigmas === '0.92, 0.725, 0.421875, 0.0', 'stage-2 sigma values');
  assert((prompt['30b'].inputs as any).strength === 0.75, 'stage-1 conditioning strength applied');
  assert((prompt['32'].inputs as any).frame_rate === 24, 'conditioning fps 24');
  // Short clip (<=121 frames) → spatial-only decode swapped in.
  assert(prompt['50']?.class_type === 'LTXVTiledVAEDecode', 'short clip uses spatial-only decode');
  assert((prompt['50'].inputs as any).horizontal_tiles === 3, '1920-wide uses 3x3 tiles');
  console.log(`✓ i2v builds (${Object.keys(prompt).length} nodes), short-clip decode = spatial-only`);

  // Long clip (>121 frames) → keep spatiotemporal decode.
  const longJob = baseJob();
  (longJob.clientParams as any).frames = 241;
  const { prompt: longPrompt } = buildWorkflowPrompt(longJob, i2v!, {});
  assert(longPrompt['50']?.class_type === 'LTXVSpatioTemporalTiledVAEDecode', 'long clip keeps spatiotemporal decode');
  console.log('✓ long-clip decode = spatiotemporal (241f)');

  // Sub-1920 short clip → 2x2 tiles.
  const smallJob = baseJob();
  (smallJob.clientParams as any).width = 1280;
  (smallJob.clientParams as any).height = 704;
  const { prompt: smallPrompt } = buildWorkflowPrompt(smallJob, i2v!, {});
  assert((smallPrompt['50'].inputs as any).horizontal_tiles === 2, 'sub-1920 uses 2x2 tiles');
  console.log('✓ sub-1920 short-clip decode = spatial-only 2x2');

  // --- i2v variant: user LoRA composes with baked DMD on a checkpoint root ---
  const loraJob = baseJob();
  (loraJob.clientParams as any).loras = ['ltx2.3-transition.safetensors'];
  (loraJob.clientParams as any).loraStrengths = [1.0];
  const { prompt: loraPrompt } = buildWorkflowPrompt(loraJob, i2v!, {});
  const injected = Object.entries(loraPrompt).find(
    ([id, node]) =>
      id !== '11b' &&
      (node as any).class_type === 'LoraLoaderModelOnly' &&
      (node as any).inputs.lora_name === 'ltx2.3-transition.safetensors',
  );
  assert(injected, 'user LoRA node injected');
  const [injectedId, injectedNode] = injected!;
  assert((injectedNode as any).inputs.model[0] === '11', 'user LoRA chains off the checkpoint loader');
  assert((loraPrompt['11b'].inputs as any).model[0] === injectedId, 'baked DMD LoRA consumes the user-LoRA chain');
  for (const guider of ['42', '82']) {
    assert((loraPrompt[guider].inputs as any).model[0] === '11b', `CFGGuider ${guider} still ends on DMD node`);
  }
  console.log('✓ user LoRA injection composes with baked DMD (checkpoint root)');

  // --- keyframes variant ---
  const kf = await manager.getTemplate(WF_ID, 'keyframes');
  assert(kf, 'keyframes template resolves');
  const kfJob = baseJob();
  (kfJob.clientParams as any).firstFrameStrength = 1;
  (kfJob.clientParams as any).lastFrameStrength = 0.7;
  const { prompt: kfPrompt } = buildWorkflowPrompt(kfJob, kf!, {
    referenceImage: 'placeholder.png',
    referenceImageEnd: 'placeholder.png',
  });
  assert(kfPrompt['11']?.class_type === 'CheckpointLoaderSimple', 'kf node 11 is CheckpointLoaderSimple');
  assert(kfPrompt['11b']?.class_type === 'LoraLoaderModelOnly', 'kf DMD LoRA present');
  assert(kfPrompt['25']?.class_type === 'LTXVFirstLastFrameControl_TTP', 'kf first/last control present');
  assert((kfPrompt['25'].inputs as any).vae[0] === '12', 'kf first/last control uses Pruna VAE');
  assert(kfPrompt['31']?.class_type === 'ManualSigmas', 'kf stage-1 fixed DMD sigmas');
  assert((kfPrompt['24'].inputs as any).width === 960 && (kfPrompt['24'].inputs as any).height === 544, 'kf stage-1 dims halved');
  console.log(`✓ keyframes builds (${Object.keys(kfPrompt).length} nodes)`);

  console.log('\n=== 10Eros build tests: ALL PASSED ===');
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
