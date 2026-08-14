/**
 * Materialize and verify deterministic LTX-2.3 vs LTX-2.5 distilled A/B prompts.
 *
 * This covers every shared standard/control/edit mode with identical public
 * controls while preserving the model, sampler, sigma, CFG, and LoRA choices
 * native to each version's production graph. Set LTX_AB_PROMPT_OUTPUT_DIR to
 * create prompt envelopes plus prompt-metadata.json for isolated GPU runs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SogniJobPayload } from '../src/types.js';
import { buildWorkflowPrompt, type AssetMap } from '../src/workflows/builder.js';
import { WorkflowTemplateManager, type WorkflowManifest } from '../src/workflows/templateManager.js';

type GraphNode = { class_type: string; inputs: Record<string, unknown> };
type Graph = Record<string, GraphNode>;

const OUTPUT_DIR = process.env.LTX_AB_PROMPT_OUTPUT_DIR;
const STANDARD_PROMPT = "Photorealistic cinematic two-shot of two adults in a richly detailed rainy night-market kitchen having a warm face-to-face conversation. They make meaningful natural hand, head, and upper-body movements while preserving stable identity, anatomy, eyelines, clothing, utensils, steam, wet reflections, and fine hair and skin detail. The woman clearly says, 'Maya, did you hear that?' and the man visibly replies, 'Yes. Stay close.' Natural synchronized spoken dialogue, physically plausible motion, stable camera, no captions.";
const OUTPAINT_PROMPT = "Extend the locked-off rainy night-market kitchen naturally into both newly exposed side margins. Continue the striped awning, copper counter, hanging lanterns, wet reflections, steam, and background architecture with correct perspective and lighting. Preserve the original center video, both adults, their faces, dialogue, body motion, and all existing geometry exactly; add no new foreground people, text, captions, logos, or camera movement.";
const INPAINT_PROMPT = "Replace only the masked center work-surface region with a physically coherent copper pan, rising steam, folded linen, and kitchen utensils matching the rainy night-market lighting and perspective. Preserve every unmasked pixel's people, faces, dialogue, anatomy, clothing, background, camera, and motion; no captions, logos, flicker, or changes outside the mask.";
const OUTPAINT_SOURCE_PROMPT = "Photorealistic locked-off 4:3 medium two-shot of two adults centered in a rainy night-market kitchen, speaking naturally while making visible hand and head movements. The frame has a complete striped awning, copper counter, hanging lanterns, wet reflections, steam, and architecture extending to both left and right edges, with stable faces, anatomy, perspective, fine detail, and synchronized dialogue; no captions, logos, cuts, zoom, or camera motion.";
const NEGATIVE_PROMPT = 'low quality, blurry face, malformed hands, extra fingers, identity drift, camera shake, flicker, warped architecture, unreadable mouth movement, captions, subtitles, watermark, logo';
const PAIRS = [
  { key: 't2v', ltx23: 'ltx23-t2v', ltx25: 'ltx25-t2v' },
  { key: 'i2v', ltx23: 'ltx23-i2v', ltx25: 'ltx25-i2v' },
  { key: 'keyframes', ltx23: 'ltx23-i2v-keyframes', ltx25: 'ltx25-i2v-keyframes' },
  { key: 'a2v', ltx23: 'ltx23-a2v', ltx25: 'ltx25-a2v' },
  { key: 'ia2v', ltx23: 'ltx23-ia2v', ltx25: 'ltx25-ia2v' },
  { key: 'canny', ltx23: 'ltx23-v2v-canny', ltx25: 'ltx25-v2v-canny' },
  { key: 'depth', ltx23: 'ltx23-v2v-depth', ltx25: 'ltx25-v2v-depth' },
  { key: 'pose', ltx23: 'ltx23-v2v-pose', ltx25: 'ltx25-v2v-pose' },
  { key: 'detailer', ltx23: 'ltx23-v2v-detailer', ltx25: 'ltx25-v2v-detailer' },
  { key: 'outpaint', ltx23: 'ltx23-v2v-outpaint', ltx25: 'ltx25-v2v-outpaint' },
  { key: 'inpaint', ltx23: 'ltx23-v2v-inpaint', ltx25: 'ltx25-v2v-inpaint' },
] as const;

function nodesOfType(graph: Graph, classType: string): Array<[string, GraphNode]> {
  return Object.entries(graph).filter(([, node]) => node.class_type === classType);
}

function verifyControlAux(graph: Graph, descriptorId: string, variant: string) {
  if (variant === 'depth') {
    const nodes = nodesOfType(graph, 'DepthAnythingV2Preprocessor');
    assert.equal(nodes.length, 1, `${descriptorId}: one depth preprocessor`);
    assert.equal(nodes[0][1].inputs.ckpt_name, 'depth_anything_v2_vits.pth', `${descriptorId}: Apache-2.0 V2 Small`);
    return { preprocessor: 'DepthAnythingV2Preprocessor', ckpt_name: nodes[0][1].inputs.ckpt_name };
  }
  if (variant === 'pose') {
    const nodes = nodesOfType(graph, 'DWPreprocessor');
    assert.equal(nodes.length, 1, `${descriptorId}: one DWPose preprocessor`);
    assert.equal(nodes[0][1].inputs.bbox_detector, 'yolox_l.torchscript.pt', `${descriptorId}: TorchScript detector avoids ORT`);
    assert.equal(nodes[0][1].inputs.pose_estimator, 'dw-ll_ucoco_384_bs5.torchscript.pt', `${descriptorId}: TorchScript pose estimator`);
    return {
      preprocessor: 'DWPreprocessor',
      bbox_detector: nodes[0][1].inputs.bbox_detector,
      pose_estimator: nodes[0][1].inputs.pose_estimator,
    };
  }
  if (variant === 'canny') {
    assert.equal(nodesOfType(graph, 'CannyEdgePreprocessor').length, 1, `${descriptorId}: checkpoint-free Canny`);
    return { preprocessor: 'CannyEdgePreprocessor', checkpointFree: true };
  }
  if (variant === 'detailer') {
    assert.equal(nodesOfType(graph, 'DepthAnythingV2Preprocessor').length, 0, `${descriptorId}: no depth checkpoint`);
    assert.equal(nodesOfType(graph, 'DWPreprocessor').length, 0, `${descriptorId}: no pose checkpoint`);
    return { preprocessor: 'LTXVPreprocess', checkpointFree: true };
  }
  return null;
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
    return { referenceImage: { path: 'first.png' }, audio: { path: 'dialogue.wav' } };
  }
  if (variant === 'inpaint') {
    return { referenceVideo: { path: 'source.mp4' }, referenceMask: { path: 'mask.png' } };
  }
  if (variant === 'pose') {
    return { referenceImage: { path: 'first.png' }, referenceVideo: { path: 'source.mp4' } };
  }
  if (variant === 'outpaint') {
    return { referenceVideo: { path: 'outpaint-source.mp4' } };
  }
  if (['canny', 'depth', 'detailer'].includes(variant)) {
    return { referenceVideo: { path: 'source.mp4' } };
  }
  return {};
}

function positivePromptFor(pairKey: string): string {
  if (pairKey === 'outpaint') return OUTPAINT_PROMPT;
  if (pairKey === 'inpaint') return INPAINT_PROMPT;
  return STANDARD_PROMPT;
}

function job(workflowId: string, positivePrompt = STANDARD_PROMPT, width = 1280, height = 720): SogniJobPayload {
  return {
    jobID: `ltx-ab-${workflowId}`,
    workflowId,
    clientParams: {
      positivePrompt,
      negativePrompt: NEGATIVE_PROMPT,
      width,
      height,
      frames: 97,
      fps: 24,
      seed: 42,
      cfg: 1,
    },
  } as SogniJobPayload;
}

function scalarInputs(graph: Graph, classType: string, keys: string[]) {
  return nodesOfType(graph, classType).map(([id, node]) => ({
    id,
    ...Object.fromEntries(keys.filter((key) => key in node.inputs).map((key) => [key, node.inputs[key]])),
  }));
}

function manualSigmaInputs(graph: Graph) {
  return scalarInputs(graph, 'ManualSigmas', ['sigmas']).map((item) => ({
    ...item,
    intervals: typeof item.sigmas === 'string' ? item.sigmas.split(',').length - 1 : null,
  }));
}

function fileInputs(graph: Graph, classTypes: string[], keys: string[]) {
  return Object.entries(graph).flatMap(([id, node]) => {
    if (!classTypes.includes(node.class_type)) return [];
    return keys
      .filter((key) => typeof node.inputs[key] === 'string')
      .map((key) => ({
        id,
        classType: node.class_type,
        field: key,
        filename: node.inputs[key],
        ...Object.fromEntries(['strength_model', 'strength_clip']
          .filter((strengthKey) => strengthKey in node.inputs)
          .map((strengthKey) => [strengthKey, node.inputs[strengthKey]])),
      }));
  });
}

function envelopeBytes(clientId: string, prompt: Graph): string {
  return `${JSON.stringify({ client_id: clientId, prompt }, null, 2)}\n`;
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function verifyOutpaintGeometry(graph: Graph, descriptorId: string) {
  const resize = graph['5363'];
  assert.equal(resize?.class_type, 'ImageResizeKJv2');
  assert.equal(resize.inputs.width, 1280, `${descriptorId}: outpaint canvas width`);
  assert.equal(resize.inputs.height, 768, `${descriptorId}: outpaint canvas aligned height`);
  assert.equal(resize.inputs.keep_proportion, 'pad', `${descriptorId}: source is centered without stretch`);
  assert.equal(resize.inputs.pad_color, '0,0,0');
  assert.equal(resize.inputs.crop_position, 'center');
  // A natural 960x720 (4:3) source scales to 1024x768 in a 1280x768 canvas.
  // Center padding therefore creates 128-pixel graph-owned side margins, and
  // the final 1280x720 crop removes only 24 pixels from top and bottom.
  return {
    source: { width: 960, height: 720 },
    alignedCanvas: { width: 1280, height: 768 },
    scaledSource: { width: 1024, height: 768 },
    survivingSideMargins: { left: 128, right: 128 },
    finalCrop: { width: 1280, height: 720, top: 24, bottom: 24 },
  };
}

function verifyExactEditOutput(graph: Graph, descriptorId: string, variant: string) {
  const stage2NodeId = variant === 'outpaint' ? '5363' : '5393';
  const widthKey = variant === 'outpaint' ? 'width' : 'resize_type.width';
  const heightKey = variant === 'outpaint' ? 'height' : 'resize_type.height';
  assert.equal(graph[stage2NodeId]?.inputs[widthKey], 1280, `${descriptorId}: Stage 2 width is 1280`);
  assert.equal(graph[stage2NodeId]?.inputs[heightKey], 768, `${descriptorId}: aligned Stage 2 height is 768`);
  if (variant === 'inpaint') {
    assert.equal(graph[stage2NodeId].inputs.resize_type, 'scale dimensions');
    assert.equal(graph[stage2NodeId].inputs['resize_type.crop'], 'center');
  }
  assert.equal(graph['5364']?.inputs['resize_type.multiplier'], 0.5, `${descriptorId}: Stage 1 is graph-derived at 0.5x`);
  assert.deepEqual(graph['5226']?.inputs.image_b, ['5360', 0], `${descriptorId}: final blend uses Stage 2 reference`);
  assert.deepEqual(
    graph['5226']?.inputs.mask,
    [variant === 'outpaint' ? '5365' : '7011', 0],
    `${descriptorId}: final blend uses Stage 2 mask`,
  );
  const crops = nodesOfType(graph, 'ImageCrop');
  assert.equal(crops.length, 1, `${descriptorId}: one exact-size crop`);
  const [cropId, crop] = crops[0];
  assert.deepEqual(crop.inputs.image, ['5226', 0], `${descriptorId}: crop follows final blend`);
  assert.equal(crop.inputs.width, 1280);
  assert.equal(crop.inputs.height, 720);
  const videos = nodesOfType(graph, 'CreateVideo');
  assert.equal(videos.length, 1);
  assert.deepEqual(videos[0][1].inputs.images, [cropId, 0], `${descriptorId}: mux receives exact-size crop`);
}

const cases: Record<string, unknown>[] = [];
for (const version of ['ltx23', 'ltx25'] as const) {
  const manifestPath = `../workflows/${version}/manifest.json`;
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as WorkflowManifest;
  const manager = await WorkflowTemplateManager.create(manifestPath);
  const ids = new Map(manifest.templates.map((descriptor) => [descriptor.id, descriptor]));

  for (const pair of PAIRS) {
    const descriptorId = pair[version];
    const descriptor = ids.get(descriptorId);
    assert(descriptor, `${version}: descriptor ${descriptorId} exists`);
    const template = await manager.getTemplate(descriptor.workflowId, descriptor.variant);
    const positivePrompt = positivePromptFor(pair.key);
    const assetMap = assetsFor(descriptor.variant ?? '');
    const result = buildWorkflowPrompt(job(descriptor.workflowId, positivePrompt), template, assetMap);
    const graph = result.prompt as Graph;
    assert.equal(result.outputWidth, 1280, `${descriptorId}: delivered width`);
    assert.equal(result.outputHeight, 720, `${descriptorId}: delivered height`);
    if (pair.key === 'outpaint' || pair.key === 'inpaint') {
      assert.equal(descriptor.metadata?.dimensionParametersUseOutputSize, true, `${descriptorId}: edit output-size contract`);
      verifyExactEditOutput(graph, descriptorId, pair.key);
    }
    const controlAux = verifyControlAux(graph, descriptorId, descriptor.variant ?? '');

    const promptFile = `${version}/${descriptorId}.json`;
    const clientId = `ltx-ab-${descriptorId}`;
    const materializedEnvelope = envelopeBytes(clientId, result.prompt as Graph);
    if (OUTPUT_DIR) {
      const directory = resolve(OUTPUT_DIR, version);
      await mkdir(directory, { recursive: true });
      await writeFile(resolve(OUTPUT_DIR, promptFile), materializedEnvelope, 'utf8');
    }

    cases.push({
      pairKey: pair.key,
      version,
      descriptorId,
      workflowId: descriptor.workflowId,
      variant: descriptor.variant,
      promptFile,
      description: descriptor.metadata?.description,
      positivePrompt,
      negativePrompt: NEGATIVE_PROMPT,
      promptEnvelopeSha256: sha256Text(materializedEnvelope),
      assetPlaceholders: Object.fromEntries(Object.entries(assetMap).map(([role, asset]) => [role, asset.path])),
      controlAux,
      ...(pair.key === 'outpaint' ? { diagnosticGeometry: verifyOutpaintGeometry(graph, descriptorId) } : {}),
      requested: { width: 1280, height: 720, frames: 97, fps: 24, seed: 42, cfg: 1 },
      delivered: { width: result.outputWidth, height: result.outputHeight, frames: result.frames, fps: result.outputFps },
      sampling: {
        samplers: scalarInputs(graph, 'KSamplerSelect', ['sampler_name']),
        schedulers: scalarInputs(graph, 'LTXVScheduler', ['steps', 'max_shift', 'base_shift', 'stretch', 'terminal']),
        manualSigmas: manualSigmaInputs(graph),
        guiders: scalarInputs(graph, 'CFGGuider', ['cfg']),
      },
      models: fileInputs(
        graph,
        ['UNETLoader', 'CLIPLoader', 'DualCLIPLoader', 'VAELoader', 'LatentUpscaleModelLoader', 'LoraLoaderModelOnly', 'LTXICLoRALoaderModelOnly', 'LTXAVTextEncoderLoader', 'LTXVAudioVAELoader', 'DepthAnythingV2Preprocessor', 'DWPreprocessor'],
        ['unet_name', 'clip_name', 'clip_name1', 'clip_name2', 'vae_name', 'model_name', 'lora_name', 'text_encoder', 'embeddings_connector', 'ckpt_name', 'bbox_detector', 'pose_estimator'],
      ),
    });
  }
}

assert.equal(cases.length, PAIRS.length * 2, 'every A/B case materialized');
for (const pair of PAIRS) {
  const paired = cases.filter((item) => item.pairKey === pair.key);
  assert.equal(paired.length, 2, `${pair.key}: one LTX-2.3 and one LTX-2.5 case`);
  const [first, second] = paired as Array<Record<string, any>>;
  for (const key of ['positivePrompt', 'negativePrompt', 'requested', 'delivered', 'assetPlaceholders']) {
    assert.deepEqual(first[key], second[key], `${pair.key}: ${key} is identical across versions`);
  }
  if (pair.key === 'outpaint') {
    assert.deepEqual(first.diagnosticGeometry, second.diagnosticGeometry, 'outpaint diagnostic geometry is identical');
  }
  assert.deepEqual(first.controlAux, second.controlAux, `${pair.key}: control auxiliary contract is identical`);
}

for (const item of cases.filter((candidate: any) => candidate.version === 'ltx23') as Array<Record<string, any>>) {
  const modelFields = new Set(item.models.map((model: any) => `${model.classType}.${model.field}`));
  assert(modelFields.has('LTXAVTextEncoderLoader.text_encoder'), `${item.descriptorId}: LTX-2.3 text encoder recorded`);
  assert(modelFields.has('LTXAVTextEncoderLoader.embeddings_connector'), `${item.descriptorId}: LTX-2.3 connector recorded`);
  assert(modelFields.has('LTXVAudioVAELoader.ckpt_name'), `${item.descriptorId}: LTX-2.3 audio VAE recorded`);
  for (const model of item.models.filter((model: any) => model.field === 'lora_name')) {
    assert.equal(typeof model.strength_model, 'number', `${item.descriptorId}: LoRA strength recorded`);
  }
}

if (OUTPUT_DIR) {
  const metadata = {
    schemaVersion: 1,
    purpose: 'Deterministic LTX-2.3 vs LTX-2.5 distilled release A/B',
    controls: {
      positivePromptByPair: Object.fromEntries(PAIRS.map((pair) => [pair.key, positivePromptFor(pair.key)])),
      negativePrompt: NEGATIVE_PROMPT,
      width: 1280,
      height: 720,
      frames: 97,
      fps: 24,
      seed: 42,
      note: 'Model, sampler, scheduler, sigma, CFG topology, and LoRA choices remain native to each production graph.',
    },
    pairOrder: PAIRS.map((pair) => pair.key),
    cases,
    diagnostics: {},
  };
  const diagnosticManager = await WorkflowTemplateManager.create('../workflows/ltx25/manifest.json');
  const diagnosticManifest = JSON.parse(await readFile('../workflows/ltx25/manifest.json', 'utf8')) as WorkflowManifest;
  const diagnosticDescriptor = diagnosticManifest.templates.find((descriptor) => descriptor.id === 'ltx25-t2v');
  assert(diagnosticDescriptor, 'LTX-2.5 distilled T2V descriptor exists for natural outpaint source');
  const diagnosticTemplate = await diagnosticManager.getTemplate(diagnosticDescriptor.workflowId, diagnosticDescriptor.variant);
  const diagnosticResult = buildWorkflowPrompt(
    job(diagnosticDescriptor.workflowId, OUTPAINT_SOURCE_PROMPT, 960, 720),
    diagnosticTemplate,
    {},
  );
  assert.equal(diagnosticResult.outputWidth, 960);
  assert.equal(diagnosticResult.outputHeight, 720);
  const diagnosticFile = 'diagnostics/ltx25-outpaint-source.json';
  const diagnosticEnvelope = envelopeBytes('ltx-ab-ltx25-outpaint-source', diagnosticResult.prompt as Graph);
  await mkdir(resolve(OUTPUT_DIR, 'diagnostics'), { recursive: true });
  await writeFile(resolve(OUTPUT_DIR, diagnosticFile), diagnosticEnvelope, 'utf8');
  metadata.diagnostics = {
    outpaintSource: {
      descriptorId: 'ltx25-outpaint-source',
      promptFile: diagnosticFile,
      promptEnvelopeSha256: sha256Text(diagnosticEnvelope),
      positivePrompt: OUTPAINT_SOURCE_PROMPT,
      negativePrompt: NEGATIVE_PROMPT,
      requested: { width: 960, height: 720, frames: 97, fps: 24, seed: 42, cfg: 1 },
      delivered: { width: diagnosticResult.outputWidth, height: diagnosticResult.outputHeight, frames: diagnosticResult.frames, fps: diagnosticResult.outputFps },
      models: fileInputs(
        diagnosticResult.prompt as Graph,
        ['UNETLoader', 'CLIPLoader', 'DualCLIPLoader', 'VAELoader', 'LatentUpscaleModelLoader', 'LoraLoaderModelOnly', 'LTXICLoRALoaderModelOnly', 'LTXAVTextEncoderLoader', 'LTXVAudioVAELoader'],
        ['unet_name', 'clip_name', 'clip_name1', 'clip_name2', 'vae_name', 'model_name', 'lora_name', 'text_encoder', 'embeddings_connector', 'ckpt_name'],
      ),
      sampling: {
        samplers: scalarInputs(diagnosticResult.prompt as Graph, 'KSamplerSelect', ['sampler_name']),
        schedulers: scalarInputs(diagnosticResult.prompt as Graph, 'LTXVScheduler', ['steps', 'max_shift', 'base_shift', 'stretch', 'terminal']),
        manualSigmas: manualSigmaInputs(diagnosticResult.prompt as Graph),
        guiders: scalarInputs(diagnosticResult.prompt as Graph, 'CFGGuider', ['cfg']),
      },
    },
  };
  await mkdir(resolve(OUTPUT_DIR), { recursive: true });
  await writeFile(resolve(OUTPUT_DIR, 'prompt-metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
}

console.log(`LTX distilled A/B contract passed (${PAIRS.length} pairs, ${cases.length} prompts).${OUTPUT_DIR ? ` Prompts: ${resolve(OUTPUT_DIR)}` : ''}`);
