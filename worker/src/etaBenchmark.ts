/**
 * ETA Benchmark Storage and GPU Baselines
 *
 * This module provides:
 * 1. GPU-specific baseline performance data
 * 2. Historical job performance storage
 * 3. Accuracy tracking for ETA predictions
 * 4. Persistent benchmark data for continuous improvement
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowId, WorkflowParameters } from './types.js';
import { HardwareInfo } from './hardware.js';
import { logger } from './logger.js';

/**
 * GPU baseline performance data (16GB+ VRAM only - minimum worker requirement).
 * Maps GPU model patterns to expected milliseconds per step at reference resolution (640x640).
 *
 * These are calibrated starting points based on production benchmarks (512x512 t2v with speed lora).
 * Production hot-loaded times (conservative 2x multiplier for cold starts):
 * - H100: 14s (350ms/step hot, 700ms/step cold)
 * - B200: 21s (525ms/step hot, 1050ms/step cold)
 * - RTX 5090: 26s (650ms/step hot, 1300ms/step cold)
 * - RTX 4090: 35s (875ms/step hot, 1750ms/step cold)
 *
 * Base times are scaled for resolution and workflow complexity.
 * The system learns workflow-specific adjustments after 2+ jobs.
 */
const GPU_BASELINES: Record<string, {
  /** Expected ms per step at 640x640 resolution (conservative, assumes mixed hot/cold) */
  msPerStepBase: number;
  /** Resolution scaling factor (higher = worse scaling with resolution) */
  resolutionScaling: number;
  /** Frame scaling factor (linear multiplier per frame) */
  frameScaling: number;
}> = {
  // NVIDIA Blackwell Datacenter (B200) - 192GB HBM3e
  'B200': { msPerStepBase: 800, resolutionScaling: 1.5, frameScaling: 1.0 }, // ~525ms/step @ 512x512

  // NVIDIA Hopper Datacenter (H100) - 80GB HBM3
  'H100': { msPerStepBase: 550, resolutionScaling: 1.5, frameScaling: 1.0 }, // ~350ms/step @ 512x512
  'H200': { msPerStepBase: 500, resolutionScaling: 1.5, frameScaling: 1.0 }, // Slightly faster than H100

  // NVIDIA RTX 50 series (Blackwell Consumer) - 16GB+ GDDR7
  // Production: 26s for 512x512 t2v = 650ms/step hot, conservative 1000ms for mixed cold/hot
  'RTX 5090': { msPerStepBase: 1000, resolutionScaling: 1.6, frameScaling: 1.0 },  // 32GB
  'RTX 5080': { msPerStepBase: 1400, resolutionScaling: 1.7, frameScaling: 1.0 },  // 16GB
  'RTX 5070 Ti': { msPerStepBase: 1800, resolutionScaling: 1.8, frameScaling: 1.0 }, // 16GB

  // NVIDIA RTX 40 series (Ada) - 16GB+
  // Production: 35s for 512x512 t2v = 875ms/step hot, conservative 1300ms for mixed
  'RTX 4090': { msPerStepBase: 1300, resolutionScaling: 1.7, frameScaling: 1.0 },  // 24GB
  'RTX 4080 SUPER': { msPerStepBase: 1700, resolutionScaling: 1.75, frameScaling: 1.0 }, // 16GB
  'RTX 4080': { msPerStepBase: 1900, resolutionScaling: 1.8, frameScaling: 1.0 },  // 16GB

  // Tesla/Datacenter GPUs (16GB+ only)
  'A100': { msPerStepBase: 1200, resolutionScaling: 1.65, frameScaling: 1.0 },     // 40GB/80GB
  'L40S': { msPerStepBase: 1600, resolutionScaling: 1.7, frameScaling: 1.0 },      // 48GB
  'L40': { msPerStepBase: 1800, resolutionScaling: 1.75, frameScaling: 1.0 },      // 48GB
  'A10': { msPerStepBase: 2800, resolutionScaling: 1.9, frameScaling: 1.0 },       // 24GB
  'A6000': { msPerStepBase: 2000, resolutionScaling: 1.8, frameScaling: 1.0 },     // 48GB
  'A5000': { msPerStepBase: 2500, resolutionScaling: 1.85, frameScaling: 1.0 },    // 24GB
  'A4500': { msPerStepBase: 3200, resolutionScaling: 1.9, frameScaling: 1.0 },     // 20GB
  'A4000': { msPerStepBase: 3800, resolutionScaling: 1.95, frameScaling: 1.0 },    // 16GB
  'V100': { msPerStepBase: 3500, resolutionScaling: 1.9, frameScaling: 1.0 },      // 16GB/32GB
  'T4': { msPerStepBase: 8000, resolutionScaling: 2.3, frameScaling: 1.0 },        // 16GB

  // Default fallback (assumes 16GB+ capable GPU)
  'default': { msPerStepBase: 3000, resolutionScaling: 1.9, frameScaling: 1.0 },
};

/**
 * Reference resolution for baseline calculations (pixels)
 */
const REFERENCE_RESOLUTION = 640 * 640;

/**
 * Reference frame count for baseline calculations
 */
const REFERENCE_FRAMES = 81;

/**
 * End-to-end render references for workflows whose native runtime is not
 * represented by the generic Wan-era GPU baseline above.
 *
 * MiniMax H3 was measured through the exact 1.0.155 production image and
 * entrypoint on an RTX 5090 at its native 1344x768, 124-frame, 20-step setup.
 * These values cover prompt execution through the completed local video. They
 * are used only until this worker has a matching local history sample; live
 * progress still takes over as soon as ComfyUI starts reporting steps.
 */
export function getWorkflowReferenceRenderSeconds(workflowId: string): number | null {
  return WORKFLOW_REFERENCE_RENDER_BENCHMARKS[workflowId]?.renderSeconds ?? null;
}

