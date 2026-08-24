/**
 * Offline regression tests for the platform loader overrides (fp8/nvfp4 ->
 * GGUF/bf16 on mps) and their catalog counterpart.
 *
 * Run: npm run test:platform-overrides
 */
import assert from 'node:assert/strict';

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import {
  applyPlatformCatalogOverrides,
  applyPlatformLoaderOverrides,
  getPlatformLoaderOverrides,
  parseComfyPlatform,
} from '../src/workflows/platformOverrides.js';
import type { WorkflowConfig } from '../src/workflows/configLoader.js';
import type { SogniJobPayload, WorkflowId } from '../src/types.js';

const MINIMAX_MANIFEST = '../workflows/minimax-h3/manifest.json';
const IMAGE_MANIFEST = '../workflows/image/manifest.json';

function clone<T>(value: T): T {
  return structuredClone(value);
}

// ---------------------------------------------------------------------------
// COMFY_PLATFORM parsing
// ---------------------------------------------------------------------------
assert.equal(parseComfyPlatform(undefined, 'darwin'), 'mps', 'macOS defaults to mps');
assert.equal(parseComfyPlatform('', 'darwin'), 'mps', 'empty value falls back to the host default');
assert.equal(parseComfyPlatform(undefined, 'linux'), 'cuda', 'Linux defaults to cuda');
assert.equal(parseComfyPlatform(undefined, 'win32'), 'cuda', 'Windows defaults to cuda');
assert.equal(parseComfyPlatform('cuda', 'darwin'), 'cuda', 'an explicit cuda wins on macOS');
assert.equal(parseComfyPlatform(' MPS ', 'linux'), 'mps', 'value is trimmed and case-insensitive');
assert.throws(
  () => parseComfyPlatform('metal', 'darwin'),
  /Unsupported COMFY_PLATFORM: "metal"/,
  'an unknown platform is rejected with a clear error',
);

