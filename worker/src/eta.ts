/**
 * ETA Calculator for ComfyUI generation jobs (video and image).
 *
 * Provides accurate time-remaining estimates by:
 * 1. Tracking render phase transitions (multi-sampler workflows)
 * 2. Using exponential weighted moving average (EWMA) for step timing
 * 3. Accounting for workflow-specific phase counts
 * 4. GPU-specific baseline performance data
 * 5. Historical job performance learning
 * 6. Continuous 1-second ETA logging
 * 7. Accuracy tracking and benchmarking
 *
 * Supports both video workflows (Wan 2.2) and image workflows (Z-Image, Qwen).
 * Image workflows use frames=1 and skip video-specific post-processing.
 */

import { WorkflowId, WorkflowParameters, isImageWorkflow } from './types.js';
import { ETABenchmarkStorage, JobPerformanceRecord, PredictionAccuracyRecord, normalizeGpuModel } from './etaBenchmark.js';
import { logger } from './logger.js';

// Global benchmark storage (initialized per-worker)
let benchmarkStorage: ETABenchmarkStorage | null = null;
let gpuModel: string = 'Unknown';

/**
 * Initialize the ETA system with GPU info and storage path.
 * Call this once during worker startup.
 *
 * Storage location: {storagePath}/eta_benchmark_{gpu}.json
 * Default path: ComfyUI/user/default/eta_benchmarks/
 *
 * Docker persistence:
 * - Data is stored in ComfyUI's user directory, which is typically
 *   mounted alongside the models directory for persistence
 * - No additional volume mounts needed for benchmark data
 * - Set ETA_BENCHMARK_PATH env var to override if needed
 * - Data is stored per-GPU to support multi-GPU setups
 *
 * @param gpuBrand - GPU brand string from hardware detection
 * @param storagePath - Base path for benchmark data
 */
export async function initializeETASystem(
  gpuBrand: string,
  storagePath: string
): Promise<void> {
  gpuModel = normalizeGpuModel(gpuBrand);
  benchmarkStorage = new ETABenchmarkStorage(storagePath, gpuModel);
  await benchmarkStorage.initialize();
  logger.info(`ETA system initialized for GPU: ${gpuModel}`);
  logger.info(`ETA benchmark storage: ${benchmarkStorage.getStoragePath()}`);
}

/**
 * Shutdown the ETA system (flush pending data).
 */
export async function shutdownETASystem(): Promise<void> {
  if (benchmarkStorage) {
    await benchmarkStorage.flush();
  }
}

/**
 * Get the benchmark storage instance.
 */
export function getBenchmarkStorage(): ETABenchmarkStorage | null {
  return benchmarkStorage;
}

/**
 * Get the last successfully completed workflow (for warmup selection after restart).
 */
export function getLastCompletedWorkflow(): string | null {
  return benchmarkStorage?.getLastCompletedWorkflow() || null;
}

/**
 * Record the last successfully completed workflow (excludes warmup jobs).
 */
export function recordLastCompletedWorkflow(workflowId: string): void {
  benchmarkStorage?.recordLastCompletedWorkflow(workflowId);
}

/**
 * Base workflow phase configurations.
 * Maps workflow IDs to their expected number of render phases (KSampler nodes).
 *
 * For batch workflows, this is the default - actual phases may be calculated
 * based on the requested frames.
 */
const BASE_WORKFLOW_PHASES: Record<string, number> = {
  // T2V workflows: 2 phases (high-noise + low-noise models)
  'wan_v2.2-14b-fp8_t2v': 2,
  'wan_v2.2-14b-fp8_t2v_lightx2v': 2,

  // I2V workflows: 2 phases (high-noise + low-noise models)
  'wan_v2.2-14b-fp8_i2v': 2,
  'wan_v2.2-14b-fp8_i2v_lightx2v': 2,

  // S2V: Base is 1 phase for 77 frames, dynamic batching adds phases for longer videos
  // calculateWorkflowPhases() handles the dynamic phase count
  'wan_v2.2-14b-fp8_s2v': 1,
  'wan_v2.2-14b-fp8_s2v_lightx2v': 1,

  // Animate workflows: 1 phase (NOTE: only lightx2v versions exist, no official full quality)
  'wan_v2.2-14b-fp8_animate-move_lightx2v': 1,
  'wan_v2.2-14b-fp8_animate-replace_lightx2v': 1,

  // LTX-2.3 workflows: 2 phases (Stage 1 + Stage 2 after 2x upscale)
  'ltx23-22b-fp8_t2v_distilled': 2,
  'ltx23-22b-fp8_i2v_distilled': 2,
  'ltx23-22b-fp8_a2v_distilled': 2,
  'ltx23-22b-fp8_ia2v_distilled': 2,

  // LTX-2.3 V2V Union Control workflows (canny, depth, pose, detailer, outpaint via IC-LoRA)
  'ltx23-22b-fp8_v2v_distilled': 2,
  'ltx23-22b-fp8_v2v_dev': 2,

  // LTX-2.3 Dev workflows: 2 phases (Stage 1 + Stage 2 after 2x upscale)
  'ltx23-22b-fp8_t2v_dev': 2,
  'ltx23-22b-fp8_i2v_dev': 2,
  'ltx23-22b-fp8_a2v_dev': 2,
  'ltx23-22b-fp8_ia2v_dev': 2,

  // LTX-2.5 workflows: Stage 1 + Stage 2 after 2x upscale.
  'ltx25-22b-int8_t2v_distilled': 2,
  'ltx25-22b-int8_i2v_distilled': 2,
  'ltx25-22b-int8_a2v_distilled': 2,
  'ltx25-22b-int8_ia2v_distilled': 2,
  'ltx25-22b-int8_t2v_dev': 2,
  'ltx25-22b-int8_i2v_dev': 2,
  'ltx25-22b-int8_a2v_dev': 2,
  'ltx25-22b-int8_ia2v_dev': 2,
  'ltx25-22b-int8_v2v_distilled': 2,
  'ltx25-22b-int8_v2v_dev': 2,

  // LTX-2.3 10Eros v1.4: 2 phases (Stage 1 + Stage 2 after 2x upscale)
  'ltx23-22b-10eros-v1.4-fp8mixed_i2v': 2,

  // MiniMax H3 uses one joint audio/video sampling phase.
  'minimax-h3-fl2va-fp8_t2v': 1,
  'minimax-h3-fl2va-fp8_i2v': 1,
  'minimax-h3-fl2va-fp8_flf2v': 1,
  'minimax-h3-fl2va-fp8_t2v_turbo': 1,
  'minimax-h3-fl2va-fp8_i2v_turbo': 1,
  'minimax-h3-fl2va-fp8_flf2v_turbo': 1,
  'minimax-h3-ref2va-fp8_r2v': 1,
  'minimax-h3-ref2va-fp8_r2v_turbo': 1,

  // Image workflows: 1 phase (single diffusion pass)
  // Z-Image Turbo: Fast 6B param model (16GB+ VRAM)
  'z_image_turbo_bf16': 1,
  // Krea 2 Turbo: distilled 8-step DiT (16GB+ VRAM)
  'krea2_turbo_fp8_scaled': 1,
  // Krea 2 Identity Edit v1.2: Krea2Edit node patch + LoRA
  'krea2_identity_edit_v1_2': 1,
  'krea2_identity_edit_sogni_v0_3_alpha': 1,
  'dark_beast_krea2_identity_edit_v1_2': 1,
  // Community image fine-tunes and checkpoints
  'dark_beast_z_image_turbo_v9_bf16': 1,
  'dark_beast_krea2_fp8': 1,
  'one_obsession_v22_fp16': 1,
  // Qwen Image Edit 2511 FP8: 20-step full quality (24GB+ VRAM)
  'qwen_image_edit_2511_fp8': 1,
  'qwen_image_edit_2511_fp8_lightning': 1,
  // Qwen Image 2512 FP8: Text/image generation (24GB+ VRAM)
  'qwen_image_2512_fp8': 1,
  'qwen_image_2512_fp8_lightning': 1,

  // FLUX.1 models (migrated from Forge worker): 1 phase each
  'flux1-schnell-fp8': 1,
  'chroma-v.46-flash_fp8': 1,
  'chroma-v48-detail-svd_fp8': 1,
  'chroma1-hd_fp8_scaled': 1,

  // ACE-Step audio workflows: 2 phases (LM text encoding + KSampler diffusion)
  // Phase 1: LM generates audio codes (variable steps based on duration, typically 100-300+)
  // Phase 2: KSampler diffusion (user's requested steps)
  'ace_step_1.5_sft': 2,    // SFT split: 50 steps default
  'ace_step_1.5_turbo': 2,  // Turbo: 8 steps default
  'ace_step_1.5_xl_sft': 2,    // XL SFT: 50 steps default
  'ace_step_1.5_xl_turbo': 2,  // XL Turbo: 8 steps default

  // MiniMax Music 3: 2 phases (AR planner + KSampler diffusion)
  // Phase 1: the 8B planner emits one progress tick per audio frame (25/s of
  // requested duration, so 60s => ~1500 steps) and may stop early
  // Phase 2: KSampler diffusion (30 steps default)
  'minimax_music3': 2,
};

/**
 * Default step counts per workflow.
 * LightX2V workflows use 4-step LoRA distillation for faster generation.
 * Standard workflows use 20 steps for higher quality.
 * Image workflows have their own step counts.
 *
 * This is used when params.steps is not explicitly provided.
 */