const WORKFLOW_REFERENCE_RENDER_BENCHMARKS: Record<string, {
  renderSeconds: number;
  width: number;
  height: number;
  frames: number;
}> = {
  'minimax-h3-fl2va-fp8_t2v': {
    renderSeconds: 365.677,
    width: 1344,
    height: 768,
    frames: 124,
  },
  'minimax-h3-fl2va-fp8_i2v': {
    renderSeconds: 410.841,
    width: 1344,
    height: 768,
    frames: 124,
  },
  'minimax-h3-fl2va-fp8_flf2v': {
    renderSeconds: 544.567,
    width: 1344,
    height: 768,
    frames: 124,
  },
  // UNCALIBRATED: r2v has never been measured on a GPU. It is temporarily seeded
  // from flf2v so this new workflow has a bounded ETA instead of falling through
  // to an unrelated default. Reference count changes preprocessing and token
  // volume, so no claim is made that this seed is conservative. This mirrors the
  // socket seed so both layers agree about the same job. Re-measure the exact
  // production candidate at the tier default and update this together with
  // sogni-socket's MINIMAX_H3_VIDEO_BENCHMARKS.r2v and
  // modelTiers.json -> minimax-h3-ref2va-fp8_r2v.benchmark.
  //
  // Omitting the entry is NOT a safe default: without it this workflow falls
  // through to the generic Wan-era per-step prior, which predicts ~1m44s for a
  // 362-frame job that takes ~26m -- a 15x under-estimate.
  'minimax-h3-ref2va-fp8_r2v': {
    renderSeconds: 544.567,
    width: 1344,
    height: 768,
    frames: 124,
  },
  // DERIVED, not measured on the 5090. The 4-step turbo speedup was measured on an
  // RTX 4090 back to back against the same 20-step graph, warm, at the shipping
  // config (ckpt500 at strength 1.0, 4-step Euler, merged, native AV scheduling):
  // t2v 501.7s -> 137.2s = 3.66x, i2v 425.1s -> 121.6s = 3.50x.
  // flf2v exceeds 24 GB so it could not be measured there and carries the smaller
  // of the two ratios. These mirror sogni-socket's MINIMAX_H3_VIDEO_BENCHMARKS
  // *_turbo entries and modelTiers.json; re-measure all three on a 32GB worker and
  // update the three files together.
  'minimax-h3-fl2va-fp8_t2v_turbo': {
    renderSeconds: 100.002,
    width: 1344,
    height: 768,
    frames: 124,
  },
  'minimax-h3-fl2va-fp8_i2v_turbo': {
    renderSeconds: 117.521,
    width: 1344,
    height: 768,
    frames: 124,
  },
  'minimax-h3-fl2va-fp8_flf2v_turbo': {
    renderSeconds: 155.774,
    width: 1344,
    height: 768,
    frames: 124,
  },
  // DERIVED, not measured: the exact Ref2VA Turbo workflow did not exist in
  // production during the retained 2026-07-30..2026-08-14 timing interval.
  // Standard R2V completions and the three FL2VA Turbo distributions were
  // queried before choosing this seed. Until the native-resolution canary is
  // manually approved and timed, use the FLF2V Turbo 1344x768 reference scaled
  // to the Ref2VA LoRA's upstream-aligned 960x544 default.
  'minimax-h3-ref2va-fp8_r2v_turbo': {
    renderSeconds: 78.814,
    width: 960,
    height: 544,
    frames: 124,
  },
};

const REFERENCE_RENDER_GPU_BASELINE = GPU_BASELINES['RTX 5090'].msPerStepBase;

/**
 * H3-specific scale measured from the production 1344x768/362-frame I2V job:
 * 1030.157s on an RTX PRO 6000 versus the 5090 reference scaled to 362 frames.
 * Other GPUs retain the existing relative GPU baseline as a conservative prior.
 */
const WORKFLOW_REFERENCE_GPU_SCALE_OVERRIDES: Record<string, number> = {
  // Production Docker 1.0.164, MiniMax H3 Turbo T2V, ER-SDE/simple,
  // 1344x768/124f/4 steps: 104.313s from job start versus the 100.002s
  // RTX 5090 reference. Without this override RTX PRO 5000 falls through to
  // the generic unknown-GPU scale (3x) and reports ~300s for a ~104s job.
  'RTX PRO 5000': 1.043109138,
  'RTX PRO 6000': 0.858900301,
};

const isSamplerSensitiveWorkflow = (workflowId: string): boolean =>
  workflowId.startsWith('minimax-h3-') && workflowId.endsWith('_turbo');

const normalizeBenchmarkSampler = (sampler?: string): string | undefined => {
  if (typeof sampler !== 'string' || !sampler.trim()) return undefined;
  return sampler.trim().toLowerCase().replace(/[\s-]+/g, '_');
};

const getWorkflowAdjustmentKey = (workflowId: string, sampler?: string): string => {
  const normalizedSampler = normalizeBenchmarkSampler(sampler);
  return isSamplerSensitiveWorkflow(workflowId) && normalizedSampler
    ? `${workflowId}:sampler-${normalizedSampler}`
    : workflowId;
};

/**
 * Historical job performance record
 */
export interface JobPerformanceRecord {
  /** Job ID */
  jobId: string;
  /** Workflow executed */
  workflowId: WorkflowId;
  /** GPU model used */
  gpuModel: string;
  /** Resolution (width x height) */
  resolution: { width: number; height: number };
  /** Number of frames generated */
  frames: number;
  /** Number of steps per phase */
  stepsPerPhase: number;
  /** Number of render phases */
  phases: number;
  /** Sampler used, when runtime selection can change performance */
  sampler?: string;
  /** Actual milliseconds per step (measured) */
  actualMsPerStep: number;
  /** Total inference time in seconds */
  totalInferenceSeconds: number;
  /** Timestamp of job completion */
  timestamp: number;

  // Enhanced timing breakdown
  /** Model load time in ms (0 if hot/cached) */
  modelLoadMs?: number;
  /** Whether this was a cold start (first job or model switch) */
  wasColdStart?: boolean;
  /** First step overhead in ms (first step often slower) */
  firstStepOverheadMs?: number;
  /** VAE decode time in ms */
  vaeDecodeMs?: number;
  /** Video encoding time in ms */
  videoEncodeMs?: number;
  /** Interpolation time in ms (FILM/RIFE) */
  interpolationMs?: number;
  /** Asset upload time in ms */
  uploadMs?: number;
  /** Standard deviation of step times */
  stepTimeStdDev?: number;
}

/**
 * ETA prediction accuracy record
 */
