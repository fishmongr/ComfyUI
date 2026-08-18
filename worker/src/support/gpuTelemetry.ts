import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { logger } from '../logger.js';

const execFileAsync = promisify(execFile);

const NVIDIA_SMI_TIMEOUT_MS = 5_000;

const DEFAULT_SAMPLE_INTERVAL_MS = 60_000;
const DEFAULT_WINDOW_MS = 6 * 60 * 60_000;

export interface GpuReading {
  index: number;
  name: string;
  driverVersion: string;
  temperatureC: number;
  utilizationPercent: number;
  memoryUsedMiB: number;
  memoryFreeMiB: number;
  memoryTotalMiB: number;
  powerDrawW: number;
}

export interface GpuSnapshot {
  available: boolean;
  gpus?: GpuReading[];
  error?: string;
}

/**
 * Point-in-time GPU state. Shared by the remote-support snapshot, the periodic
 * health report, and the telemetry recorder so there is exactly one nvidia-smi
 * query shape in the worker.
 */
export async function collectGpu(): Promise<GpuSnapshot> {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=index,name,driver_version,temperature.gpu,utilization.gpu,memory.used,memory.free,memory.total,power.draw',
      '--format=csv,noheader,nounits',
    ], {
      encoding: 'utf8',
      timeout: NVIDIA_SMI_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });

    const gpus = stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, name, driverVersion, temperatureC, utilizationPercent, memoryUsedMiB, memoryFreeMiB, memoryTotalMiB, powerDrawW] = line.split(',').map((part) => part.trim());
      return {
        index: Number(index),
        name,
        driverVersion,
        temperatureC: Number(temperatureC),
        utilizationPercent: Number(utilizationPercent),
        memoryUsedMiB: Number(memoryUsedMiB),
        memoryFreeMiB: Number(memoryFreeMiB),
        memoryTotalMiB: Number(memoryTotalMiB),
        powerDrawW: Number(powerDrawW),
      };
    });
    return { available: true, gpus };
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message.slice(0, 200) : 'nvidia-smi unavailable',
    };
  }
}

export interface GpuSeriesStats {
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | null;
}

export interface GpuSeries {
  index: number;
  name: string;
  memoryTotalMiB: number | null;
  /** Per-sample values, aligned to the shared `offsetsSec` array. */
  temperatureC: (number | null)[];
  utilizationPercent: (number | null)[];
  memoryUsedMiB: (number | null)[];
  powerDrawW: (number | null)[];
  summary: {
    temperatureC: GpuSeriesStats;
    utilizationPercent: GpuSeriesStats;
    memoryUsedMiB: GpuSeriesStats;
    powerDrawW: GpuSeriesStats;
  };
}

export interface GpuTelemetryHistory {
  intervalSec: number;
  windowSec: number;
  sampleCount: number;
  firstSampleAt: number | null;
  lastSampleAt: number | null;
  /** Seconds after `firstSampleAt` for each sample; gaps stay visible as jumps. */
  offsetsSec: number[];
  gpus: GpuSeries[];
  /** Set when the most recent sample attempt failed, so a dead GPU is legible. */
  lastError?: string;
}

interface Sample {
  at: number;
  byIndex: Map<number, GpuReading>;
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function summarize(values: (number | null)[]): GpuSeriesStats {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) return { min: null, max: null, avg: null, last: null };
  const sum = present.reduce((total, value) => total + value, 0);
  return {
    min: roundTo(Math.min(...present), 1),
    max: roundTo(Math.max(...present), 1),
    avg: roundTo(sum / present.length, 1),
    last: roundTo(present[present.length - 1], 1),
  };
}

function positiveEnvMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export interface GpuTelemetryRecorderOptions {
  sampleIntervalMs?: number;
  windowMs?: number;
  now?: () => number;
  collect?: () => Promise<GpuSnapshot>;
}

/**
 * Keeps a bounded rolling window of GPU temperature, VRAM, utilization, and
 * power so the dashboard can plot how a worker behaved over the last several
 * hours rather than only where it sits right now.
 *
 * The window lives entirely in this process: samples are dropped on restart,
 * which is the honest behaviour - a restarted worker is a different thermal and
 * memory story, and the boot ledger already records that the restart happened.
 */
export class GpuTelemetryRecorder {
  private readonly sampleIntervalMs: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly collect: () => Promise<GpuSnapshot>;
  private readonly maxSamples: number;
  private samples: Sample[] = [];
  private names = new Map<number, string>();
  private memoryTotals = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private sampling = false;
  private lastError: string | undefined;
  private unavailableLogged = false;

