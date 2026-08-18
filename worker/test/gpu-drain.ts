import {
  DEFAULT_GPU_DRAIN_CONFIG,
  getGpuDrainThresholds,
  isGpuDrained,
  parseNvidiaSmiSnapshot,
  resolveAssignedGpuSelector,
  waitForGpuDrain,
  PhysicalGpuSnapshot,
} from '../src/gpuDrain.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const baseline: PhysicalGpuSnapshot = {
  memoryUsedMiB: 1_800,
  memoryTotalMiB: 32_000,
  utilizationPercent: 0,
};

const parsed = parseNvidiaSmiSnapshot('1800, 32000, 0\n');
assert(parsed?.memoryUsedMiB === 1_800, 'single-GPU memory parses');
assert(parsed?.utilizationPercent === 0, 'single-GPU utilization parses');

const aggregate = parseNvidiaSmiSnapshot('1000, 24000, 2\n1500, 24000, 7\n');
assert(aggregate?.memoryUsedMiB === 2_500, 'visible GPU memory is aggregated');
assert(aggregate?.memoryTotalMiB === 48_000, 'visible GPU capacity is aggregated');
assert(aggregate?.utilizationPercent === 7, 'highest visible GPU utilization wins');
assert(parseNvidiaSmiSnapshot('N/A, 32000, 0') === null, 'unsupported physical metrics fail closed');

assert(
  resolveAssignedGpuSelector({ CUDA_VISIBLE_DEVICES: '1' }) === '1',
  'a pinned worker scopes the query to its own GPU',
);
assert(
  resolveAssignedGpuSelector({ CUDA_VISIBLE_DEVICES: ' 0 ' }) === '0',
  'the device selector tolerates surrounding whitespace',
);
assert(
  resolveAssignedGpuSelector({ CUDA_VISIBLE_DEVICES: '0,1' }) === null,
  'a worker owning several GPUs keeps the aggregate reading',
);
assert(
  resolveAssignedGpuSelector({}) === null,
  'an unpinned worker keeps the aggregate reading',
);
assert(
  resolveAssignedGpuSelector({ CUDA_VISIBLE_DEVICES: '' }) === null,
  'an empty pin keeps the aggregate reading',
);

const thresholds = getGpuDrainThresholds(baseline, baseline);
assert(thresholds.memoryUsedMiB === 2_824, 'pre-job memory baseline receives a 1 GiB tolerance');
assert(thresholds.utilizationPercent === 10, 'idle utilization ceiling applies');
assert(
  isGpuDrained({ ...baseline, memoryUsedMiB: 2_500, utilizationPercent: 5 }, baseline),
  'low stable memory and utilization count as drained',
);
assert(
  isGpuDrained({ ...baseline, memoryUsedMiB: 31_000, utilizationPercent: 0 }, baseline),
  'VRAM still held by the cudaMallocAsync pool counts as drained once the GPU is idle',
);
assert(
  !isGpuDrained({ ...baseline, memoryUsedMiB: 2_000, utilizationPercent: 100 }, baseline),
  'active GPU never counts as drained even when memory is low',
);
assert(
  getGpuDrainThresholds({ ...baseline, memoryUsedMiB: 31_000 }, baseline).memoryUsedMiB === 2_824,
  'memory thresholds are still reported for diagnosis after the gate stopped using them',
);

const pollutedBaseline: PhysicalGpuSnapshot = {
  memoryUsedMiB: 30_000,
  memoryTotalMiB: 32_000,
  utilizationPercent: 0,
};
const pollutedThresholds = getGpuDrainThresholds(pollutedBaseline, pollutedBaseline);
assert(
  pollutedThresholds.memoryUsedMiB === 6_400,
  'absolute idle ceiling prevents a polluted pre-job baseline from passing',
);

{
  const samples: Array<PhysicalGpuSnapshot | null> = [
    { ...baseline, memoryUsedMiB: 31_000, utilizationPercent: 100 },
    baseline,
    baseline,
    baseline,
  ];
  const result = await waitForGpuDrain(
    baseline,
    { ...DEFAULT_GPU_DRAIN_CONFIG, timeoutMs: 1_000, pollIntervalMs: 0 },
    async () => samples.shift() ?? null,
    async () => undefined,
  );
  assert(result.drained, 'three consecutive idle samples prove physical drain');
  assert(result.stableSamples === 3, 'drain requires the configured stable sample count');
}

{
  const result = await waitForGpuDrain(
    baseline,
    { ...DEFAULT_GPU_DRAIN_CONFIG, timeoutMs: 0, pollIntervalMs: 0 },
    async () => null,
    async () => undefined,
  );
  assert(!result.drained, 'missing nvidia-smi telemetry fails closed');
}

console.log('=== GPU drain tests: ALL PASSED ===');
