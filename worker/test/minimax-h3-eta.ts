import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createETAState,
  getInitialETAEstimate,
  initializeETASystem,
  shutdownETASystem,
} from '../src/eta.js';
import type { WorkflowId } from '../src/types.js';

const H3_DEFAULTS = {
  width: 1344,
  height: 768,
  frames: 124,
  steps: 20,
};

async function withGpu<T>(gpu: string, run: () => Promise<T>): Promise<T> {
  const benchmarkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minimax-h3-eta-'));
  try {
    await initializeETASystem(gpu, benchmarkDir);
    return await run();
  } finally {
    await shutdownETASystem();
    await fs.rm(benchmarkDir, { recursive: true, force: true });
  }
}

function initialSeconds(workflowId: WorkflowId, frames = H3_DEFAULTS.frames): number {
  const state = createETAState(
    workflowId,
    `eta-${workflowId}-${frames}`,
    { ...H3_DEFAULTS, frames },
    true,
  );
  const estimate = getInitialETAEstimate(state);
  assert.equal(state.initialETASeconds, estimate.etaSeconds, `${workflowId} state and emitted ETA agree`);
  return estimate.etaSeconds;
}

await withGpu('NVIDIA GeForce RTX 5090', async () => {
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_t2v'), 366, 'T2V uses the measured 5090 reference');
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_i2v'), 411, 'I2V uses the measured 5090 reference');
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_flf2v'), 545, 'FLF2V uses the measured 5090 reference');

  const wan = initialSeconds('wan_v2.2-14b-fp8_t2v');
  assert(wan > 0 && wan < 100, 'the H3 prior does not alter existing WAN estimates');
});

await withGpu('NVIDIA RTX PRO 6000 Blackwell Workstation Edition', async () => {
  assert.equal(
    initialSeconds('minimax-h3-fl2va-fp8_i2v', 362),
    1030,
    '15-second I2V matches the measured production RTX PRO 6000 render',
  );
});

console.log('MiniMax H3 ETA benchmark tests passed.');