export interface PredictionAccuracyRecord {
  /** Job ID */
  jobId: string;
  /** Workflow */
  workflowId: WorkflowId;
  /** Predicted ETA at 25% progress (seconds) */
  eta25: number;
  /** Predicted ETA at 50% progress (seconds) */
  eta50: number;
  /** Predicted ETA at 75% progress (seconds) */
  eta75: number;
  /** Actual remaining time at 25% progress */
  actual25: number;
  /** Actual remaining time at 50% progress */
  actual50: number;
  /** Actual remaining time at 75% progress */
  actual75: number;
  /** Prediction error percentages */
  errorPercent25: number;
  errorPercent50: number;
  errorPercent75: number;
  /** Average absolute error percentage */
  avgErrorPercent: number;
  /** Timestamp */
  timestamp: number;
}

/**
 * Model load performance tracking
 */
export interface ModelLoadStats {
  /** Average cold start time in ms */
  avgColdStartMs: number;
  /** Average hot start time in ms (model already loaded) */
  avgHotStartMs: number;
  /** Number of cold start samples */
  coldStartSamples: number;
  /** Number of hot start samples */
  hotStartSamples: number;
  /** Last cold start timestamp */
  lastColdStart: number;
}

/**
 * Post-processing phase timing
 */
export interface PostProcessingStats {
  /** Average VAE decode time per frame in ms */
  avgVaeDecodePerFrameMs: number;
  /** Average video encoding time per frame in ms */
  avgVideoEncodePerFrameMs: number;
  /** Average FILM interpolation time per frame in ms */
  avgFilmInterpolationPerFrameMs: number;
  /** Average RIFE interpolation time per frame in ms */
  avgRifeInterpolationPerFrameMs: number;
  /** Average upload time per MB */
  avgUploadMsPerMB: number;
  /** Sample counts */
  sampleCounts: {
    vaeDecode: number;
    videoEncode: number;
    filmInterpolation: number;
    rifeInterpolation: number;
    upload: number;
  };
}

/**
 * Step timing variance tracking
 */
export interface StepVarianceStats {
  /** Average first-step overhead as multiplier (e.g., 1.5 = 50% slower) */
  firstStepOverheadMultiplier: number;
  /** Average coefficient of variation (stdDev/mean) for step times */
  avgStepTimeCV: number;
  /** Number of samples */
  sampleCount: number;
}

/**
 * Persistent benchmark data structure
 */
export interface BenchmarkData {
  /** Schema version for future migrations */
  version: number;
  /** GPU model this data is for */
  gpuModel: string;
  /** Historical job records */
  jobs: JobPerformanceRecord[];
  /** Prediction accuracy records */
  accuracy: PredictionAccuracyRecord[];
  /** Learned adjustments per workflow */
  workflowAdjustments: Record<string, {
    /** Multiplier to apply to baseline estimates */
    multiplier: number;
    /** Number of samples used to calculate this */
    sampleCount: number;
    /** Last updated timestamp */
    lastUpdated: number;
  }>;
  /** Model load performance (cold vs hot) */
  modelLoadStats: Record<string, ModelLoadStats>;
  /** Post-processing timing stats */
  postProcessingStats: PostProcessingStats;
  /** Step timing variance */
  stepVarianceStats: StepVarianceStats;
  /** Per-workflow tail overhead (VAE decode + NSFW check + file save, excludes upload) */
  workflowTailStats: Record<string, {
    avgTailMs: number;
    sampleCount: number;
  }>;
  /** Overall statistics */
  stats: {
    totalJobsTracked: number;
    avgPredictionError: number;
    lastUpdated: number;
    /** Best prediction error achieved */
    bestPredictionError: number;
    /** Jobs since last improvement */
    jobsSinceImprovement: number;
  };
  /** Last successfully completed workflow (for warmup selection after restart) */
  lastCompletedWorkflow?: string;
}

/**
 * Current schema version for data migrations
 */
const CURRENT_SCHEMA_VERSION = 4;

/**
 * Benchmark storage manager
 *
 * Designed for Docker deployments:
 * - Atomic writes to prevent corruption on container restart
 * - GPU-specific data files for multi-GPU setups
 * - Schema versioning for safe upgrades
 * - Configurable storage path via environment variable
 */
export class ETABenchmarkStorage {
  private data: BenchmarkData | null = null;
  private readonly dataDir: string;
  private readonly dataPath: string;
  private readonly gpuModel: string;
  private saveDebounceTimer: NodeJS.Timeout | null = null;
  private isDirty = false;

  constructor(storagePath: string, gpuModel: string) {
    // Support environment variable override for Docker volume mounting
    const basePath = process.env.ETA_BENCHMARK_PATH || storagePath;
    this.dataDir = basePath;
    // GPU-specific filename for multi-GPU Docker setups
    const safeGpuName = gpuModel.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
    this.dataPath = path.join(basePath, `eta_benchmark_${safeGpuName}.json`);
    this.gpuModel = gpuModel;
  }

