import type { WorkflowId } from '../src/types.js';
import { isImageWorkflow, isKrea2IdentityEditWorkflow } from '../src/types.js';
import { validateLoras } from '../src/workflows/builder.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const supportedIdentityWorkflows: WorkflowId[] = [
  'krea2_identity_edit_v1_2',
  'krea2_identity_edit_sogni_v0_3_alpha',
  'dark_beast_krea2_identity_edit_v1_2',
];

for (const workflowId of supportedIdentityWorkflows) {
  assert(isImageWorkflow(workflowId), `${workflowId} remains an image workflow`);
  assert(isKrea2IdentityEditWorkflow(workflowId), `${workflowId} uses Identity Edit variants`);
  validateLoras(['test-extra-lora.safetensors'], workflowId);
}

const unsupportedIdentityWorkflows = [
  'krea2_identity_edit_sogni_v0_1_alpha',
  'krea2_identity_edit_sogni_v0_2_alpha',
  'dark_beast_krea2_identity_edit_sogni_v0_2_alpha',
];

for (const workflowId of unsupportedIdentityWorkflows) {
  assert(
    !isKrea2IdentityEditWorkflow(workflowId as WorkflowId),
    `${workflowId} is not a supported Identity Edit workflow`,
  );
  let rejected = false;
  try {
    validateLoras(['test-extra-lora.safetensors'], workflowId);
  } catch {
    rejected = true;
  }
  assert(rejected, `${workflowId} cannot enter Krea LoRA injection`);
}

console.log('=== identity edit workflow id test: PASSED ===');
