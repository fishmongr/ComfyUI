import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkerConfig } from '../src/config.js';
import { WorkflowConfigLoader } from '../src/workflows/configLoader.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function main() {
  const comfyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-retired-model-cleanup-'));
  const lorasRoot = path.join(comfyRoot, 'models', 'loras');
  fs.mkdirSync(lorasRoot, { recursive: true });

  const retiredV01 = path.join(lorasRoot, 'krea2_identity_edit_sogni_v0_1_alpha.safetensors');
  const retiredV02 = path.join(lorasRoot, 'krea2_identity_edit_sogni_v0_2_alpha.safetensors');
  const replacement = path.join(lorasRoot, 'krea2_identity_edit_sogni_v0_3_alpha.safetensors');
  const official = path.join(lorasRoot, 'krea2_identity_edit_v1_2.safetensors');
  const darkBeast = path.join(lorasRoot, 'dark_beast_krea2_identity_edit_v1_2.safetensors');
  fs.writeFileSync(retiredV01, 'retired-v0.1');
  fs.writeFileSync(retiredV02, 'retired-v0.2');
  fs.writeFileSync(replacement, 'replacement');
  fs.writeFileSync(official, 'official');
  fs.writeFileSync(darkBeast, 'dark-beast');

  try {
    const loader = new WorkflowConfigLoader({ defaultWorkflowId: undefined } as unknown as WorkerConfig);
    const first = loader.pruneRetiredModelFiles(comfyRoot);

    assert(first.deleted === 2, `deletes exactly two retired files (got ${first.deleted})`);
    assert(first.freedBytes === 24, `reports both retired file sizes (got ${first.freedBytes})`);
    assert(!fs.existsSync(retiredV01), 'removes the Sogni v0.1 Alpha LoRA');
    assert(!fs.existsSync(retiredV02), 'removes the Sogni v0.2 Alpha LoRA');
    assert(fs.existsSync(replacement), 'preserves the Sogni v0.3 Alpha LoRA');
    assert(fs.existsSync(official), 'preserves the official Krea 2 Identity Edit v1.2 LoRA');
    assert(fs.existsSync(darkBeast), 'preserves the Dark Beast Krea 2 Identity Edit v1.2 LoRA');

    const second = loader.pruneRetiredModelFiles(comfyRoot);
    assert(second.deleted === 0, 'is idempotent when the retired file is already absent');
    assert(second.freedBytes === 0, 'reports no reclaimed bytes on an idempotent pass');

    console.log('=== retired model cleanup test: PASSED ===');
  } finally {
    fs.rmSync(comfyRoot, { recursive: true, force: true });
  }
}

main();