  /**
   * Initialize the benchmark storage, loading existing data if available.
   * Docker-safe: automatically creates directories, validates data integrity.
   *
   * Storage location: ComfyUI/user/default/eta_benchmarks/
   * This directory is automatically persisted in Docker setups since
   * the user/ directory is typically mounted alongside models/.
   */
  async initialize(): Promise<void> {
    try {
      // Ensure data directory exists (important for Docker volumes)
      // This creates the full path including parent directories
      await fs.mkdir(this.dataDir, { recursive: true });
      logger.debug(`ETA benchmark directory: ${this.dataDir}`);

      const content = await fs.readFile(this.dataPath, 'utf-8');
      const loadedData = JSON.parse(content) as BenchmarkData;

      // Validate data structure
      if (!this.validateData(loadedData)) {
        logger.warn('Benchmark data validation failed, creating fresh data');
        this.data = this.createEmptyData();
        return;
      }

      // Migrate data if needed
      this.data = this.migrateData(loadedData);

      // Check if GPU changed - if so, keep accuracy data but clear job-specific data
      if (this.data.gpuModel !== this.gpuModel) {
        logger.info(`GPU changed from ${this.data.gpuModel} to ${this.gpuModel}, resetting job baselines`);
        this.data.gpuModel = this.gpuModel;
        this.data.jobs = [];
        this.data.workflowAdjustments = {};
        this.isDirty = true;
        await this.save();
      }

      logger.info(`Loaded ETA benchmark data: ${this.data.jobs.length} historical jobs`);
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        logger.info('No existing benchmark data found, starting fresh');
      } else if (error instanceof SyntaxError) {
        logger.warn('Benchmark data corrupted, creating fresh data');
      } else {
        logger.warn(`Failed to load benchmark data: ${error.message}`);
      }
      this.data = this.createEmptyData();
    }
  }

  /**
   * Validate loaded data structure.
   */
  private validateData(data: any): data is BenchmarkData {
    return (
      data &&
      typeof data === 'object' &&
      typeof data.version === 'number' &&
      typeof data.gpuModel === 'string' &&
      Array.isArray(data.jobs) &&
      Array.isArray(data.accuracy) &&
      typeof data.workflowAdjustments === 'object' &&
      typeof data.stats === 'object'
      // workflowTailStats is optional (added in v4, migration handles missing)
    );
  }

  /**
   * Migrate data from older schema versions.
   */
  private migrateData(data: BenchmarkData): BenchmarkData {
    let migrated = { ...data };

    // Version 1 -> 2: Added modelLoadStats, postProcessingStats, stepVarianceStats
    if (migrated.version < 2) {
      migrated.modelLoadStats = migrated.modelLoadStats || {};
      migrated.postProcessingStats = migrated.postProcessingStats || this.createEmptyData().postProcessingStats;
      migrated.stepVarianceStats = migrated.stepVarianceStats || this.createEmptyData().stepVarianceStats;
      migrated.version = 2;
      this.isDirty = true;
      logger.info('Migrated benchmark data from v1 to v2');
    }

    // Version 2 -> 3: Added Docker-friendly fields
    if (migrated.version < 3) {
      // Clean up any jobs with invalid timestamps (far future or past)
      const now = Date.now();
      const oneYearMs = 365 * 24 * 60 * 60 * 1000;
      migrated.jobs = migrated.jobs.filter(job =>
        job.timestamp > now - oneYearMs && job.timestamp < now + oneYearMs
      );
      migrated.accuracy = migrated.accuracy.filter(acc =>
        acc.timestamp > now - oneYearMs && acc.timestamp < now + oneYearMs
      );
      migrated.version = 3;
      this.isDirty = true;
      logger.info('Migrated benchmark data from v2 to v3');
    }

    // Version 3 -> 4: Added workflowTailStats, reset poisoned baselines
    if (migrated.version < 4) {
      migrated.workflowTailStats = migrated.workflowTailStats || {};

      // Reset workflow adjustments - they were poisoned by inflated actualMsPerStep
      // (old code included VAE decode, NSFW check, upload in ms/step calculation)
      migrated.workflowAdjustments = {};
      // Clear old job records since their actualMsPerStep was inflated
      migrated.jobs = [];
      // Reset accuracy records since they were based on the old calculations
      migrated.accuracy = [];
      migrated.stats.avgPredictionError = 0;
      migrated.stats.bestPredictionError = 100;

      migrated.version = 4;
      this.isDirty = true;
      logger.info('Migrated benchmark data from v3 to v4: reset poisoned baselines, added tail tracking');
    }

    return migrated;
  }

  private createEmptyData(): BenchmarkData {
    return {
      version: CURRENT_SCHEMA_VERSION,
      gpuModel: this.gpuModel,
      jobs: [],
      accuracy: [],
      workflowAdjustments: {},
      modelLoadStats: {},
      postProcessingStats: {
        avgVaeDecodePerFrameMs: 30, // Default estimates (tuned for fast GPUs)
        avgVideoEncodePerFrameMs: 15,
        avgFilmInterpolationPerFrameMs: 80,
        avgRifeInterpolationPerFrameMs: 60,
        avgUploadMsPerMB: 150, // Fast network assumption
        sampleCounts: {
          vaeDecode: 0,
          videoEncode: 0,
          filmInterpolation: 0,
          rifeInterpolation: 0,
          upload: 0,
        },
      },
      stepVarianceStats: {
        firstStepOverheadMultiplier: 1.5, // First step typically 50% slower
        avgStepTimeCV: 0.1, // 10% coefficient of variation default
        sampleCount: 0,
      },
      workflowTailStats: {},
      stats: {
        totalJobsTracked: 0,
        avgPredictionError: 0,
        lastUpdated: Date.now(),
        bestPredictionError: 100,
        jobsSinceImprovement: 0,
      },
      lastCompletedWorkflow: undefined,
    };
  }

  /**
   * Get baseline ms per step for this GPU and job parameters.
   */
  getBaselineMsPerStep(
    workflowId: WorkflowId,
    params: { width: number; height: number; frames: number; sampler?: string }
  ): number {
    // Find matching GPU baseline
    const baseline = this.findGpuBaseline();

    // Calculate resolution scaling
    const resolution = params.width * params.height;
    const resolutionRatio = resolution / REFERENCE_RESOLUTION;
    const resolutionFactor = Math.pow(resolutionRatio, baseline.resolutionScaling / 2);

    // Calculate frame scaling (linear for video generation)
    const frameRatio = params.frames / REFERENCE_FRAMES;
    const frameFactor = frameRatio * baseline.frameScaling;

    // Base estimate
    let estimate = baseline.msPerStepBase * resolutionFactor * Math.sqrt(frameFactor);

    // Apply learned workflow adjustment if available
    const adjustmentKey = getWorkflowAdjustmentKey(workflowId, params.sampler);
    if (this.data?.workflowAdjustments[adjustmentKey]) {
      const adj = this.data.workflowAdjustments[adjustmentKey];
      if (adj.sampleCount >= 2) {
        estimate *= adj.multiplier;
      }
    }

    // Also check historical data for similar jobs
    const historicalResult = this.getHistoricalEstimate(workflowId, params);
    if (historicalResult) {
      // Adaptive blending based on recency and sample count
      // - Very recent jobs (< 1 hour): trust historical data heavily (90-95%)
      // - Recent jobs (< 1 day): trust historical data moderately (70-80%)
      // - Older jobs (> 1 day): still trust but blend more with baseline (50-60%)
      const historicalWeight = historicalResult.confidence;
      const baselineWeight = 1 - historicalWeight;
      estimate = estimate * baselineWeight + historicalResult.estimate * historicalWeight;
    }

    return estimate;
  }

  /**
   * Return a measured end-to-end render prior for workflows that have one.
   *
   * A matching local completion is always preferred because benchmark files
   * are GPU-specific and therefore more authoritative than the shipped prior.
   * Otherwise the reference is scaled by pixel-frame work and the existing
   * relative GPU baseline. Returns null for workflows without a dedicated
   * reference so their ETA behavior remains unchanged.
   */
  getWorkflowReferenceRenderEstimateMs(
    workflowId: WorkflowId,
    params: { width: number; height: number; frames: number; sampler?: string },
    isColdStart: boolean,
  ): number | null {
    const reference = WORKFLOW_REFERENCE_RENDER_BENCHMARKS[workflowId];
    if (!reference) return null;

    const historicalEstimateMs = this.getHistoricalTotalEstimateMs(workflowId, params, isColdStart);
    if (historicalEstimateMs !== null) {
      return historicalEstimateMs;
    }

    const referencePixels = reference.width * reference.height;
    const requestedPixels = Math.max(1, params.width * params.height);
    const resolutionScale = requestedPixels / referencePixels;
    const frameScale = Math.max(1, params.frames) / reference.frames;

    let gpuScale = this.findGpuBaseline().msPerStepBase / REFERENCE_RENDER_GPU_BASELINE;
    for (const [gpuPattern, overrideScale] of Object.entries(WORKFLOW_REFERENCE_GPU_SCALE_OVERRIDES)) {
      if (this.gpuModel.includes(gpuPattern)) {
        gpuScale = overrideScale;
        break;
      }
    }

    return reference.renderSeconds * 1000 * resolutionScale * frameScale * gpuScale;
  }

  /**
   * Get model load time estimate.
   * @param workflowId - The workflow being loaded
   * @param isColdStart - Whether this is a cold start (model not cached)
   */
  getModelLoadEstimate(workflowId: WorkflowId, isColdStart: boolean): number {
    if (!this.data) return isColdStart ? 15000 : 500; // Default: 15s cold, 0.5s hot (5090 loads fast)

    const stats = this.data.modelLoadStats[workflowId];
    if (!stats) {
      // No data for this workflow, use defaults (tuned for fast GPUs like 5090)
      return isColdStart ? 15000 : 500;
    }

    if (isColdStart) {
      return stats.coldStartSamples > 0 ? stats.avgColdStartMs : 15000;
    } else {
      return stats.hotStartSamples > 0 ? stats.avgHotStartMs : 500;
    }
  }

  /**
   * Get post-processing time estimate.
   */
  getPostProcessingEstimate(params: {
    frames: number;
    interpolation?: 'film' | 'rife' | 'none';
    fileSizeMB?: number;
  }): {
    vaeDecodeMs: number;
    videoEncodeMs: number;
    interpolationMs: number;
    uploadMs: number;
    totalMs: number;
  } {
    const stats = this.data?.postProcessingStats || this.createEmptyData().postProcessingStats;

    const vaeDecodeMs = params.frames * stats.avgVaeDecodePerFrameMs;
    const videoEncodeMs = params.frames * stats.avgVideoEncodePerFrameMs;

    let interpolationMs = 0;
    if (params.interpolation === 'film') {
      interpolationMs = params.frames * stats.avgFilmInterpolationPerFrameMs;
    } else if (params.interpolation === 'rife') {
      interpolationMs = params.frames * stats.avgRifeInterpolationPerFrameMs;
    }

    // Estimate upload time (default 5MB if unknown)
    const fileSizeMB = params.fileSizeMB || 5;
    const uploadMs = fileSizeMB * stats.avgUploadMsPerMB;

    return {
      vaeDecodeMs,
      videoEncodeMs,
      interpolationMs,
      uploadMs,
      totalMs: vaeDecodeMs + videoEncodeMs + interpolationMs + uploadMs,
    };
  }

  /**
   * Get first-step overhead multiplier.
   */
  getFirstStepOverhead(): number {
    return this.data?.stepVarianceStats.firstStepOverheadMultiplier || 1.5;
  }

  /**
   * Get step time coefficient of variation (for confidence intervals).
   */
  getStepTimeCV(): number {
    return this.data?.stepVarianceStats.avgStepTimeCV || 0.1;
  }

  /**
   * Calculate confidence interval for ETA.
   * @param etaSeconds - Point estimate of ETA
   * @param sampleCount - Number of step timing samples
   * @returns { min, max } bounds in seconds
   */
  getConfidenceInterval(etaSeconds: number, sampleCount: number): { min: number; max: number } {
    const cv = this.getStepTimeCV();

    // Confidence interval narrows with more samples
    // Use t-distribution approximation for small samples
    let confidenceFactor: number;
    if (sampleCount < 3) {
      confidenceFactor = 0.5; // 50% uncertainty with <3 samples
    } else if (sampleCount < 10) {
      confidenceFactor = 0.3; // 30% uncertainty with 3-9 samples
    } else if (sampleCount < 20) {
      confidenceFactor = 0.2; // 20% uncertainty with 10-19 samples
    } else {
      confidenceFactor = cv + 0.05; // Use actual variance + 5% buffer
    }

    return {
      min: Math.max(0, Math.round(etaSeconds * (1 - confidenceFactor))),
      max: Math.round(etaSeconds * (1 + confidenceFactor)),
    };
  }

  /**
   * Record model load time.
   */
  recordModelLoadTime(workflowId: WorkflowId, loadTimeMs: number, isColdStart: boolean): void {
    if (!this.data) return;

    if (!this.data.modelLoadStats[workflowId]) {
      this.data.modelLoadStats[workflowId] = {
        avgColdStartMs: 0,
        avgHotStartMs: 0,
        coldStartSamples: 0,
        hotStartSamples: 0,
        lastColdStart: 0,
      };
    }

    const stats = this.data.modelLoadStats[workflowId];
    const alpha = 0.3; // EWMA smoothing

    if (isColdStart) {
      if (stats.coldStartSamples === 0) {
        stats.avgColdStartMs = loadTimeMs;
      } else {
        stats.avgColdStartMs = alpha * loadTimeMs + (1 - alpha) * stats.avgColdStartMs;
      }
      stats.coldStartSamples++;
      stats.lastColdStart = Date.now();
    } else {
      if (stats.hotStartSamples === 0) {
        stats.avgHotStartMs = loadTimeMs;
      } else {
        stats.avgHotStartMs = alpha * loadTimeMs + (1 - alpha) * stats.avgHotStartMs;
      }
      stats.hotStartSamples++;
    }

    this.debouncedSave();
  }

  /**
   * Record post-processing timing.
   */
  recordPostProcessingTiming(timing: {
    frames: number;
    vaeDecodeMs?: number;
    videoEncodeMs?: number;
    interpolationMs?: number;
    interpolationType?: 'film' | 'rife';
    uploadMs?: number;
    fileSizeMB?: number;
  }): void {
    if (!this.data) return;

    const stats = this.data.postProcessingStats;
    const alpha = 0.3;

    if (timing.vaeDecodeMs && timing.frames > 0) {
      const perFrame = timing.vaeDecodeMs / timing.frames;
      if (stats.sampleCounts.vaeDecode === 0) {
        stats.avgVaeDecodePerFrameMs = perFrame;
      } else {
        stats.avgVaeDecodePerFrameMs = alpha * perFrame + (1 - alpha) * stats.avgVaeDecodePerFrameMs;
      }
      stats.sampleCounts.vaeDecode++;
    }

    if (timing.videoEncodeMs && timing.frames > 0) {
      const perFrame = timing.videoEncodeMs / timing.frames;
      if (stats.sampleCounts.videoEncode === 0) {
        stats.avgVideoEncodePerFrameMs = perFrame;
      } else {
        stats.avgVideoEncodePerFrameMs = alpha * perFrame + (1 - alpha) * stats.avgVideoEncodePerFrameMs;
      }
      stats.sampleCounts.videoEncode++;
    }

    if (timing.interpolationMs && timing.frames > 0 && timing.interpolationType) {
      const perFrame = timing.interpolationMs / timing.frames;
      if (timing.interpolationType === 'film') {
        if (stats.sampleCounts.filmInterpolation === 0) {
          stats.avgFilmInterpolationPerFrameMs = perFrame;
        } else {
          stats.avgFilmInterpolationPerFrameMs = alpha * perFrame + (1 - alpha) * stats.avgFilmInterpolationPerFrameMs;
        }
        stats.sampleCounts.filmInterpolation++;
      } else {
        if (stats.sampleCounts.rifeInterpolation === 0) {
          stats.avgRifeInterpolationPerFrameMs = perFrame;
        } else {
          stats.avgRifeInterpolationPerFrameMs = alpha * perFrame + (1 - alpha) * stats.avgRifeInterpolationPerFrameMs;
        }
        stats.sampleCounts.rifeInterpolation++;
      }
    }

    if (timing.uploadMs && timing.fileSizeMB && timing.fileSizeMB > 0) {
      const perMB = timing.uploadMs / timing.fileSizeMB;
      if (stats.sampleCounts.upload === 0) {
        stats.avgUploadMsPerMB = perMB;
      } else {
        stats.avgUploadMsPerMB = alpha * perMB + (1 - alpha) * stats.avgUploadMsPerMB;
      }
      stats.sampleCounts.upload++;
    }

    this.debouncedSave();
  }

  /**
   * Record workflow tail time (post-processing overhead between last step and completion).
   * This captures VAE decode, NSFW check, file save, video encode - everything except upload.
   */
  recordWorkflowTailTime(workflowId: string, tailMs: number): void {
    if (!this.data || tailMs <= 0) return;

    if (!this.data.workflowTailStats) {
      this.data.workflowTailStats = {};
    }

    const existing = this.data.workflowTailStats[workflowId];
    const alpha = 0.3; // EWMA smoothing

    if (!existing) {
      this.data.workflowTailStats[workflowId] = {
        avgTailMs: tailMs,
        sampleCount: 1,
      };
    } else {
      existing.avgTailMs = alpha * tailMs + (1 - alpha) * existing.avgTailMs;
      existing.sampleCount++;
    }

    this.debouncedSave();
  }

  /**
   * Get estimated tail time for a workflow.
   * Returns the tracked post-processing overhead, or a default estimate.
   *
   * Defaults are calibrated from production observations:
   * - Image workflows: ~1800ms (VAE decode ~500ms + NSFW check ~500ms + file save ~800ms)
   * - Video workflows: scales with frame count
   */
  getWorkflowTailEstimate(workflowId: string, frames: number): number {
    if (this.data?.workflowTailStats?.[workflowId]) {
      const stats = this.data.workflowTailStats[workflowId];
      if (stats.sampleCount >= 1) {
        return stats.avgTailMs;
      }
    }

    // Default estimates based on workflow type
    if (frames <= 1) {
      // Image workflows: VAE decode + NSFW check + file save
      return 1800;
    }
    // Video workflows: VAE decode scales with frames + video encode + file save
    return Math.max(2000, frames * 30 + 1000);
  }

  /**
   * Record step timing variance.
   */
  recordStepVariance(firstStepMs: number, avgStepMs: number, stdDevMs: number): void {
    if (!this.data || avgStepMs <= 0) return;

    const stats = this.data.stepVarianceStats;
    const alpha = 0.2;

    // First step overhead as multiplier
    const firstStepMultiplier = firstStepMs / avgStepMs;
    if (stats.sampleCount === 0) {
      stats.firstStepOverheadMultiplier = firstStepMultiplier;
    } else {
      stats.firstStepOverheadMultiplier = alpha * firstStepMultiplier + (1 - alpha) * stats.firstStepOverheadMultiplier;
    }

    // Coefficient of variation
    const cv = stdDevMs / avgStepMs;
    if (stats.sampleCount === 0) {
      stats.avgStepTimeCV = cv;
    } else {
      stats.avgStepTimeCV = alpha * cv + (1 - alpha) * stats.avgStepTimeCV;
    }

    stats.sampleCount++;
    this.debouncedSave();
  }

  /**
   * Find the best matching GPU baseline.
   */
  private findGpuBaseline(): typeof GPU_BASELINES[string] {
    // Try exact match first
    for (const [pattern, baseline] of Object.entries(GPU_BASELINES)) {
      if (pattern !== 'default' && this.gpuModel.includes(pattern)) {
        return baseline;
      }
    }
    return GPU_BASELINES['default'];
  }

  /**
   * Get historical estimate from similar past jobs.
   * Returns both the estimate and a confidence value (0-1) based on recency and sample count.
   *
   * The confidence determines how much to trust historical data vs GPU baseline:
   * - High confidence (0.9+): Use historical data almost exclusively
   * - Medium confidence (0.7-0.9): Blend with baseline for safety
   * - Low confidence (0.5-0.7): Still use historical but blend more with baseline
   */
  private getHistoricalEstimate(
    workflowId: WorkflowId,
    params: { width: number; height: number; frames: number; sampler?: string }
  ): { estimate: number; confidence: number } | null {
    if (!this.data || this.data.jobs.length === 0) {
      return null;
    }

    // Find jobs with matching workflow and similar parameters
    const targetResolution = params.width * params.height;
    const samplerSensitive = isSamplerSensitiveWorkflow(workflowId);
    const requestedSampler = normalizeBenchmarkSampler(params.sampler);
    const similarJobs = this.data.jobs.filter(job => {
      if (job.workflowId !== workflowId) return false;
      if (samplerSensitive && requestedSampler && normalizeBenchmarkSampler(job.sampler) !== requestedSampler) {
        return false;
      }

      const jobResolution = job.resolution.width * job.resolution.height;
      const resolutionDiff = Math.abs(jobResolution - targetResolution) / targetResolution;

      // Within 30% resolution difference
      return resolutionDiff < 0.3;
    });

    if (similarJobs.length === 0) {
      return null;
    }

    const now = Date.now();

    // Sort jobs by timestamp (most recent first) for hot-model detection
    const sortedJobs = [...similarJobs].sort((a, b) => b.timestamp - a.timestamp);
    const mostRecentJob = sortedJobs[0];
    const mostRecentAgeMs = now - mostRecentJob.timestamp;
    const mostRecentAgeMinutes = mostRecentAgeMs / (1000 * 60);

    // Calculate weighted average of historical ms/step
    // Use recency weighting ONLY for combining multiple jobs of same config
    // The goal is: if we ran 5 jobs in quick succession, use the most recent ones
    // But if we only have 1 job from 2 days ago, still trust it fully for the estimate
    let weightedSum = 0;
    let totalWeight = 0;

    for (const job of similarJobs) {
      const ageMs = now - job.timestamp;
      const ageMinutes = ageMs / (1000 * 60);

      // Recency weight for combining multiple jobs
      // 30-minute half-life ensures recent hot-model runs dominate
      // But even old jobs contribute something if they're the only data
      const recencyWeight = Math.pow(0.5, ageMinutes / 30);

      // Resolution similarity weight (closer match = higher weight)
      const jobResolution = job.resolution.width * job.resolution.height;
      const resolutionRatio = Math.min(targetResolution, jobResolution) / Math.max(targetResolution, jobResolution);
      const resolutionWeight = resolutionRatio; // 1.0 for exact match, lower for different

      // Scale the historical ms/step to account for resolution difference
      const resolutionScale = Math.sqrt(targetResolution / jobResolution);

      const weight = recencyWeight * resolutionWeight;
      weightedSum += job.actualMsPerStep * resolutionScale * weight;
      totalWeight += weight;
    }

    if (totalWeight === 0) {
      return null;
    }

    const estimate = weightedSum / totalWeight;

    // Calculate confidence based on:
    // 1. How recent is the most recent job? (hot model = very high confidence)
    // 2. How many samples do we have? (more = higher confidence)

    // Recency-based confidence (how trustworthy is our data?)
    let recencyConfidence: number;
    if (mostRecentAgeMinutes < 10) {
      // Hot model - very recent job, extremely high confidence
      recencyConfidence = 0.95;
    } else if (mostRecentAgeMinutes < 60) {
      // Warm model - still very good
      recencyConfidence = 0.90;
    } else if (mostRecentAgeMinutes < 60 * 24) {
      // Within last day - good confidence
      recencyConfidence = 0.85;
    } else if (mostRecentAgeMinutes < 60 * 24 * 7) {
      // Within last week - moderate confidence
      recencyConfidence = 0.75;
    } else {
      // Older than a week - still useful but blend more with baseline
      recencyConfidence = 0.65;
    }

    // Sample count confidence boost (more samples = more certainty)
    // 1 sample: 85%, 2 samples: 92%, 3+ samples: 100%
    const sampleBoost = Math.min(1.0, 0.85 + (similarJobs.length - 1) * 0.075);

    // Final confidence is recency confidence scaled by sample boost
    const confidence = recencyConfidence * sampleBoost;

    return { estimate, confidence };
  }

  /**
   * Use the median of recent same-GPU end-to-end completions for the initial
   * ETA. Matching cold/hot samples are preferred, and different pixel/frame
   * configurations are normalized linearly to the requested job.
   */
  private getHistoricalTotalEstimateMs(
    workflowId: WorkflowId,
    params: { width: number; height: number; frames: number; sampler?: string },
    isColdStart: boolean,
  ): number | null {
    if (!this.data?.jobs.length) return null;

    const requestedPixels = Math.max(1, params.width * params.height);
    const samplerSensitive = isSamplerSensitiveWorkflow(workflowId);
    const requestedSampler = normalizeBenchmarkSampler(params.sampler);
    const workflowJobs = this.data.jobs.filter((job) => {
      if (job.workflowId !== workflowId || !(job.totalInferenceSeconds > 0)) return false;
      if (samplerSensitive && requestedSampler) {
        const jobSampler = normalizeBenchmarkSampler(job.sampler);
        // Pre-1.0.165 records did not persist sampler. Exclude them from Turbo
        // sampler-specific history instead of allowing an unknown Euler/SA
        // Solver completion to alter the ER-SDE default estimate.
        if (jobSampler !== requestedSampler) return false;
      }
      const jobPixels = job.resolution.width * job.resolution.height;
      const resolutionDiff = Math.abs(jobPixels - requestedPixels) / requestedPixels;
      return resolutionDiff < 0.3;
    });
    if (!workflowJobs.length) return null;

    const matchingThermalState = workflowJobs.filter((job) => job.wasColdStart === isColdStart);
    const candidates = (matchingThermalState.length ? matchingThermalState : workflowJobs)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 5)
      .map((job) => {
        const jobPixels = Math.max(1, job.resolution.width * job.resolution.height);
        const resolutionScale = requestedPixels / jobPixels;
        const frameScale = Math.max(1, params.frames) / Math.max(1, job.frames);
        return job.totalInferenceSeconds * 1000 * resolutionScale * frameScale;
      })
      .sort((a, b) => a - b);

    const middle = Math.floor(candidates.length / 2);
    return candidates.length % 2 === 1
      ? candidates[middle]
      : (candidates[middle - 1] + candidates[middle]) / 2;
  }

  /**
   * Record a completed job's performance.
   */
  async recordJobPerformance(record: JobPerformanceRecord): Promise<void> {
    if (!this.data) {
      this.data = this.createEmptyData();
    }

    // Add the record
    this.data.jobs.push(record);

    // Keep only last 100 jobs to prevent unbounded growth
    if (this.data.jobs.length > 100) {
      this.data.jobs = this.data.jobs.slice(-100);
    }

    // Update workflow adjustment
    this.updateWorkflowAdjustment(record);

    // Update stats
    this.data.stats.totalJobsTracked++;
    this.data.stats.lastUpdated = Date.now();

    // Debounced save
    this.debouncedSave();

    logger.info(
      `Recorded job performance: ${record.workflowId} @ ${record.resolution.width}x${record.resolution.height}, ` +
      `${record.actualMsPerStep.toFixed(0)}ms/step`
    );
  }

  /**
   * Update workflow adjustment based on observed performance.
   */
  private updateWorkflowAdjustment(record: JobPerformanceRecord): void {
    if (!this.data) return;

    const baseline = this.getBaselineMsPerStep(record.workflowId, {
      width: record.resolution.width,
      height: record.resolution.height,
      frames: record.frames,
      sampler: record.sampler,
    });

    const observedMultiplier = record.actualMsPerStep / baseline;

    const adjustmentKey = getWorkflowAdjustmentKey(record.workflowId, record.sampler);
    const existing = this.data.workflowAdjustments[adjustmentKey];
    if (existing) {
      // Exponential moving average of the multiplier
      const alpha = 0.3;
      existing.multiplier = existing.multiplier * (1 - alpha) + observedMultiplier * alpha;
      existing.sampleCount++;
      existing.lastUpdated = Date.now();
    } else {
      this.data.workflowAdjustments[adjustmentKey] = {
        multiplier: observedMultiplier,
        sampleCount: 1,
        lastUpdated: Date.now(),
      };
    }
  }

  /**
   * Record prediction accuracy for a completed job.
   */
  async recordAccuracy(record: PredictionAccuracyRecord): Promise<void> {
    if (!this.data) {
      this.data = this.createEmptyData();
    }

    this.data.accuracy.push(record);

    // Keep only last 50 accuracy records
    if (this.data.accuracy.length > 50) {
      this.data.accuracy = this.data.accuracy.slice(-50);
    }

    // Update average error
    const recentAccuracy = this.data.accuracy.slice(-20);
    const avgError = recentAccuracy.reduce((sum, r) => sum + r.avgErrorPercent, 0) / recentAccuracy.length;
    this.data.stats.avgPredictionError = avgError;
    this.data.stats.lastUpdated = Date.now();

    this.debouncedSave();
    /*
    logger.info(
      `Recorded prediction accuracy for ${record.jobId}: ` +
      `25%=${record.errorPercent25.toFixed(1)}%, 50%=${record.errorPercent50.toFixed(1)}%, ` +
      `75%=${record.errorPercent75.toFixed(1)}%, avg=${record.avgErrorPercent.toFixed(1)}%`
    );
    */
  }

  /**
   * Get current statistics.
   */
  getStats(): BenchmarkData['stats'] | null {
    return this.data?.stats || null;
  }

  /**
   * Get number of historical jobs for a workflow.
   */
  getJobCountForWorkflow(workflowId: WorkflowId): number {
    return this.data?.jobs.filter(j => j.workflowId === workflowId).length || 0;
  }

  /**
   * Get the last successfully completed workflow (for warmup selection after restart).
   */
  getLastCompletedWorkflow(): string | null {
    return this.data?.lastCompletedWorkflow || null;
  }

  /**
   * Record the last successfully completed workflow (for warmup selection after restart).
   * This helps ensure the next job after restart can be a hot start.
   */
  recordLastCompletedWorkflow(workflowId: string): void {
    if (!this.data) {
      this.data = this.createEmptyData();
    }
    this.data.lastCompletedWorkflow = workflowId;
    this.debouncedSave();
  }

  private debouncedSave(): void {
    this.isDirty = true;
    if (this.saveDebounceTimer) {
      clearTimeout(this.saveDebounceTimer);
    }
    // Debounce saves to prevent excessive I/O in containers
    this.saveDebounceTimer = setTimeout(() => {
      this.save().catch(err => logger.warn(`Failed to save benchmark data: ${err.message}`));
    }, 5000);
  }

  /**
   * Atomic save - write to temp file then rename.
   * This prevents data corruption if container restarts mid-write.
   */
  private async save(): Promise<void> {
    if (!this.data || !this.isDirty) return;

    const tempPath = `${this.dataPath}.tmp`;

    try {
      // Ensure directory exists (may be a new Docker volume)
      await fs.mkdir(path.dirname(this.dataPath), { recursive: true });

      // Write to temp file
      const content = JSON.stringify(this.data, null, 2);
      await fs.writeFile(tempPath, content, { encoding: 'utf-8' });

      // Atomic rename (preserves data if process crashes)
      await fs.rename(tempPath, this.dataPath);

      this.isDirty = false;
    } catch (error: any) {
      // Clean up temp file if it exists
      try {
        await fs.unlink(tempPath);
      } catch {
        // Ignore cleanup errors
      }
      logger.warn(`Failed to save benchmark data: ${error.message}`);
    }
  }

  /**
   * Force save (call on shutdown).
   * Important for Docker containers to flush data before exit.
   */
  async flush(): Promise<void> {
    if (this.saveDebounceTimer) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
    this.isDirty = true; // Force save even if not dirty
    await this.save();
    logger.info('ETA benchmark data flushed to disk');
  }

  /**
   * Get the storage path (useful for logging in Docker).
   */
  getStoragePath(): string {
    return this.dataPath;
  }
}

/**
 * Normalize GPU model name for matching.
 */
export function normalizeGpuModel(gpuBrand: string): string {
  // Extract the relevant model number
  const match = gpuBrand.match(/(RTX\s*\d{4}(?:\s*Ti)?|GTX\s*\d{4}(?:\s*Ti)?|A100|A10|V100|T4)/i);
  return match ? match[1].replace(/\s+/g, ' ').toUpperCase() : gpuBrand;
}
