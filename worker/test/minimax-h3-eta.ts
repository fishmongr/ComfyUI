import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createETAState,
  getBenchmarkStorage,
  getInitialETAEstimate,
  initializeETASystem,
  shutdownETASystem,
} from '../src/eta.js';
import { getWorkflowReferenceRenderSeconds } from '../src/etaBenchmark.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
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

function initialSeconds(workflowId: WorkflowId, frames = H3_DEFAULTS.frames, sampler?: string): number {
  const workflowDefaults = workflowId === 'minimax-h3-ref2va-fp8_r2v_turbo'
    ? { width: 960, height: 544, steps: 4 }
    : H3_DEFAULTS;
  const state = createETAState(
    workflowId,
    `eta-${workflowId}-${frames}-${sampler ?? 'default'}`,
    { ...workflowDefaults, frames, sampler },
    true,
  );
  const estimate = getInitialETAEstimate(state);
  assert.equal(state.initialETASeconds, estimate.etaSeconds, `${workflowId} state and emitted ETA agree`);
  return estimate.etaSeconds;
}

/**
 * Every H3 workflow the worker can run, read from the manifest rather than
 * hand-listed: a mode missing from WORKFLOW_REFERENCE_RENDER_BENCHMARKS does not
 * fail loudly, it silently falls back to the generic Wan-era per-step prior,
 * which under-estimates H3 by more than an order of magnitude. r2v shipped that
 * way until it was caught. Deriving the list means registering a new H3 mode
 * automatically puts it under this guard.
 */
const manifestManager = await WorkflowTemplateManager.create('../workflows/minimax-h3/manifest.json');
const H3_WORKFLOWS = manifestManager.listWorkflowIds() as WorkflowId[];
assert(H3_WORKFLOWS.length >= 4, 'the H3 manifest registers every mode under test');

await withGpu('NVIDIA GeForce RTX 5090', async () => {
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_t2v'), 366, 'T2V uses the measured 5090 reference');
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_i2v'), 411, 'I2V uses the measured 5090 reference');
  assert.equal(initialSeconds('minimax-h3-fl2va-fp8_flf2v'), 545, 'FLF2V uses the measured 5090 reference');
  assert.equal(initialSeconds('minimax-h3-ref2va-fp8_r2v'), 545, 'R2V is seeded from the FLF2V reference');
  assert.equal(
    initialSeconds('minimax-h3-ref2va-fp8_r2v_turbo'),
    79,
    'Ref2VA Turbo uses the declared upstream-default derived canary prior',
  );

  // Guard the whole family, not just the modes that exist today. Magnitude alone
  // cannot do this any more - the 4-step turbo modes are legitimately faster than
  // the old "3x the Wan prior" floor - so require the entry itself and require the
  // emitted ETA to be that entry rather than anything the fallback could produce.
  const wanPrior = initialSeconds('wan_v2.2-14b-fp8_t2v');
  for (const workflowId of H3_WORKFLOWS) {
    const reference = getWorkflowReferenceRenderSeconds(workflowId);
    assert(
      reference !== null,
      `${workflowId} has no entry in WORKFLOW_REFERENCE_RENDER_BENCHMARKS, so it falls ` +
      'through to the generic Wan-era per-step prior, which under-estimates H3 by more ' +
      'than an order of magnitude -- add it',
    );
    assert.equal(
      initialSeconds(workflowId),
      Math.round(reference),
      `${workflowId} emits its own measured reference at the default geometry`,
    );
  }

  // Frame scaling must be linear and must actually bite: a 15s job is ~3x a 5s job.
  for (const workflowId of H3_WORKFLOWS) {
    const short = initialSeconds(workflowId, 124);
    const long = initialSeconds(workflowId, 362);
    const ratio = long / short;
    assert(
      Math.abs(ratio - 362 / 124) < 0.05,
      `${workflowId} must scale linearly with frames (got ${ratio.toFixed(3)}x for 362/124 frames)`,
    );
  }

  assert(wanPrior > 0 && wanPrior < 100, 'the H3 prior does not alter existing WAN estimates');

  const benchmarkStorage = getBenchmarkStorage();
  assert(benchmarkStorage, 'ETA benchmark storage is initialized');
  await benchmarkStorage.recordJobPerformance({
    jobId: 'turbo-euler-history',
    workflowId: 'minimax-h3-fl2va-fp8_t2v_turbo',
    gpuModel: 'RTX 5090',
    resolution: { width: 1344, height: 768 },
    frames: 124,
    stepsPerPhase: 4,
    phases: 1,
    sampler: 'euler',
    actualMsPerStep: 10_000,
    totalInferenceSeconds: 40,
    timestamp: Date.now(),
    wasColdStart: true,
  });
  const eulerStepPrior = benchmarkStorage.getBaselineMsPerStep(
    'minimax-h3-fl2va-fp8_t2v_turbo',
    { width: 1344, height: 768, frames: 124, sampler: 'euler' },
  );
  const erSdeStepPrior = benchmarkStorage.getBaselineMsPerStep(
    'minimax-h3-fl2va-fp8_t2v_turbo',
    { width: 1344, height: 768, frames: 124, sampler: 'er_sde' },
  );
  assert(
    eulerStepPrior > erSdeStepPrior,
    'sampler-specific step history does not leak from Euler into ER-SDE progress estimates',
  );
  assert.equal(
    initialSeconds('minimax-h3-fl2va-fp8_t2v_turbo', 124, 'euler'),
    40,
    'Euler reuses only measured Euler history',
  );
  assert.equal(
    initialSeconds('minimax-h3-fl2va-fp8_t2v_turbo', 124, 'ER SDE'),
    100,
    'ER-SDE ignores Euler history and retains its own reference until measured',
  );
});

await withGpu('NVIDIA RTX PRO 6000 Blackwell Workstation Edition', async () => {
  assert.equal(
    initialSeconds('minimax-h3-fl2va-fp8_i2v', 362),
    1030,
    '15-second I2V matches the measured production RTX PRO 6000 render',
  );
});

await withGpu('NVIDIA RTX PRO 5000 Blackwell', async () => {
  assert.equal(
    initialSeconds('minimax-h3-fl2va-fp8_t2v_turbo'),
    104,
    'Turbo T2V matches the measured production 1.0.164 RTX PRO 5000 render instead of the 3x unknown-GPU fallback',
  );
});

console.log('MiniMax H3 ETA benchmark tests passed.');
