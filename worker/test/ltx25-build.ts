/** Offline contract test for every LTX-2.5 standard and control/edit graph. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createETAState, getInitialETAEstimate } from '../src/eta.js';
import { filterWorkflowsForHardware, isWorkflowSupportedOnHardware } from '../src/hardware.js';
import {
  detectTestJob,
  getVideoWorkflowType,
  selectLtx2ControlVariant,
  selectLtx2TemplateVariant,
} from '../src/jobRunner.js';
import type { SogniJobPayload, WorkflowId } from '../src/types.js';
import { buildWorkflowPrompt, type AssetMap } from '../src/workflows/builder.js';
import { isProductionWorkflowAllowed } from '../src/workflows/configLoader.js';
import { WorkflowTemplateManager, type WorkflowManifest } from '../src/workflows/templateManager.js';
import { planV2VFrameRateNormalization } from '../src/utils/video.js';

const MANIFEST_PATH = '../workflows/ltx25/manifest.json';
const TEXT_ENCODER = 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors';
const DISTILLED = 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors';
const SPEED_LORA = 'ltx-2.5-22b-distilled-lora-450-bf16.safetensors';
const UNION_LORA = 'ltx-2.3-22b-ic-lora-union-control-ref0.5.safetensors';
const IN_OUTPAINT_LORA = 'ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors';
const VIDEO_VAE = 'ltx-2.5-video-vae-bf16.safetensors';
const AUDIO_VAE = 'ltx-2.5-audio-vae-bf16.safetensors';
const UPSCALER = 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors';
const STAGE1_SIGMAS = '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0';
const DISTILLED_STAGE2_SIGMAS = '0.85, 0.7250, 0.4219, 0.0';
// Pinned from Comfy-Org/workflow_templates@c74863f87d56b57265cfce844ab00b127c32e137,
// templates/video_ltx2_5_i2v.json (SHA-256 bcd3239835e8e5bf287a664954c253c67cd31147a4a4193ef5975525e246a7a0)
// and video_ltx2_5_flf2v.json (SHA-256 d93d8d6c63279e15c81d8e81595031449530628a5e4f3644b5ef53b3b345d113).
const OFFICIAL_I2V_PREPROCESS_COMPRESSION = 18;
const OFFICIAL_I2V_STAGE1_STRENGTH = 0.7;
const OFFICIAL_I2V_STAGE2_STRENGTH = 1;
// Pinned from the same workflow_templates revision, video_ltx2_5_t2v.json
// (SHA-256 b8ab11a3cb349bf6dccd9ad09307213e0088d833d1867270d23e1f794bab6a9d).
// Temporal tiling is critical for clips longer than five seconds; the older
// spatial-only LTX decoder can spend tens of minutes on a single tile.
const OFFICIAL_VAE_TILE_SIZE = 512;
const OFFICIAL_VAE_OVERLAP = 64;
const OFFICIAL_VAE_TEMPORAL_SIZE = 64;
const OFFICIAL_VAE_TEMPORAL_OVERLAP = 16;
const PROMPT_OUTPUT_DIR = process.env.LTX25_PROMPT_OUTPUT_DIR;
const LTX25_TURBO_WORKFLOW_IDS = [
  'ltx25-22b-int8_t2v_distilled',
  'ltx25-22b-int8_i2v_distilled',
  'ltx25-22b-int8_a2v_distilled',
  'ltx25-22b-int8_ia2v_distilled',
  'ltx25-22b-int8_v2v_distilled',
] as const;

type GraphNode = { class_type: string; inputs: Record<string, unknown> };
type Graph = Record<string, GraphNode>;

function job(workflowId: WorkflowId, steps?: number): SogniJobPayload {
  return {
    jobID: `ltx25-${workflowId}`,
    workflowId,
    clientParams: {
      positivePrompt: 'A detailed human performance with natural motion and spoken dialogue.',
      negativePrompt: 'low quality',
      width: 1280,
      height: 720,
      frames: 97,
      fps: 24,
      seed: 42,
      cfg: 1,
      steps,
    },
  } as SogniJobPayload;
}

function assetsFor(variant: string): AssetMap {
  if (variant === 'i2v') return { referenceImage: { path: 'first.png' } };
  if (variant === 'keyframes') {
    return {
      referenceImage: { path: 'first.png' },
      referenceImageEnd: { path: 'last.png' },
    };
  }
  if (variant === 'a2v') return { audio: { path: 'dialogue.wav' } };
  if (variant === 'ia2v') {
    return {
      referenceImage: { path: 'first.png' },
      audio: { path: 'dialogue.wav' },
    };
  }
  if (variant === 'inpaint') {
    return {
      referenceVideo: { path: 'source.mp4' },
      referenceMask: { path: 'mask.png' },
    };
  }
  if (variant === 'pose') {
    return {
      referenceImage: { path: 'first.png' },
      referenceVideo: { path: 'source.mp4' },
    };
  }
  if (['canny', 'depth', 'detailer', 'outpaint'].includes(variant)) {
    return { referenceVideo: { path: 'source.mp4' } };
  }
  return {};
}

function nodesOfType(graph: Graph, classType: string): GraphNode[] {
  return Object.values(graph).filter((node) => node.class_type === classType);
}

function oneNode(graph: Graph, classType: string, label: string): GraphNode {
  const nodes = nodesOfType(graph, classType);
  assert.equal(nodes.length, 1, `${label}: exactly one ${classType}`);
  return nodes[0];
}

const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as WorkflowManifest;
const manager = await WorkflowTemplateManager.create(MANIFEST_PATH);
const releaseTemplates = manifest.templates.filter((template) => template.workflowId.endsWith('_distilled'));
const workflowIds = new Set(releaseTemplates.map((template) => template.workflowId));
assert.equal(releaseTemplates.length, 11, 'Turbo-only release covers standard, FLF, and every control/edit graph');
assert.equal(workflowIds.size, 5, 'FLF shares I2V IDs and controls share V2V IDs');
assert.equal(releaseTemplates.filter((template) => template.variant === 'keyframes').length, 1);
assert.equal(releaseTemplates.filter((template) => template.workflowId.includes('_v2v_')).length, 6);
assert.deepEqual(
  [...workflowIds].filter((workflowId) => workflowId.endsWith('_distilled')).sort(),
  [...LTX25_TURBO_WORKFLOW_IDS].sort(),
  'the complete public Turbo/Fast surface resolves to the five official Distilled workflow IDs',
);

for (const workflowId of LTX25_TURBO_WORKFLOW_IDS) {
  assert(isProductionWorkflowAllowed(workflowId), `${workflowId}: Turbo workflow is production eligible`);
}
for (const workflowId of [
  'ltx25-22b-int8_t2v_dev',
  'ltx25-22b-int8_i2v_dev',
  'ltx25-22b-int8_a2v_dev',
  'ltx25-22b-int8_ia2v_dev',
  'ltx25-22b-int8_v2v_dev',
] as WorkflowId[]) {
  assert(!isProductionWorkflowAllowed(workflowId), `${workflowId}: Dev cannot be enabled by a stale API catalog`);
}

// Spark cannot advertise the aggregate V2V IDs: their default/control variants
// need comfyui_controlnet_aux, which has no supported Linux ARM CUDA ONNX wheel.
const ltx25Ids = [...workflowIds];
assert.equal(filterWorkflowsForHardware(ltx25Ids, 'NVIDIA GB10').length, 4);
assert(!isWorkflowSupportedOnHardware('ltx25-22b-int8_v2v_distilled', 'NVIDIA DGX Spark'));
assert(!isWorkflowSupportedOnHardware('ltx25-22b-int8_v2v_dev', 'NVIDIA GB10'));
assert(!isWorkflowSupportedOnHardware('ltx23-22b-fp8_v2v_distilled', 'NVIDIA DGX Spark'));
assert(!isWorkflowSupportedOnHardware('ltx23-22b-fp8_v2v_dev', 'NVIDIA GB10'));
assert(isWorkflowSupportedOnHardware('ltx25-22b-int8_i2v_distilled', 'NVIDIA GB10'));
assert(isWorkflowSupportedOnHardware('ltx25-22b-int8_v2v_distilled', 'NVIDIA GeForce RTX 4090'));

assert.deepEqual(
  planV2VFrameRateNormalization(30, 24),
  { mode: 'retime', sourceFps: 30, targetFps: 24 },
  '30fps V2V conditioning is retimed down to the requested 24fps',
);
assert.equal(
  planV2VFrameRateNormalization(24, 24).mode,
  'none',
  'an exact V2V frame rate remains untouched',
);
assert.equal(
  planV2VFrameRateNormalization(15, 24).mode,
  'interpolate',
  'low-FPS V2V conditioning retains the motion-interpolation path',
);

for (const descriptor of releaseTemplates) {
  const isTurbo = LTX25_TURBO_WORKFLOW_IDS.includes(descriptor.workflowId as typeof LTX25_TURBO_WORKFLOW_IDS[number]);
  assert(isTurbo, `${descriptor.id}: every release graph is Turbo/Distilled`);
  const isInOutpaint = descriptor.variant === 'inpaint' || descriptor.variant === 'outpaint';
  const isUnionControl = ['canny', 'depth', 'pose', 'detailer'].includes(descriptor.variant ?? '');
  const template = await manager.getTemplate(descriptor.workflowId, descriptor.variant);
  // Materialized release-validation prompts must exercise the canonical
  // production default. Non-default step configurability is tested separately
  // below so it cannot leak into canary or matrix inputs.
  const socketJob = job(descriptor.workflowId, 50);
  socketJob.clientParams.cfg = 1;
  // Preserve tip boundaries so a trailing "Stage 2" in one bullet cannot be
  // accidentally matched with the Stage 1 CFG text in the next bullet.
  const tips = ((descriptor.metadata?.tips as string[] | undefined) ?? []).join('. ');
  assert.doesNotMatch(tips, /Stage 2[^.]*CFG 3/i, `${descriptor.id}: metadata never assigns CFG 3 to Stage 2`);
  if (!isInOutpaint) {
    assert.match(tips, /Stage 2[^.]*CFG 1/i, `${descriptor.id}: metadata documents Stage 2 CFG 1`);
  }
  const { prompt, frames, steps, outputWidth, outputHeight } = buildWorkflowPrompt(
    socketJob,
    template,
    assetsFor(descriptor.variant ?? ''),
  );
  const graph = prompt as Graph;

  if (descriptor.variant === 'i2v' || descriptor.variant === 'ia2v') {
    assert.deepEqual(
      descriptor.parameters?.strength,
      { node: '30b', path: 'inputs.strength' },
      `${descriptor.id}: strength override targets the Stage 1 guide node`,
    );
    assert.equal(
      descriptor.limits?.strength?.default,
      OFFICIAL_I2V_STAGE1_STRENGTH,
      `${descriptor.id}: advertised strength default matches the pinned official workflow`,
    );
    const metadataDefaults = descriptor.metadata?.defaults as Record<string, unknown> | undefined;
    assert.equal(
      metadataDefaults?.strength,
      OFFICIAL_I2V_STAGE1_STRENGTH,
      `${descriptor.id}: metadata strength default matches the pinned official workflow`,
    );
    assert.equal(
      oneNode(graph, 'LTXVPreprocess', descriptor.id).inputs.img_compression,
      OFFICIAL_I2V_PREPROCESS_COMPRESSION,
      `${descriptor.id}: guide preprocessing matches the pinned official workflow`,
    );
    assert.equal(graph['30b']?.class_type, 'LTXVImgToVideoInplace', `${descriptor.id}: Stage 1 guide node exists`);
    assert.equal(
      graph['30b'].inputs.strength,
      OFFICIAL_I2V_STAGE1_STRENGTH,
      `${descriptor.id}: Stage 1 guide strength matches the pinned official workflow`,
    );
    assert.equal(graph['83b']?.class_type, 'LTXVImgToVideoInplace', `${descriptor.id}: Stage 2 guide node exists`);
    assert.equal(
      graph['83b'].inputs.strength,
      OFFICIAL_I2V_STAGE2_STRENGTH,
      `${descriptor.id}: Stage 2 guide strength matches the pinned official workflow`,
    );
  }

  if (descriptor.variant === 'keyframes') {
    assert.deepEqual(
      descriptor.parameters?.firstFrameStrength,
      { node: '25a', path: 'inputs.strength' },
      `${descriptor.id}: first-frame strength targets only the Stage 1 guide`,
    );
    assert.deepEqual(
      descriptor.parameters?.lastFrameStrength,
      { node: '25b', path: 'inputs.strength' },
      `${descriptor.id}: last-frame strength targets only the Stage 1 guide`,
    );
    assert.equal(descriptor.limits?.firstFrameStrength?.default, OFFICIAL_I2V_STAGE1_STRENGTH);
    assert.equal(descriptor.limits?.lastFrameStrength?.default, OFFICIAL_I2V_STAGE1_STRENGTH);
    const preprocessors = nodesOfType(graph, 'LTXVPreprocess');
    assert.equal(preprocessors.length, 2, `${descriptor.id}: both endpoint images use LTX 2.5 preprocessing`);
    assert(
      preprocessors.every((node) => node.inputs.img_compression === OFFICIAL_I2V_PREPROCESS_COMPRESSION),
      `${descriptor.id}: both endpoint images use the official compression`,
    );
    assert.equal(nodesOfType(graph, 'LTXVFirstLastFrameControl_TTP').length, 0, `${descriptor.id}: no legacy latent replacement`);
    assert.equal(graph['25a']?.class_type, 'LTXVAddGuide', `${descriptor.id}: native first-frame Stage 1 guide`);
    assert.equal(graph['25a'].inputs.strength, OFFICIAL_I2V_STAGE1_STRENGTH);
    assert.deepEqual(graph['25a'].inputs.image, ['15p', 0]);
    assert.equal(graph['25b']?.class_type, 'LTXVAddGuide', `${descriptor.id}: native last-frame Stage 1 guide`);
    assert.equal(graph['25b'].inputs.strength, OFFICIAL_I2V_STAGE1_STRENGTH);
    assert.deepEqual(graph['25b'].inputs.image, ['16p', 0]);
    assert.deepEqual(graph['25b'].inputs.latent, ['25a', 2]);
    assert.deepEqual(graph['35']?.inputs.video_latent, ['25b', 2]);
    assert.equal(graph['81']?.class_type, 'LTXVCropGuides', `${descriptor.id}: Stage 1 crop conditioning exists`);
    assert.deepEqual(graph['81'].inputs.positive, ['25b', 0]);
    assert.deepEqual(graph['81'].inputs.negative, ['25b', 1]);
    assert.deepEqual(graph['42']?.inputs.positive, ['25b', 0]);
    assert.deepEqual(graph['42']?.inputs.negative, ['25b', 1]);
    for (const [nodeId, imageId] of [['87', '15p'], ['88', '16p']] as const) {
      assert.equal(graph[nodeId]?.class_type, 'LTXVAddGuideAdvanced', `${descriptor.id}: Stage 2 endpoint guide ${nodeId}`);
      assert.equal(graph[nodeId].inputs.strength, OFFICIAL_I2V_STAGE2_STRENGTH);
      assert.equal(graph[nodeId].inputs.crf, 0, `${descriptor.id}: Stage 2 does not recompress an already preprocessed guide`);
      assert.deepEqual(graph[nodeId === '87' ? '85' : '86']?.inputs.image, [imageId, 0]);
    }
    assert.equal(graph['89']?.class_type, 'LTXVCropGuides', `${descriptor.id}: Stage 2 crop conditioning exists`);
    assert.deepEqual(graph['89'].inputs.positive, ['88', 0]);
    assert.deepEqual(graph['89'].inputs.negative, ['88', 1]);
  }

  if (descriptor.variant === 'pose') {
    assert.equal(graph['15p']?.class_type, 'LTXVPreprocess', `${descriptor.id}: pose identity image preprocessing exists`);
    assert.equal(graph['15p'].inputs.img_compression, OFFICIAL_I2V_PREPROCESS_COMPRESSION);
    assert.equal(graph['15i']?.class_type, 'LTXVImgToVideoInplace', `${descriptor.id}: pose identity Stage 1 guide exists`);
    assert.equal(graph['15i'].inputs.strength, OFFICIAL_I2V_STAGE1_STRENGTH);
    assert.equal(graph['83b']?.class_type, 'LTXVImgToVideoInplace', `${descriptor.id}: pose identity Stage 2 guide exists`);
    assert.equal(graph['83b'].inputs.strength, OFFICIAL_I2V_STAGE2_STRENGTH);
  }

  if (descriptor.variant === 'depth') {
    assert.equal(
      oneNode(graph, 'DepthAnythingV2Preprocessor', descriptor.id).inputs.ckpt_name,
      'depth_anything_v2_vits.pth',
      `${descriptor.id}: commercially usable pinned Depth Anything V2 Small`,
    );
  }
  if (descriptor.variant === 'pose') {
    const pose = oneNode(graph, 'DWPreprocessor', descriptor.id);
    assert.equal(pose.inputs.bbox_detector, 'yolox_l.torchscript.pt', `${descriptor.id}: detector avoids ONNX Runtime`);
    assert.equal(pose.inputs.pose_estimator, 'dw-ll_ucoco_384_bs5.torchscript.pt', `${descriptor.id}: TorchScript estimator`);
  }
  if (descriptor.variant === 'canny') {
    oneNode(graph, 'CannyEdgePreprocessor', descriptor.id);
  }
  if (descriptor.variant === 'detailer') {
    assert.equal(nodesOfType(graph, 'DepthAnythingV2Preprocessor').length, 0, `${descriptor.id}: no depth auxiliary`);
    assert.equal(nodesOfType(graph, 'DWPreprocessor').length, 0, `${descriptor.id}: no pose auxiliary`);
  }

  assert.match(
    String(oneNode(graph, 'SaveVideo', descriptor.id).inputs.filename_prefix),
    new RegExp(`_${outputWidth}x${outputHeight}_${frames}f_`),
    `${descriptor.id}: saved filename reports delivered dimensions`,
  );

  if (PROMPT_OUTPUT_DIR) {
    const outputDir = resolve(PROMPT_OUTPUT_DIR);
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      resolve(outputDir, `${descriptor.id}.json`),
      `${JSON.stringify({ client_id: `ltx25-${descriptor.id}`, prompt }, null, 2)}\n`,
      'utf8',
    );
  }

  assert.equal(oneNode(graph, 'CLIPLoader', descriptor.id).inputs.clip_name, TEXT_ENCODER, `${descriptor.id}: Gemma 4 conditioning encoder`);
  assert.equal(nodesOfType(graph, 'TextGenerateLTX2Prompt').length, 0, `${descriptor.id}: platform-expanded prompt is not rewritten on-worker`);
  assert.equal(
    graph[isInOutpaint ? '2483' : '20']?.inputs.text,
    socketJob.clientParams.positivePrompt,
    `${descriptor.id}: platform-expanded prompt is injected directly into conditioning`,
  );
  assert.equal(oneNode(graph, 'UNETLoader', descriptor.id).inputs.unet_name, DISTILLED, `${descriptor.id}: transformer`);
  const vaeNames = new Set(nodesOfType(graph, 'VAELoader').map((node) => node.inputs.vae_name));
  assert(vaeNames.has(VIDEO_VAE), `${descriptor.id}: native video VAE`);
  assert(vaeNames.has(AUDIO_VAE), `${descriptor.id}: native audio VAE`);
  assert(nodesOfType(graph, 'LTXVAudioVAELoader').length === 0, `${descriptor.id}: no legacy audio loader`);
  assert.equal(nodesOfType(graph, 'LTXVTiledVAEDecode').length, 0, `${descriptor.id}: no spatial-only LTX decoder`);
  const videoDecoders = nodesOfType(graph, 'VAEDecodeTiled');
  assert(videoDecoders.length >= 1, `${descriptor.id}: uses the official core spatiotemporal decoder`);
  for (const decoder of videoDecoders) {
    assert.equal(decoder.inputs.tile_size, OFFICIAL_VAE_TILE_SIZE, `${descriptor.id}: official VAE tile size`);
    assert.equal(decoder.inputs.overlap, OFFICIAL_VAE_OVERLAP, `${descriptor.id}: official VAE overlap`);
    assert.equal(decoder.inputs.temporal_size, OFFICIAL_VAE_TEMPORAL_SIZE, `${descriptor.id}: bounded temporal decode window`);
    assert.equal(decoder.inputs.temporal_overlap, OFFICIAL_VAE_TEMPORAL_OVERLAP, `${descriptor.id}: official temporal overlap`);
  }

  const stage1Sigmas = nodesOfType(graph, 'ManualSigmas').find((node) => node.inputs.sigmas === STAGE1_SIGMAS);
  assert(stage1Sigmas, `${descriptor.id}: fixed official Stage 1 sigmas`);

  const samplers = nodesOfType(graph, 'KSamplerSelect').map((node) => node.inputs.sampler_name);
  if (isInOutpaint) {
    assert.deepEqual(new Set(samplers), new Set(['euler_ancestral', 'euler']), `${descriptor.id}: official in/outpaint samplers`);
    assert(nodesOfType(graph, 'ManualSigmas').some((node) => node.inputs.sigmas === '0.7250, 0.4219, 0.0'));
  } else {
    assert(samplers.every((sampler) => sampler === 'euler_ancestral'), `${descriptor.id}: official ancestral Euler samplers`);
    assert(nodesOfType(graph, 'ManualSigmas').some((node) => node.inputs.sigmas === DISTILLED_STAGE2_SIGMAS), `${descriptor.id}: fixed Stage 2 sigmas`);
  }

  if (!isInOutpaint) {
    assert.equal(oneNode(graph, 'LatentUpscaleModelLoader', descriptor.id).inputs.model_name, UPSCALER, `${descriptor.id}: upscaler`);
  }

  if (descriptor.parameters?.width && descriptor.parameters?.height) {
    assert.equal(outputWidth, 1280, `${descriptor.id}: returns requested width`);
    assert.equal(outputHeight, 720, `${descriptor.id}: crops grid render back to 720`);
    const outputGrid = Number(descriptor.limits?.height?.step ?? 64);
    assert.equal(
      nodesOfType(graph, 'ImageCrop').length,
      720 % outputGrid === 0 ? 0 : 1,
      `${descriptor.id}: 720p crop follows the declared output grid`,
    );
  } else {
    assert.equal(nodesOfType(graph, 'ImageCrop').length, 0, `${descriptor.id}: source-driven dimensions are not cropped`);
  }

  if (isInOutpaint) {
    assert.equal(
      descriptor.metadata?.dimensionParametersUseOutputSize,
      true,
      `${descriptor.id}: official edit graph receives Stage 2/output dimensions`,
    );
    const stage2SizeNodeId = descriptor.variant === 'outpaint' ? '5363' : '5393';
    const stage2SizeNode = graph[stage2SizeNodeId];
    assert(stage2SizeNode, `${descriptor.id}: Stage 2 reference size node exists`);
    const widthKey = descriptor.variant === 'outpaint' ? 'width' : 'resize_type.width';
    const heightKey = descriptor.variant === 'outpaint' ? 'height' : 'resize_type.height';
    assert.equal(stage2SizeNode.inputs[widthKey], 1280, `${descriptor.id}: Stage 2 reference uses aligned output width`);
    assert.equal(stage2SizeNode.inputs[heightKey], 768, `${descriptor.id}: Stage 2 reference uses aligned output height before final crop`);
    if (descriptor.variant === 'inpaint') {
      assert.equal(stage2SizeNode.inputs.resize_type, 'scale dimensions');
      assert.equal(stage2SizeNode.inputs['resize_type.crop'], 'center');
    }

    const finalBlend = graph['5226'];
    assert.equal(finalBlend?.class_type, 'LTXVLaplacianPyramidBlend', `${descriptor.id}: final preservation blend exists`);
    assert.deepEqual(finalBlend.inputs.image_b, ['5360', 0], `${descriptor.id}: final blend uses Stage 2 reference frames`);
    assert.deepEqual(
      finalBlend.inputs.mask,
      [descriptor.variant === 'outpaint' ? '5365' : '7011', 0],
      `${descriptor.id}: final blend uses Stage 2 mask`,
    );
    assert.equal(graph['5364']?.class_type, 'ResizeImageMaskNode', `${descriptor.id}: Stage 1 mask resize exists`);
    assert.equal(graph['5364'].inputs['resize_type.multiplier'], 0.5, `${descriptor.id}: Stage 1 mask is derived at 0.5x`);

    const outputCrop = oneNode(graph, 'ImageCrop', descriptor.id);
    const outputCropId = Object.entries(graph).find(([, node]) => node === outputCrop)?.[0];
    assert(outputCropId, `${descriptor.id}: exact output crop has an ID`);
    assert.deepEqual(outputCrop.inputs.image, ['5226', 0], `${descriptor.id}: Stage 2 blend feeds the exact output crop`);
    assert.equal(outputCrop.inputs.width, 1280, `${descriptor.id}: exact output crop width`);
    assert.equal(outputCrop.inputs.height, 720, `${descriptor.id}: exact output crop height`);
    assert.deepEqual(
      oneNode(graph, 'CreateVideo', descriptor.id).inputs.images,
      [outputCropId, 0],
      `${descriptor.id}: mux receives the exact-size cropped frames`,
    );
  }

  assert.equal(steps, 8, `${descriptor.id}: Turbo/Distilled ignores client steps and stays fixed at 8`);
  assert.equal(nodesOfType(graph, 'LoraLoaderModelOnly').filter((node) => node.inputs.lora_name === SPEED_LORA).length, 0, `${descriptor.id}: no separate Speed LoRA`);
  assert.equal(nodesOfType(graph, 'LTXVSpatioTemporalGuidance').length, 0, `${descriptor.id}: distilled has no STG pass`);
  assert.equal(nodesOfType(graph, 'LTXVModalityGuidance').length, 0, `${descriptor.id}: distilled has no modality guidance pass`);
  assert.equal(nodesOfType(graph, 'LTXVDualCFGGuider').length, 0, `${descriptor.id}: distilled uses fixed CFG 1`);
  assert(
    nodesOfType(graph, 'CFGGuider').every((node) => node.inputs.cfg === 1),
    `${descriptor.id}: distilled Stage 1 and Stage 2 both use CFG 1`,
  );

  const icLoras = nodesOfType(graph, 'LTXICLoRALoaderModelOnly').map((node) => node.inputs.lora_name);
  if (isUnionControl) assert.deepEqual(icLoras, [UNION_LORA], `${descriptor.id}: official Union IC-LoRA`);
  if (isInOutpaint) assert.deepEqual(icLoras, [IN_OUTPAINT_LORA], `${descriptor.id}: official In/Outpainting IC-LoRA`);
}

// Keep the configurable-step contract explicit without using the non-default
// value in prompts exported for release validation.
// Socket-style FLF selection: an end frame picks keyframes while retaining I2V ID.
for (const workflowId of ['ltx25-22b-int8_i2v_distilled'] as WorkflowId[]) {
  const flfJob = job(workflowId);
  flfJob.assets = [
    { type: 'image', jobField: 'referenceImage', filename: 'first.png' },
    { type: 'image', jobField: 'referenceImageEnd', filename: 'last.png' },
  ];
  assert.equal(selectLtx2TemplateVariant(flfJob), 'keyframes');
  assert.equal(getVideoWorkflowType(workflowId), 'i2v');
  assert.equal(detectTestJob(flfJob).isTestJob, false);
  assert.equal((await manager.getTemplate(workflowId, selectLtx2TemplateVariant(flfJob))).descriptor.variant, 'keyframes');
}

// Socket test jobs receive the asset kinds required by each standard mode.
for (const [workflowId, controlNetType, expectedAssets] of [
  ['ltx25-22b-int8_i2v_distilled', undefined, ['referenceImage']],
  ['ltx25-22b-int8_a2v_distilled', undefined, ['audio']],
  ['ltx25-22b-int8_ia2v_distilled', undefined, ['audio', 'referenceImage']],
  ['ltx25-22b-int8_v2v_distilled', 'canny', ['referenceVideo']],
  ['ltx25-22b-int8_v2v_distilled', 'pose', ['referenceImage', 'referenceVideo']],
  ['ltx25-22b-int8_v2v_distilled', 'inpaint', ['referenceMask', 'referenceVideo']],
] as const) {
  const socketJob = { ...job(workflowId), isTest: true };
  socketJob.clientParams.controlNetType = controlNetType;
  const result = detectTestJob(socketJob);
  assert.equal(result.validationError, null);
  assert.deepEqual(Object.keys(result.substituteAssets ?? {}).sort(), [...expectedAssets].sort());
  if (controlNetType) {
    assert.equal(selectLtx2ControlVariant(socketJob), controlNetType);
    assert.equal((await manager.getTemplate(workflowId, controlNetType)).descriptor.variant, controlNetType);
  }
}

// ETA uses the fixed eight-step Turbo Stage 1 and accounts for Stage 2.
for (const workflowId of workflowIds) {
  const state = createETAState(workflowId, `eta-${workflowId}`, {
    width: 1280,
    height: 720,
    frames: 97,
    steps: 50,
  });
  const expectedStage1 = 8;
  assert.equal(state.jobParams.steps, expectedStage1, `${workflowId}: ETA Stage 1 step contract`);
  assert.equal(
    getInitialETAEstimate(state).breakdown.inferenceSeconds,
    Math.round(((expectedStage1 + 4) * state.baselineMsPerStep) / 1000),
    `${workflowId}: ETA includes fixed Stage 2`,
  );
}

console.log(
  `LTX-2.5 workflow, socket asset, and ETA contract tests passed.${PROMPT_OUTPUT_DIR ? ` Prompts: ${resolve(PROMPT_OUTPUT_DIR)}` : ''}`,
);