const WORKFLOW_DEFAULT_STEPS: Record<string, number> = {
  // LightX2V workflows: 4 steps (fast LoRA distillation)
  'wan_v2.2-14b-fp8_t2v_lightx2v': 4,
  'wan_v2.2-14b-fp8_i2v_lightx2v': 4,
  'wan_v2.2-14b-fp8_s2v_lightx2v': 4,
  // Animate workflows use 6 steps per manifest.json defaults
  'wan_v2.2-14b-fp8_animate-move_lightx2v': 6,
  'wan_v2.2-14b-fp8_animate-replace_lightx2v': 6,

  // Standard Wan workflows: 20 steps (full quality)
  'wan_v2.2-14b-fp8_t2v': 20,
  'wan_v2.2-14b-fp8_i2v': 20,
  'wan_v2.2-14b-fp8_s2v': 20,
  // NOTE: animate-move and animate-replace only have lightx2v versions

  // LTX-2.3 workflows: distilled fp8 (distillation baked in, 8 Stage 1 + 4 Stage 2)
  'ltx23-22b-fp8_t2v_distilled': 8,
  'ltx23-22b-fp8_i2v_distilled': 8,
  'ltx23-22b-fp8_a2v_distilled': 8,
  'ltx23-22b-fp8_ia2v_distilled': 8,

  // LTX-2.3 V2V Union Control (canny, depth, pose, detailer, outpaint via IC-LoRA)
  'ltx23-22b-fp8_v2v_distilled': 8,  // Distilled: 8 Stage 1 + 4 Stage 2 = 12 internal
  'ltx23-22b-fp8_v2v_dev': 30,       // Dev: 30 Stage 1 + 4 Stage 2 = 34 internal

  // LTX-2.3 Dev workflows: non-distilled (30 Stage 1 + 4 Stage 2)
  'ltx23-22b-fp8_t2v_dev': 30,
  'ltx23-22b-fp8_i2v_dev': 30,
  'ltx23-22b-fp8_a2v_dev': 30,
  'ltx23-22b-fp8_ia2v_dev': 30,

  // Official LTX-2.5 schedules.
  'ltx25-22b-int8_t2v_distilled': 8,
  'ltx25-22b-int8_i2v_distilled': 8,
  'ltx25-22b-int8_a2v_distilled': 8,
  'ltx25-22b-int8_ia2v_distilled': 8,
  'ltx25-22b-int8_t2v_dev': 30,
  'ltx25-22b-int8_i2v_dev': 30,
  'ltx25-22b-int8_a2v_dev': 30,
  'ltx25-22b-int8_ia2v_dev': 30,
  'ltx25-22b-int8_v2v_distilled': 8,
  'ltx25-22b-int8_v2v_dev': 30,

  // LTX-2.3 10Eros v1.4: DMD LoRA fixed 9-step Stage 1 manual sigmas (+ fixed Stage 2)
  'ltx23-22b-10eros-v1.4-fp8mixed_i2v': 9,

  // Official CFG-distilled MiniMax H3 workflow.
  'minimax-h3-fl2va-fp8_t2v': 20,
  'minimax-h3-fl2va-fp8_i2v': 20,
  'minimax-h3-fl2va-fp8_flf2v': 20,
  'minimax-h3-ref2va-fp8_r2v': 20,
  // Turbo LoRA: 4-step design point on the same checkpoint.
  'minimax-h3-fl2va-fp8_t2v_turbo': 4,
  'minimax-h3-fl2va-fp8_i2v_turbo': 4,
  'minimax-h3-fl2va-fp8_flf2v_turbo': 4,
  'minimax-h3-ref2va-fp8_r2v_turbo': 4,

  // Image workflows
  'z_image_turbo_bf16': 4,  // Turbo model uses fewer steps
  'krea2_turbo_fp8_scaled': 8,  // Krea 2 Turbo: distilled 8-step
  'krea2_identity_edit_v1_2': 10,  // Krea 2 Identity Edit v1.2 recommended Turbo default
  'krea2_identity_edit_sogni_v0_3_alpha': 10,  // Sogni Identity Edit v0.3 Alpha (same Turbo envelope)
  'dark_beast_krea2_identity_edit_v1_2': 10,  // Dark Beast Krea identity edit validation default
  'dark_beast_z_image_turbo_v9_bf16': 8,  // Author default: 8 steps
  'dark_beast_krea2_fp8': 16,  // Embedded workflow default: 16 steps
  'one_obsession_v22_fp16': 28,  // Author range: 25-35 steps
  // Qwen Image Edit 2511
  'qwen_image_edit_2511_fp8': 20,  // Full quality
  'qwen_image_edit_2511_fp8_lightning': 4,  // Lightning LoRA uses 4 steps
  // Qwen Image 2512
  'qwen_image_2512_fp8': 20,  // Full quality
  'qwen_image_2512_fp8_lightning': 4,  // Lightning LoRA uses 4 steps

  // FLUX.1 models (migrated from Forge worker)
  'flux1-schnell-fp8': 4,           // Fast 4-step model
  'chroma-v.46-flash_fp8': 10,      // Fast 10-step model
  'chroma-v48-detail-svd_fp8': 20,  // High-detail 20-step model
  'chroma1-hd_fp8_scaled': 26,      // Chroma1-HD official workflow default

  // ACE-Step audio workflows
  'ace_step_1.5_sft': 50,           // SFT split: 50-step high quality
  'ace_step_1.5_turbo': 8,          // Turbo: 8-step fast generation
  'ace_step_1.5_xl_sft': 50,        // XL SFT: 50-step high quality
  'ace_step_1.5_xl_turbo': 8,       // XL Turbo: 8-step fast generation
  'minimax_music3': 30,             // Official ComfyUI recipe: 30-step euler/simple
};

/**
 * Internal step multiplier for workflows where ComfyUI's internal step count
 * differs from the user-facing step count.
 *
 * Animate workflows (animate-move, animate-replace) use the WanAnimateToVideo
 * node which processes video frames in a way that results in many more internal
 * diffusion steps than the user-requested step count.
 *
 * For example: User requests 6 steps → ComfyUI runs ~159 internal steps (~26.5x)
 *
 * This multiplier is used in initial ETA calculation to provide accurate estimates
 * before actual progress events arrive.
 */
const INTERNAL_STEP_MULTIPLIER: Record<string, number> = {
  // Animate workflows have ~26.5x internal step multiplier
  // (159 internal steps for 6 user steps)
  'wan_v2.2-14b-fp8_animate-move_lightx2v': 26.5,
  'wan_v2.2-14b-fp8_animate-replace_lightx2v': 26.5,
};

/**
 * LTX-2 Stage 2 fixed step count.
 * Stage 2 always runs exactly 4 steps regardless of user's step setting.
 * This is used for refinement after 2x upscaling.
 */
const LTX2_STAGE2_FIXED_STEPS = 4;

/**
 * Check if a workflow is an LTX-2 workflow.
 * LTX-2 workflows have special 2-stage handling where Stage 2 has fixed steps.
 */
export function isLtx2Workflow(workflowId: WorkflowId): boolean {
  return workflowId.startsWith('ltx23-') || workflowId.startsWith('ltx25-');
}

/** LTX-2.5 distilled graphs use an official fixed eight-step Stage 1 schedule. */
export function isLtx25DistilledWorkflow(workflowId: WorkflowId): boolean {
  return workflowId.startsWith('ltx25-') && workflowId.endsWith('_distilled');
}

/**
 * Check if a workflow is an ACE-Step audio workflow.
 * ACE-Step workflows have 2 phases: LM text encoding + KSampler diffusion.
 * The LM phase reports progress with high step counts (100+) that should
 * NOT be filtered as frame processors.
 */
export function isAceStepWorkflow(workflowId: WorkflowId): boolean {
  // MiniMax Music 3 shares the two-phase audio shape: an AR planner phase that
  // reports high step counts (one tick per 1/25s audio frame) followed by a
  // short KSampler diffusion phase, so it needs the same ETA handling.
  return workflowId.startsWith('ace_step_') || workflowId === 'minimax_music3';
}

/**
 * Get the internal step multiplier for a workflow.
 * Returns 1 for workflows where user steps = internal steps.
 */
export function getInternalStepMultiplier(workflowId: WorkflowId): number {
  return INTERNAL_STEP_MULTIPLIER[workflowId] ?? 1;
}

/**
 * Get the default step count for a workflow.
 * Returns workflow-specific default, or 20 as a fallback.
 */
export function getWorkflowDefaultSteps(workflowId: WorkflowId): number {
  return WORKFLOW_DEFAULT_STEPS[workflowId] ?? 20;
}

/**
 * Frames per batch segment for S2V batch workflows.
 * Each segment generates 77 frames.
 */
const S2V_BATCH_FRAMES_PER_SEGMENT = 77;

/**
 * Calculate expected phases for a workflow based on job parameters.
 *
 * For S2V workflows, the number of phases depends on the requested frame count:
 * - 1-77 frames → 1 phase
 * - 78-154 frames → 2 phases (1 base + 1 extend)
 * - 155-231 frames → 3 phases (1 base + 2 extend)
 * - etc.
 *
 * S2V workflows use dynamic batching via WanSoundImageToVideoExtend nodes.
 */
export function calculateWorkflowPhases(
  workflowId: WorkflowId,
  params?: Partial<WorkflowParameters>
): number {
  // Check if this is an S2V workflow (supports dynamic batching)
  const isS2VWorkflow = workflowId.includes('_s2v');

  if (isS2VWorkflow && params?.frames) {
    // Calculate phases based on requested frames
    // Each batch handles ~77 frames
    const phases = Math.ceil(params.frames / S2V_BATCH_FRAMES_PER_SEGMENT);
    return Math.max(1, phases);
  }

  return BASE_WORKFLOW_PHASES[workflowId] ?? 1;
}

/**
 * Get the expected number of render phases for a workflow.
 * For simple usage without job parameters.
 */
export function getWorkflowPhaseCount(workflowId: WorkflowId): number {
  return BASE_WORKFLOW_PHASES[workflowId] ?? 1;
}

export interface ETAState {
  /** Current render phase (1-indexed) */
  currentPhase: number;
  /** Total expected phases for this workflow */
  totalPhases: number;
  /** Steps completed in current phase */
  stepsInPhase: number;
  /** Max steps for current phase (from ComfyUI progress.max) */
  maxStepsInPhase: number;
  /** Total steps completed across all phases */
  totalStepsCompleted: number;
  /** Exponentially weighted moving average of step duration (ms) */
  ewmaStepDurationMs: number;
  /** Timestamp of last step completion */
  lastStepTimestamp: number;
  /** Timestamp when inference started */
  inferenceStartTimestamp: number;
  /** Last reported step value (to detect phase transitions) */
  lastStepValue: number;
  /** Number of step samples collected (for EWMA warm-up) */
  sampleCount: number;
  /** History of recent step durations for variance analysis */
  recentStepDurations: number[];

