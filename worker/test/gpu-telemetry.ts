/**
 * Offline regression tests for the rolling GPU telemetry window.
 *
 * Run: npm run test:gpu-telemetry
 */
import { GpuTelemetryRecorder, type GpuSnapshot } from '../src/support/gpuTelemetry.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function reading(index: number, temperatureC: number, memoryUsedMiB: number) {
  return {
    index,
    name: `NVIDIA GeForce RTX 5090`,
    driverVersion: '580.65.06',
    temperatureC,
    utilizationPercent: 100,
    memoryUsedMiB,
    memoryFreeMiB: 32_607 - memoryUsedMiB,
    memoryTotalMiB: 32_607,
    powerDrawW: 450,
  };
}

async function main(): Promise<void> {
  // Six hours at one sample a minute, which is the shipped default.
  const intervalMs = 60_000;
  const windowMs = 6 * 60 * 60_000;
  let clock = Date.parse('2026-08-18T00:00:00Z');
  let next: GpuSnapshot = { available: true, gpus: [reading(0, 40, 1_000)] };

  const recorder = new GpuTelemetryRecorder({
    sampleIntervalMs: intervalMs,
    windowMs,
    now: () => clock,
    collect: async () => next,
  });

  const empty = recorder.history();
  assert(empty.sampleCount === 0, 'an unsampled recorder reports an empty window');
  assert(empty.gpus.length === 0 && empty.offsetsSec.length === 0, 'an empty window carries no series');
  assert(empty.windowSec === 6 * 60 * 60, 'the window is reported in seconds for the consumer');

  // Fill well past the window so trimming is exercised.
  const totalSamples = (windowMs / intervalMs) * 2;
  for (let i = 0; i < totalSamples; i += 1) {
    next = { available: true, gpus: [reading(0, 40 + (i % 50), 1_000 + (i % 20_000))] };
    await recorder.sample();
    clock += intervalMs;
  }

  const history = recorder.history();
  assert(history.sampleCount <= windowMs / intervalMs + 2, 'the window never grows past its retention');
  assert(history.sampleCount >= windowMs / intervalMs, 'the window retains a full six hours of samples');
  assert(history.lastSampleAt !== null && history.firstSampleAt !== null, 'a populated window reports its bounds');
  assert(
    history.lastSampleAt! - history.firstSampleAt! <= windowMs,
    'the oldest retained sample is inside the retention window',
  );
  assert(history.gpus.length === 1, 'one GPU produces one series');
  const [series] = history.gpus;
  assert(series.temperatureC.length === history.sampleCount, 'each metric is aligned to the shared time axis');
  assert(history.offsetsSec.length === history.sampleCount, 'the time axis matches the sample count');
  assert(series.memoryTotalMiB === 32_607, 'total VRAM is carried once rather than per sample');
  assert(series.summary.temperatureC.max !== null && series.summary.temperatureC.max <= 89, 'summary max reflects observed values');
  assert(series.summary.temperatureC.last === series.temperatureC[series.temperatureC.length - 1], 'the summary last value is the newest sample');

  // Payload size is the reason for the columnar shape: this rides every
  // five-minute health report.
  const bytes = Buffer.byteLength(JSON.stringify(history));
  assert(bytes < 32 * 1024, `a six-hour single-GPU window stays small (was ${bytes} bytes)`);
  console.log(`✓ a six-hour window holds ${history.sampleCount} samples in ${(bytes / 1024).toFixed(1)} KB`);

  // A GPU that disappears mid-window leaves a hole rather than shifting data.
  const gapRecorder = new GpuTelemetryRecorder({
    sampleIntervalMs: intervalMs,
    windowMs,
    now: () => clock,
    collect: async () => next,
  });
  next = { available: true, gpus: [reading(0, 50, 2_000), reading(1, 55, 3_000)] };
  await gapRecorder.sample();
  clock += intervalMs;
  next = { available: true, gpus: [reading(0, 51, 2_100)] };
  await gapRecorder.sample();
  clock += intervalMs;
  next = { available: true, gpus: [reading(0, 52, 2_200), reading(1, 57, 3_300)] };
  await gapRecorder.sample();
  clock += intervalMs;

  const dual = gapRecorder.history();
  assert(dual.gpus.length === 2, 'both GPUs keep a series');
  const gpu1 = dual.gpus.find((gpu) => gpu.index === 1)!;
  assert(gpu1.temperatureC.length === 3, 'a missing GPU still occupies its slot on the shared axis');
  assert(gpu1.temperatureC[1] === null, 'the missing sample is a hole, not a shifted value');
  assert(gpu1.summary.temperatureC.avg === 56, 'summaries ignore holes rather than treating them as zero');
  console.log('✓ multi-GPU series stay aligned when a GPU drops out of a sample');

  // nvidia-smi failing must not poison the window or throw.
  const failing = new GpuTelemetryRecorder({
    sampleIntervalMs: intervalMs,
    windowMs,
    now: () => clock,
    collect: async () => ({ available: false, error: 'nvidia-smi unavailable' }),
  });
  await failing.sample();
  const failed = failing.history();
  assert(failed.sampleCount === 0, 'a failed probe records no sample');
  assert(failed.lastError === 'nvidia-smi unavailable', 'the failure reason is surfaced to the dashboard');

  const throwing = new GpuTelemetryRecorder({
    sampleIntervalMs: intervalMs,
    windowMs,
    now: () => clock,
    collect: async () => { throw new Error('probe exploded'); },
  });
  await throwing.sample();
  assert(throwing.history().lastError === 'probe exploded', 'a thrown probe is captured, not propagated');

  // A slow probe must not build a backlog of overlapping nvidia-smi execs.
  let inFlight = 0;
  let maxInFlight = 0;
  const slow = new GpuTelemetryRecorder({
    sampleIntervalMs: intervalMs,
    windowMs,
    now: () => clock,
    collect: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return { available: true, gpus: [reading(0, 60, 4_000)] };
    },
  });
  await Promise.all([slow.sample(), slow.sample(), slow.sample()]);
  assert(maxInFlight === 1, 'overlapping sample calls are dropped rather than queued');
  assert(slow.history().sampleCount === 1, 'a dropped overlapping call records no duplicate sample');
  console.log('✓ probe failures and slow probes degrade without corrupting the window');
}

void main();
