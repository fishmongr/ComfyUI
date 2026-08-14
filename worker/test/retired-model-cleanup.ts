import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkerConfig } from '../src/config.js';
import {
  filterRetiredModelFiles,
  WorkflowConfigLoader,
  type WorkflowConfig,
} from '../src/workflows/configLoader.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ASSERT FAILED: ' + message);
}

type Fixture = readonly [relativePath: string, contents: string];

function writeFixture(comfyRoot: string, [relativePath, contents]: Fixture): string {
  const localPath = path.join(comfyRoot, relativePath);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, contents);
  return localPath;
}

function main() {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-retired-model-cleanup-'));
  const comfyRoot = path.join(fixtureRoot, 'opt', 'comfy');
  const modelsVolumeRoot = path.join(fixtureRoot, 'data-models');
  fs.mkdirSync(comfyRoot, { recursive: true });
  fs.mkdirSync(modelsVolumeRoot, { recursive: true });
  fs.symlinkSync(
    modelsVolumeRoot,
    path.join(comfyRoot, 'models'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const retiredFixtures: Fixture[] = [
    ['models/loras/minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors', 'retired-h3-v0.1'],
    ['models/loras/krea2_identity_edit_sogni_v0_1_alpha.safetensors', 'retired-v0.1'],
    ['models/loras/krea2_identity_edit_sogni_v0_2_alpha.safetensors', 'retired-v0.2'],
    ['models/diffusion_models/flux2_dev_fp8mixed.safetensors', 'retired-flux2-diffusion'],
    ['models/text_encoders/mistral_3_small_flux2_fp8.safetensors', 'retired-flux2-text-encoder'],
    ['models/vae/flux2-vae.safetensors', 'retired-flux2-vae'],
    ['models/diffusion_models/flux1-krea-dev_fp8_scaled.safetensors', 'retired-flux1-krea'],
    ['models/diffusion_models/wan_animate_2_int8_convrot.safetensors', 'retired-wan-animate-2'],
    [
      'models/diffusion_models/wan_animate_2_distill_int8_convrot.safetensors',
      'retired-wan-animate-2-distill',
    ],
    ['models/vae/Wan2_1_VAE_bf16.safetensors', 'retired-wan-animate-2-vae'],
  ];

  // Enumerate every model-volume asset used by the existing Wan 2.2 T2V,
  // I2V, S2V, and Wan Animate v1 dependency groups. Cleanup is exact and must
  // never infer targets from a Wan prefix, catalog drift, or nearby filenames.
  const preservedRelativePaths = [
    'models/vae/wan_2.1_vae.safetensors',
    'models/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
    'models/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors',
    'models/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors',
    'models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_high_noise.safetensors',
    'models/loras/wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors',
    'models/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors',
    'models/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors',
    'models/clip_vision/clip_vision_h.safetensors',
    'models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors',
    'models/loras/wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors',
    'models/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors',
    'models/audio_encoders/wav2vec2_large_english_fp16.safetensors',
    'models/diffusion_models/Wan2_2-Animate-14B_fp8_e4m3fn_scaled_KJ.safetensors',
    'models/loras/lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors',
    'models/loras/WanAnimate_relight_lora_fp16.safetensors',
    'models/sam2/sam2_hiera_base_plus.safetensors',
    'custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/yolox_l.onnx',
    'custom_nodes/comfyui_controlnet_aux/ckpts/yzd-v/DWPose/dw-ll_ucoco_384_bs5.torchscript.pt',
    'models/loras/krea2_identity_edit_sogni_v0_3_alpha.safetensors',
    'models/loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
    'models/loras/krea2_identity_edit_v1_2.safetensors',
    'models/loras/dark_beast_krea2_identity_edit_v1_2.safetensors',
    'models/diffusion_models/wan_animate_2_int8_convrot.keep.safetensors',
    'models/diffusion_models/wan_animate_2_distill_int8_convrot_v2.safetensors',
    'models/vae/Wan2_1_VAE_bf16_copy.safetensors',
    'models/diffusion_models/flux2_dev_fp8mixed.keep.safetensors',
    'models/text_encoders/mistral_3_small_flux2_fp16.safetensors',
    'models/vae/flux2-vae-copy.safetensors',
    'models/diffusion_models/flux1-krea-dev_fp8_scaled_copy.safetensors',
  ] as const;

  const retiredPaths = retiredFixtures.map((fixture) => writeFixture(comfyRoot, fixture));
  const preservedPaths = preservedRelativePaths.map((relativePath) =>
    writeFixture(comfyRoot, [relativePath, 'must-be-preserved']),
  );

  try {
    const loader = new WorkflowConfigLoader({ defaultWorkflowId: undefined } as unknown as WorkerConfig);
    const first = loader.pruneRetiredModelFiles(comfyRoot);
    const expectedFreedBytes = retiredFixtures.reduce(
      (total, [, contents]) => total + Buffer.byteLength(contents),
      0,
    );

    assert(
      first.deleted === retiredFixtures.length,
      'deletes exactly ' + retiredFixtures.length + ' retired files (got ' + first.deleted + ')',
    );
    assert(
      first.freedBytes === expectedFreedBytes,
      'reports all retired file sizes (got ' + first.freedBytes + ')',
    );
    for (const retiredPath of retiredPaths) {
      assert(!fs.existsSync(retiredPath), 'removes exact retired file ' + retiredPath);
    }
    for (const preservedPath of preservedPaths) {
      assert(fs.existsSync(preservedPath), 'preserves non-retired file ' + preservedPath);
    }

    const second = loader.pruneRetiredModelFiles(comfyRoot);
    assert(second.deleted === 0, 'is idempotent when every retired file is already absent');
    assert(second.freedBytes === 0, 'reports no reclaimed bytes on an idempotent pass');
    for (const preservedPath of preservedPaths) {
      assert(fs.existsSync(preservedPath), 'idempotent pass preserves non-retired file ' + preservedPath);
    }

    const migrationConfig: WorkflowConfig = {
      lastUpdated: 'test',
      downloads: {
        'minimax-h3-fl2va-turbo-lora': {
          description: 'migration fixtures',
          files: [
            {
              tensorFile: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
              destinationFolder: 'models/loras',
              tensorDownload: 'https://example.invalid/v1',
              bytes: 1,
            },
            {
              tensorFile: 'minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors',
              destinationFolder: 'ComfyUI/models/loras',
              tensorDownload: 'https://example.invalid/v0.1',
              bytes: 1,
            },
          ],
        },
      },
      workflowDependencies: {},
    };
    assert(filterRetiredModelFiles(migrationConfig) === 1, 'filters one retired API asset');
    const migrationFiles = migrationConfig.downloads['minimax-h3-fl2va-turbo-lora'].files;
    assert(migrationFiles.length === 1, 'removes retired asset before download planning');
    assert(
      migrationFiles[0].tensorFile === 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors',
      'keeps the replacement v1.0 LoRA in the API config',
    );

    console.log('=== retired model cleanup test: PASSED ===');
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

main();