  // Benchmark and accuracy tracking
  /** Job ID for tracking */
  jobId: string;
  /** Workflow ID */
  workflowId: WorkflowId;
  /** Job parameters for benchmark storage */
  jobParams: {
    width: number;
    height: number;
    frames: number;
    steps: number;
    sampler?: string;
    interpolation?: 'film' | 'rife' | 'none';
  };
  /** Initial baseline estimate (from GPU + historical data) */
  baselineMsPerStep: number;
  /** ETA predictions at milestones for accuracy tracking */
  predictions: {
    at25?: { etaSeconds: number; timestamp: number };
    at50?: { etaSeconds: number; timestamp: number };
    at75?: { etaSeconds: number; timestamp: number };
  };
  /** 1-second logging interval timer */
  loggingInterval?: NodeJS.Timeout;
  /** Last logged ETA for change detection */
  lastLoggedEtaSeconds: number;

  // Initial estimate tracking (before progress events arrive)
  /** Initial ETA estimate in seconds (from baseline + historical data) */
  initialETASeconds: number;
  /** Whether we've received first progress event */
  hasReceivedProgress: boolean;

  // Progress-based ETA tracking (for countdown when steps don't change)
  /** Timestamp when ETA was last calculated from actual progress */
  lastProgressETATimestamp: number;
  /** ETA value from the last progress-based calculation */
  lastProgressETASeconds: number;
  /** Step value when ETA was last calculated from progress */
  lastProgressStepValue: number;
  /** Phase when ETA was last calculated from progress */
  lastProgressPhase: number;

  // Cold/hot model tracking
  /** Whether this job required a cold model load */
  wasColdStart: boolean;
  /** Model load start timestamp */
  modelLoadStartTimestamp?: number;
  /** Model load duration in ms */
  modelLoadDurationMs?: number;

  // First-step tracking
  /** Duration of the first step in ms (for overhead calculation) */
  firstStepDurationMs?: number;
  /** Whether we've passed the first step */
  passedFirstStep: boolean;

  // Variance tracking
  /** Sum of squared step durations (for std dev calculation) */
  stepDurationSumSquares: number;
  /** Sum of step durations */
  stepDurationSum: number;

  // Post-processing tracking
  /** VAE decode start timestamp */
  vaeDecodeStartTimestamp?: number;
  /** Video encoding start timestamp */
  videoEncodeStartTimestamp?: number;

  // Phase transition tracking
  /** Average phase transition overhead in ms (model switching time) */
  phaseTransitionOverheadMs?: number;

  // Main sampler node tracking (for filtering out preprocessing nodes)
  /** Node ID of the main KSampler (the one with the largest max steps) */
  mainSamplerNode?: string;
  /** Max steps from the main sampler node */
  mainSamplerMaxSteps: number;

  // LTX-2 specific tracking for asymmetric phase step counts
  /** Whether this is an LTX-2 workflow (2-stage with fixed Stage 2) */
  isLtx2Workflow: boolean;
  /** Whether this is an ACE-Step audio workflow (LM text encoding + KSampler diffusion) */
  isAceStepWorkflow: boolean;
  /** Max steps observed in each phase (for LTX-2: [Stage1Steps, 4]) */
  phaseMaxSteps: number[];
  /** Steps completed in each phase (for accurate progress calculation) */
  phaseStepsCompleted: number[];
  /** Steps missed at start due to catching sampler mid-progress (for display adjustment) */
  missedInitialSteps: number;
}

/**
 * Create initial ETA state for a new job.
 *
 * @param workflowId - The workflow being executed
 * @param jobId - Job ID for tracking
 * @param params - Job parameters (used for phase calculation and baseline lookup)
 * @param isColdStart - Whether this requires a model load (cold start)
 */
export function createETAState(
  workflowId: WorkflowId,
  jobId: string,
  params: Partial<WorkflowParameters>,
  isColdStart = false
): ETAState {
  const width = params.width || 640;
  const height = params.height || 640;
  // Image workflows produce 1 frame; video workflows default to 81
  const frames = params.frames || (isImageWorkflow(workflowId) ? 1 : 81);
  // Use workflow-specific step defaults (4 for LightX2V, 20 for standard, etc.)
  // The official LTX-2.5 distilled graph uses ManualSigmas, so a stale or
  // out-of-contract client step value must not change ETA accounting. Dev uses
  // LTXVScheduler and remains configurable for Stage 1.
  const steps = isLtx25DistilledWorkflow(workflowId)
    ? getWorkflowDefaultSteps(workflowId)
    : params.steps || getWorkflowDefaultSteps(workflowId);
  const sampler = typeof params.sampler === 'string' && params.sampler.trim()
    ? params.sampler.trim().toLowerCase().replace(/[\s-]+/g, '_')
    : workflowId === 'minimax-h3-ref2va-fp8_r2v_turbo'
      ? 'euler'
      : workflowId.startsWith('minimax-h3-') && workflowId.endsWith('_turbo')
        ? 'er_sde'
      : undefined;
  // Interpolation only applies to video workflows
  const interpolation = isImageWorkflow(workflowId)
    ? undefined
    : (params.interpolation as 'film' | 'rife' | 'none' | undefined);

  // Get baseline from benchmark storage if available
  let baselineMsPerStep = DEFAULT_MS_PER_STEP;
  if (benchmarkStorage) {
    baselineMsPerStep = benchmarkStorage.getBaselineMsPerStep(workflowId, { width, height, frames, sampler });
  }

  const totalPhases = calculateWorkflowPhases(workflowId, params);

  // Calculate initial ETA estimate (same logic as getInitialETAEstimate)
  // NOTE: 'steps' from the user/socket represents TOTAL steps across all phases,
  // not per-phase. For a 2-phase workflow with 4 user steps, each phase runs 2 steps.
  // So totalSteps = steps (not steps * phases).
  //
  // IMPORTANT: For animate workflows, the internal ComfyUI step count is much higher
  // than the user-facing step count (e.g., 6 user steps → ~159 internal steps).
  // We must multiply by the internal step multiplier to get accurate initial ETA.
  //
  // IMPORTANT: For LTX-2 workflows, Stage 2 always adds fixed 4 steps.
  // User's N steps = Stage 1, then Stage 2 adds 4 more.
  let modelLoadMs = 0;
  if (isColdStart && benchmarkStorage) {
    modelLoadMs = benchmarkStorage.getModelLoadEstimate(workflowId, true);
  }
  const internalStepMultiplier = getInternalStepMultiplier(workflowId);
  let totalInternalSteps = steps * internalStepMultiplier;
  // LTX-2: Add fixed Stage 2 steps to initial ETA calculation
  if (isLtx2Workflow(workflowId)) {
    totalInternalSteps = steps + LTX2_STAGE2_FIXED_STEPS;
  }
  const inferenceMs = totalInternalSteps * baselineMsPerStep;
  let tailMs = 0;
  let uploadMs = 0;
  if (benchmarkStorage) {
    tailMs = benchmarkStorage.getWorkflowTailEstimate(workflowId, frames);
    const postProc = benchmarkStorage.getPostProcessingEstimate({
      frames,
      interpolation,
      fileSizeMB: estimateFileSizeMB({ width, height, frames }),
    });
    if (interpolation && interpolation !== 'none') {
      tailMs += postProc.interpolationMs;
    }
    uploadMs = postProc.uploadMs;
  }
  // H3's joint audio/video pipeline is several times slower than the generic
  // Wan-era per-step prior. Prefer its measured end-to-end reference until a
  // same-GPU local completion replaces it. The reference already includes
  // model execution and local post-processing, so do not add those estimates
  // a second time.
  const workflowReferenceRenderMs = benchmarkStorage?.getWorkflowReferenceRenderEstimateMs(
    workflowId,
    { width, height, frames, sampler },
    isColdStart,
  ) ?? null;
  const initialETASeconds = Math.round(
    (workflowReferenceRenderMs ?? (modelLoadMs + inferenceMs + tailMs + uploadMs)) / 1000,
  );

  return {
    currentPhase: 1,
    totalPhases,
    stepsInPhase: 0,
    maxStepsInPhase: 0,
    totalStepsCompleted: 0,
    ewmaStepDurationMs: baselineMsPerStep, // Initialize with baseline instead of 0
    lastStepTimestamp: 0,
    inferenceStartTimestamp: Date.now(),
    lastStepValue: 0,
    sampleCount: 0,
    recentStepDurations: [],
    // Benchmark tracking
    jobId,
    workflowId,
    jobParams: { width, height, frames, steps, sampler, interpolation },
    baselineMsPerStep,
    predictions: {},
    lastLoggedEtaSeconds: -1,
    // Initial estimate tracking
    initialETASeconds,
    hasReceivedProgress: false,
    // Progress-based ETA tracking (for countdown)
    lastProgressETATimestamp: 0,
    lastProgressETASeconds: 0,
    lastProgressStepValue: 0,
    lastProgressPhase: 1,
    // Cold/hot tracking
    wasColdStart: isColdStart,
    passedFirstStep: false,
    // Variance tracking
    stepDurationSumSquares: 0,
    stepDurationSum: 0,
    // Main sampler node tracking
    mainSamplerMaxSteps: 0,
    // LTX-2 specific tracking
    isLtx2Workflow: isLtx2Workflow(workflowId),
    // ACE-Step audio workflow tracking
    isAceStepWorkflow: isAceStepWorkflow(workflowId),
    phaseMaxSteps: [],
    phaseStepsCompleted: [],
    // Missed initial steps (for fast samplers caught mid-progress)
    missedInitialSteps: 0,
  };
}

/**
 * Mark that model loading has started.
 */
export function markModelLoadStart(state: ETAState): void {
  state.modelLoadStartTimestamp = Date.now();
}

/**
 * Mark that model loading has completed.
 */
export function markModelLoadComplete(state: ETAState): void {
  if (state.modelLoadStartTimestamp) {
    state.modelLoadDurationMs = Date.now() - state.modelLoadStartTimestamp;

    // Record to benchmark storage
    if (benchmarkStorage) {
      benchmarkStorage.recordModelLoadTime(
        state.workflowId,
        state.modelLoadDurationMs,
        state.wasColdStart
      );
    }

    logger.info(
      `Model load complete: ${(state.modelLoadDurationMs / 1000).toFixed(1)}s ` +
      `(${state.wasColdStart ? 'cold' : 'hot'} start)`
    );
  }
}

