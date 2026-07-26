/**
 * Offline test for spicy (uncensored/mature) model cleanup selection.
 *
 * Verifies getSpicyExclusiveFiles() deletes files that only spicy workflows use —
 * including a shared dependency pack used ONLY by spicy workflows — while always
 * preserving any file that a non-spicy (SFW) workflow also depends on.
 */
import { WorkflowConfigLoader } from '../src/workflows/configLoader.js';
import type { WorkflowConfig, ModelFileDescriptor } from '../src/workflows/configLoader.js';
import type { WorkerConfig } from '../src/config.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function f(folder: string, name: string): ModelFileDescriptor {
  return { tensorFile: name, destinationFolder: folder, tensorDownload: `https://x/${name}`, bytes: 1 };
}

function makeLoader(config: WorkflowConfig): WorkflowConfigLoader {
  const loader = new WorkflowConfigLoader({ defaultWorkflowId: undefined } as unknown as WorkerConfig);
  (loader as unknown as { config: WorkflowConfig }).config = config;
  return loader;
}

function main() {
  // --- primary fixture: spicy files, spicy-only shared dep, SFW-shared deps ---
  const cfg = {
    lastUpdated: 'test',
    downloads: {
      spicy_ckpt: { spicy: true, files: [f('ComfyUI/models/checkpoints', 'spicy_ckpt.safetensors')] },
      // TE shared between a spicy workflow and an SFW workflow -> must be KEPT.
      shared_te: { files: [f('ComfyUI/models/text_encoders', 'shared_te.safetensors')] },
      // Non-spicy group, but ONLY a spicy workflow depends on it -> must be DELETED.
      spicy_only_vae: { files: [f('ComfyUI/models/vae', 'spicy_only_vae.safetensors')] },
      // Upscaler shared with an SFW workflow -> must be KEPT.
      upscaler_shared: { files: [f('ComfyUI/models/latent_upscale_models', 'upscaler.safetensors')] },
      sfw_ckpt: { files: [f('ComfyUI/models/checkpoints', 'sfw_ckpt.safetensors')] },
    },
    workflowDependencies: {
      spicy_wf: ['spicy_ckpt', 'shared_te', 'spicy_only_vae', 'upscaler_shared'],
      sfw_wf: ['sfw_ckpt', 'shared_te', 'upscaler_shared'],
    },
  } as unknown as WorkflowConfig;

  const del = makeLoader(cfg).getSpicyExclusiveFiles();
  const names = new Set(del.map(x => x.tensorFile));

  assert(names.has('spicy_ckpt.safetensors'), 'deletes a spicy-only checkpoint');
  assert(names.has('spicy_only_vae.safetensors'), 'deletes a dependency shared only among spicy workflows');
  assert(!names.has('shared_te.safetensors'), 'KEEPS a text encoder shared with an SFW workflow');
  assert(!names.has('upscaler.safetensors'), 'KEEPS an upscaler shared with an SFW workflow');
  assert(!names.has('sfw_ckpt.safetensors'), 'never targets an SFW-only file');
  assert(del.length === 2, `exactly 2 deletion candidates (got ${del.length}: ${[...names].join(', ')})`);
  console.log('✓ spicy-exclusive selection: deletes spicy-only files (incl. spicy-only shared deps), keeps SFW-shared');

  // --- edge: no spicy groups -> nothing to delete ---
  const noneCfg = {
    lastUpdated: 'test',
    downloads: { a: { files: [f('ComfyUI/models/checkpoints', 'a.safetensors')] } },
    workflowDependencies: { wf: ['a'] },
  } as unknown as WorkflowConfig;
  assert(makeLoader(noneCfg).getSpicyExclusiveFiles().length === 0, 'no spicy groups -> empty selection');
  console.log('✓ no spicy groups -> nothing selected');

  // --- edge: a file present in BOTH a spicy group and an SFW group is kept ---
  const dupCfg = {
    lastUpdated: 'test',
    downloads: {
      spicy_grp: { spicy: true, files: [f('ComfyUI/models/vae', 'dual.safetensors')] },
      sfw_grp: { files: [f('models/vae', 'dual.safetensors')] }, // same file, no ComfyUI/ prefix
    },
    workflowDependencies: { spicy_wf: ['spicy_grp'], sfw_wf: ['sfw_grp'] },
  } as unknown as WorkflowConfig;
  assert(
    makeLoader(dupCfg).getSpicyExclusiveFiles().length === 0,
    'a file in both a spicy and an SFW group (path normalized) is kept',
  );
  console.log('✓ path-normalized dedup: file in both spicy+SFW groups is kept');

  console.log('\n=== spicy cleanup tests: ALL PASSED ===');
}

main();
