/**
 * Offline regression tests for NVIDIA VRAM classification.
 *
 * Run: npm run test:hardware-vram
 */
import assert from 'node:assert/strict';

import { resolveEffectiveNvidiaVramGB } from '../src/hardware.js';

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

console.log('NVIDIA VRAM classification tests passed');