/**
 * Get initial ETA estimate before inference starts.
 * Useful for showing users an estimate immediately when job is queued.
 *
 * @param state - ETA state created for the job
 * @returns Initial ETA estimate in seconds
 */
export function getInitialETAEstimate(state: ETAState): {
  etaSeconds: number;
  confidenceInterval: { min: number; max: number };
  breakdown: {
    modelLoadSeconds: number;
    inferenceSeconds: number;
    postProcessingSeconds: number;
    uploadSeconds: number;
  };
} {
  // Estimate model load time
  let modelLoadMs = 0;
  if (state.wasColdStart && benchmarkStorage) {
    modelLoadMs = benchmarkStorage.getModelLoadEstimate(state.workflowId, true);
  }

  // Calculate total steps
  // NOTE: 'steps' from the user/socket is the TOTAL steps across all phases.
  // For a 2-phase workflow with 4 user steps, each phase runs 2 steps internally,
  // but the user's perspective is "4 steps". Don't multiply by phases.
  //
  // IMPORTANT: For animate workflows, the internal ComfyUI step count is much higher
  // than the user-facing step count (e.g., 6 user steps → ~159 internal steps).
  // We must multiply by the internal step multiplier to get accurate initial ETA.
  //
  // IMPORTANT: For LTX-2 workflows, Stage 2 always adds fixed 4 steps.
  const internalStepMultiplier = getInternalStepMultiplier(state.workflowId);
  let totalInternalSteps = state.jobParams.steps * internalStepMultiplier;
  // LTX-2: Add fixed Stage 2 steps
  if (state.isLtx2Workflow) {
    totalInternalSteps = state.jobParams.steps + LTX2_STAGE2_FIXED_STEPS;
  }

  // Estimate inference time using baseline
  const inferenceMs = totalInternalSteps * state.baselineMsPerStep;

  // Get post-processing estimates using tracked tail time
  let tailMs = 0;
  let uploadMs = 0;
  if (benchmarkStorage) {
    tailMs = benchmarkStorage.getWorkflowTailEstimate(state.workflowId, state.jobParams.frames);
    const postProc = benchmarkStorage.getPostProcessingEstimate({
      frames: state.jobParams.frames,
      interpolation: state.jobParams.interpolation,
      fileSizeMB: estimateFileSizeMB(state.jobParams),
    });
    if (state.jobParams.interpolation && state.jobParams.interpolation !== 'none') {
      tailMs += postProc.interpolationMs;
    }
    uploadMs = postProc.uploadMs;
  }

  // Dedicated workflow references represent the complete render and must not
  // be combined with generic model-load/tail estimates. Once this GPU records
  // a matching job, the benchmark store returns that local end-to-end timing.
  const workflowReferenceRenderMs = benchmarkStorage?.getWorkflowReferenceRenderEstimateMs(
    state.workflowId,
    {
      width: state.jobParams.width,
      height: state.jobParams.height,
      frames: state.jobParams.frames,
      sampler: state.jobParams.sampler,
    },
    state.wasColdStart,
  ) ?? null;
  const totalMs = workflowReferenceRenderMs ?? (modelLoadMs + inferenceMs + tailMs + uploadMs);
  const etaSeconds = Math.round(totalMs / 1000);

  // Get confidence interval (wider for initial estimate)
  let confidenceInterval = { min: etaSeconds, max: etaSeconds };
  if (benchmarkStorage) {
    // Use 0 samples to get widest interval
    confidenceInterval = benchmarkStorage.getConfidenceInterval(etaSeconds, 0);
  } else {
    // 50% margin for initial estimate
    confidenceInterval = {
      min: Math.round(etaSeconds * 0.5),
      max: Math.round(etaSeconds * 1.5),
    };
  }

  return {
    etaSeconds,
    confidenceInterval,
    breakdown: {
      modelLoadSeconds: workflowReferenceRenderMs === null ? Math.round(modelLoadMs / 1000) : 0,
      inferenceSeconds: Math.round((workflowReferenceRenderMs ?? inferenceMs) / 1000),
      postProcessingSeconds: workflowReferenceRenderMs === null ? Math.round(tailMs / 1000) : 0,
      uploadSeconds: workflowReferenceRenderMs === null ? Math.round(uploadMs / 1000) : 0,
    },
  };
}

/**
 * Get translated progress from ETA state.
 * Maps internal phase-based progress to user-facing total steps.
 *
 * For workflows where ComfyUI's internal step count differs from the user's
 * requested steps (e.g., animate workflows), this scales the progress
 * proportionally so users see "Step 3/6" instead of "Step 79/159".
 *
 * For LTX-2 workflows, handles asymmetric phases where Stage 1 has N user steps
 * and Stage 2 has fixed 4 steps. Progress is normalized so users see smooth
 * progression from 1 to N (their requested steps).
 *
 * @param state - Current ETA state
 * @returns Object with currentStep (1-indexed when started, 0 before first step) and totalSteps
 */
export function getTranslatedProgress(state: ETAState): {
  currentStep: number;
  totalSteps: number;
} {
  // Before any progress data, use initial estimate
  if (state.totalStepsCompleted === 0 || state.maxStepsInPhase === 0) {
    return {
      currentStep: 0,
      totalSteps: state.jobParams.steps,
    };
  }

  const userTotalSteps = state.jobParams.steps;

  // LTX-2 special handling: asymmetric phases (Stage 1: N steps, Stage 2: fixed 4 steps)
  // Normalize progress so users see smooth 1 to N progression
  //
  // When we catch the sampler mid-progress (missedInitialSteps > 0), we adjust
  // the calculation so users see smooth progression from step 1 instead of
  // suddenly jumping to a high step number.
  if (state.isLtx2Workflow) {
    // Calculate total internal steps: Stage 1 (user's N) + Stage 2 (fixed 4)
    const stage1Steps = userTotalSteps; // User-specified steps = Stage 1
    const stage2Steps = LTX2_STAGE2_FIXED_STEPS; // Always 4
    const totalInternalSteps = stage1Steps + stage2Steps;

    // Calculate completed internal steps across phases
    let completedInternalSteps = 0;
    for (let i = 0; i < state.phaseStepsCompleted.length; i++) {
      completedInternalSteps += state.phaseStepsCompleted[i];
    }
    // Add current phase's progress
    completedInternalSteps += state.stepsInPhase;

    // Map internal progress to user's requested step count
    // E.g., for 20 user steps: internal 24 total → at step 12 → user sees 10/20
    let scaledCurrentStep: number;
    if (state.missedInitialSteps > 0) {
      // Offset progress by missed steps so display starts from a lower number
      const effectiveCompleted = completedInternalSteps - state.missedInitialSteps;
      const effectiveTotal = totalInternalSteps - state.missedInitialSteps;
      scaledCurrentStep = Math.max(1, Math.min(
        userTotalSteps,
        Math.round((effectiveCompleted / Math.max(1, effectiveTotal)) * userTotalSteps)
      ));
    } else {
      scaledCurrentStep = Math.max(1, Math.min(
        userTotalSteps,
        Math.round((completedInternalSteps / totalInternalSteps) * userTotalSteps)
      ));
    }

    return {
      currentStep: Math.min(scaledCurrentStep, userTotalSteps),
      totalSteps: userTotalSteps,
    };
  }

  // ACE-Step handling: Phase 1 (LM) has variable steps, Phase 2 (KSampler) has user's steps
  // Scale progress across both phases using actual per-phase step counts
  if (state.isAceStepWorkflow) {
    let completedFromPreviousPhases = 0;
    for (const completed of state.phaseStepsCompleted) {
      completedFromPreviousPhases += completed;
    }
    const overallCompleted = completedFromPreviousPhases + state.stepsInPhase;

    // Total = completed phases' actual max + current max + future phases' expected steps
    let totalFromCompletedPhases = 0;
    for (const phaseMax of state.phaseMaxSteps) {
      totalFromCompletedPhases += phaseMax;
    }
    let totalExpected = totalFromCompletedPhases + state.maxStepsInPhase;
    const futurePhases = Math.max(0, state.totalPhases - state.currentPhase);
    if (futurePhases > 0) {
      totalExpected += userTotalSteps;
    }

    const scaledCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((overallCompleted / Math.max(1, totalExpected)) * userTotalSteps)
    ));

    return {
      currentStep: scaledCurrentStep,
      totalSteps: userTotalSteps,
    };
  }

  // Standard handling: Scale internal progress to user's requested step count.
  // E.g., if ComfyUI runs 159 internal steps but user requested 6:
  // internal 26/159 → user 1/6, internal 159/159 → user 6/6
  //
  // When we catch the sampler mid-progress (missedInitialSteps > 0), we adjust
  // the calculation so users see smooth progression from step 1 instead of
  // suddenly jumping to a high step number.
  const internalTotalSteps = state.totalPhases * state.maxStepsInPhase;
  let scaledCurrentStep: number;

  if (state.missedInitialSteps > 0) {
    // Offset progress by missed steps so display starts from a lower number
    const effectiveCompleted = state.totalStepsCompleted - state.missedInitialSteps;
    const effectiveTotal = internalTotalSteps - state.missedInitialSteps;
    scaledCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((effectiveCompleted / Math.max(1, effectiveTotal)) * userTotalSteps)
    ));
  } else {
    scaledCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((state.totalStepsCompleted / internalTotalSteps) * userTotalSteps)
    ));
  }

  return {
    currentStep: scaledCurrentStep,
    totalSteps: userTotalSteps,
  };
}

/**
 * Default ms per step when no baseline is available.
 * Conservative estimate for unknown hardware.
 */
const DEFAULT_MS_PER_STEP = 6000;

/**
 * EWMA smoothing factor.
 * - Higher values (closer to 1) = more responsive to recent changes
 * - Lower values = smoother, more stable estimates
 * 0.2 provides good balance between stability and responsiveness
 */
const EWMA_ALPHA = 0.2;

/**
 * Number of recent samples to keep for variance analysis
 */
const RECENT_SAMPLES_COUNT = 10;

/**
 * Minimum samples needed before trusting EWMA
 */
const MIN_SAMPLES_FOR_EWMA = 3;

