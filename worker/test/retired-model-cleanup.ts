import { filterRetiredModelFiles, type WorkflowConfig } from '../src/workflows/configLoader.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('ASSERT FAILED: ' + message);
}

function main() {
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

  console.log('=== retired model inventory filtering test: PASSED ===');
}

main();