  constructor(options: GpuTelemetryRecorderOptions = {}) {
    this.sampleIntervalMs = options.sampleIntervalMs
      ?? positiveEnvMs(process.env.GPU_TELEMETRY_INTERVAL_MS, DEFAULT_SAMPLE_INTERVAL_MS, 5_000, 15 * 60_000);
    this.windowMs = options.windowMs
      ?? positiveEnvMs(process.env.GPU_TELEMETRY_WINDOW_MS, DEFAULT_WINDOW_MS, 5 * 60_000, 24 * 60 * 60_000);
    this.now = options.now ?? Date.now;
    this.collect = options.collect ?? collectGpu;
    // One spare slot so a sample that lands slightly early cannot evict a
    // still-in-window sample before the age trim runs.
    this.maxSamples = Math.ceil(this.windowMs / this.sampleIntervalMs) + 2;
  }

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => void this.sample(), this.sampleIntervalMs);
    this.timer.unref();
    logger.info('GPU telemetry recording started', {
      intervalSec: Math.round(this.sampleIntervalMs / 1000),
      windowHours: roundTo(this.windowMs / 3_600_000, 2),
    });
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Take one reading. Overlapping calls are dropped rather than queued: an
   * nvidia-smi that is slow under load must not build a backlog of execs.
   */
  async sample(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const snapshot = await this.collect();
      const at = this.now();
      if (!snapshot.available || !snapshot.gpus?.length) {
        this.lastError = snapshot.error ?? 'no GPUs reported';
        if (!this.unavailableLogged) {
          this.unavailableLogged = true;
          logger.debug('GPU telemetry unavailable', { error: this.lastError });
        }
        return;
      }
      this.lastError = undefined;
      this.unavailableLogged = false;

      const byIndex = new Map<number, GpuReading>();
      for (const gpu of snapshot.gpus) {
        if (!Number.isFinite(gpu.index)) continue;
        byIndex.set(gpu.index, gpu);
        if (gpu.name) this.names.set(gpu.index, gpu.name);
        const total = finite(gpu.memoryTotalMiB);
        if (total !== null) this.memoryTotals.set(gpu.index, total);
      }
      if (byIndex.size === 0) return;

      this.samples.push({ at, byIndex });
      this.trim(at);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 200) : String(error);
    } finally {
      this.sampling = false;
    }
  }

  private trim(now: number): void {
    const cutoff = now - this.windowMs;
    let firstKept = 0;
    while (firstKept < this.samples.length && this.samples[firstKept].at < cutoff) {
      firstKept += 1;
    }
    if (firstKept > 0) this.samples = this.samples.slice(firstKept);
    if (this.samples.length > this.maxSamples) {
      this.samples = this.samples.slice(this.samples.length - this.maxSamples);
    }
  }

  /**
   * Columnar view of the window. Values share one `offsetsSec` axis so the
   * payload stays compact (~6 KB for a 6 h single-GPU window) and a consumer can
   * plot without reconstructing timestamps per metric.
   */
  history(): GpuTelemetryHistory {
    this.trim(this.now());
    const intervalSec = Math.round(this.sampleIntervalMs / 1000);
    const windowSec = Math.round(this.windowMs / 1000);
    if (this.samples.length === 0) {
      return {
        intervalSec,
        windowSec,
        sampleCount: 0,
        firstSampleAt: null,
        lastSampleAt: null,
        offsetsSec: [],
        gpus: [],
        ...(this.lastError ? { lastError: this.lastError } : {}),
      };
    }

    const firstSampleAt = this.samples[0].at;
    const lastSampleAt = this.samples[this.samples.length - 1].at;
    const offsetsSec = this.samples.map((sample) => Math.round((sample.at - firstSampleAt) / 1000));

    const indexes = [...new Set(this.samples.flatMap((sample) => [...sample.byIndex.keys()]))]
      .sort((a, b) => a - b);

    const gpus = indexes.map((index) => {
      const temperatureC: (number | null)[] = [];
      const utilizationPercent: (number | null)[] = [];
      const memoryUsedMiB: (number | null)[] = [];
      const powerDrawW: (number | null)[] = [];
      for (const sample of this.samples) {
        const reading = sample.byIndex.get(index);
        temperatureC.push(reading ? finite(reading.temperatureC) : null);
        utilizationPercent.push(reading ? finite(reading.utilizationPercent) : null);
        memoryUsedMiB.push(reading ? finite(reading.memoryUsedMiB) : null);
        powerDrawW.push(reading ? finite(reading.powerDrawW) : null);
      }
      return {
        index,
        name: this.names.get(index) ?? '',
        memoryTotalMiB: this.memoryTotals.get(index) ?? null,
        temperatureC,
        utilizationPercent,
        memoryUsedMiB,
        powerDrawW,
        summary: {
          temperatureC: summarize(temperatureC),
          utilizationPercent: summarize(utilizationPercent),
          memoryUsedMiB: summarize(memoryUsedMiB),
          powerDrawW: summarize(powerDrawW),
        },
      };
    });

    return {
      intervalSec,
      windowSec,
      sampleCount: this.samples.length,
      firstSampleAt,
      lastSampleAt,
      offsetsSec,
      gpus,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }
}