export interface ETAResult {
  /** Estimated seconds remaining until job completion */
  etaSeconds: number;
  /** Current phase number (1-indexed) */
  currentPhase: number;
  /** Total phases in workflow */
  totalPhases: number;
  /** Overall progress percentage (0-100) */
  overallProgress: number;
  /** Confidence level: 'low' (warming up), 'medium', 'high' */
  confidence: 'low' | 'medium' | 'high';
  /** Average step duration in seconds (for debugging) */
  avgStepDurationSec: number;

  // Enhanced estimation data
  /** Confidence interval bounds in seconds */
  confidenceInterval: { min: number; max: number };
  /** Breakdown of remaining time by phase */
  breakdown: {
    /** Remaining inference time */
    inferenceSeconds: number;
    /** Estimated post-processing time (VAE decode, encoding, etc.) */
    postProcessingSeconds: number;
    /** Estimated upload time */
    uploadSeconds: number;
  };
  /** Whether we're in the first step (typically slower) */
  isFirstStep: boolean;

  // User-facing step translation (scales internal ComfyUI steps to user's requested total)
  /** Current step scaled to user's requested total (e.g., 79/159 internal → 3/6 user) */
  translatedCurrentStep: number;
  /** Total steps as requested by user (jobParams.steps) */
  translatedTotalSteps: number;
}

/**
 * Update ETA state with new progress and calculate ETA.
 *
 * For workflows with multiple progress-reporting nodes (e.g., animate-replace
 * with SAM2 + KSampler), we track the "main sampler" - the node with the
 * largest max steps - and only update ETA from that node's progress.
 *
 * @param state - Current ETA state (will be mutated)
 * @param progress - ComfyUI progress event { value: number, max: number, node?: string }
 * @returns ETA calculation result, or null if progress was filtered out
 */
