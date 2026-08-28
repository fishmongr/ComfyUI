import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt, injectMiniMaxH3References, validateLoras } from '../src/workflows/builder.js';
import type { AssetMap } from '../src/workflows/builder.js';
import {
  planMiniMaxH3ReferenceVideo,
  MINIMAX_H3_REF_VIDEO_FPS,
  MINIMAX_H3_REF_VIDEO_MIN_SECONDS,
  MINIMAX_H3_REF_VIDEO_MAX_SECONDS,
  MINIMAX_H3_REF_VIDEO_TOTAL_MAX_SECONDS,
  MINIMAX_H3_REF_AUDIO_MIN_SECONDS,
  MINIMAX_H3_REF_AUDIO_MAX_SECONDS,
  MINIMAX_H3_REF_AUDIO_TOTAL_MAX_SECONDS,
  validateMiniMaxH3ReferenceDurations,
} from '../src/utils/video.js';
import type { SogniJobPayload, WorkflowId } from '../src/types.js';

const MANIFEST = '../workflows/minimax-h3/manifest.json';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function job(workflowId: WorkflowId, frames = 124): SogniJobPayload {
  return {
    jobID: `test-${workflowId}`,
    workflowId,
    clientParams: {
      positivePrompt: 'A cinematic forest glide with native birdsong and soft wind.',
      width: 1344,
      height: 768,
      frames,
      fps: 24,
      seed: 42,
      steps: 20,
      scheduler: 'simple',
      generateAudio: true,
    },
  };
}

async function build(
  manager: WorkflowTemplateManager,
  workflowId: WorkflowId,
  assets: AssetMap = {},
) {
  const template = await manager.getTemplate(workflowId);
  return buildWorkflowPrompt(job(workflowId, 125), template, assets).prompt;
}

/** The minimum asset set each H3 task needs to build, keyed off the workflow id. */
function defaultAssets(workflowId: string): AssetMap {
  if (workflowId.includes('_r2v')) return { referenceImage1: { path: 'identity.png' } };
  if (workflowId.includes('_flf2v')) {
    return { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } };
  }
  if (workflowId.includes('_i2v')) return { referenceImage: { path: 'first.png' } };
  return {};
}

/** Dotted Autogrow keys of one reference kind currently wired on the ref2va node. */
function refKeys(graph: Record<string, any>, prefix: string): string[] {
  return Object.keys(graph['20'].inputs)
    .filter((key) => key.startsWith(prefix))
    .sort();
}

const refImageKeys = (graph: Record<string, any>) => refKeys(graph, 'ref_images.ref_image_');
const refVideoKeys = (graph: Record<string, any>) => refKeys(graph, 'ref_videos.ref_video_');
const refVideoAudioKeys = (graph: Record<string, any>) => refKeys(graph, 'ref_video_audios.ref_video_audio_');
const refAudioKeys = (graph: Record<string, any>) => refKeys(graph, 'ref_audios.ref_audio_');