// ---------------------------------------------------------------------------
// Pure graph rewrite
// ---------------------------------------------------------------------------
const syntheticGraph: Record<string, unknown> = {
  '10': {
    inputs: { unet_name: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors', weight_dtype: 'default' },
    class_type: 'UNETLoader',
    _meta: { title: 'MiniMax H3 FL2VA Model' },
  },
  '11': {
    inputs: { clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', type: 'minimax', device: 'default' },
    class_type: 'CLIPLoader',
    _meta: { title: 'MiniMax H3 Text Encoder' },
  },
  '12': {
    inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' },
    class_type: 'VAELoader',
  },
  '20': {
    inputs: { model: ['10', 0], clip: ['11', 0], vae: ['12', 0], steps: 20 },
    class_type: 'SomeConsumer',
  },
  // Same class as an override target but a different file: must be untouched.
  '30': {
    inputs: { unet_name: 'wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors', weight_dtype: 'default' },
    class_type: 'UNETLoader',
  },
};

const cudaGraph = clone(syntheticGraph);
assert.deepEqual(applyPlatformLoaderOverrides(cudaGraph, 'cuda'), [], 'cuda applies no overrides');
assert.deepEqual(cudaGraph, syntheticGraph, 'cuda leaves the graph byte-for-byte identical');

const mpsGraph = clone(syntheticGraph);
const applied = applyPlatformLoaderOverrides(mpsGraph, 'mps');
assert.deepEqual(
  applied.map((entry) => entry.nodeId).sort(),
  ['10', '11'],
  'exactly the two fp8/nvfp4 loaders are rewritten',
);
assert.deepEqual(Object.keys(mpsGraph).sort(), Object.keys(syntheticGraph).sort(), 'no node ids are added or removed');
assert.deepEqual(
  mpsGraph['10'],
  {
    inputs: { unet_name: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors', weight_dtype: 'default' },
    class_type: 'UNETLoader',
    _meta: { title: 'MiniMax H3 FL2VA Model' },
  },
  'the H3 transformer swaps to the int8 file on the same core loader',
);
assert.deepEqual(
  mpsGraph['11'],
  {
    inputs: { clip_name: 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', type: 'minimax', device: 'default' },
    class_type: 'CLIPLoader',
    _meta: { title: 'MiniMax H3 Text Encoder' },
  },
  'CLIPLoader becomes CLIPLoader keeping type=minimax and dropping device',
);
assert.deepEqual(mpsGraph['12'], syntheticGraph['12'], 'unrelated nodes are untouched');
assert.deepEqual(mpsGraph['20'], syntheticGraph['20'], 'consumer wiring still points at the same node ids');
assert.deepEqual(mpsGraph['30'], syntheticGraph['30'], 'a UNETLoader naming a different file is untouched');
assert.deepEqual(
  applyPlatformLoaderOverrides(mpsGraph, 'mps'),
  [],
  'applying the overrides twice is a no-op',
);

// ---------------------------------------------------------------------------
// Real templates through the template manager
// ---------------------------------------------------------------------------
function job(workflowId: WorkflowId, extra: Record<string, unknown> = {}): SogniJobPayload {
  // 1344x768 sits inside the MiniMax H3 pixel cap; Krea 2 accepts it too.
  return {
    jobID: `test-${workflowId}`,
    workflowId,
    clientParams: {
      positivePrompt: 'A calm harbour at dawn.',
      width: 1344,
      height: 768,
      frames: 125,
      fps: 24,
      seed: 7,
      steps: 8,
      scheduler: 'simple',
      generateAudio: true,
      ...extra,
    },
  };
}

async function main() {
  const cuda = await WorkflowTemplateManager.create(MINIMAX_MANIFEST);
  assert.equal(cuda.comfyPlatform, 'cuda', 'the template manager defaults to cuda');
  const mps = await WorkflowTemplateManager.create(MINIMAX_MANIFEST, { platform: 'mps' });
  assert.equal(mps.comfyPlatform, 'mps');

  for (const workflowId of mps.listWorkflowIds()) {
    const before = (await cuda.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    const after = (await mps.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${workflowId}: node ids preserved`);

    const unetIds = Object.keys(before).filter((id) => before[id].class_type === 'UNETLoader');
    const clipIds = Object.keys(before).filter((id) => before[id].class_type === 'CLIPLoader');
    assert.equal(unetIds.length, 1, `${workflowId}: one transformer loader in the cuda template`);
    assert.equal(clipIds.length, 1, `${workflowId}: one text-encoder loader in the cuda template`);

    const [unetId] = unetIds;
    const [clipId] = clipIds;
    assert.equal(after[unetId].class_type, 'UNETLoader', `${workflowId}: transformer keeps the core UNETLoader`);
    assert.match(after[unetId].inputs.unet_name, /^minimax_h3_(fl2va|ref2va)_pruned_int8_convrot\.safetensors$/, `${workflowId}: int8 transformer file`);
    assert.equal('weight_dtype' in after[unetId].inputs, true, `${workflowId}: weight_dtype kept for the core loader`);
    assert.equal(after[clipId].class_type, 'CLIPLoader', `${workflowId}: text encoder keeps the core CLIPLoader`);
    assert.equal(after[clipId].inputs.clip_name, 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors');
    assert.equal(after[clipId].inputs.type, 'minimax', `${workflowId}: CLIP type preserved`);
    assert.equal('device' in after[clipId].inputs, true, `${workflowId}: device kept for the core CLIP loader`);

    for (const id of Object.keys(before)) {
      if (id === unetId || id === clipId) continue;
      assert.deepEqual(after[id], before[id], `${workflowId}: node ${id} unchanged`);
    }
  }

  // The manifest parameter paths still resolve, and the H3 LoRA injector
  // finds the GGUF loader and chains off it (or off the Turbo distill LoRA).
  for (const workflowId of ['minimax-h3-fl2va-fp8_t2v', 'minimax-h3-fl2va-fp8_t2v_turbo'] as WorkflowId[]) {
    const template = await mps.getTemplate(workflowId);
    const { prompt } = buildWorkflowPrompt(
      job(workflowId, { loras: ['h3-realism-people'], loraStrengths: [0.8] }),
      template,
      {},
    );
    const graph = prompt as Record<string, Record<string, any>>;
    const ggufId = Object.keys(graph).find((id) => graph[id].class_type === 'UNETLoader');
    assert.ok(ggufId, `${workflowId}: built prompt still carries the GGUF loader`);
    const injected = Object.values(graph).filter(
      (node) => node.class_type === 'LoraLoaderModelOnly' && node.inputs.lora_name === 'h3-realism-people.safetensors',
    );
    assert.equal(injected.length, 1, `${workflowId}: the user LoRA was injected once`);
    assert.equal(injected[0].inputs.strength_model, 0.8);
    // Walk the chain from the injected LoRA back to the loader.
    let cursor: unknown = injected[0].inputs.model;
    for (let hop = 0; hop < 8 && Array.isArray(cursor); hop++) {
      const [sourceId] = cursor as [string, number];
      if (sourceId === ggufId) break;
      cursor = graph[sourceId]?.inputs?.model;
    }
    assert.ok(Array.isArray(cursor) && cursor[0] === ggufId, `${workflowId}: injected LoRA chain roots at the GGUF loader`);
    const tail = Object.keys(graph).find((id) => graph[id] === injected[0])!;
    const consumers = Object.entries(graph).filter(
      ([, node]) => Array.isArray(node.inputs?.model) && node.inputs.model[0] === tail,
    );
    assert.ok(consumers.length >= 1, `${workflowId}: the loader's model consumers were rewired to the injected LoRA`);
    assert.ok(
      !Object.values(graph).some(
        (node) => node !== injected[0] && Array.isArray(node.inputs?.model)
          && node.inputs.model[0] === ggufId && node.class_type !== 'LoraLoaderModelOnly',
      ),
      `${workflowId}: no non-LoRA node still reads the GGUF loader directly`,
    );
  }

  // Krea 2 keeps the core loaders but swaps to bf16 weights.
  const imageCuda = await WorkflowTemplateManager.create(IMAGE_MANIFEST);
  const imageMps = await WorkflowTemplateManager.create(IMAGE_MANIFEST, { platform: 'mps' });
  const kreaBefore = (await imageCuda.getTemplate('krea2_turbo_fp8_scaled')).graph as Record<string, Record<string, any>>;
  const kreaAfter = (await imageMps.getTemplate('krea2_turbo_fp8_scaled')).graph as Record<string, Record<string, any>>;
  assert.deepEqual(Object.keys(kreaAfter).sort(), Object.keys(kreaBefore).sort(), 'krea2: node ids preserved');
  assert.equal(kreaAfter['46'].class_type, 'UNETLoader', 'krea2: transformer keeps the core UNETLoader');
  assert.equal(kreaAfter['46'].inputs.unet_name, 'krea2_turbo_fp16.safetensors', 'krea2: fp16 transformer');
  assert.equal(kreaAfter['46'].inputs.weight_dtype, 'default', 'krea2: weight_dtype kept for the core loader');
  assert.equal(kreaAfter['39'].class_type, 'CLIPLoader', 'krea2: text encoder keeps the core CLIPLoader');
  assert.equal(kreaAfter['39'].inputs.clip_name, 'qwen3vl_4b_bf16.safetensors', 'krea2: bf16 text encoder');
  assert.equal(kreaAfter['39'].inputs.type, 'krea2');
  assert.equal(kreaAfter['39'].inputs.device, 'default', 'krea2: device kept for the core loader');

  const kreaPrompt = buildWorkflowPrompt(
    job('krea2_turbo_fp8_scaled', { loras: ['krea2-filter-bypass-3'], loraStrengths: [1] }),
    await imageMps.getTemplate('krea2_turbo_fp8_scaled'),
    {},
  ).prompt as Record<string, Record<string, any>>;
  assert.ok(
    Object.values(kreaPrompt).some((node) => node.class_type === 'LoraLoaderModelOnly' && node.inputs.model[0] === '46'),
    'krea2: LoRA injection still chains off the bf16 UNETLoader',
  );

  // Dark Beast Krea 2 is the same Krea 2 family: fp8 transformer -> bf16 copy,
  // core loaders kept, and the identity-edit LoRA chain + Krea2Edit nodes untouched.
  const darkBefore = (await imageCuda.getTemplate('dark_beast_krea2_fp8')).graph as Record<string, Record<string, any>>;
  const darkAfter = (await imageMps.getTemplate('dark_beast_krea2_fp8')).graph as Record<string, Record<string, any>>;
  assert.deepEqual(Object.keys(darkAfter).sort(), Object.keys(darkBefore).sort(), 'dark beast: node ids preserved');
  assert.equal(darkAfter['46'].class_type, 'UNETLoader', 'dark beast: transformer keeps the core UNETLoader');
  assert.equal(darkAfter['46'].inputs.unet_name, 'dark_beast_krea2_fp16.safetensors', 'dark beast: fp16 transformer');
  assert.equal(darkAfter['46'].inputs.weight_dtype, 'default', 'dark beast: weight_dtype kept');
  assert.equal(darkAfter['39'].inputs.clip_name, 'qwen3vl_4b_bf16.safetensors', 'dark beast: bf16 text encoder');
  assert.equal(darkAfter['40'].inputs.vae_name, 'krea2RealVae_v10.safetensors', 'dark beast: VAE untouched');

  for (const workflowId of ['krea2_identity_edit_v1_2', 'dark_beast_krea2_identity_edit_v1_2', 'krea2_identity_edit_sogni_v0_3_alpha'] as WorkflowId[]) {
    const before = (await imageCuda.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    const after = (await imageMps.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${workflowId}: node ids preserved`);
    assert.equal(after['46'].class_type, 'UNETLoader', `${workflowId}: core UNETLoader kept`);
    assert.match(after['46'].inputs.unet_name, /^(krea2_turbo|dark_beast_krea2)_fp16\.safetensors$/, `${workflowId}: fp16 transformer`);
    assert.equal(after['39'].inputs.clip_name, 'qwen3vl_4b_bf16.safetensors', `${workflowId}: bf16 text encoder`);
    assert.deepEqual(after['71'], before['71'], `${workflowId}: identity-edit LoRA node untouched`);
    assert.deepEqual(after['79'], before['79'], `${workflowId}: Krea2EditModelPatch untouched`);
    assert.deepEqual(after['42'], before['42'], `${workflowId}: Krea2EditGroundedEncode untouched`);
  }

  // One Obsession is a single fp16 checkpoint: nothing to substitute on mps.
  const obsessionBefore = (await imageCuda.getTemplate('one_obsession_v22_fp16')).graph;
  const obsessionAfter = (await imageMps.getTemplate('one_obsession_v22_fp16')).graph;
  assert.deepEqual(obsessionAfter, obsessionBefore, 'one obsession: fp16 checkpoint template identical on mps');

  // Dark Beast shares the Krea 2 loaders; identity edit keeps its LoRA + patch nodes;
  // One Obsession is a single fp16 checkpoint and needs no substitution at all.
  const dbAfter = (await imageMps.getTemplate('dark_beast_krea2_fp8')).graph as Record<string, Record<string, any>>;
  assert.equal(dbAfter['46'].class_type, 'UNETLoader', 'dark beast: core UNETLoader kept');
  assert.equal(dbAfter['46'].inputs.unet_name, 'dark_beast_krea2_fp16.safetensors', 'dark beast: fp16 transformer');
  assert.equal(dbAfter['39'].inputs.clip_name, 'qwen3vl_4b_bf16.safetensors', 'dark beast: bf16 text encoder');
  for (const workflowId of ['krea2_identity_edit_v1_2', 'dark_beast_krea2_identity_edit_v1_2', 'krea2_identity_edit_sogni_v0_3_alpha'] as WorkflowId[]) {
    const before = (await imageCuda.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    const after = (await imageMps.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${workflowId}: node ids preserved`);
    assert.match(after['46'].inputs.unet_name, /^(krea2_turbo_fp16|dark_beast_krea2_fp16)\.safetensors$/, `${workflowId}: fp16 transformer`);
    assert.deepEqual(after['71'], before['71'], `${workflowId}: identity-edit LoRA node untouched`);
    assert.deepEqual(after['79'], before['79'], `${workflowId}: Krea2EditModelPatch untouched`);
    assert.deepEqual(after['42'], before['42'], `${workflowId}: Krea2EditGroundedEncode untouched`);
  }
  const obsBefore = (await imageCuda.getTemplate('one_obsession_v22_fp16')).graph;
  const obsAfter = (await imageMps.getTemplate('one_obsession_v22_fp16')).graph;
  assert.deepEqual(obsAfter, obsBefore, 'one obsession: fp16 checkpoint template identical on mps');

  // A cuda manager built from the same manifests is untouched.
  const wanCuda = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json', { platform: 'mps' });
  for (const workflowId of wanCuda.listWorkflowIds()) {
    const graph = (await wanCuda.getTemplate(workflowId)).graph as Record<string, Record<string, any>>;
    assert.ok(
      Object.values(graph).every((node) => node.class_type !== 'UnetLoaderGGUF' && node.class_type !== 'CLIPLoaderGGUF'),
      `${workflowId}: Wan templates have no mps substitutions yet and stay as shipped`,
    );
  }

  // -------------------------------------------------------------------------
  // Catalog rewrite
  // -------------------------------------------------------------------------
  const catalog: WorkflowConfig = {
    lastUpdated: '2026-08-21',
    downloads: {
      'minimax-h3-shared': {
        description: 'shared',
        minVramGB: 32,
        files: [
          {
            tensorFile: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
            description: 'MiniMax H3 Qwen3-VL 32B NVFP4 AWQ text encoder',
            destinationFolder: 'models/text_encoders',
            tensorDownload: 'https://cdn.sogni.ai/x/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
            bytes: 1,
            bytesExact: true,
            sha256: 'a'.repeat(64),
          },
          {
            tensorFile: 'minimax_h3_video_vae_fp16.safetensors',
            destinationFolder: 'models/vae',
            tensorDownload: 'https://cdn.sogni.ai/x/minimax_h3_video_vae_fp16.safetensors',
            bytes: 2,
            sha256: 'b'.repeat(64),
          },
        ],
      },
      'minimax-h3-fl2va-fp8': {
        description: 'fl2va',
        minVramGB: 32,
        files: [
          {
            tensorFile: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors',
            destinationFolder: 'ComfyUI/models/diffusion_models',
            tensorDownload: 'https://cdn.sogni.ai/x/minimax_h3_fl2va_pruned_fp8_scaled.safetensors',
            bytes: 3,
            bytesExact: true,
            sha256: 'c'.repeat(64),
          },
        ],
      },
      krea2_turbo_fp8_scaled: {
        description: 'krea2',
        minVramGB: 16,
        files: [
          {
            tensorFile: 'krea2_turbo_fp8_scaled.safetensors',
            destinationFolder: 'models/diffusion_models',
            tensorDownload: 'https://cdn.sogni.ai/x/krea2_turbo_fp8_scaled.safetensors',
            bytes: 4,
            sha256: 'd'.repeat(64),
          },
          {
            tensorFile: 'qwen3vl_4b_fp8_scaled.safetensors',
            destinationFolder: 'models/text_encoders',
            tensorDownload: 'https://cdn.sogni.ai/x/qwen3vl_4b_fp8_scaled.safetensors',
            bytes: 5,
            sha256: 'e'.repeat(64),
          },
          {
            tensorFile: 'wan_2.1_vae.safetensors',
            destinationFolder: 'models/vae',
            tensorDownload: 'https://cdn.sogni.ai/x/wan_2.1_vae.safetensors',
            bytes: 6,
            sha256: 'f'.repeat(64),
          },
        ],
      },
    },
    workflowDependencies: {
      'minimax-h3-fl2va-fp8_t2v': ['minimax-h3-shared', 'minimax-h3-fl2va-fp8'],
      krea2_turbo_fp8_scaled: ['krea2_turbo_fp8_scaled'],
    },
  };

  const cudaCatalog = clone(catalog);
  assert.deepEqual(applyPlatformCatalogOverrides(cudaCatalog, 'cuda'), [], 'cuda catalog is untouched');
  assert.deepEqual(cudaCatalog, catalog);

  const mpsCatalog = clone(catalog);
  const catalogApplied = applyPlatformCatalogOverrides(mpsCatalog, 'mps');
  assert.deepEqual(
    catalogApplied.map((entry) => `${entry.groupKey}:${entry.from.tensorFile}->${entry.to.tensorFile}`).sort(),
    [
      'krea2_turbo_fp8_scaled:krea2_turbo_fp8_scaled.safetensors->krea2_turbo_fp16.safetensors',
      'krea2_turbo_fp8_scaled:qwen3vl_4b_fp8_scaled.safetensors->qwen3vl_4b_bf16.safetensors',
      'minimax-h3-fl2va-fp8:minimax_h3_fl2va_pruned_fp8_scaled.safetensors->minimax_h3_fl2va_pruned_int8_convrot.safetensors',
      'minimax-h3-shared:qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors->qwen3vl_32b_minimax_h3_int8_convrot.safetensors',
    ],
    'every fp8/nvfp4 catalog file is replaced, nothing else is',
  );
  const allFiles = Object.values(mpsCatalog.downloads).flatMap((group) => group.files.map((file) => file.tensorFile));
  for (const override of getPlatformLoaderOverrides('mps')) {
    assert.equal(allFiles.includes(override.from.file), false, `${override.from.file} no longer appears in the catalog`);
  }
  const fl2va = mpsCatalog.downloads['minimax-h3-fl2va-fp8'].files[0];
  assert.deepEqual(
    fl2va,
    {
      tensorFile: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
      destinationFolder: 'models/diffusion_models',
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors',
      bytes: 20970379616,
      bytesExact: true,
      sha256: 'e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a',
      description: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors (mps replacement for minimax_h3_fl2va_pruned_fp8_scaled.safetensors)',
    },
    'the replacement descriptor carries the override url/bytes/folder and digest',
  );
  assert.equal(fl2va.sha256, 'e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a', 'the verified int8 digest replaces the fp8 one');
  const textEncoder = mpsCatalog.downloads['minimax-h3-shared'].files[0];
  assert.equal(textEncoder.bytes, 27141342152);
  assert.equal(textEncoder.destinationFolder, 'models/text_encoders');
  assert.match(textEncoder.description!, /^MiniMax H3 Qwen3-VL 32B NVFP4 AWQ text encoder \(mps replacement/);
  assert.deepEqual(mpsCatalog.downloads['minimax-h3-shared'].files[1], catalog.downloads['minimax-h3-shared'].files[1], 'VAE untouched');
  assert.deepEqual(mpsCatalog.downloads.krea2_turbo_fp8_scaled.files[2], catalog.downloads.krea2_turbo_fp8_scaled.files[2], 'shared VAE untouched');
  assert.equal(mpsCatalog.downloads['minimax-h3-shared'].minVramGB, 32, 'group metadata is preserved');
  assert.deepEqual(mpsCatalog.workflowDependencies, catalog.workflowDependencies, 'dependencies are untouched');

  // Every template substitution has a matching catalog substitution, so the
  // downloaded file is always the one the graph names.
  for (const override of getPlatformLoaderOverrides('mps')) {
    assert.ok(override.download.bytes > 0, `${override.to.file}: exact byte count recorded`);
    assert.match(override.download.tensorDownload, /^https:\/\//, `${override.to.file}: absolute download url`);
    assert.match(override.download.destinationFolder, /^models\/(diffusion_models|text_encoders)$/);
    assert.equal(override.download.tensorDownload.endsWith(`/${override.to.file}`), true, `${override.to.file}: url names the file`);
  }

  console.log('Platform loader/catalog override tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