export function updateETAState(
  state: ETAState,
  progress: { value: number; max: number; node?: string }
): ETAResult {
  const now = Date.now();
  const { value, max, node } = progress;

  // Track the main sampler node - the one with the largest max steps,
  // but filter out preprocessing nodes (DWPose, SAM2, etc.) which process
  // per-frame and have max = frame count (much larger than sampler steps).
  //
  // Heuristic: Any node with max > 50 is likely a frame processor.
  // Samplers typically use 4-30 steps (max ~50 for highest quality workflows).
  // Frame processors use frame counts (typically 73-257+ for video).
  //
  // Note: We can't rely on matching job's frame count because workflows may
  // extract a different number of frames than requested (e.g., template uses 97).
  // ACE-Step audio workflows have LM nodes with high step counts (100+) that
  // are NOT frame processors - they are the LM text encoding phase.
  // Audio workflows don't have frame processors (DWPose, SAM2, etc.).
  const isLikelyFrameProcessor = max > 50 && !state.isAceStepWorkflow;

  if (node) {
    if (max > state.mainSamplerMaxSteps && !isLikelyFrameProcessor) {
      // New node with larger max (and not a frame processor) - this is likely the main sampler
      state.mainSamplerNode = node;
      state.mainSamplerMaxSteps = max;
      // Reset progress tracking for the new main sampler
      state.totalStepsCompleted = 0;
      state.stepsInPhase = 0;
      state.lastStepValue = 0;
      // Set timestamp to now so first step can calculate duration
      state.lastStepTimestamp = now;
      state.sampleCount = 0;
      state.currentPhase = 1;

      // If we're catching the sampler mid-progress (value > 1), we missed earlier events.
      // Track how many steps we missed so we can adjust the displayed progress.
      if (value > 1) {
        state.missedInitialSteps = value - 1;
      } else {
        state.missedInitialSteps = 0;
      }
    } else if (isLikelyFrameProcessor) {
      // This is a frame-processing node (DWPose, etc.) - ignore its progress
      // Return current state without updating
      const stepsPerPhase = state.maxStepsInPhase || state.jobParams.steps;
      const totalExpectedSteps = state.totalPhases * stepsPerPhase;
      const overallCompleted = Math.max(0, (state.currentPhase - 1) * stepsPerPhase + state.stepsInPhase);
      const userTotalSteps = state.jobParams.steps;
      const etaToUse = state.lastProgressETASeconds > 0 ? state.lastProgressETASeconds : state.initialETASeconds;
      return {
        etaSeconds: etaToUse,
        currentPhase: state.currentPhase,
        totalPhases: state.totalPhases,
        overallProgress: totalExpectedSteps > 0
          ? Math.max(0, Math.min(100, Math.round((overallCompleted / totalExpectedSteps) * 100)))
          : 0,
        confidence: state.sampleCount >= 10 ? 'high' : state.sampleCount >= 3 ? 'medium' : 'low',
        avgStepDurationSec: state.ewmaStepDurationMs / 1000,
        confidenceInterval: { min: etaToUse, max: etaToUse },
        breakdown: { inferenceSeconds: 0, postProcessingSeconds: 0, uploadSeconds: 0 },
        isFirstStep: false,
        translatedCurrentStep: Math.max(1, Math.min(userTotalSteps, Math.round((overallCompleted / Math.max(1, totalExpectedSteps)) * userTotalSteps))),
        translatedTotalSteps: userTotalSteps,
      };
    } else if (state.mainSamplerNode && node !== state.mainSamplerNode) {
      // Different node with smaller max - could be:
      // 1. A phase transition (new sampler in Stage 2)
      // 2. An unrelated node we should ignore
      //
      // Check for phase transition: value went backwards OR max changed with low value
      const looksLikePhaseTransition =
        value < state.lastStepValue ||
        (state.maxStepsInPhase > 0 && max !== state.maxStepsInPhase && value <= 2);

      if (looksLikePhaseTransition && !isLikelyFrameProcessor) {
        // This is a new sampler for a new phase - accept it as the new main sampler
        state.mainSamplerNode = node;
        state.mainSamplerMaxSteps = max;
        // Note: missedInitialSteps stays from previous phase, but phase transition
        // handling below will record the completed phase and reset tracking
      } else {
        // Unrelated node - ignore it
        const stepsPerPhase = state.maxStepsInPhase || state.jobParams.steps;
        const totalExpectedSteps = state.totalPhases * stepsPerPhase;
        const overallCompleted = Math.max(0, (state.currentPhase - 1) * stepsPerPhase + state.stepsInPhase);
        const userTotalSteps = state.jobParams.steps;
        // Use last calculated ETA, or fall back to initial estimate if we haven't calculated one yet
        const etaToUse = state.lastProgressETASeconds > 0 ? state.lastProgressETASeconds : state.initialETASeconds;
        return {
          etaSeconds: etaToUse,
          currentPhase: state.currentPhase,
          totalPhases: state.totalPhases,
          overallProgress: totalExpectedSteps > 0
            ? Math.max(0, Math.min(100, Math.round((overallCompleted / totalExpectedSteps) * 100)))
            : 0,
          confidence: state.sampleCount >= 10 ? 'high' : state.sampleCount >= 3 ? 'medium' : 'low',
          avgStepDurationSec: state.ewmaStepDurationMs / 1000,
          confidenceInterval: { min: etaToUse, max: etaToUse },
          breakdown: { inferenceSeconds: 0, postProcessingSeconds: 0, uploadSeconds: 0 },
          isFirstStep: false,
          translatedCurrentStep: Math.max(1, Math.min(userTotalSteps, Math.round((overallCompleted / Math.max(1, totalExpectedSteps)) * userTotalSteps))),
          translatedTotalSteps: userTotalSteps,
        };
      }
    }
  }

  // Mark that we've received actual progress data
  state.hasReceivedProgress = true;

  // Detect phase transition: step value decreased or max changed significantly
  // This happens when a new KSampler node starts executing
  const phaseTransition =
    value < state.lastStepValue ||
    (state.maxStepsInPhase > 0 && max !== state.maxStepsInPhase && value <= 2);

  if (phaseTransition && state.lastStepValue > 0) {
    // Track phase transition overhead time
    // This is the time between last step of previous phase and first step of new phase
    if (state.lastStepTimestamp > 0) {
      const transitionTime = now - state.lastStepTimestamp;
      // Track phase transition overhead (typically includes model switching)
      if (!state.phaseTransitionOverheadMs) {
        state.phaseTransitionOverheadMs = transitionTime;
      } else {
        // EWMA of transition times
        state.phaseTransitionOverheadMs =
          0.3 * transitionTime + 0.7 * state.phaseTransitionOverheadMs;
      }
    }

    // Record max steps and completed steps for the phase that just finished
    // This is critical for LTX-2 where Stage 1 has N steps and Stage 2 has fixed 4 steps
    const completedPhaseIndex = state.currentPhase - 1; // 0-indexed
    if (state.phaseMaxSteps.length <= completedPhaseIndex) {
      state.phaseMaxSteps.push(state.maxStepsInPhase);
    } else {
      state.phaseMaxSteps[completedPhaseIndex] = state.maxStepsInPhase;
    }
    if (state.phaseStepsCompleted.length <= completedPhaseIndex) {
      state.phaseStepsCompleted.push(state.lastStepValue);
    } else {
      state.phaseStepsCompleted[completedPhaseIndex] = state.lastStepValue;
    }

    // New phase started
    state.currentPhase++;
    state.stepsInPhase = 0;

    // If we've exceeded our expected phases, adjust upward
    // This handles cases where we didn't know the exact phase count upfront
    if (state.currentPhase > state.totalPhases) {
      // Estimate how many more phases based on progress pattern
      // If we keep hitting phases, assume at least one more after this
      state.totalPhases = state.currentPhase + 1;
    }

    // Don't count phase transition time as step time - reset timestamp
    // This prevents the first step of new phase from having inflated time
    state.lastStepTimestamp = now;

    // IMPORTANT: Reset lastStepValue to 0 so the first step of the new phase
    // is properly counted. Otherwise, value (1) < lastStepValue (e.g., 4)
    // causes the step to not be counted.
    state.lastStepValue = 0;

    // Reset missedInitialSteps for the new phase - each phase starts fresh
    // (Stage 2 shouldn't inherit Stage 1's missed step adjustment)
    state.missedInitialSteps = 0;
  }

  // Update phase info
  state.maxStepsInPhase = max;
  state.stepsInPhase = value;

  // Calculate step duration if we have a previous timestamp
  if (state.lastStepTimestamp > 0 && value > state.lastStepValue) {
    const stepDuration = now - state.lastStepTimestamp;
    const stepsJumped = value - state.lastStepValue;

    // Handle case where multiple steps completed at once
    const durationPerStep = stepDuration / stepsJumped;

    // Ignore unreasonably fast steps (likely cached/skipped)
    // and unreasonably slow steps (likely includes other processing)
    const isReasonable = durationPerStep > 100 && durationPerStep < 300000; // 100ms to 5min

    if (isReasonable) {
      // Track first step overhead (first step of first phase is typically slower)
      if (!state.passedFirstStep && state.currentPhase === 1 && value === 1) {
        state.firstStepDurationMs = durationPerStep;
      }
      state.passedFirstStep = true;

      // Update variance tracking
      state.stepDurationSum += durationPerStep;
      state.stepDurationSumSquares += durationPerStep * durationPerStep;

      // Update EWMA
      if (state.sampleCount === 0) {
        // First sample: initialize
        state.ewmaStepDurationMs = durationPerStep;
      } else {
        // EWMA update: new_avg = alpha * new_value + (1 - alpha) * old_avg
        state.ewmaStepDurationMs =
          EWMA_ALPHA * durationPerStep + (1 - EWMA_ALPHA) * state.ewmaStepDurationMs;
      }

      state.sampleCount++;

      // Track recent samples for variance analysis
      state.recentStepDurations.push(durationPerStep);
      if (state.recentStepDurations.length > RECENT_SAMPLES_COUNT) {
        state.recentStepDurations.shift();
      }
    }

    state.totalStepsCompleted += stepsJumped;
  } else if (state.lastStepTimestamp === 0) {
    // First progress event - record timestamp but don't calculate duration
    state.totalStepsCompleted = value;
  }

  state.lastStepTimestamp = now;
  state.lastStepValue = value;

  // Calculate remaining work
  const stepsRemainingThisPhase = max - value;
  const phasesRemaining = Math.max(0, state.totalPhases - state.currentPhase);

  // Estimate steps per phase based on current phase's max
  // For dual-model workflows (t2v/i2v), each phase has same step count
  // For LTX-2, Stage 2 has fixed 4 steps regardless of Stage 1
  const stepsPerPhase = max;

  let totalRemainingSteps: number;
  if (state.isLtx2Workflow && phasesRemaining > 0) {
    // LTX-2: Stage 2 always has fixed 4 steps
    // Remaining = steps left in current phase + Stage 2's fixed 4 steps
    totalRemainingSteps = stepsRemainingThisPhase + LTX2_STAGE2_FIXED_STEPS;
  } else if (state.isAceStepWorkflow && phasesRemaining > 0) {
    // ACE-Step: Phase 2 (KSampler) uses user's requested step count
    // Remaining = LM steps left + KSampler's user-requested steps
    totalRemainingSteps = stepsRemainingThisPhase + state.jobParams.steps;
  } else {
    totalRemainingSteps = stepsRemainingThisPhase + phasesRemaining * stepsPerPhase;
  }

  // Add phase transition overhead for remaining phases
  // This accounts for model switching time between phases
  const phaseTransitionOverhead = phasesRemaining > 0 && state.phaseTransitionOverheadMs
    ? phasesRemaining * state.phaseTransitionOverheadMs
    : 0;

  // Calculate ETA
  let etaSeconds: number;
  let confidence: 'low' | 'medium' | 'high';

  if (state.sampleCount < MIN_SAMPLES_FOR_EWMA) {
    // Not enough samples - use elapsed time to estimate
    const elapsedMs = now - state.inferenceStartTimestamp;
    const completedSteps = state.totalStepsCompleted || 1;
    const estimatedMsPerStep = elapsedMs / completedSteps;

    etaSeconds = (totalRemainingSteps * estimatedMsPerStep + phaseTransitionOverhead) / 1000;
    confidence = 'low';
  } else {
    // Use EWMA for estimation plus phase transition overhead
    etaSeconds = (totalRemainingSteps * state.ewmaStepDurationMs + phaseTransitionOverhead) / 1000;

    // Determine confidence based on sample count and variance
    if (state.sampleCount >= 10) {
      confidence = 'high';
    } else {
      confidence = 'medium';
    }
  }

  // Calculate overall progress as percentage
  // For LTX-2, use actual phase step counts (Stage 1: N steps, Stage 2: 4 steps)
  let totalExpectedSteps: number;
  let overallCompleted: number;

  if (state.isLtx2Workflow) {
    // LTX-2: Stage 1 = user's requested steps, Stage 2 = fixed 4 steps
    const stage1Steps = state.jobParams.steps;
    const stage2Steps = LTX2_STAGE2_FIXED_STEPS;
    totalExpectedSteps = stage1Steps + stage2Steps;

    // Calculate completed steps across phases
    let completedFromPreviousPhases = 0;
    for (const completed of state.phaseStepsCompleted) {
      completedFromPreviousPhases += completed;
    }
    overallCompleted = completedFromPreviousPhases + value;
  } else if (state.isAceStepWorkflow) {
    // ACE-Step: Phase 1 (LM) has variable steps, Phase 2 (KSampler) has user's steps
    // Use actual per-phase step counts for accurate progress across asymmetric phases
    let completedFromPreviousPhases = 0;
    for (const completed of state.phaseStepsCompleted) {
      completedFromPreviousPhases += completed;
    }
    overallCompleted = completedFromPreviousPhases + value;

    // Total = completed phases' actual max + current phase max + future phases' expected steps
    let totalFromCompletedPhases = 0;
    for (const phaseMax of state.phaseMaxSteps) {
      totalFromCompletedPhases += phaseMax;
    }
    totalExpectedSteps = totalFromCompletedPhases + max;
    // If still in LM phase, add expected KSampler steps for remaining phases
    const futurePhases = Math.max(0, state.totalPhases - state.currentPhase);
    if (futurePhases > 0) {
      totalExpectedSteps += state.jobParams.steps;
    }
  } else {
    totalExpectedSteps = state.totalPhases * stepsPerPhase;
    overallCompleted = (state.currentPhase - 1) * stepsPerPhase + value;
  }

  const overallProgress = Math.max(0, Math.min(
    100,
    Math.round((overallCompleted / totalExpectedSteps) * 100)
  ));

  // Calculate post-processing time estimate using tracked tail time
  // The "tail" is the gap between last sampler step and job completion (VAE decode,
  // NSFW check, file save, video encode). This is separate from upload time.
  let tailMs = 0;
  let uploadMs = 0;
  if (benchmarkStorage) {
    tailMs = benchmarkStorage.getWorkflowTailEstimate(state.workflowId, state.jobParams.frames);
    // Add interpolation time if applicable (happens before the tail)
    const postProc = benchmarkStorage.getPostProcessingEstimate({
      frames: state.jobParams.frames,
      interpolation: state.jobParams.interpolation,
      fileSizeMB: estimateFileSizeMB(state.jobParams),
    });
    if (state.jobParams.interpolation && state.jobParams.interpolation !== 'none') {
      tailMs += postProc.interpolationMs;
    }
    uploadMs = postProc.uploadMs;
  }

  // Total ETA includes inference + tail overhead + upload
  const inferenceEtaSeconds = etaSeconds;
  const postProcessingSeconds = tailMs / 1000;
  const uploadSeconds = uploadMs / 1000;
  const totalEtaSeconds = inferenceEtaSeconds + postProcessingSeconds + uploadSeconds;

  const finalEtaSeconds = Math.max(0, Math.round(totalEtaSeconds));

  // Calculate confidence interval
  let confidenceInterval = { min: finalEtaSeconds, max: finalEtaSeconds };
  if (benchmarkStorage) {
    confidenceInterval = benchmarkStorage.getConfidenceInterval(finalEtaSeconds, state.sampleCount);
  } else {
    // Simple fallback confidence interval
    const margin = state.sampleCount < 5 ? 0.4 : state.sampleCount < 10 ? 0.25 : 0.15;
    confidenceInterval = {
      min: Math.max(0, Math.round(finalEtaSeconds * (1 - margin))),
      max: Math.round(finalEtaSeconds * (1 + margin)),
    };
  }

  // Track predictions at milestones for accuracy measurement
  const timestamp = now;
  if (overallProgress >= 25 && !state.predictions.at25) {
    state.predictions.at25 = { etaSeconds: finalEtaSeconds, timestamp };
  }
  if (overallProgress >= 50 && !state.predictions.at50) {
    state.predictions.at50 = { etaSeconds: finalEtaSeconds, timestamp };
  }
  if (overallProgress >= 75 && !state.predictions.at75) {
    state.predictions.at75 = { etaSeconds: finalEtaSeconds, timestamp };
  }

  // Determine if we're on the first step (typically slower)
  const isFirstStep = state.currentPhase === 1 && value === 1 && !state.passedFirstStep;

  // Update progress-based countdown tracking
  // This ensures the 1-second interval logging counts down correctly
  state.lastProgressETATimestamp = now;
  state.lastProgressETASeconds = finalEtaSeconds;
  state.lastProgressStepValue = state.stepsInPhase;
  state.lastProgressPhase = state.currentPhase;

  // Calculate user-facing step translation
  // Scale internal ComfyUI progress to user's requested step count.
  // E.g., animate workflow: 159 internal steps → 6 user steps
  // Clamp to userTotalSteps to handle post-processing nodes with extra steps
  //
  // When we catch the sampler mid-progress (missedInitialSteps > 0), we adjust
  // the calculation so users see smooth progression from step 1 instead of
  // suddenly jumping to a high step number.
  const userTotalSteps = state.jobParams.steps;
  let translatedCurrentStep: number;
  if (state.missedInitialSteps > 0) {
    // Offset progress by missed steps so display starts from a lower number
    const effectiveCompleted = overallCompleted - state.missedInitialSteps;
    const effectiveTotal = totalExpectedSteps - state.missedInitialSteps;
    translatedCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((effectiveCompleted / Math.max(1, effectiveTotal)) * userTotalSteps)
    ));
  } else {
    translatedCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((overallCompleted / totalExpectedSteps) * userTotalSteps)
    ));
  }
  const translatedTotalSteps = userTotalSteps;

  return {
    etaSeconds: finalEtaSeconds,
    currentPhase: state.currentPhase,
    totalPhases: state.totalPhases,
    overallProgress,
    confidence,
    avgStepDurationSec: state.ewmaStepDurationMs / 1000,
    confidenceInterval,
    breakdown: {
      inferenceSeconds: Math.round(inferenceEtaSeconds),
      postProcessingSeconds: Math.round(postProcessingSeconds),
      uploadSeconds: Math.round(uploadSeconds),
    },
    isFirstStep,
    translatedCurrentStep,
    translatedTotalSteps,
  };
}

