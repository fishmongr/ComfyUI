import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PhysicalGpuSnapshot {
  memoryUsedMiB: number;
  memoryTotalMiB: number;
  utilizationPercent: number;
}

export interface GpuDrainConfig {
  timeoutMs: number;
  pollIntervalMs: number;
  stableSampleCount: number;
  memoryBaselineToleranceMiB: number;
  idleMemoryCeilingMiB: number;
  idleMemoryFraction: number;
  utilizationCeilingPercent: number;
  utilizationBaselineTolerancePercent: number;
}

export const DEFAULT_GPU_DRAIN_CONFIG: Readonly<GpuDrainConfig> = Object.freeze({
  timeoutMs: 45_000,
  pollIntervalMs: 2_000,
  stableSampleCount: 3,
  memoryBaselineToleranceMiB: 1_024,
  idleMemoryCeilingMiB: 4_096,
  idleMemoryFraction: 0.2,
  utilizationCeilingPercent: 10,
  utilizationBaselineTolerancePercent: 5,
});

export interface GpuDrainThresholds {
  memoryUsedMiB: number;
  utilizationPercent: number;
}

export interface GpuDrainResult {
  drained: boolean;
  stableSamples: number;
  thresholds: GpuDrainThresholds | null;
  lastSnapshot: PhysicalGpuSnapshot | null;
}

function parseMetric(value: string): number | null {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parse and aggregate every GPU visible inside the worker container. */
export function parseNvidiaSmiSnapshot(output: string): PhysicalGpuSnapshot | null {
  let memoryUsedMiB = 0;
  let memoryTotalMiB = 0;
  let utilizationPercent = 0;
  let gpuCount = 0;

  for (const line of output.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [usedRaw, totalRaw, utilizationRaw] = line.split(',');
    if (usedRaw === undefined || totalRaw === undefined || utilizationRaw === undefined) return null;
    const used = parseMetric(usedRaw);
    const total = parseMetric(totalRaw);
    const utilization = parseMetric(utilizationRaw);
    if (used === null || total === null || utilization === null) return null;
    memoryUsedMiB += used;
    memoryTotalMiB += total;
    utilizationPercent = Math.max(utilizationPercent, utilization);
    gpuCount++;
  }

  if (gpuCount === 0 || memoryTotalMiB <= 0) return null;
  return { memoryUsedMiB, memoryTotalMiB, utilizationPercent };
}

/** Read physical VRAM and utilization instead of relying on ComfyUI queue state. */
export async function readPhysicalGpuSnapshot(): Promise<PhysicalGpuSnapshot | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=memory.used,memory.total,utilization.gpu',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 5_000, maxBuffer: 64 * 1024 },
    );
    return parseNvidiaSmiSnapshot(stdout);
  } catch {
    return null;
  }
}

export function getGpuDrainThresholds(
  snapshot: PhysicalGpuSnapshot,
  baseline: PhysicalGpuSnapshot | null,
  config: Readonly<GpuDrainConfig> = DEFAULT_GPU_DRAIN_CONFIG,
): GpuDrainThresholds {
  const absoluteIdleCeiling = Math.max(
    config.idleMemoryCeilingMiB,
    snapshot.memoryTotalMiB * config.idleMemoryFraction,
  );
  const baselineCeiling = baseline
    ? baseline.memoryUsedMiB + config.memoryBaselineToleranceMiB
    : absoluteIdleCeiling;

  return {
    // /free unloads every model, so a polluted pre-job baseline is never enough
    // by itself: the post-interrupt state must also look like an idle GPU.
    memoryUsedMiB: Math.min(baselineCeiling, absoluteIdleCeiling),
    utilizationPercent: Math.max(
      config.utilizationCeilingPercent,
      (baseline?.utilizationPercent ?? 0) + config.utilizationBaselineTolerancePercent,
    ),
  };
}

export function isGpuDrained(
  snapshot: PhysicalGpuSnapshot,
  baseline: PhysicalGpuSnapshot | null,
  config: Readonly<GpuDrainConfig> = DEFAULT_GPU_DRAIN_CONFIG,
): boolean {
  const thresholds = getGpuDrainThresholds(snapshot, baseline, config);
  return snapshot.memoryUsedMiB <= thresholds.memoryUsedMiB
    && snapshot.utilizationPercent <= thresholds.utilizationPercent;
}

export async function waitForGpuDrain(
  baseline: PhysicalGpuSnapshot | null,
  config: Readonly<GpuDrainConfig> = DEFAULT_GPU_DRAIN_CONFIG,
  readSnapshot: () => Promise<PhysicalGpuSnapshot | null> = readPhysicalGpuSnapshot,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<GpuDrainResult> {
  const deadline = Date.now() + config.timeoutMs;
  let stableSamples = 0;
  let lastSnapshot: PhysicalGpuSnapshot | null = null;

  while (Date.now() <= deadline) {
    lastSnapshot = await readSnapshot();
    if (lastSnapshot && isGpuDrained(lastSnapshot, baseline, config)) {
      stableSamples++;
      if (stableSamples >= config.stableSampleCount) {
        return {
          drained: true,
          stableSamples,
          thresholds: getGpuDrainThresholds(lastSnapshot, baseline, config),
          lastSnapshot,
        };
      }
    } else {
      stableSamples = 0;
    }

    if (Date.now() >= deadline) break;
    await sleep(Math.min(config.pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  return {
    drained: false,
    stableSamples,
    thresholds: lastSnapshot ? getGpuDrainThresholds(lastSnapshot, baseline, config) : null,
    lastSnapshot,
  };
}
