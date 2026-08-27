import { filterRetiredModelFiles, type WorkflowConfig } from '../src/workflows/configLoader.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ASSERT FAILED: ' + message);
}

function main() {
  const retiredFiles = [
    ['models/loras', 'minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy.safetensors'],
    ['models/loras', 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'],
    ['models/loras', 'minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors'],
    ['models/loras', 'krea2_identity_edit_sogni_v0_1_alpha.safetensors'],
    ['models/loras', 'krea2_identity_edit_sogni_v0_2_alpha.safetensors'],
    ['models/diffusion_models', 'flux2_dev_fp8mixed.safetensors'],
    ['models/text_encoders', 'mistral_3_small_flux2_fp8.safetensors'],
    ['models/vae', 'flux2-vae.safetensors'],
    ['models/diffusion_models', 'flux1-krea-dev_fp8_scaled.safetensors'],
    ['models/diffusion_models', 'wan_animate_2_int8_convrot.safetensors'],
    ['models/diffusion_models', 'wan_animate_2_distill_int8_convrot.safetensors'],
    ['models/vae', 'Wan2_1_VAE_bf16.safetensors'],
  ] as const;
  const retainedFiles = [
    ['models/loras', 'minimax_h3_fl2v_turbo_4step_v1.1_768p_comfyui_bf16.safetensors'],
    ['models/loras', 'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors'],
    ['models/diffusion_models', 'flux2_dev_fp8mixed.keep.safetensors'],
    ['models/vae', 'Wan2_1_VAE_bf16_copy.safetensors'],
  ] as const;

  const migrationConfig: WorkflowConfig = {
    lastUpdated: 'test',
    downloads: {
      migration: {
        description: 'retired model migration fixtures',
        files: [...retiredFiles, ...retainedFiles].map(([destinationFolder, tensorFile], index) => ({
          tensorFile,
          destinationFolder: index % 2 === 0 ? destinationFolder : `ComfyUI/${destinationFolder}`,
          tensorDownload: `https://example.invalid/${tensorFile}`,
          bytes: 1,
        })),
      },
    },
    workflowDependencies: {},
  };

  assert(
    filterRetiredModelFiles(migrationConfig) === retiredFiles.length,
    'filters every explicitly retired API asset',
  );
  const migrationFiles = migrationConfig.downloads.migration.files;
  assert(migrationFiles.length === retainedFiles.length, 'keeps only non-retired assets');
  for (const [, tensorFile] of retainedFiles) {
    assert(
      migrationFiles.some((file) => file.tensorFile === tensorFile),
      `preserves non-retired asset ${tensorFile}`,
    );
  }

  assert(filterRetiredModelFiles(migrationConfig) === 0, 'is idempotent after retired assets are filtered');

  console.log('=== retired model inventory filtering test: PASSED ===');
}

main();
