/**
 * Offline regression tests for NVIDIA VRAM classification.
 *
 * Run: npm run test:hardware-vram
 */
import assert from 'node:assert/strict';

import {
  filterWorkflowsForHardware,
  isWorkflowSupportedOnHardware,
  resolveEffectiveNvidiaVramGB,
} from '../src/hardware.js';

assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA GB10', null, 122),
  122,
  'GB10 should use system RAM as effective unified memory',
);
assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA DGX Spark', null, 122),
  122,
  'DGX Spark should be recognized case-insensitively by product name',
);
assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA GeForce RTX 5090', null, 128),
  null,
  'a discrete GPU with unparseable VRAM must not inherit system RAM',
);
assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA H100 80GB HBM3', null, 256),
  null,
  'a datacenter GPU with unparseable VRAM must remain unknown',
);
assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA GB100', null, 256),
  null,
  'a different GB-series identifier must not be mistaken for GB10',
);
assert.equal(
  resolveEffectiveNvidiaVramGB('NVIDIA GB10', 120, 122),
  120,
  'an explicit nvidia-smi VRAM value must always win',
);

const ltxV2vIds = [
  'ltx23-22b-fp8_v2v_distilled',
  'ltx23-22b-fp8_v2v_dev',
  'ltx25-22b-int8_v2v_distilled',
  'ltx25-22b-int8_v2v_dev',
] as const;
for (const workflowId of ltxV2vIds) {
  assert.equal(
    isWorkflowSupportedOnHardware(workflowId, 'NVIDIA GB10'),
    false,
    `${workflowId} must not be advertised on Spark without controlnet_aux`,
  );
}
assert.deepEqual(
  filterWorkflowsForHardware(
    ['ltx25-22b-int8_i2v_distilled', ...ltxV2vIds],
    'NVIDIA DGX Spark',
  ),
  ['ltx25-22b-int8_i2v_distilled'],
  'Spark filtering must remove every aggregate LTX V2V ID',
);
assert.equal(
  isWorkflowSupportedOnHardware('ltx25-22b-int8_v2v_distilled', 'NVIDIA GeForce RTX 4090'),
  true,
  'x86 CUDA workers retain LTX V2V support',
);

console.log('NVIDIA VRAM and workflow eligibility classification tests passed');
