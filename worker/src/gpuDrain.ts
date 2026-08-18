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

/**
 * The device this worker renders on, as an `nvidia-smi --id` selector.
 *
 * A multi-GPU host hands every card to each worker container and pins the worker
 * to one of them with CUDA_VISIBLE_DEVICES. That pinning binds torch, but not
 * nvidia-smi, so an unscoped query also reports the cards sibling workers are
 * rendering on: their VRAM lands in the aggregated total and their load becomes
 * this snapshot's utilization, which no amount of local cleanup can bring down.
 *
 * Returns null when the variable is unset or names several devices, leaving the
 * aggregate reading in place — that is the correct view when the worker really
 * does own more than one GPU.
 */
export function resolveAssignedGpuSelector(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const devices = (env.CUDA_VISIBLE_DEVICES ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
  return devices.length === 1 ? devices[0] : null;
}

/** Read physical VRAM and utilization instead of relying on ComfyUI queue state. */
export async function readPhysicalGpuSnapshot(): Promise<PhysicalGpuSnapshot | null> {
  const selector = resolveAssignedGpuSelector();
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        ...(selector === null ? [] : [`--id=${selector}`]),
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

/**
 * Drained means no CUDA work is still running, which is what makes it safe to
 * start the next job. It deliberately does not mean VRAM was returned to the
 * driver.
 *
 * PyTorch's caching allocator keeps freed blocks in a process-local pool instead
 * of returning them to the driver — true of the native backend and of
 * cudaMallocAsync alike — and nvidia-smi goes on counting that pool as used
 * memory for as long as the worker process lives. Gating on device memory
 * therefore cannot clear after a cancelled render. Measured in production on a
 * single-GPU host: 42 of 42 post-interrupt drains held 11-19 GiB with
 * utilization pinned at 0 for the full 45s window (stableSamples 0, so it never
 * once dipped under), and the worker self-terminated every time, turning one
 * artist pressing cancel into a full worker restart. The pooled VRAM is this
 * worker's own to reuse, so it cannot starve the job that follows, and genuine
 * exhaustion still arrives as an OOM that attemptOOMRecovery handles.
 *
 * Memory is still measured and reported through getGpuDrainThresholds so a real
 * leak stays visible in the logs; only utilization decides the verdict.
 */
export function isGpuDrained(
  snapshot: PhysicalGpuSnapshot,
  baseline: PhysicalGpuSnapshot | null,
  config: Readonly<GpuDrainConfig> = DEFAULT_GPU_DRAIN_CONFIG,
): boolean {
  const thresholds = getGpuDrainThresholds(snapshot, baseline, config);
  return snapshot.utilizationPercent <= thresholds.utilizationPercent;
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