/**
 * Estimate output file size in MB based on parameters.
 * Handles both video files (multi-frame) and image files (single frame).
 */
function estimateFileSizeMB(params: { width: number; height: number; frames: number }): number {
  if (params.frames <= 1) {
    // Image file estimate: ~3 bytes per pixel for PNG (varies by content)
    // Typical range: 0.5-5 MB for 512-1024px images
    const bytesPerPixel = 3;
    const bytes = params.width * params.height * bytesPerPixel;
    return bytes / (1024 * 1024);
  }

  // Video file estimate: ~0.5 bits per pixel per frame for compressed video
  const bitsPerPixelPerFrame = 0.5;
  const totalBits = params.width * params.height * params.frames * bitsPerPixelPerFrame;
  const bytes = totalBits / 8;
  return bytes / (1024 * 1024);
}

/**
 * Format ETA for display.
 * @param seconds - ETA in seconds
 * @returns Human-readable string like "2m 30s" or "8m 15s"
 */
export function formatETA(seconds: number): string {
  // Always round to whole seconds
  const roundedSeconds = Math.round(seconds);

  if (roundedSeconds < 60) {
    return `${roundedSeconds}s`;
  }

  const minutes = Math.floor(roundedSeconds / 60);
  const remainingSeconds = roundedSeconds % 60;

  if (minutes < 60) {
    return remainingSeconds > 0
      ? `${minutes}m ${remainingSeconds}s`
      : `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;

  return remainingMinutes > 0
    ? `${hours}h ${remainingMinutes}m`
    : `${hours}h`;
}

/**
 * Override phase count for specific workflow variations.
 * Call this when you detect a batch workflow with a different segment count.
 */
export function setPhaseCount(state: ETAState, phases: number): void {
  state.totalPhases = phases;
}

/**
 * Callback for ETA updates (called every 1 second).
 */
export type ETACallback = (etaSeconds: number) => void;

/**
 * Start continuous 1-second ETA logging.
 * Sends ETA updates at 1-second intervals (throttled to avoid flooding socket).
 *
 * Updates reflect the most recent velocity data:
 * - When progress events occur (via updateETAState), velocity is measured immediately
 * - This interval detects the change and sends the fresh calculation within 1 second
 * - Between progress events, ETA counts down smoothly for responsive UI
 *
 * This ensures socket updates maintain 1-second frequency while reflecting
 * velocity changes as soon as they're detected (max 1-second latency).
 *
 * @param state - ETA state to track
 * @param onETA - Optional callback called every second with the current ETA
 */
export function startETALogging(state: ETAState | null, onETA?: ETACallback): void {
  if (!state) {
    return; // State may be null if job setup failed before ETA state was created
  }
  if (state.loggingInterval) {
    return; // Already running
  }

  state.loggingInterval = setInterval(() => {
    const now = Date.now();

    // Before we have step timing data, use initial estimate countdown
    if (state.sampleCount === 0 || state.maxStepsInPhase === 0) {
      // Count down from initial estimate based on elapsed time since inference started
      const elapsedSeconds = (now - state.inferenceStartTimestamp) / 1000;
      const etaSecondsToReport = Math.max(0, Math.round(state.initialETASeconds - elapsedSeconds));

      // Call the ETA callback with countdown value
      if (onETA) {
        onETA(etaSecondsToReport);
      }

      // Log initial estimate countdown (less frequently to avoid spam)
      if (Math.abs(etaSecondsToReport - state.lastLoggedEtaSeconds) >= 5) {
        state.lastLoggedEtaSeconds = etaSecondsToReport;
        logger.debug(
          `ETA (initial estimate): ${formatETA(etaSecondsToReport)} | ` +
          `waiting for progress events...`
        );
      }
      return;
    }

    // We have step timing data - use progress-based calculation
    // Check if progress has changed since last calculation
    const progressChanged =
      state.stepsInPhase !== state.lastProgressStepValue ||
      state.currentPhase !== state.lastProgressPhase;

    let etaSecondsToReport: number;
    let etaResult: ETAResult;

    if (progressChanged || state.lastProgressETATimestamp === 0) {
      // Progress has changed - do a fresh calculation
      etaResult = calculateCurrentETA(state);
      etaSecondsToReport = etaResult.etaSeconds;

      // Store this calculation for countdown between progress updates
      state.lastProgressETATimestamp = now;
      state.lastProgressETASeconds = etaResult.etaSeconds;
      state.lastProgressStepValue = state.stepsInPhase;
      state.lastProgressPhase = state.currentPhase;
    } else {
      // No progress change - count down from last calculation
      const elapsedSinceLastProgress = (now - state.lastProgressETATimestamp) / 1000;
      etaSecondsToReport = Math.max(0, Math.round(state.lastProgressETASeconds - elapsedSinceLastProgress));

      // Still get the full result for logging purposes
      etaResult = calculateCurrentETA(state);
      // Override the calculated ETA with our countdown value
      etaResult = { ...etaResult, etaSeconds: etaSecondsToReport };
    }

    // Call the ETA callback every second with the (potentially countdown-adjusted) ETA
    if (onETA) {
      onETA(etaSecondsToReport);
    }

    // Only log if ETA changed significantly (more than 1 second)
    if (Math.abs(etaSecondsToReport - state.lastLoggedEtaSeconds) >= 1) {
      state.lastLoggedEtaSeconds = etaSecondsToReport;

      const phaseInfo = state.totalPhases > 1
        ? ` [phase ${state.currentPhase}/${state.totalPhases}]`
        : '';

      const confidenceInfo = etaResult.confidenceInterval.min !== etaResult.confidenceInterval.max
        ? ` (${formatETA(etaResult.confidenceInterval.min)}-${formatETA(etaResult.confidenceInterval.max)})`
        : '';

      const breakdownInfo = etaResult.breakdown.postProcessingSeconds > 0
        ? ` [infer: ${formatETA(etaResult.breakdown.inferenceSeconds)}, post: ${formatETA(etaResult.breakdown.postProcessingSeconds)}]`
        : '';

      logger.debug(
        `ETA: ${formatETA(etaSecondsToReport)}${confidenceInfo}${phaseInfo} | ` +
        `${etaResult.overallProgress}% | ` +
        `${(state.ewmaStepDurationMs / 1000).toFixed(1)}s/step${breakdownInfo}`
      );
    }
  }, 1000);
}

/**
 * Stop ETA logging.
 */
export function stopETALogging(state: ETAState | null): void {
  if (!state) {
    return; // State may be null if job setup failed before ETA state was created
  }
  if (state.loggingInterval) {
    clearInterval(state.loggingInterval);
    state.loggingInterval = undefined;
  }
}

/**
 * Calculate current ETA without updating state (for logging).
 */
function calculateCurrentETA(state: ETAState): ETAResult {
  const stepsRemainingThisPhase = state.maxStepsInPhase - state.stepsInPhase;
  const phasesRemaining = Math.max(0, state.totalPhases - state.currentPhase);
  const stepsPerPhase = state.maxStepsInPhase || 20;

  // Calculate remaining steps (LTX-2 has fixed 4 steps in Stage 2, ACE-Step has user steps in Phase 2)
  let totalRemainingSteps: number;
  if (state.isLtx2Workflow && phasesRemaining > 0) {
    totalRemainingSteps = stepsRemainingThisPhase + LTX2_STAGE2_FIXED_STEPS;
  } else if (state.isAceStepWorkflow && phasesRemaining > 0) {
    // ACE-Step: Phase 2 (KSampler) uses user's requested step count
    totalRemainingSteps = stepsRemainingThisPhase + state.jobParams.steps;
  } else {
    totalRemainingSteps = stepsRemainingThisPhase + phasesRemaining * stepsPerPhase;
  }

  // Include phase transition overhead
  const phaseTransitionOverhead = phasesRemaining > 0 && state.phaseTransitionOverheadMs
    ? phasesRemaining * state.phaseTransitionOverheadMs
    : 0;

  const inferenceEtaSeconds = (totalRemainingSteps * state.ewmaStepDurationMs + phaseTransitionOverhead) / 1000;

  // Get post-processing estimates using tracked tail time
  let postProcessingSeconds = 0;
  let uploadSeconds = 0;
  if (benchmarkStorage) {
    let tailMs = benchmarkStorage.getWorkflowTailEstimate(state.workflowId, state.jobParams.frames);
    const postProc = benchmarkStorage.getPostProcessingEstimate({
      frames: state.jobParams.frames,
      interpolation: state.jobParams.interpolation,
      fileSizeMB: estimateFileSizeMB(state.jobParams),
    });
    if (state.jobParams.interpolation && state.jobParams.interpolation !== 'none') {
      tailMs += postProc.interpolationMs;
    }
    postProcessingSeconds = tailMs / 1000;
    uploadSeconds = postProc.uploadMs / 1000;
  }

  const totalEtaSeconds = inferenceEtaSeconds + postProcessingSeconds + uploadSeconds;

  // Calculate overall progress (LTX-2 and ACE-Step: asymmetric phases)
  let totalExpectedSteps: number;
  let overallCompleted: number;

  if (state.isLtx2Workflow) {
    const stage1Steps = state.jobParams.steps;
    const stage2Steps = LTX2_STAGE2_FIXED_STEPS;
    totalExpectedSteps = stage1Steps + stage2Steps;

    let completedFromPreviousPhases = 0;
    for (const completed of state.phaseStepsCompleted) {
      completedFromPreviousPhases += completed;
    }
    overallCompleted = completedFromPreviousPhases + state.stepsInPhase;
  } else if (state.isAceStepWorkflow) {
    // ACE-Step: Phase 1 (LM) has variable steps, Phase 2 (KSampler) has user's steps
    let completedFromPreviousPhases = 0;
    for (const completed of state.phaseStepsCompleted) {
      completedFromPreviousPhases += completed;
    }
    overallCompleted = completedFromPreviousPhases + state.stepsInPhase;

    let totalFromCompletedPhases = 0;
    for (const phaseMax of state.phaseMaxSteps) {
      totalFromCompletedPhases += phaseMax;
    }
    totalExpectedSteps = totalFromCompletedPhases + (state.maxStepsInPhase || state.jobParams.steps);
    const futurePhases = Math.max(0, state.totalPhases - state.currentPhase);
    if (futurePhases > 0) {
      totalExpectedSteps += state.jobParams.steps;
    }
  } else {
    totalExpectedSteps = state.totalPhases * stepsPerPhase;
    overallCompleted = (state.currentPhase - 1) * stepsPerPhase + state.stepsInPhase;
  }

  const overallProgress = Math.max(0, Math.min(100, Math.round((overallCompleted / totalExpectedSteps) * 100)));

  const confidence = state.sampleCount >= 10 ? 'high' : state.sampleCount >= 3 ? 'medium' : 'low';
  const finalEtaSeconds = Math.max(0, Math.round(totalEtaSeconds));

  // Calculate confidence interval
  let confidenceInterval = { min: finalEtaSeconds, max: finalEtaSeconds };
  if (benchmarkStorage) {
    confidenceInterval = benchmarkStorage.getConfidenceInterval(finalEtaSeconds, state.sampleCount);
  } else {
    const margin = state.sampleCount < 5 ? 0.4 : state.sampleCount < 10 ? 0.25 : 0.15;
    confidenceInterval = {
      min: Math.max(0, Math.round(finalEtaSeconds * (1 - margin))),
      max: Math.round(finalEtaSeconds * (1 + margin)),
    };
  }

  // Calculate user-facing step translation (scale internal progress to user's requested steps)
  // Clamp to userTotalSteps to handle post-processing nodes with extra steps
  //
  // When we catch the sampler mid-progress (missedInitialSteps > 0), we adjust
  // the calculation so users see smooth progression from step 1 instead of
  // suddenly jumping to a high step number.
  const userTotalSteps = state.jobParams.steps;
  let translatedCurrentStep: number;
  if (state.missedInitialSteps > 0) {
    // Offset progress by missed steps so display starts from a lower number
    const effectiveCompleted = overallCompleted - state.missedInitialSteps;
    const effectiveTotal = totalExpectedSteps - state.missedInitialSteps;
    translatedCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((effectiveCompleted / Math.max(1, effectiveTotal)) * userTotalSteps)
    ));
  } else {
    translatedCurrentStep = Math.max(1, Math.min(
      userTotalSteps,
      Math.round((overallCompleted / totalExpectedSteps) * userTotalSteps)
    ));
  }
  const translatedTotalSteps = userTotalSteps;

  return {
    etaSeconds: finalEtaSeconds,
    currentPhase: state.currentPhase,
    totalPhases: state.totalPhases,
    overallProgress,
    confidence,
    avgStepDurationSec: state.ewmaStepDurationMs / 1000,
    confidenceInterval,
    breakdown: {
      inferenceSeconds: Math.round(inferenceEtaSeconds),
      postProcessingSeconds: Math.round(postProcessingSeconds),
      uploadSeconds: Math.round(uploadSeconds),
    },
    isFirstStep: state.currentPhase === 1 && state.stepsInPhase === 1 && !state.passedFirstStep,
    translatedCurrentStep,
    translatedTotalSteps,
  };
}

/**
 * Record job completion and calculate accuracy metrics.
 * Call this when a job finishes successfully.
 */
export async function recordJobCompletion(
  state: ETAState,
  postProcessingMs?: number,
  uploadMs?: number,
  fileSizeMB?: number
): Promise<void> {
  stopETALogging(state);

  if (!benchmarkStorage) {
    return;
  }

  const now = Date.now();

  // CRITICAL: Use lastStepTimestamp (when last sampler step completed) to calculate
  // actual inference-only time. Previously used `now` which included VAE decode,
  // NSFW check, file save, and upload — inflating actualMsPerStep by 50-200%.
  // For z_image_turbo: real step time ~500ms, but was recording 790-3263ms/step.
  const inferenceEndMs = state.lastStepTimestamp > 0 ? state.lastStepTimestamp : now;
  const actualInferenceMs = Math.max(1, inferenceEndMs - state.inferenceStartTimestamp);
  const totalJobMs = now - state.inferenceStartTimestamp;
  const totalInferenceSeconds = totalJobMs / 1000;

  // Calculate actual ms per step (inference-only, excludes post-processing tail)
  const totalSteps = state.totalStepsCompleted || 1;
  const actualMsPerStep = actualInferenceMs / totalSteps;

  // Calculate the "tail" time: gap between last sampler step and job completion.
  // This includes VAE decode, NSFW check, file save, video encode, etc.
  // For image workflows this is ~1.5-2.5s; for video it's longer.
  const tailMs = Math.max(0, now - inferenceEndMs);
  const actualTailMs = Math.max(0, tailMs - (uploadMs || 0));

  // Record tail time for this workflow (used in future ETA estimates)
  if (benchmarkStorage && actualTailMs > 0) {
    benchmarkStorage.recordWorkflowTailTime(state.workflowId, actualTailMs);
  }

  // Calculate step time standard deviation
  let stepTimeStdDev: number | undefined;
  if (state.sampleCount > 1) {
    const mean = state.stepDurationSum / state.sampleCount;
    const variance = (state.stepDurationSumSquares / state.sampleCount) - (mean * mean);
    stepTimeStdDev = Math.sqrt(Math.max(0, variance));
  }

  // Record job performance with enhanced data
  const performanceRecord: JobPerformanceRecord = {
    jobId: state.jobId,
    workflowId: state.workflowId,
    gpuModel,
    resolution: { width: state.jobParams.width, height: state.jobParams.height },
    frames: state.jobParams.frames,
    stepsPerPhase: state.maxStepsInPhase || state.jobParams.steps,
    phases: state.currentPhase, // Actual phases completed
    sampler: state.jobParams.sampler,
    actualMsPerStep, // Now inference-only (excludes VAE decode, upload, etc.)
    totalInferenceSeconds,
    timestamp: now,
    // Enhanced timing data
    modelLoadMs: state.modelLoadDurationMs,
    wasColdStart: state.wasColdStart,
    firstStepOverheadMs: state.firstStepDurationMs,
    stepTimeStdDev,
  };

  await benchmarkStorage.recordJobPerformance(performanceRecord);

  // Record step variance for future confidence intervals
  if (state.firstStepDurationMs && state.sampleCount > 1 && stepTimeStdDev !== undefined) {
    const avgStepMs = state.stepDurationSum / state.sampleCount;
    benchmarkStorage.recordStepVariance(state.firstStepDurationMs, avgStepMs, stepTimeStdDev);
  }

  // Record post-processing timing if provided
  // Use actual tail time if we calculated it, otherwise fall back to provided value
  const effectivePostProcessingMs = actualTailMs > 0 ? actualTailMs : postProcessingMs;
  if (effectivePostProcessingMs || uploadMs) {
    benchmarkStorage.recordPostProcessingTiming({
      frames: state.jobParams.frames,
      vaeDecodeMs: effectivePostProcessingMs, // Measured from last step to completion minus upload
      uploadMs,
      fileSizeMB,
    });
  }

  // Calculate prediction accuracy if we have milestones
  if (state.predictions.at25 || state.predictions.at50 || state.predictions.at75) {
    const accuracyRecord: PredictionAccuracyRecord = {
      jobId: state.jobId,
      workflowId: state.workflowId,
      eta25: state.predictions.at25?.etaSeconds || 0,
      eta50: state.predictions.at50?.etaSeconds || 0,
      eta75: state.predictions.at75?.etaSeconds || 0,
      actual25: state.predictions.at25
        ? (now - state.predictions.at25.timestamp) / 1000
        : 0,
      actual50: state.predictions.at50
        ? (now - state.predictions.at50.timestamp) / 1000
        : 0,
      actual75: state.predictions.at75
        ? (now - state.predictions.at75.timestamp) / 1000
        : 0,
      errorPercent25: 0,
      errorPercent50: 0,
      errorPercent75: 0,
      avgErrorPercent: 0,
      timestamp: now,
    };

    // Calculate error percentages
    if (accuracyRecord.actual25 > 0 && accuracyRecord.eta25 > 0) {
      accuracyRecord.errorPercent25 = Math.abs(
        (accuracyRecord.eta25 - accuracyRecord.actual25) / accuracyRecord.actual25 * 100
      );
    }
    if (accuracyRecord.actual50 > 0 && accuracyRecord.eta50 > 0) {
      accuracyRecord.errorPercent50 = Math.abs(
        (accuracyRecord.eta50 - accuracyRecord.actual50) / accuracyRecord.actual50 * 100
      );
    }
    if (accuracyRecord.actual75 > 0 && accuracyRecord.eta75 > 0) {
      accuracyRecord.errorPercent75 = Math.abs(
        (accuracyRecord.eta75 - accuracyRecord.actual75) / accuracyRecord.actual75 * 100
      );
    }

    // Average of non-zero errors
    const errors = [
      accuracyRecord.errorPercent25,
      accuracyRecord.errorPercent50,
      accuracyRecord.errorPercent75,
    ].filter(e => e > 0);
    accuracyRecord.avgErrorPercent = errors.length > 0
      ? errors.reduce((a, b) => a + b, 0) / errors.length
      : 0;

    await benchmarkStorage.recordAccuracy(accuracyRecord);
  }

  // Log final benchmark summary
  const stats = benchmarkStorage.getStats();
  const tailInfo = actualTailMs > 100 ? `, ${(actualTailMs / 1000).toFixed(1)}s tail` : '';
  logger.info(
    `Job ${state.jobId} complete: ${totalInferenceSeconds.toFixed(1)}s total, ` +
    `${(actualMsPerStep / 1000).toFixed(2)}s/step avg (inference-only)${tailInfo} | ` +
    `Historical accuracy: ${stats?.avgPredictionError.toFixed(1) || '?'}% avg error`
  );
}