async function main() {
  const manager = await WorkflowTemplateManager.create(MANIFEST);
  const ids = manager.listWorkflowIds();
  assert(ids.length === 12, 'Standard, Balanced, and Turbo H3 workflows are registered for all four modes');
  assert(ids.includes('minimax-h3-ref2va-fp8_r2v'), 'the ref2va reference-to-video workflow is registered');
  assert(
    ids.includes('minimax-h3-ref2va-fp8_r2v_balanced'),
    'the PDD Balanced reference-to-video workflow is registered',
  );
  assert(
    ids.includes('minimax-h3-ref2va-fp8_r2v_turbo'),
    'the dedicated ref2va Turbo reference-to-video workflow is registered',
  );
  const staticLoras = await manager.listStaticLoraReferences(ids);
  assert(
    staticLoras.some((reference) =>
      reference.workflowId === 'minimax-h3-fl2va-fp8_i2v_turbo' &&
      reference.nodeId === '15' &&
      reference.filename === 'minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors'
    ),
    'startup catalog validation sees the baked Turbo v1.1 LoRA reference',
  );
  for (const task of ['t2v', 'i2v', 'flf2v'] as const) {
    assert(
      ids.includes(`minimax-h3-fl2va-fp8_${task}_balanced` as WorkflowId),
      `the ${task} Balanced variant is registered`,
    );
    assert(
      ids.includes(`minimax-h3-fl2va-fp8_${task}_turbo` as WorkflowId),
      `the ${task} turbo variant is registered`,
    );
  }

  const t2v = await build(manager, 'minimax-h3-fl2va-fp8_t2v');
  assert((t2v['20'].inputs as any).length === 141, 'frames snap upward to the 17k+5 grid');
  assert((t2v['20'].inputs as any).width === 1344, 'native landscape width retained');
  assert((t2v['50'].inputs as any).fps === 24, 'native 24fps is retained without interpolation');
  assert((t2v['30'].inputs as any).steps === 20, 'official 20-step schedule is retained');
  assert((t2v['31'].inputs as any).sampler_name === 'res_multistep', 'official sampler is retained');
  assert(!Object.values(t2v).some((node: any) => node.class_type === 'FILM VFI'), 'no frame interpolation is injected');
  assert((t2v['50'].inputs as any).audio[0] === '41', 'stereo audio is muxed into the video');

  // The LightX2V LoRA and its 4-NFE sampler settings are Turbo-only. Keep an
  // explicit negative guard over every standard H3 graph so a shared manifest
  // or builder change cannot accidentally alter another mode.
  const standardAssets: Record<string, AssetMap> = {
    t2v: {},
    i2v: { referenceImage: { path: 'first.png' } },
    flf2v: { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
    r2v: { referenceImage1: { path: 'identity.png' } },
  };
  for (const [workflowId, task] of [
    ['minimax-h3-fl2va-fp8_t2v', 't2v'],
    ['minimax-h3-fl2va-fp8_i2v', 'i2v'],
    ['minimax-h3-fl2va-fp8_flf2v', 'flf2v'],
    ['minimax-h3-ref2va-fp8_r2v', 'r2v'],
  ] as const) {
    const template = await manager.getTemplate(workflowId);
    const standard = buildWorkflowPrompt(
      job(workflowId, 125),
      template,
      standardAssets[task],
    ).prompt;
    assert(
      !Object.values(standard).some((node: any) => node.class_type === 'LoraLoaderModelOnly'),
      `${workflowId} contains no Turbo LoRA loader`,
    );
    assert(
      !JSON.stringify(standard).includes(
        'minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors',
      ),
      `${workflowId} contains no LightX2V Turbo asset`,
    );
    assert(
      !JSON.stringify(standard).includes(
        'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors',
      ),
      `${workflowId} contains no LightX2V Ref2VA Turbo asset`,
    );
    assert((standard['30'].inputs as any).steps === 20, `${workflowId} keeps 20 standard steps`);
    assert(
      (standard['31'].inputs as any).sampler_name === 'res_multistep',
      `${workflowId} keeps the standard res_multistep sampler`,
    );
    const descriptorDefaults = template.descriptor.metadata?.defaults as Record<string, unknown>;
    assert(
      descriptorDefaults.sampler === 'res_multistep',
      `${workflowId} keeps res_multistep as its published sampler default`,
    );
    assert(
      JSON.stringify(template.descriptor.allowedValues?.sampler) ===
        JSON.stringify(['res_multistep']),
      `${workflowId} keeps res_multistep as its only supported sampler`,
    );
  }

  // Balanced: Alibaba PAI PDD reshapes the standard output projection into a
  // 32-head bank. The converted/pruned LoRA must be applied at full strength,
  // with its validated 8-step Euler/simple recipe and no Turbo sigma override.
  const balancedCases: [WorkflowId, AssetMap, string][] = [
    [
      'minimax-h3-fl2va-fp8_t2v_balanced',
      {},
      'MiniMax-H3-FL2VA-Acc-8Step_pruned_comfy.safetensors',
    ],
    [
      'minimax-h3-fl2va-fp8_i2v_balanced',
      { referenceImage: { path: 'first.png' } },
      'MiniMax-H3-FL2VA-Acc-8Step_pruned_comfy.safetensors',
    ],
    [
      'minimax-h3-fl2va-fp8_flf2v_balanced',
      { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
      'MiniMax-H3-FL2VA-Acc-8Step_pruned_comfy.safetensors',
    ],
    [
      'minimax-h3-ref2va-fp8_r2v_balanced',
      { referenceImage1: { path: 'identity.png' } },
      'MiniMax-H3-Ref2VA-Acc-8Step_pruned_comfy.safetensors',
    ],
  ];
  for (const [workflowId, assets, loraName] of balancedCases) {
    const template = await manager.getTemplate(workflowId);
    const balanced = buildWorkflowPrompt(job(workflowId, 125), template, assets).prompt;
    assert(
      balanced['15'].class_type === 'LoraLoaderModelOnly' &&
        (balanced['15'].inputs as any).lora_name === loraName &&
        (balanced['15'].inputs as any).strength_model === 1,
      `${workflowId} applies the matching PDD LoRA at full strength`,
    );
    assert(
      (balanced['30'].inputs as any).model[0] === '15' &&
        (balanced['33'].inputs as any).model[0] === '15' &&
        !balanced['16'],
      `${workflowId} schedules and guides through PDD without a Turbo sigma override`,
    );
    assert(
      (balanced['30'].inputs as any).steps === 8 &&
        (balanced['31'].inputs as any).sampler_name === 'euler' &&
        (balanced['30'].inputs as any).scheduler === 'simple',
      `${workflowId} pins the benchmarked 8-step Euler/simple recipe`,
    );
    const descriptorDefaults = template.descriptor.metadata?.defaults as Record<string, unknown>;
    assert(
      descriptorDefaults.steps === 8 &&
        descriptorDefaults.sampler === 'euler' &&
        JSON.stringify(template.descriptor.allowedValues?.sampler) === JSON.stringify(['euler']),
      `${workflowId} publishes only its validated Balanced sampler settings`,
    );
  }

  // ---------------------------------------------------------------------------
  // Turbo: the same FL2VA checkpoint plus LightX2V's official v1.1 4-step 768p
  // distillation LoRA, run at its native 1344x768 training resolution. The LoRA
  // contains only FL2VA transformer targets, so the stock model-only loader is
  // the one path.
  // ---------------------------------------------------------------------------
  const turboAssets: Record<string, AssetMap> = {
    t2v: {},
    i2v: { referenceImage: { path: 'first.png' } },
    flf2v: { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
  };
  const turboSamplers = ['euler', 'er_sde', 'sa_solver'] as const;
  for (const task of ['t2v', 'i2v', 'flf2v'] as const) {
    const workflowId = `minimax-h3-fl2va-fp8_${task}_turbo` as WorkflowId;
    const template = await manager.getTemplate(workflowId);
    const turbo = buildWorkflowPrompt(
      job(workflowId, 125),
      template,
      turboAssets[task],
    ).prompt;
    assert(
      (turbo['15'] as any).class_type === 'LoraLoaderModelOnly',
      `${workflowId} loads the LightX2V LoRA through ComfyUI's model-only loader`,
    );
    assert(
      (turbo['15'].inputs as any).lora_name ===
        'minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors',
      `${workflowId} uses the pinned official LightX2V v1.1 4-step 768p LoRA`,
    );
    assert(
      (turbo['15'].inputs as any).strength_model === 1,
      `${workflowId} uses LightX2V v1.0's published strength 1.0`,
    );
    assert(
      (turbo['16'] as any).class_type === 'MiniMaxH3SigmaShift' &&
        (turbo['16'].inputs as any).model[0] === '15' &&
        (turbo['16'].inputs as any).shift_video === 6 &&
        (turbo['16'].inputs as any).shift_audio === 3,
      `${workflowId} pins the 768p LoRA's 6/3 video/audio sigma shifts`,
    );
    assert(
      (turbo['30'].inputs as any).model[0] === '16' && (turbo['33'].inputs as any).model[0] === '16',
      `${workflowId} samples and schedules through the LoRA and sigma-shift patched model`,
    );
    assert(
      (turbo['31'] as any).class_type === 'KSamplerSelect' &&
        (turbo['31'].inputs as any).sampler_name === 'er_sde',
      `${workflowId} defaults to ER-SDE with core AV scheduling`,
    );
    const descriptorDefaults = template.descriptor.metadata?.defaults as Record<
      string,
      unknown
    >;
    assert(descriptorDefaults.sampler === 'er_sde', `${workflowId} publishes ER-SDE as its sampler default`);
    assert(
      JSON.stringify(template.descriptor.allowedValues?.sampler) === JSON.stringify(turboSamplers),
      `${workflowId} publishes exactly the supported Turbo samplers`,
    );
    for (const sampler of turboSamplers) {
      const overrideJob = job(workflowId, 125);
      overrideJob.clientParams.sampler = sampler;
      const overridden = buildWorkflowPrompt(overrideJob, template, turboAssets[task]).prompt;
      assert(
        (overridden['31'].inputs as any).sampler_name === sampler,
        `${workflowId} accepts the explicit ${sampler} sampler override`,
      );
    }
    const unsupportedJob = job(workflowId, 125);
    unsupportedJob.clientParams.sampler = 'res_multistep';
    let unsupportedRejected = false;
    try {
      buildWorkflowPrompt(unsupportedJob, template, turboAssets[task]);
    } catch (error) {
      unsupportedRejected =
        error instanceof Error &&
        error.message.includes('Invalid value for sampler: res_multistep') &&
        turboSamplers.every((sampler) => error.message.includes(sampler));
    }
    assert(unsupportedRejected, `${workflowId} rejects an unsupported sampler override`);
    // job() asks for 20 steps: the manifest pins the 768p LoRA to 4 NFE,
    // which is also what the tier is priced and the ETA is measured at.
    assert((turbo['30'].inputs as any).steps === 4, `${workflowId} pins the 4 NFE turbo schedule`);
    // The 768p LoRA is distilled at 1344x768; the tier must publish that as its
    // native size so Turbo output is no longer generated above the LoRA's
    // training resolution.
    assert(
      descriptorDefaults.width === 1344 && descriptorDefaults.height === 768,
      `${workflowId} publishes the LoRA's native 1344x768 defaults`,
    );
    assert(
      (template.descriptor.metadata?.maxPixels as number) === 1344 * 768,
      `${workflowId} keeps the 1344x768 pixel budget`,
    );
    assert((turbo['50'].inputs as any).fps === 24, `${workflowId} keeps native 24fps`);
    assert((turbo['50'].inputs as any).audio[0] === '41', `${workflowId} muxes the generated stereo audio`);
  }

  // Ref2VA Turbo has its own LoRA and recipe. It must never reuse the FL2VA
  // Turbo asset or ER-SDE default merely because both workflow IDs end in _turbo.
  const r2vTurboId: WorkflowId = 'minimax-h3-ref2va-fp8_r2v_turbo';
  const r2vTurboTemplate = await manager.getTemplate(r2vTurboId);
  const r2vTurboJob = job(r2vTurboId, 124);
  r2vTurboJob.clientParams.width = 960;
  r2vTurboJob.clientParams.height = 544;
  const r2vTurbo = buildWorkflowPrompt(
    r2vTurboJob,
    r2vTurboTemplate,
    { referenceImage1: { path: 'identity.png' } },
  ).prompt;
  assert((r2vTurbo['15'] as any).class_type === 'LoraLoaderModelOnly', 'r2v Turbo uses the model-only LoRA loader');
  assert(
    (r2vTurbo['15'].inputs as any).lora_name ===
      'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors',
    'r2v Turbo pins the official LightX2V Ref2VA v0.1 Comfy LoRA',
  );
  assert((r2vTurbo['15'].inputs as any).strength_model === 1, 'r2v Turbo pins LoRA strength 1.0');
  assert(
    (r2vTurbo['16'] as any).class_type === 'MiniMaxH3SigmaShift' &&
      (r2vTurbo['16'].inputs as any).model[0] === '15' &&
      (r2vTurbo['16'].inputs as any).shift_video === 12 &&
      (r2vTurbo['16'].inputs as any).shift_audio === 3,
    'r2v Turbo pins the upstream video/audio sigma shifts 12/3',
  );
  assert(
    (r2vTurbo['30'].inputs as any).model[0] === '16' &&
      (r2vTurbo['33'].inputs as any).model[0] === '16',
    'r2v Turbo schedules and guides through the LoRA and sigma-shift patched model',
  );
  assert((r2vTurbo['30'].inputs as any).steps === 4, 'r2v Turbo pins the upstream four-step schedule');
  assert((r2vTurbo['31'].inputs as any).sampler_name === 'euler', 'r2v Turbo pins the upstream Euler sampler');
  assert((r2vTurbo['30'].inputs as any).scheduler === 'simple', 'r2v Turbo pins the upstream simple scheduler');
  assert((r2vTurbo['20'].inputs as any).ref_image_size === 'match', 'r2v Turbo uses training-aligned match reference sizing');
  assert(
    (r2vTurbo['20'].inputs as any).ref_video_size === 'match',
    'r2v Turbo downsizes reference videos to the generated pixel area',
  );
  assert(
    (r2vTurbo['20'].inputs as any).ref_video_vae === undefined && !r2vTurbo['17'],
    'r2v Turbo keeps the official H3 VAE as the default reference-video encoder',
  );
  assert(
    JSON.stringify((r2vTurbo['20'].inputs as any).vae) === JSON.stringify(['12', 0]) &&
      JSON.stringify((r2vTurbo['40'].inputs as any).vae) === JSON.stringify(['12', 0]),
    'r2v Turbo keeps reference images and final output decode on the official H3 VAE',
  );
  assert(
    (r2vTurbo['20'].inputs as any).width === 960 &&
      (r2vTurbo['20'].inputs as any).height === 544,
    'r2v Turbo preserves the upstream 960x544 canary geometry',
  );
  assert((r2vTurbo['5'].inputs as any).image === 'identity.png', 'r2v Turbo injects the reference image');
  assert(
    !JSON.stringify(r2vTurbo).includes(
      'minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors',
    ),
    'r2v Turbo never loads the incompatible FL2VA Turbo LoRA',
  );
  const r2vTurboDefaults = r2vTurboTemplate.descriptor.metadata?.defaults as Record<string, unknown>;
  assert(
    r2vTurboDefaults.width === 960 &&
      r2vTurboDefaults.height === 544 &&
      r2vTurboDefaults.steps === 4 &&
      r2vTurboDefaults.sampler === 'euler',
    'r2v Turbo publishes the exact upstream canary defaults',
  );
  assert(
    JSON.stringify(r2vTurboTemplate.descriptor.allowedValues?.sampler) === JSON.stringify(['euler']),
    'r2v Turbo exposes only its upstream-validated Euler sampler',
  );
  const unsupportedR2vTurboJob = job(r2vTurboId);
  unsupportedR2vTurboJob.clientParams.sampler = 'er_sde';
  let unsupportedR2vTurboRejected = false;
  try {
    buildWorkflowPrompt(
      unsupportedR2vTurboJob,
      r2vTurboTemplate,
      { referenceImage1: { path: 'identity.png' } },
    );
  } catch (error) {
    unsupportedR2vTurboRejected =
      error instanceof Error &&
      error.message.includes('Invalid value for sampler: er_sde') &&
      error.message.includes('euler');
  }
  assert(unsupportedR2vTurboRejected, 'r2v Turbo rejects the FL2VA Turbo ER-SDE sampler');

  // API and older clients may submit the uncropped source. The node applies an
  // aspect-preserving center cover-crop, and the builder must not reject before
  // ComfyUI can perform it. Turbo variants use the same path.
  buildWorkflowPrompt(
    job('minimax-h3-fl2va-fp8_i2v_turbo'),
    await manager.getTemplate('minimax-h3-fl2va-fp8_i2v_turbo'),
    { referenceImage: { path: 'square.png', width: 1024, height: 1024 } },
  );

  const oversizedJob = job('minimax-h3-fl2va-fp8_t2v');
  oversizedJob.clientParams.height = 1344;
  const t2vTemplate = await manager.getTemplate('minimax-h3-fl2va-fp8_t2v');
  let oversizedRejected = false;
  try {
    buildWorkflowPrompt(oversizedJob, t2vTemplate, {});
  } catch (error) {
    oversizedRejected = error instanceof Error && error.message.includes('exceeds the 1032192-pixel workflow limit');
  }
  assert(oversizedRejected, 'oversized H3 canvases fail hard inside the worker');

  // ---------------------------------------------------------------------------
  // fps pin: H3 muxes 24fps video with real-time 32kHz stereo audio, so any other
  // container fps plays the picture fast/slow against its own soundtrack.
  // sogni-socket coerces fps to 24 before dispatch; the builder pin is the
  // non-socket safety net, and it forces (never throws) so coerced jobs still build.
  // ---------------------------------------------------------------------------
  const fpsPinCases: [WorkflowId, AssetMap][] = [
    ['minimax-h3-fl2va-fp8_t2v', {}],
    ['minimax-h3-fl2va-fp8_i2v', { referenceImage: { path: 'first.png' } }],
    [
      'minimax-h3-fl2va-fp8_flf2v',
      { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
    ],
    ['minimax-h3-ref2va-fp8_r2v', { referenceImage1: { path: 'ref1.png' } }],
    ['minimax-h3-fl2va-fp8_t2v_balanced', {}],
    ['minimax-h3-fl2va-fp8_i2v_balanced', { referenceImage: { path: 'first.png' } }],
    [
      'minimax-h3-fl2va-fp8_flf2v_balanced',
      { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
    ],
    ['minimax-h3-ref2va-fp8_r2v_balanced', { referenceImage1: { path: 'ref1.png' } }],
    ['minimax-h3-ref2va-fp8_r2v_turbo', { referenceImage1: { path: 'ref1.png' } }],
  ];
  for (const [workflowId, fpsAssets] of fpsPinCases) {
    const fastJob = job(workflowId);
    fastJob.clientParams.fps = 48;
    const fastBuild = buildWorkflowPrompt(fastJob, await manager.getTemplate(workflowId), fpsAssets);
    assert(
      (fastBuild.prompt['50'].inputs as any).fps === 24,
      `${workflowId} pins a client fps=48 back to the native 24 in CreateVideo`,
    );
    assert(fastBuild.outputFps === 24, `${workflowId} reports outputFps 24 for a client fps=48`);
    assert(
      !Object.values(fastBuild.prompt).some((node: any) => node.class_type === 'FILM VFI'),
      `${workflowId} never interpolates toward a client fps=48`,
    );
  }

  const i2v = await build(
    manager,
    'minimax-h3-fl2va-fp8_i2v',
    { referenceImage: { path: 'first.png', width: 1920, height: 1080 } },
  );
  assert((i2v['5'].inputs as any).image === 'first.png', 'first frame is injected');
  assert((i2v['20'].inputs as any).first_frame[0] === '5', 'first frame conditions H3');

  const squareJob = job('minimax-h3-fl2va-fp8_i2v');
  squareJob.clientParams.width = 576;
  squareJob.clientParams.height = 576;
  const squareFromPortrait = buildWorkflowPrompt(
    squareJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_i2v'),
    { referenceImage: { path: 'portrait.png', width: 731, height: 1280 } },
  ).prompt;
  assert(
    (squareFromPortrait['20'].inputs as any).width === 576 &&
      (squareFromPortrait['20'].inputs as any).height === 576,
    'an uncropped 731x1280 first frame reaches the requested 576x576 H3 canvas',
  );

  const portraitJob = job('minimax-h3-fl2va-fp8_i2v');
  portraitJob.clientParams.width = 768;
  portraitJob.clientParams.height = 1344;
  buildWorkflowPrompt(
    portraitJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_i2v'),
    { referenceImage: { path: 'portrait.png', width: 1080, height: 1920 } },
  );

  const flf2v = await build(
    manager,
    'minimax-h3-fl2va-fp8_flf2v',
    {
      referenceImage: { path: 'first.png' },
      referenceImageEnd: { path: 'last.png' },
    },
  );
  assert((flf2v['5'].inputs as any).image === 'first.png', 'first frame is injected for FLF2V');
  assert((flf2v['6'].inputs as any).image === 'last.png', 'last frame is injected for FLF2V');
  assert((flf2v['20'].inputs as any).last_frame[0] === '6', 'last frame conditions H3');

  // ---------------------------------------------------------------------------
  // ref2va: 1-9 reference images land on the node's Autogrow input, which the API
  // graph carries as the dotted, zero-indexed keys ref_images.ref_image_0..8.
  // Unfilled slots must not survive - a key pointing at a missing LoadImage node
  // (or a LoadImage node nothing consumes) is rejected or executed for nothing.
  // ---------------------------------------------------------------------------
  const r2vSingle = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    { referenceImage1: { path: 'ref1.png' } },
  );
  assert(
    r2vSingle['20'].class_type === 'MiniMaxH3ReferenceToVideo',
    'r2v conditions through MiniMaxH3ReferenceToVideo',
  );
  assert(
    (r2vSingle['20'].inputs as any).audio_vae[0] === '13',
    'r2v passes the audio VAE that ref2va requires (fl2va does not take one)',
  );
  assert(
    (r2vSingle['20'].inputs as any).ref_image_size === 'match',
    'reference sizing stays on the fast "match" mode',
  );
  assert(
    (r2vSingle['20'].inputs as any).ref_video_size === 'match',
    'reference videos are scaled down to the generated pixel area',
  );
  assert(
    (r2vSingle['20'].inputs as any).ref_video_vae === undefined && !r2vSingle['17'],
    'reference videos keep the official H3 VAE by default',
  );
  assert(
    JSON.stringify((r2vSingle['20'].inputs as any).vae) === JSON.stringify(['12', 0]) &&
      JSON.stringify((r2vSingle['40'].inputs as any).vae) === JSON.stringify(['12', 0]),
    'reference images and final output decode keep the official H3 VAE',
  );
  assert(
    JSON.stringify(refImageKeys(r2vSingle)) === JSON.stringify(['ref_images.ref_image_0']),
    'one reference image emits exactly one dotted slot key',
  );
  assert((r2vSingle['20'].inputs as any)['ref_images.ref_image_0'][0] === '5', 'slot 0 uses the shipped loader node');
  assert((r2vSingle['5'].inputs as any).image === 'ref1.png', 'the reference image path is injected');
  assert(!r2vSingle['6'], 'the second shipped LoadImage node is removed when unused');
  assert((r2vSingle['20'].inputs as any).length === 141, 'r2v frames snap upward to the 17k+5 grid');
  assert((r2vSingle['50'].inputs as any).audio[0] === '41', 'r2v muxes the generated stereo audio');

  assert(refVideoKeys(r2vSingle).length === 0, 'an image-only job wires no reference video slot');
  assert(refVideoAudioKeys(r2vSingle).length === 0, 'an image-only job wires no paired-soundtrack slot');
  assert(refAudioKeys(r2vSingle).length === 0, 'an image-only job wires no standalone audio slot');

  // ---------------------------------------------------------------------------
  // sogni-socket emits one canonical numbered contract:
  // referenceImage1..9 / referenceVideo1..3 / referenceAudio1..3.
  // ---------------------------------------------------------------------------
  const r2vNumbered = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'slot1.png' },
      referenceImage2: { path: 'slot2.png' },
      referenceImage3: { path: 'slot3.png' },
    },
  );
  assert(refImageKeys(r2vNumbered).length === 3, 'the numbered socket slots fill three reference slots');
  assert(
    (r2vNumbered['5'].inputs as any).image === 'slot1.png' &&
      (r2vNumbered['6'].inputs as any).image === 'slot2.png' &&
      (r2vNumbered['70'].inputs as any).image === 'slot3.png',
    'referenceImage1..3 map to <Picture 1..3> in order',
  );

  // The same downloaded path repeated across numbered slots occupies one model
  // slot: presenting one object twice would waste a slot and shift later ordinals.
  const r2vDuplicate = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'same.png' },
      referenceImage2: { path: 'same.png' },
    },
  );
  assert(refImageKeys(r2vDuplicate).length === 1, 'one file arriving under several keys still fills one slot');

  // ---------------------------------------------------------------------------
  // Reference VIDEO: injected as LoadVideo -> GetVideoComponents. The frames
  // output feeds ref_videos.ref_video_N and the SAME node's audio output feeds
  // ref_video_audios.ref_video_audio_N ("soundtrack of the same-numbered
  // reference video"). The soundtrack link is wired ONLY for a clip the worker
  // probed and found to carry audio; a silent clip omits the key rather than
  // leaving the node to receive a runtime null.
  // ---------------------------------------------------------------------------
  const r2vVideo = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceVideo1: { path: 'motion1.mp4', hasAudio: true },
      referenceVideo2: { path: 'motion2.mp4', hasAudio: true },
    },
  );
  assert(
    JSON.stringify(refVideoKeys(r2vVideo)) ===
      JSON.stringify(['ref_videos.ref_video_0', 'ref_videos.ref_video_1']),
    'two reference videos emit two dotted video slot keys',
  );
  assert((r2vVideo['80'] as any).class_type === 'LoadVideo', 'reference video 1 gets a LoadVideo node');
  assert((r2vVideo['80'].inputs as any).file === 'motion1.mp4', 'LoadVideo takes the path on its "file" input');
  assert((r2vVideo['81'] as any).class_type === 'GetVideoComponents', 'the video is demuxed by GetVideoComponents');
  assert((r2vVideo['81'].inputs as any).video[0] === '80', 'GetVideoComponents reads the LoadVideo node');
  assert(
    JSON.stringify((r2vVideo['20'].inputs as any)['ref_videos.ref_video_0']) === JSON.stringify(['81', 0]),
    'ref_video_0 takes the frames output (index 0) of GetVideoComponents',
  );
  assert(
    JSON.stringify((r2vVideo['20'].inputs as any)['ref_video_audios.ref_video_audio_0']) === JSON.stringify(['81', 1]),
    'ref_video_audio_0 takes the audio output (index 1) of the SAME GetVideoComponents',
  );
  assert(
    JSON.stringify((r2vVideo['20'].inputs as any)['ref_video_audios.ref_video_audio_1']) === JSON.stringify(['83', 1]),
    'each reference video is paired with its own soundtrack by index',
  );
  assert(!r2vVideo['84'] && !r2vVideo['85'], 'the unused third video loader pair is never created');
  assert(refAudioKeys(r2vVideo).length === 0, 'a video reference does not occupy a standalone audio slot');

  // A SILENT reference video: GetVideoComponents would emit None on its audio
  // output, so the paired slot key is omitted entirely. The frames slot, the
  // LoadVideo node and the GetVideoComponents node all stay, because the video
  // itself is still a reference.
  const r2vSilentVideo = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceVideo1: { path: 'silent.mp4', hasAudio: false },
    },
  );
  assert(
    JSON.stringify(refVideoKeys(r2vSilentVideo)) === JSON.stringify(['ref_videos.ref_video_0']),
    'a silent reference video still fills its frames slot',
  );
  assert(
    refVideoAudioKeys(r2vSilentVideo).length === 0,
    'a silent reference video wires NO ref_video_audios key (never a null)',
  );
  assert(
    (r2vSilentVideo['81'] as any).class_type === 'GetVideoComponents' &&
      (r2vSilentVideo['80'].inputs as any).file === 'silent.mp4',
    'the silent clip is still loaded and demuxed for its frames',
  );

  // An UNPROBED reference video is treated as silent for the same reason: the
  // soundtrack key exists only where the worker proved there is a soundtrack.
  const r2vUnprobedVideo = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceVideo1: { path: 'unprobed.mp4' },
    },
  );
  assert(refVideoKeys(r2vUnprobedVideo).length === 1, 'an unprobed reference video still fills its frames slot');
  assert(
    refVideoAudioKeys(r2vUnprobedVideo).length === 0,
    'an unprobed reference video wires no soundtrack slot',
  );

  // Mixed set: the soundtrack slots keep the INDEX of their own video, so a
  // silent first clip must not shift the second clip's soundtrack down a slot.
  const r2vMixedVideo = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceVideo1: { path: 'silent.mp4', hasAudio: false },
      referenceVideo2: { path: 'loud.mp4', hasAudio: true },
    },
  );
  assert(
    JSON.stringify(refVideoAudioKeys(r2vMixedVideo)) ===
      JSON.stringify(['ref_video_audios.ref_video_audio_1']),
    'only the clip with sound gets a soundtrack slot, and it keeps its own index',
  );
  assert(
    JSON.stringify((r2vMixedVideo['20'].inputs as any)['ref_video_audios.ref_video_audio_1']) ===
      JSON.stringify(['83', 1]),
    'the surviving soundtrack still reads its own GetVideoComponents node',
  );

  // ---------------------------------------------------------------------------
  // Reference AUDIO: standalone LoadAudio nodes feeding ref_audios.ref_audio_N.
  // ---------------------------------------------------------------------------
  const r2vAudio = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceAudio1: { path: 'voice.wav' },
      referenceAudio2: { path: 'music.mp3' },
      referenceAudio3: { path: 'room-tone.wav' },
    },
  );
  assert(
    JSON.stringify(refAudioKeys(r2vAudio)) ===
      JSON.stringify(['ref_audios.ref_audio_0', 'ref_audios.ref_audio_1', 'ref_audios.ref_audio_2']),
    'three reference audios emit three dotted audio slot keys',
  );
  assert((r2vAudio['90'] as any).class_type === 'LoadAudio', 'reference audio 1 gets a LoadAudio node');
  assert((r2vAudio['90'].inputs as any).audio === 'voice.wav', 'LoadAudio takes the path on its "audio" input');
  assert(
    JSON.stringify((r2vAudio['20'].inputs as any)['ref_audios.ref_audio_2']) === JSON.stringify(['92', 0]),
    'the third standalone audio uses the last reserved LoadAudio node id',
  );
  assert(refVideoKeys(r2vAudio).length === 0, 'an audio reference does not occupy a video slot');

  // A full 12-file set at the product cap: 6 images + 3 videos + 3 audios.
  const fullAssets: AssetMap = {};
  for (let i = 1; i <= 6; i += 1) fullAssets[`referenceImage${i}`] = { path: `ref${i}.png` };
  for (let i = 1; i <= 3; i += 1) fullAssets[`referenceVideo${i}`] = { path: `motion${i}.mp4`, hasAudio: true };
  for (let i = 1; i <= 3; i += 1) fullAssets[`referenceAudio${i}`] = { path: `sound${i}.wav` };
  const r2vFull = await build(manager, 'minimax-h3-ref2va-fp8_r2v', fullAssets);
  assert(refImageKeys(r2vFull).length === 6, 'the 12-file set wires six image slots');
  assert(refVideoKeys(r2vFull).length === 3, 'the full set wires three video slots');
  assert(refVideoAudioKeys(r2vFull).length === 3, 'the full set pairs a soundtrack with every video');
  assert(refAudioKeys(r2vFull).length === 3, 'the full set wires three standalone audio slots');

  const r2vFive = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceImage2: { path: 'ref2.png' },
      referenceImage3: { path: 'ref3.png' },
      referenceImage4: { path: 'ref4.png' },
      referenceImage5: { path: 'ref5.png' },
    },
  );
  assert(refImageKeys(r2vFive).length === 5, 'five reference images emit five dotted slot keys');
  const fiveNodeIds = refImageKeys(r2vFive).map((key) => (r2vFive['20'].inputs as any)[key][0]);
  assert(
    JSON.stringify(fiveNodeIds) === JSON.stringify(['5', '6', '70', '71', '72']),
    'slots beyond the two shipped loaders get injected LoadImage nodes',
  );
  fiveNodeIds.forEach((nodeId, index) => {
    assert(
      (r2vFive[nodeId] as any).class_type === 'LoadImage' &&
        (r2vFive[nodeId].inputs as any).image === `ref${index + 1}.png`,
      `reference ${index + 1} is loaded by node ${nodeId} in submission order`,
    );
  });
  assert(!r2vFive['73'] && !r2vFive['74'] && !r2vFive['75'] && !r2vFive['76'], 'unused reference loaders are never created');

  // A gap in the incoming keys still produces contiguous slots so the <Picture i>
  // ordinals the prompt refers to stay predictable.
  const r2vGap = await build(
    manager,
    'minimax-h3-ref2va-fp8_r2v',
    {
      referenceImage1: { path: 'ref1.png' },
      referenceImage4: { path: 'ref4.png' },
    },
  );
  assert(
    JSON.stringify(refImageKeys(r2vGap)) ===
      JSON.stringify(['ref_images.ref_image_0', 'ref_images.ref_image_1']),
    'a gap in the supplied keys is compacted into contiguous slots',
  );
  assert((r2vGap['6'].inputs as any).image === 'ref4.png', 'the second supplied image becomes <Picture 2>');

  const nineAssets: AssetMap = {};
  for (let i = 1; i <= 9; i += 1) {
    nineAssets[`referenceImage${i}`] = { path: `ref${i}.png` };
  }
  const r2vNine = await build(manager, 'minimax-h3-ref2va-fp8_r2v', nineAssets);
  assert(refImageKeys(r2vNine).length === 9, 'nine reference images fill every slot');
  assert(
    (r2vNine['20'].inputs as any)['ref_images.ref_image_8'][0] === '76',
    'the ninth slot uses the last reserved loader node id',
  );

  const emptyR2vJob = job('minimax-h3-ref2va-fp8_r2v');
  const r2vTemplate = await manager.getTemplate('minimax-h3-ref2va-fp8_r2v');
  let emptyRejected = false;
  try {
    buildWorkflowPrompt(emptyR2vJob, r2vTemplate, {});
  } catch (error) {
    emptyRejected = error instanceof Error && error.message.includes('requires at least one of');
  }
  assert(emptyRejected, 'a ref2va job with no visual reference fails hard inside the worker');

  // Official Ref2VA accepts a video as the only visual reference. Audio may
  // accompany visual context, but cannot be the entire conditioning set.
  const videoOnly = buildWorkflowPrompt(job('minimax-h3-ref2va-fp8_r2v'), r2vTemplate, {
    referenceVideo1: { path: 'motion.mp4', hasAudio: false },
  }).prompt;
  assert(refVideoKeys(videoOnly).length === 1, 'video-only Ref2VA input is admitted and wired');

  const videoAndAudio = buildWorkflowPrompt(job('minimax-h3-ref2va-fp8_r2v'), r2vTemplate, {
    referenceVideo1: { path: 'motion.mp4', hasAudio: false },
    referenceAudio1: { path: 'voice.wav' },
  }).prompt;
  assert(
    refVideoKeys(videoAndAudio).length === 1 && refAudioKeys(videoAndAudio).length === 1,
    'video plus standalone audio is admitted without an image',
  );

  let audioOnlyRejected = false;
  try {
    buildWorkflowPrompt(job('minimax-h3-ref2va-fp8_r2v'), r2vTemplate, {
      referenceAudio1: { path: 'voice.wav' },
    });
  } catch (error) {
    audioOnlyRejected = error instanceof Error && error.message.includes('requires at least one of');
  }
  assert(audioOnlyRejected, 'audio-only Ref2VA input fails hard');

  let directAudioOnlyRejected = false;
  try {
    injectMiniMaxH3References(structuredClone(r2vTemplate.graph), {
      images: [],
      videos: [],
      audios: ['voice.wav'],
    });
  } catch (error) {
    directAudioOnlyRejected =
      error instanceof Error && error.message.includes('audio references require at least one reference image or video');
  }
  assert(directAudioOnlyRejected, 'direct builder injection also rejects audio without visual context');

  // Over-cap sets are rejected by sogni-socket before pricing; the builder is the
  // second line, so a caller that bypasses the socket cannot silently truncate.
  const overCap: [string, Parameters<typeof injectMiniMaxH3References>[1]][] = [
    [
      'reference videos',
      {
        images: ['a.png'],
        videos: [{ path: '1.mp4' }, { path: '2.mp4' }, { path: '3.mp4' }, { path: '4.mp4' }],
        audios: [],
      },
    ],
    [
      'reference audios',
      { images: ['a.png'], videos: [], audios: ['1.wav', '2.wav', '3.wav', '4.wav'] },
    ],
  ];
  for (const [label, references] of overCap) {
    let rejected = false;
    try {
      injectMiniMaxH3References(structuredClone(r2vTemplate.graph), references);
    } catch (error) {
      rejected = error instanceof Error && error.message.includes(`at most 3 ${label}`);
    }
    assert(rejected, `a fourth ${label.slice(0, -1)} is rejected rather than dropped`);
  }

  let totalOverCapRejected = false;
  try {
    injectMiniMaxH3References(structuredClone(r2vTemplate.graph), {
      images: Array.from({ length: 9 }, (_, index) => `ref${index + 1}.png`),
      videos: [
        { path: 'motion1.mp4' },
        { path: 'motion2.mp4' },
        { path: 'motion3.mp4' },
      ],
      audios: ['voice.wav'],
    });
  } catch (error) {
    totalOverCapRejected =
      error instanceof Error && error.message.includes('at most 12 total reference files, got 13');
  }
  assert(totalOverCapRejected, 'a 13-file mixed reference set is rejected inside the worker');

  const oversizedR2vJob = job('minimax-h3-ref2va-fp8_r2v');
  oversizedR2vJob.clientParams.height = 1344;
  let oversizedR2vRejected = false;
  try {
    buildWorkflowPrompt(oversizedR2vJob, r2vTemplate, { referenceImage1: { path: 'ref1.png' } });
  } catch (error) {
    oversizedR2vRejected = error instanceof Error && error.message.includes('exceeds the 1032192-pixel workflow limit');
  }
  assert(oversizedR2vRejected, 'the H3 pixel cap still applies to ref2va');

  // H3's official ordered-field prompt, dialogue tags, speaker ids, exact
  // whitespace, and shot markers must reach the model node byte-for-byte.
  const structuredPrompt = [
    'integrated_multimodal_description: [Shot 1] A rooftop observatory at dusk. The astronomer (S1) turns toward the camera and says: <d>[English] It\'s moving. That\'s not a satellite.</d> [Shot 2] At 00:03.000, the camera cuts to a close-up of her notebook.',
    '',
    'overall_soundscape: Low city hum, a dry focus-knob click, and wool shifting as she turns.',
    '',
    'non_diegetic_music: One sustained cello note enters at 00:03.000. No percussion.',
  ].join('\n');
  const structuredJob = job('minimax-h3-fl2va-fp8_t2v');
  structuredJob.clientParams.positivePrompt = structuredPrompt;
  const structuredGraph = buildWorkflowPrompt(
    structuredJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_t2v'),
    {},
  ).prompt;
  assert(
    (structuredGraph['20'].inputs as any).prompt === structuredPrompt,
    'official H3 ordered fields and markup reach the node verbatim',
  );

  const assertOrderedFields = (prompt: string, fields: string[], label: string) => {
    let previous = -1;
    for (const field of fields) {
      const index = prompt.indexOf(field);
      assert(index > previous, `${label} includes ${field} in the required order`);
      previous = index;
    }
  };

  const baseFields = [
    'integrated_multimodal_description:',
    'overall_soundscape:',
    'non_diegetic_music:',
  ];

  // Standard and Turbo T2V/I2V/FLF2V defaults use the same official three-field
  // contract, with the mode-specific image-alignment preamble where required.
  for (const workflowId of [
    'minimax-h3-fl2va-fp8_t2v',
    'minimax-h3-fl2va-fp8_t2v_turbo',
    'minimax-h3-fl2va-fp8_i2v',
    'minimax-h3-fl2va-fp8_i2v_turbo',
    'minimax-h3-fl2va-fp8_flf2v',
    'minimax-h3-fl2va-fp8_flf2v_turbo',
  ] as const) {
    const template = await manager.getTemplate(workflowId);
    const defaultPrompt = String((template.graph['20'] as any).inputs.prompt);
    assertOrderedFields(defaultPrompt, baseFields, workflowId);
    assert(defaultPrompt.includes('[Shot 1]'), `${workflowId} default prompt uses official shot notation`);
    assert(/\(S1\)/.test(defaultPrompt), `${workflowId} default prompt identifies a human speaker`);
    assert(
      /<d>\[English\][\s\S]+<\/d>/.test(defaultPrompt),
      `${workflowId} default prompt includes spoken English dialogue`,
    );
    if (workflowId.includes('_t2v')) {
      assert(
        defaultPrompt.startsWith('integrated_multimodal_description:'),
        `${workflowId} T2V prompt has no image-alignment preamble`,
      );
    } else if (workflowId.includes('_i2v')) {
      assert(
        defaultPrompt.startsWith(
          'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.',
        ),
        `${workflowId} uses the exact I2V alignment preamble`,
      );
    } else {
      assert(
        defaultPrompt.startsWith('How the reference pictures align with the target video — Picture 1'),
        `${workflowId} uses the exact FLF2V alignment preamble`,
      );
      assert(defaultPrompt.includes('5.17-second mark'), `${workflowId} pins the 124-frame endpoint`);
    }
    assert(
      (template.graph['60'] as any).inputs.crf === 18,
      `${workflowId} pins SaveVideo to high-quality CRF 18`,
    );
  }

  // Ref2VA has a separate six-field contract and must not be rewritten into the
  // Base/Turbo three-field shape.
  for (const workflowId of [
    'minimax-h3-ref2va-fp8_r2v',
    'minimax-h3-ref2va-fp8_r2v_turbo',
  ] as const) {
    const r2vTemplateForPrompt = await manager.getTemplate(workflowId);
    const r2vContractPrompt = String((r2vTemplateForPrompt.graph['20'] as any).inputs.prompt);
    assertOrderedFields(
      r2vContractPrompt,
      [
        'subject_definitions:',
        'summary:',
        'retention_analysis:',
        'detailed_description:',
        'overall_soundscape:',
        'non_diegetic_music:',
      ],
      workflowId,
    );
    assert(/\(S1\)/.test(r2vContractPrompt), `${workflowId} default prompt identifies a human speaker`);
    assert(
      /<d>\[English\][\s\S]+<\/d>/.test(r2vContractPrompt),
      `${workflowId} default prompt includes spoken English dialogue`,
    );
  }

  // ref2va's own prompt discipline: every reference has to be given an explicit job,
  // because that is the only thing separating identity from style and motion.
  //
  // The reference is addressed with the tag the model actually receives. The H3
  // tokenizer splices literal "<Picture i>: " / "<Video k>: " / "<Audio j>: " text in
  // front of each reference and appends the artist's prompt after all of them
  // (comfy/text_encoders/minimax.py, MiniMaxH3Tokenizer.tokenize_with_weights lines
  // 216-244), so prose like "Image 1" names something the model was never shown.
  const r2vDefaultPrompt = String(
    ((await manager.getTemplate('minimax-h3-ref2va-fp8_r2v')).graph['20'] as any).inputs.prompt,
  );
  assert(
    /<Subject 1> is the woman in <Picture 1>/.test(r2vDefaultPrompt),
    'r2v subject_definitions assigns <Picture 1> the identity role using the tokenizer’s own tag',
  );
  assert(
    !r2vDefaultPrompt.includes('<Picture 2>') && !r2vDefaultPrompt.includes('<Subject 2>'),
    'the one-reference r2v default never names a second reference that was not supplied',
  );
  assert(
    !/\bImage [123]\b/.test(r2vDefaultPrompt),
    'r2v default prompt never falls back to the prose "Image N" form the model never sees',
  );

  // The manifest tips have to teach the same tag form, otherwise the surface that
  // artists read and the text the encoder emits disagree.
  const r2vDescriptor = (await manager.getTemplate('minimax-h3-ref2va-fp8_r2v')).descriptor as any;
  const r2vTips: string[] = r2vDescriptor.metadata?.tips ?? [];
  assert(r2vTips.length > 0, 'the r2v template publishes prompting tips');
  assert(
    r2vTips.some((tip) => tip.includes('<Picture 1>') && tip.includes('<Video 1>') && tip.includes('<Audio 1>')),
    'a tip spells out the <Picture i> / <Video k> / <Audio j> tags the encoder emits',
  );
  assert(
    !r2vTips.some((tip) => /\bUse Image \d\b/.test(tip)),
    'no tip teaches the prose "Image N" form',
  );

  // MiniMax's required tagged markup must survive the builder byte-for-byte.
  // Angle-bracket tags (<d>, </d>, <Picture 1>, <scenetrans>,
  // <cutoff>), speaker spans (S1,S2), the U+2014 alignment em dash, straight quotes and the
  // blank lines between the three IR fields are all load-bearing, so any escaping or
  // quote/whitespace normalisation is a defect.
  const irPrompt = [
    'How the reference pictures align with the target video — Picture 1 (from Shot 1) aligns with the 0.00-second mark of the target video; Picture 2 (from Shot 1) aligns with the 5.17-second mark of the target video.',
    '',
    'integrated_multimodal_description: [Shot 1] Live-action, cinematic, the woman from <Picture 1> lifts a sign reading "OPEN". The two children (S1,S2) shout together, <d>[English] Wait for us!</d> <scenetrans> Her reply is still running when the clip ends <cutoff>',
    '',
    'overall_soundscape: Rain on pavement and footsteps.',
    '',
    'non_diegetic_music: N/A',
  ].join('\n');
  const irJob = job('minimax-h3-fl2va-fp8_flf2v');
  irJob.clientParams.positivePrompt = irPrompt;
  const irGraph = buildWorkflowPrompt(
    irJob,
    await manager.getTemplate('minimax-h3-fl2va-fp8_flf2v'),
    { referenceImage: { path: 'first.png' }, referenceImageEnd: { path: 'last.png' } },
  ).prompt;
  assert(
    (irGraph['20'].inputs as any).prompt === irPrompt,
    'H3-Context-IR markup reaches the node verbatim (no escaping or quote normalisation)',
  );

  // ---------------------------------------------------------------------------
  // Reference-video NORMALISATION. MiniMaxH3ReferenceToVideo reads ref_video
  // frames as a flat 24fps batch (comfy_extras/nodes_minimax_h3.py samples every
  // FPS // 2 = 12th frame and labels the samples "<0.0 seconds>", "<0.5 seconds>",
  // ...), and nothing in the graph resamples or clamps. planMiniMaxH3ReferenceVideo
  // is the pure decision the worker's ffmpeg pass executes.
  // ---------------------------------------------------------------------------
  assert(MINIMAX_H3_REF_VIDEO_FPS === 24, 'the reference-video contract is 24fps');
  assert(MINIMAX_H3_REF_VIDEO_MIN_SECONDS === 2, 'the reference-video floor is 2s');
  assert(MINIMAX_H3_REF_VIDEO_MAX_SECONDS === 15, 'the reference-video ceiling is 15s');
  assert(MINIMAX_H3_REF_VIDEO_TOTAL_MAX_SECONDS === 15, 'reference videos share a 15s total budget');
  assert(MINIMAX_H3_REF_AUDIO_MIN_SECONDS === 2, 'the reference-audio floor is 2s');
  assert(MINIMAX_H3_REF_AUDIO_MAX_SECONDS === 15, 'the reference-audio ceiling is 15s');
  assert(MINIMAX_H3_REF_AUDIO_TOTAL_MAX_SECONDS === 15, 'reference audios share a 15s total budget');

  assert(
    validateMiniMaxH3ReferenceDurations('video', [5, 4, 6]) === 15,
    'three reference videos may exactly fill the official 15s combined budget',
  );
  assert(
    validateMiniMaxH3ReferenceDurations('audio', [7, 8]) === 15,
    'standalone reference audio may exactly fill the official 15s combined budget',
  );

  for (const [kind, durations, expected] of [
    ['video', [8, 7.1], 'must not exceed 15s'],
    ['audio', [1.5], 'must each be 2-15s'],
    ['audio', [16], 'must each be 2-15s'],
  ] as const) {
    let rejected = false;
    try {
      validateMiniMaxH3ReferenceDurations(kind, durations);
    } catch (error) {
      rejected = error instanceof Error && error.message.includes(expected);
    }
    assert(rejected, `${kind} duration violation is rejected with its official limit`);
  }

  const conforming = planMiniMaxH3ReferenceVideo({ fps: 24, duration: 8 });
  assert(!conforming.transcode, 'a 24fps clip inside the window is left untouched');
  assert(conforming.keepSeconds === 8, 'an in-window clip keeps its whole duration');

  const wrongFps = planMiniMaxH3ReferenceVideo({ fps: 30, duration: 6 });
  assert(wrongFps.transcode, 'a 30fps clip must be resampled');
  assert(wrongFps.targetFps === 24, 'resampling targets the node’s 24fps');
  assert(wrongFps.keepSeconds === 6, 'resampling alone does not shorten the clip');
  assert(
    wrongFps.reasons.some((reason) => reason.includes('24')),
    'the resample reason names the target frame rate',
  );

  // 23.976 (24000/1001) reads as "nearly 24" but drifts against the model's
  // half-second timestamps, so it is normalised too.
  assert(
    planMiniMaxH3ReferenceVideo({ fps: 24000 / 1001, duration: 5 }).transcode,
    '23.976fps is not treated as 24fps',
  );
  assert(
    planMiniMaxH3ReferenceVideo({ fps: 24, duration: 1.97 }).keepSeconds === 1.97,
    'nominal 2s clips tolerate one encoded-frame of container-duration drift',
  );

  const tooLong = planMiniMaxH3ReferenceVideo({ fps: 24, duration: 42 });
  assert(tooLong.transcode, 'a clip past the 15s ceiling must be clamped');
  assert(tooLong.keepSeconds === MINIMAX_H3_REF_VIDEO_MAX_SECONDS, 'the clamp keeps exactly 15s');

  const longSoundtrack = planMiniMaxH3ReferenceVideo(
    { fps: 24, duration: 8 },
    'reference video',
    30,
  );
  assert(longSoundtrack.transcode, 'a soundtrack longer than its video must be clipped');
  assert(
    longSoundtrack.reasons.some((reason) => reason.includes('soundtrack 30.00s -> 8.00s')),
    'the soundtrack clamp is explicit in the normalization plan',
  );

  const bothWrong = planMiniMaxH3ReferenceVideo({ fps: 60, duration: 30 });
  assert(
    bothWrong.transcode && bothWrong.keepSeconds === 15 && bothWrong.reasons.length === 2,
    'one pass covers both the resample and the clamp',
  );

  // Under the floor there is nothing to resample INTO: padding would invent frames
  // the artist never supplied, so the job fails with a message that says what to do.
  let tooShortRejected = false;
  try {
    planMiniMaxH3ReferenceVideo({ fps: 24, duration: 1.4 }, "reference video 'referenceVideo1'");
  } catch (error) {
    tooShortRejected =
      error instanceof Error &&
      error.message.includes("referenceVideo1") &&
      error.message.includes('at least 2s');
  }
  assert(tooShortRejected, 'a clip under 2s is rejected with a clear, addressable message');

  let unknownDurationRejected = false;
  try {
    planMiniMaxH3ReferenceVideo({ fps: 24, duration: 0 });
  } catch (error) {
    unknownDurationRejected = error instanceof Error && error.message.includes('could not read a duration');
  }
  assert(unknownDurationRejected, 'an unreadable duration fails instead of being guessed at');

  // End-frame i2v variants (standard + turbo). MiniMaxH3ImageToVideo takes
  // first_frame and last_frame as independently optional inputs, so an i2v job
  // that arrives with referenceImageEnd routes to a variant that wires it
  // instead of silently dropping the asset.
  for (const workflowId of ['minimax-h3-fl2va-fp8_i2v', 'minimax-h3-fl2va-fp8_i2v_turbo'] as const) {
    const lastframeTemplate = await manager.getTemplate(workflowId, 'lastframe');
    const lastframe = buildWorkflowPrompt(job(workflowId, 125), lastframeTemplate, {
      referenceImageEnd: { path: 'last.png' },
    }).prompt;
    assert((lastframe['20'].inputs as any).last_frame?.[0] === '5', `${workflowId} lastframe wires last_frame from the loader`);
    assert((lastframe['20'].inputs as any).first_frame === undefined, `${workflowId} lastframe leaves first_frame unset`);
    assert((lastframe['5'].inputs as any).image === 'last.png', `${workflowId} lastframe loads referenceImageEnd`);

    const keyframesTemplate = await manager.getTemplate(workflowId, 'keyframes');
    const keyframes = buildWorkflowPrompt(job(workflowId, 125), keyframesTemplate, {
      referenceImage: { path: 'first.png' },
      referenceImageEnd: { path: 'last.png' },
    }).prompt;
    assert((keyframes['20'].inputs as any).first_frame?.[0] === '5', `${workflowId} keyframes wires first_frame`);
    assert((keyframes['20'].inputs as any).last_frame?.[0] === '6', `${workflowId} keyframes wires last_frame`);
    assert((keyframes['5'].inputs as any).image === 'first.png', `${workflowId} keyframes loads referenceImage`);
    assert((keyframes['6'].inputs as any).image === 'last.png', `${workflowId} keyframes loads referenceImageEnd`);

    const isTurbo = workflowId.endsWith('_turbo');
    const loraNodes = Object.values(lastframe).filter((node: any) => node.class_type === 'LoraLoaderModelOnly');
    assert(loraNodes.length === (isTurbo ? 1 : 0), `${workflowId} lastframe keeps the turbo LoRA split correct`);
  }

  // ---------------------------------------------------------------------------
  // User-attachable LoRAs (first shipped for the fal Realism People LoRA).
  // The same file applies to every mode, so the check runs across every
  // workflow id rather than a representative one.
  // ---------------------------------------------------------------------------
  // The worker resolves loraId -> filename before the builder runs
  // (main/index.ts), so what arrives here is a filename. The extension is
  // optional on the wire, which is what the bare id below exercises.
  const LORA_FILE = 'h3-realism-people-t2v-i2v-r2v.safetensors';
  const LORA_NAME = 'h3-realism-people-t2v-i2v-r2v';

  for (const workflowId of ids) {
    const template = await manager.getTemplate(workflowId);
    const isTurbo = workflowId.endsWith('_turbo');
    const isBalanced = workflowId.endsWith('_balanced');
    const hasWorkflowLora = isTurbo || isBalanced;

    const plain = buildWorkflowPrompt(job(workflowId, 125), template, defaultAssets(workflowId)).prompt;
    const bakedLoras = Object.values(plain).filter((node: any) => node.class_type === 'LoraLoaderModelOnly');
    assert(bakedLoras.length === (hasWorkflowLora ? 1 : 0), `${workflowId} baseline LoRA count is unchanged`);

    const withLora = job(workflowId, 125);
    withLora.clientParams.loras = [LORA_NAME];
    withLora.clientParams.loraStrengths = [0.8];
    const graph = buildWorkflowPrompt(withLora, template, defaultAssets(workflowId)).prompt as Record<string, any>;

    const injected = Object.entries(graph).filter(
      ([, node]: [string, any]) => node.class_type === 'LoraLoaderModelOnly' && node.inputs.lora_name === LORA_FILE,
    );
    assert(injected.length === 1, `${workflowId} injects exactly one realism LoRA node`);
    const [injectedId, injectedNode] = injected[0] as [string, any];
    assert(injectedNode.inputs.strength_model === 0.8, `${workflowId} carries the requested strength`);
    assert(
      injectedNode.inputs.lora_name === LORA_FILE,
      `${workflowId} appends the .safetensors suffix to a bare LoRA id`,
    );

    // The transformer still reaches the sampler through the new node, and the
    // accelerated templates keep their fixed Turbo/PDD LoRA ahead of it.
    const unetId = Object.keys(graph).find((id) => graph[id].class_type === 'UNETLoader');
    assert(unetId, `${workflowId} still loads the transformer through UNETLoader`);
    if (hasWorkflowLora) {
      const workflowLora = Object.entries(graph).find(
        ([, node]: [string, any]) =>
          node.class_type === 'LoraLoaderModelOnly' && node.inputs.lora_name !== LORA_FILE,
      ) as [string, any];
      assert(workflowLora[1].inputs.model[0] === unetId, `${workflowId} keeps its fixed LoRA on the checkpoint`);
      assert(
        injectedNode.inputs.model[0] === workflowLora[0],
        `${workflowId} appends the artist LoRA after its fixed LoRA`,
      );
      if (isTurbo) {
        assert(
          graph['16'].inputs.model[0] === injectedId,
          `${workflowId} feeds the sigma shift from the end of the LoRA chain`,
        );
      } else {
        assert(graph['30'].inputs.model[0] === injectedId, `${workflowId} reschedules sigmas through the LoRA`);
        assert(graph['33'].inputs.model[0] === injectedId, `${workflowId} guides sampling through the LoRA`);
      }
    } else {
      assert(injectedNode.inputs.model[0] === unetId, `${workflowId} chains the LoRA straight off the checkpoint`);
      assert(graph['30'].inputs.model[0] === injectedId, `${workflowId} reschedules sigmas through the LoRA`);
      assert(graph['33'].inputs.model[0] === injectedId, `${workflowId} guides sampling through the LoRA`);
    }

    // Nothing else on the graph may be re-pointed at the injected node.
    const strayConsumers = Object.entries(graph).filter(
      ([id, node]: [string, any]) =>
        id !== injectedId &&
        node.inputs?.model?.[0] === injectedId &&
        !(isTurbo ? ['16'] : ['30', '33']).includes(id),
    );
    assert(strayConsumers.length === 0, `${workflowId} rewires only the transformer's model consumers`);

    // Multiple LoRAs chain in request order.
    const stacked = job(workflowId, 125);
    stacked.clientParams.loras = [LORA_NAME, 'second-lora'];
    stacked.clientParams.loraStrengths = [1, 0.5];
    const stackedGraph = buildWorkflowPrompt(stacked, template, defaultAssets(workflowId)).prompt as Record<string, any>;
    const second = Object.entries(stackedGraph).find(
      ([, node]: [string, any]) => node.inputs?.lora_name === 'second-lora.safetensors',
    ) as [string, any];
    const first = Object.entries(stackedGraph).find(
      ([, node]: [string, any]) => node.inputs?.lora_name === LORA_FILE,
    ) as [string, any];
    assert(second[1].inputs.model[0] === first[0], `${workflowId} chains stacked LoRAs in request order`);

    // Strength is clamped to the node's own accepted range. H3 LoRAs are
    // positive-only, unlike the bipolar Krea 2 sliders.
    const clamped = job(workflowId, 125);
    clamped.clientParams.loras = [LORA_NAME];
    clamped.clientParams.loraStrengths = [9];
    const clampedGraph = buildWorkflowPrompt(clamped, template, defaultAssets(workflowId)).prompt as Record<string, any>;
    const clampedNode = Object.values(clampedGraph).find(
      (node: any) => node.inputs?.lora_name === LORA_FILE,
    ) as any;
    assert(clampedNode.inputs.strength_model === 2, `${workflowId} clamps an over-range strength to 2`);

    // An empty array must not touch the graph at all.
    const empty = job(workflowId, 125);
    empty.clientParams.loras = [];
    const emptyGraph = buildWorkflowPrompt(empty, template, defaultAssets(workflowId)).prompt as Record<string, any>;
    assert(
      Object.values(emptyGraph).filter((node: any) => node.class_type === 'LoraLoaderModelOnly').length ===
        (hasWorkflowLora ? 1 : 0),
      `${workflowId} leaves the graph alone when no LoRA is attached`,
    );
  }

  // The gate itself: H3 is allowed, an unrelated video family still is not.
  validateLoras([LORA_FILE], 'minimax-h3-fl2va-fp8_i2v' as WorkflowId);
  let unsupportedRejected = false;
  try {
    validateLoras([LORA_FILE], 'wan2.2-i2v' as WorkflowId);
  } catch (error) {
    unsupportedRejected = error instanceof Error && error.message.includes('not supported');
  }
  assert(unsupportedRejected, 'LoRA injection stays rejected for workflows that do not support it');

  console.log('MiniMax H3 workflow build tests passed.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
