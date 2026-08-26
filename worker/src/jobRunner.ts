import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WorkerConfig } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { SogniJobPayload, JobTimings, JobResultPayload, isVideoWorkflow, isImageWorkflow, isUpscaleWorkflow, isQwenImageEditWorkflow, isKrea2IdentityEditWorkflow, WorkflowId, AssetReference } from './types.js';
import { WorkflowTemplateManager } from './workflows/templateManager.js';
import {
  buildWorkflowPrompt,
  AssetMap,
  MINIMAX_H3_REFERENCE_AUDIO_JOB_KEYS,
  MINIMAX_H3_REFERENCE_JOB_KEYS,
  MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS,
  isMiniMaxH3ReferenceWorkflow,
} from './workflows/builder.js';
import { SogniClient, ensureCompleteTimings } from './sogni/client.js';
import { SogniAssetClient } from './sogni/assets.js';
import { JobAssetManager } from './assets/manager.js';
import { ComfySession, PreviewData } from './comfy/session.js';
import { logger, logErrorAndExit } from './logger.js';
import { evaluateWatchdog, getWatchdogProfile, WATCHDOG_CHECK_INTERVAL_MS, WATCHDOG_EXIT_CODE, WatchdogVerdict } from './watchdog.js';
import { watchPreQueuePhases, type PreQueuePhaseWatch } from './support/preQueueStall.js';
import { PhysicalGpuSnapshot, readPhysicalGpuSnapshot, waitForGpuDrain } from './gpuDrain.js';
import { checkIfPromptIsNSFW, detectNSFW, safetyFilterAppliesToWorkflow } from './services/safety.js';
import { validateMetadata, validateVideoSize, validateImageSize, maxChannelMean, BLACK_IMAGE_MAX_MEAN, IMAGE_SIGNAL_MIN_MEAN, MIN_VALID_IMAGE_SIZE } from './services/metadata.js';
import { convertImageFormat } from './services/imageConvert.js';
import {
  trimVideoFrames,
  getVideoMetadata,
  interpolateVideoToFps,
  retimeVideoToFps,
  planV2VFrameRateNormalization,
  V2V_FPS_TOLERANCE,
  convertAudioFormat,
  stripAudioFromVideo,
  normalizeMiniMaxH3ReferenceVideo,
  getMediaDuration,
  validateMiniMaxH3ReferenceDurations,
} from './utils/video.js';
import {
  ETAState,
  createETAState,
  updateETAState,
  formatETA,
  startETALogging,
  stopETALogging,
  recordJobCompletion,
  markModelLoadStart,
  markModelLoadComplete,
  getInitialETAEstimate,
  recordLastCompletedWorkflow,
  getTranslatedProgress,
} from './eta.js';

// ============================================================
// Video Workflow Test Job Detection
// ============================================================

/**
 * Video workflow types for Wan 2.2 models.
 */
type VideoWorkflowType = 't2v' | 'i2v' | 'a2v' | 'ia2v' | 'flf2v' | 'r2v' | 's2v' | 'animate-move' | 'animate-replace' | 'v2v' | null;

/**
 * Reference job fields accepted by MiniMax H3 ref2va, in slot order. Imported
 * from workflows/builder.ts rather than restated so the detector and the graph
 * wiring can never disagree about what counts as a reference.
 */
const MINIMAX_H3_REFERENCE_JOB_FIELDS = MINIMAX_H3_REFERENCE_JOB_KEYS;

/**
 * Get the video workflow type from a workflow ID.
 * Returns null for non-video or unknown workflows.
 * Supports WAN 2.2, LTX-2.3/LTX-2.5, and MiniMax H3 video workflows.
 */
export function getVideoWorkflowType(workflowId: WorkflowId): VideoWorkflowType {
  if (!workflowId) return null;
  const isVideoWorkflow = workflowId.startsWith('wan_') ||
    workflowId.startsWith('ltx23-') ||
    workflowId.startsWith('ltx25-') ||
    workflowId.startsWith('minimax-h3-');
  if (!isVideoWorkflow) return null;
  if (workflowId.includes('_ia2v')) return 'ia2v';
  if (workflowId.includes('_a2v')) return 'a2v';
  if (workflowId.includes('_flf2v')) return 'flf2v';
  if (workflowId.includes('_r2v')) return 'r2v';
  if (workflowId.includes('_i2v')) return 'i2v';
  if (workflowId.includes('_s2v')) return 's2v';
  if (workflowId.includes('_animate-move')) return 'animate-move';
  if (workflowId.includes('_animate-replace')) return 'animate-replace';
  if (workflowId.includes('_t2v')) return 't2v';
  if (workflowId.includes('_v2v')) return 'v2v';
  return null;
}

/**
 * Asset requirements for each video workflow type.
 * Maps workflow type to required asset jobField names.
 *
 * Note: i2v has special handling - requires at least ONE of referenceImage or
 * referenceImageEnd (either satisfies the requirement, both are optional if
 * the other is present).
 */
const VIDEO_WORKFLOW_REQUIRED_ASSETS: Record<NonNullable<VideoWorkflowType>, string[]> = {
  't2v': [],  // No assets required
  'i2v': ['referenceImage'],  // Special case: referenceImage OR referenceImageEnd (see detectTestJob)
  'a2v': ['audio'],
  'ia2v': ['referenceImage', 'audio'],
  'flf2v': ['referenceImage', 'referenceImageEnd'],
  'r2v': ['referenceImage1'],  // Special case: any one of the ref2va reference slots (see detectTestJob)
  's2v': ['referenceImage', 'audio'],  // Both required
  'animate-move': ['referenceImage', 'video'],  // Both required
  'animate-replace': ['referenceImage', 'video'],  // Both required
  'v2v': ['referenceVideo'],  // Video required, referenceImage optional (required for pose control, handled by manifest)
};

/**
 * Result of test job detection.
 */
export interface TestJobDetectionResult {
  /** Whether this is a test job (all required assets missing) */
  isTestJob: boolean;
  /** Substitute assets to use for test jobs (using baked-in test fixtures) */
  substituteAssets: AssetMap | null;
  /** Validation error if partial assets provided (some required, some missing) */
  validationError: string | null;
}

// ============================================================
// Image Workflow Test Job Detection
// ============================================================

/**
 * Detect if an image workflow job is a test job based on missing required assets.
 *
 * For image workflows (Z-Image Turbo i2i, Qwen Image Edit, Krea 2 Identity Edit),
 * explicit socket test jobs can omit required assets and use placeholders.
 *
 * For Qwen Image Edit and Krea 2 Identity Edit workflows, contextImage1 is implicitly
 * required even if hasContextImage1 isn't explicitly set. This enables test job
 * detection for these workflows without requiring the flag to be passed.
 * Set hasContextImage1=false explicitly to use text-to-image mode.
 *
 * Real user jobs must include the required asset entries. Missing all expected
 * context assets is not enough to infer a test job.
 *
 * @param job - The job payload from Sogni Socket
 * @returns Detection result with isTestJob flag, substitute assets, or validation error
 */
function detectImageWorkflowTestJob(job: SogniJobPayload): TestJobDetectionResult {
  const { workflowId, clientParams, assets } = job;
  const providedAssets = assets || [];
  const isExplicitTestJob = job.isTest === true;

  // Build a set of provided asset jobFields for quick lookup
  const presentAssets = new Set(
    providedAssets
      .map((asset: AssetReference) => asset.jobField)
      .filter((field): field is string => !!field)
  );

  // Check for context images (used by Qwen Image Edit and Krea 2 Identity Edit workflows)
  // contextImage1 is implicitly required
  // unless explicitly disabled via hasContextImage1 === false (explicit t2i mode)
  const isKrea2IdentityEdit = isKrea2IdentityEditWorkflow(workflowId);
  const isContextImageWorkflow = isQwenImageEditWorkflow(workflowId) || isKrea2IdentityEdit;
  const isQwenWorkflow = isQwenImageEditWorkflow(workflowId);
  const expectsContextImage1 = clientParams.hasContextImage1 === true ||
    (isContextImageWorkflow && clientParams.hasContextImage1 !== false);
  const expectsContextImage2 = clientParams.hasContextImage2 === true;
  const expectsContextImage3 = !isKrea2IdentityEdit && clientParams.hasContextImage3 === true;
  // Context images 4-6 are reserved for workflows that opt in explicitly.
  const expectsContextImage4 = !isQwenWorkflow && !isKrea2IdentityEdit && clientParams.hasContextImage4 === true;
  const expectsContextImage5 = !isQwenWorkflow && !isKrea2IdentityEdit && clientParams.hasContextImage5 === true;
  const expectsContextImage6 = !isQwenWorkflow && !isKrea2IdentityEdit && clientParams.hasContextImage6 === true;

  // Check for starting image (used by Z-Image i2i)
  const expectsStartingImage = clientParams.hasStartingImage === true;

  // Check which expected assets are actually provided
  const hasContextImage1 = presentAssets.has('contextImage1');
  const hasContextImage2 = presentAssets.has('contextImage2');
  const hasContextImage3 = presentAssets.has('contextImage3');
  const hasContextImage4 = presentAssets.has('contextImage4');
  const hasContextImage5 = presentAssets.has('contextImage5');
  const hasContextImage6 = presentAssets.has('contextImage6');

  // startingImage can only come via 'startingImage' (Sogni platform standard)
  const hasStartingImage = presentAssets.has('startingImage');

  // Determine what's expected vs what's provided
  const expectedAssets: string[] = [];
  const missingAssets: string[] = [];

  if (expectsContextImage1) {
    expectedAssets.push('contextImage1');
    if (!hasContextImage1) missingAssets.push('contextImage1');
  }
  if (expectsContextImage2) {
    expectedAssets.push('contextImage2');
    if (!hasContextImage2) missingAssets.push('contextImage2');
  }
  if (expectsContextImage3) {
    expectedAssets.push('contextImage3');
    if (!hasContextImage3) missingAssets.push('contextImage3');
  }
  if (expectsContextImage4) {
    expectedAssets.push('contextImage4');
    if (!hasContextImage4) missingAssets.push('contextImage4');
  }
  if (expectsContextImage5) {
    expectedAssets.push('contextImage5');
    if (!hasContextImage5) missingAssets.push('contextImage5');
  }
  if (expectsContextImage6) {
    expectedAssets.push('contextImage6');
    if (!hasContextImage6) missingAssets.push('contextImage6');
  }
  if (expectsStartingImage) {
    expectedAssets.push('startingImage');
    if (!hasStartingImage) missingAssets.push('startingImage');
  }

  // No expected assets = not a test job candidate (text-to-image workflow)
  if (expectedAssets.length === 0) {
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  // All expected assets provided = normal production job
  if (missingAssets.length === 0) {
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  // ALL expected assets missing = explicit test job only
  if (missingAssets.length === expectedAssets.length) {
    if (!isExplicitTestJob) {
      return {
        isTestJob: false,
        substituteAssets: null,
        validationError: `${workflowId} workflow expects [${expectedAssets.join(', ')}] but no matching assets were provided`,
      };
    }

    const substituteAssets: AssetMap = {};
    const placeholderPath = path.join(__dirname, '../test-assets/placeholder.jpg');

    // Substitute all expected assets with placeholders
    if (expectsContextImage1) {
      substituteAssets.contextImage1 = { path: placeholderPath };
    }
    if (expectsContextImage2) {
      substituteAssets.contextImage2 = { path: placeholderPath };
    }
    if (expectsContextImage3) {
      substituteAssets.contextImage3 = { path: placeholderPath };
    }
    if (expectsContextImage4) {
      substituteAssets.contextImage4 = { path: placeholderPath };
    }
    if (expectsContextImage5) {
      substituteAssets.contextImage5 = { path: placeholderPath };
    }
    if (expectsContextImage6) {
      substituteAssets.contextImage6 = { path: placeholderPath };
    }
    if (expectsStartingImage) {
      substituteAssets.startingImage = { path: placeholderPath };
    }

    return { isTestJob: true, substituteAssets, validationError: null };
  }

  // SOME expected assets missing = invalid partial job
  const providedExpected = expectedAssets.filter(a => !missingAssets.includes(a));
  return {
    isTestJob: false,
    substituteAssets: null,
    validationError: `${workflowId} workflow expects all of [${expectedAssets.join(', ')}] but only [${providedExpected.join(', ')}] provided. Missing: [${missingAssets.join(', ')}]`,
  };
}

/**
 * Detect if a job is a test job based on missing required assets.
 *
 * A job is considered a test job when ALL required assets for the workflow type
 * are missing. If only SOME required assets are present (partial), the job is
 * invalid and should fail.
 *
 * Test jobs use baked-in placeholder assets to allow validation/warmup without
 * requiring actual user-uploaded assets.
 *
 * Supports both video workflows (Wan 2.2) and image workflows (Z-Image Turbo, Qwen).
 *
 * @param job - The job payload from Sogni Socket
 * @returns Detection result with isTestJob flag, substitute assets, or validation error
 */
export function detectTestJob(job: SogniJobPayload): TestJobDetectionResult {
  const workflowType = getVideoWorkflowType(job.workflowId);
  const clientParams = job.clientParams;

  // Handle image workflows (Z-Image Turbo, Qwen Image Edit)
  if (!workflowType) {
    // Check if this is an image workflow that might need test job detection
    if (isImageWorkflow(job.workflowId)) {
      return detectImageWorkflowTestJob(job);
    }
    // Unknown workflow - not a test job
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  // Video workflows: t2v doesn't require assets
  if (workflowType === 't2v') {
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  const requiredAssets = workflowType === 'v2v'
    ? clientParams.controlNetType === 'inpaint'
      ? ['referenceVideo', 'referenceMask']
      : clientParams.controlNetType === 'pose'
        ? ['referenceVideo', 'referenceImage']
        : VIDEO_WORKFLOW_REQUIRED_ASSETS[workflowType]
    : VIDEO_WORKFLOW_REQUIRED_ASSETS[workflowType];
  const providedAssets = job.assets || [];

  // Check which required assets are present in the job
  const presentAssets = new Set(
    providedAssets
      .map((asset: AssetReference) => asset.jobField)
      .filter((field): field is string => !!field)
  );

  // For i2v, at least ONE of referenceImage or referenceImageEnd must be present.
  // Either one alone satisfies the requirement (e.g., referenceImageEnd without
  // referenceImage is valid for end-frame-only generation).
  if (workflowType === 'i2v') {
    const hasReferenceImage = presentAssets.has('referenceImage');
    const hasReferenceImageEnd = presentAssets.has('referenceImageEnd');

    if (!hasReferenceImage && !hasReferenceImageEnd) {
      // Test job - neither reference image present
      return {
        isTestJob: true,
        substituteAssets: {
          referenceImage: { path: path.join(__dirname, '../test-assets/placeholder.jpg') },
        },
        validationError: null,
      };
    }
    // At least one reference image present - valid production job
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  // MiniMax H3 ref2va conditions on a reference SET (up to 9 images, 3 videos,
  // 3 audios) and any one of those assets makes this a real job. The set's own
  // rules - at least one IMAGE OR VIDEO (audio cannot stand alone), plus the
  // per-kind caps - are enforced by the builder, which places them in slots.
  // Only an explicit socket test job may run on a placeholder: a real job with no
  // reference at all is malformed and must fail instead of spending several
  // GPU-minutes rendering the placeholder.
  if (workflowType === 'r2v') {
    const hasAnyReference = MINIMAX_H3_REFERENCE_JOB_FIELDS.some((field) => presentAssets.has(field));
    if (hasAnyReference) {
      return { isTestJob: false, substituteAssets: null, validationError: null };
    }
    if (job.isTest === true) {
      return {
        isTestJob: true,
        substituteAssets: {
          referenceImage1: { path: path.join(__dirname, '../test-assets/placeholder.jpg') },
        },
        validationError: null,
      };
    }
    return {
      isTestJob: false,
      substituteAssets: null,
      validationError: `${job.workflowId} workflow requires at least one numbered reference asset (referenceImage1..9, referenceVideo1..3 or referenceAudio1..3) but none were provided`,
    };
  }

  // For s2v and animate workflows, ALL required assets must be present or ALL missing
  const missingAssets = requiredAssets.filter(asset => !presentAssets.has(asset));
  const hasAllRequired = missingAssets.length === 0;
  const hasNoneRequired = missingAssets.length === requiredAssets.length;

  if (hasAllRequired) {
    // All required assets present - not a test job
    return { isTestJob: false, substituteAssets: null, validationError: null };
  }

  if (hasNoneRequired) {
    // Test job - all required assets missing, substitute with test fixtures
    const substituteAssets: AssetMap = {};

    if (workflowType === 's2v') {
      substituteAssets.referenceImage = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
      substituteAssets.audio = { path: path.join(__dirname, '../test-assets/placeholder.m4a') };
    } else if (workflowType === 'a2v') {
      substituteAssets.audio = { path: path.join(__dirname, '../test-assets/placeholder.m4a') };
    } else if (workflowType === 'ia2v') {
      substituteAssets.referenceImage = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
      substituteAssets.audio = { path: path.join(__dirname, '../test-assets/placeholder.m4a') };
    } else if (workflowType === 'flf2v') {
      substituteAssets.referenceImage = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
      substituteAssets.referenceImageEnd = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
    } else if (workflowType === 'animate-move' || workflowType === 'animate-replace') {
      substituteAssets.referenceImage = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
      substituteAssets.video = { path: path.join(__dirname, '../test-assets/placeholder.mp4') };
    } else if (workflowType === 'v2v') {
      substituteAssets.referenceVideo = { path: path.join(__dirname, '../test-assets/placeholder.mp4') };
      if (clientParams.controlNetType === 'inpaint') {
        substituteAssets.referenceMask = { path: path.join(__dirname, '../test-assets/placeholder_black.png') };
      } else if (clientParams.controlNetType === 'pose') {
        substituteAssets.referenceImage = { path: path.join(__dirname, '../test-assets/placeholder.jpg') };
      }
    }

    return { isTestJob: true, substituteAssets, validationError: null };
  }

  // Partial assets - some required assets present, some missing
  // This is invalid - fail the job
  const presentRequired = requiredAssets.filter(asset => presentAssets.has(asset));
  return {
    isTestJob: false,
    substituteAssets: null,
    validationError: `${workflowType} workflow requires all of [${requiredAssets.join(', ')}] but only [${presentRequired.join(', ')}] provided. Missing: [${missingAssets.join(', ')}]`,
  };
}

/**
 * Select the first/last-frame template for either LTX-2.3 or LTX-2.5 when the
 * socket payload carries an end-frame asset. FLF intentionally shares the I2V
 * workflow ID; the asset contract picks the keyframes graph.
 */
export function selectLtx2TemplateVariant(job: SogniJobPayload): 'keyframes' | undefined {
  const isLtx2I2v = (
    job.workflowId.startsWith('ltx23-') || job.workflowId.startsWith('ltx25-')
  ) && job.workflowId.includes('_i2v');
  if (!isLtx2I2v) return undefined;

  const hasEndFrame = (job.assets || []).some(
    (asset) => (asset.jobField || asset.type) === 'referenceImageEnd',
  );
  return hasEndFrame ? 'keyframes' : undefined;
}

/** Select an official LTX control/edit graph from a socket controlNetType. */
export function selectLtx2ControlVariant(job: SogniJobPayload): string | undefined {
  const isLtx2V2v = (
    job.workflowId.startsWith('ltx23-') || job.workflowId.startsWith('ltx25-')
  ) && job.workflowId.includes('_v2v');
  if (!isLtx2V2v) return undefined;

  const controlType = job.clientParams.controlNetType as string | undefined;
  return controlType && ['canny', 'pose', 'depth', 'detailer', 'outpaint', 'inpaint'].includes(controlType)
    ? controlType
    : undefined;
}

/**
 * Minimum time between preview uploads (in milliseconds).
 * Prevents flooding the server with preview images on fast workflows.
 */
const PREVIEW_THROTTLE_MS = 2000; // 2 seconds
const TEST_ASSET_INPUT_SUBDIR = 'worker-test-assets';

/**
 * Active job context with timing information.
 */
interface ActiveJob {
  job: SogniJobPayload;
  session: ComfySession;
  promptId?: string;
  timings: Partial<JobTimings>;
  startTime: number;
  modelInitStart?: number;
  inferenceStart?: number;
  lastStep: number;
  sentJobStart: boolean;
  cancelled: boolean;
  nsfwFailure: boolean;
  seed: number;
  steps: number; // Validated and defaulted steps value from buildWorkflowPrompt
  /**
   * Brightest channel mean (0-255) of an upscale job's source image, when it
   * could be measured. Left undefined for every other workflow, and when the
   * source could not be decoded, so the black-result check fails open.
   */
  upscaleSourceMean?: number;
  // Preview tracking (time-based, not step-based)
  previewsEnabled: boolean;
  lastPreviewUploadTime: number; // Timestamp of last preview upload
  pendingPreviewUpload?: Promise<boolean>;
  nsfwPreviewsDetected: boolean;
  // Preview notification tracking (for hasImage flag in jobProgress)
  previewUploadedPendingNotification: boolean;
  // ETA tracking
  etaState: ETAState | null;
  // Render watchdog: last ComfyUI liveness signal (progress step or preview
  // frame received), the periodic check timer, and a one-shot trigger latch.
  lastComfyActivityMs: number;
  watchdogInterval?: NodeJS.Timeout;
  watchdogTriggered?: boolean;
  // Names the phase between "Starting job" and queuePrompt so a stall there can be
  // attributed instead of being silent. Cleared once the prompt is queued.
  preQueue?: PreQueuePhaseWatch;
  // Physical state before this attempt began. Cancellation also enforces an
  // absolute idle ceiling so a polluted baseline cannot be accepted as clean.
  gpuBaseline: PhysicalGpuSnapshot | null;
  // Resolves awaitCompletion after cancellation has actually stopped ComfyUI.
  // ComfyUI does not always emit execution_interrupted when an interrupt races
  // with the end of a prompt, so the cancellation path must provide its own
  // deterministic completion signal.
  completionAbort: AbortController;
  // Resolves only after run() has stopped touching the shared Comfy session
  // and completed its finally cleanup. Cancellation must not advertise worker
  // readiness before this boundary.
  runSettled: Promise<void>;
  resolveRunSettled: () => void;
}

export class JobRunner {
  private readonly assetManager: JobAssetManager;
  private readonly activeJobs = new Map<string, ActiveJob>();
  private disconnectCancellation: Promise<void> | null = null;

  // Track currently loaded workflow to know when to send initiatingModel
  private currentlyLoadedWorkflow: WorkflowId | null = null;

  // Track if we just completed warmup with a model unload
  // This helps us do extra cleanup for the first job after warmup (especially on Blackwell GPUs)
  private warmupJustCompletedWithUnload = false;
  private warmupWorkflowId: WorkflowId | null = null;

  // Shared ComfySession for all jobs (warmup and real jobs)
  // Reusing the same session avoids creating/closing connections and may help with memory management
  private readonly sharedSession: ComfySession;

  constructor(
    private readonly config: WorkerConfig,
    private readonly templates: WorkflowTemplateManager,
    private readonly sogniSocket: SogniClient,
    private readonly sogniAssets: SogniAssetClient,
  ) {
    this.assetManager = new JobAssetManager(this.sogniAssets);
    // Create a single shared session for all jobs
    this.sharedSession = new ComfySession(this.config);
  }

  private async stageLocalAssetsForComfyInput(assets: AssetMap, jobId: string): Promise<AssetMap> {
    if (Object.keys(assets).length === 0) {
      return assets;
    }

    const safeJobId = this.safePathSegment(jobId);
    const stagedDir = path.join(this.config.comfyRoot, 'input', TEST_ASSET_INPUT_SUBDIR, safeJobId);
    const comfySubdir = path.posix.join(TEST_ASSET_INPUT_SUBDIR, safeJobId);
    await fs.mkdir(stagedDir, { recursive: true });

    const stagedAssets: AssetMap = {};
    for (const [key, asset] of Object.entries(assets)) {
      const filename = path.basename(asset.path);
      const targetPath = path.join(stagedDir, filename);

      try {
        await fs.copyFile(asset.path, targetPath);
      } catch (error) {
        throw new Error(
          `Failed to stage test asset '${asset.path}' for ComfyUI input: ${(error as Error).message}`
        );
      }

      stagedAssets[key] = {
        ...asset,
        path: path.posix.join(comfySubdir, filename),
      };
    }

    return stagedAssets;
  }

  private async cleanupLocalStagedAssets(jobId: string): Promise<void> {
    if (this.config.isRemoteComfy) {
      return;
    }

    const stagedDir = path.join(
      this.config.comfyRoot,
      'input',
      TEST_ASSET_INPUT_SUBDIR,
      this.safePathSegment(jobId)
    );
    await fs.rm(stagedDir, { recursive: true, force: true });
  }

  private resolveLocalComfyInputPath(assetPath: string): string {
    if (path.isAbsolute(assetPath)) {
      return assetPath;
    }
    return path.join(this.config.comfyRoot, 'input', assetPath);
  }

  private toComfyInputReference(assetPath: string): string {
    if (!path.isAbsolute(assetPath)) {
      return assetPath;
    }

    const inputDir = path.resolve(this.config.comfyRoot, 'input');
    const resolvedPath = path.resolve(assetPath);
    const relativePath = path.relative(inputDir, resolvedPath);

    if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
      return relativePath.split(path.sep).join(path.posix.sep);
    }

    return assetPath;
  }

  private async uploadAssetsToRemoteComfy(assets: AssetMap, session: ComfySession): Promise<AssetMap> {
    const uploadedAssets: AssetMap = {};

    for (const [key, asset] of Object.entries(assets)) {
      const buffer = await fs.readFile(asset.path);
      const filename = path.basename(asset.path);
      const comfyFilename = await session.uploadAsset(buffer, filename, this.detectUploadAssetType(filename));
      uploadedAssets[key] = {
        ...asset,
        path: comfyFilename,
      };
    }

    return uploadedAssets;
  }

  private detectUploadAssetType(filename: string): 'image' | 'video' | 'audio' {
    const ext = path.extname(filename).toLowerCase();
    if (['.mp4', '.mov', '.avi', '.webm'].includes(ext)) {
      return 'video';
    }
    if (['.m4a', '.mp3', '.wav', '.flac', '.ogg', '.aac'].includes(ext)) {
      return 'audio';
    }
    return 'image';
  }

  private safePathSegment(value: string): string {
    return value.replace(/[^A-Za-z0-9_.-]/g, '_');
  }

  /**
   * Log current GPU memory state (useful for troubleshooting OOM issues).
   * Exposed for use in main/index.ts startup logging.
   */
  async logGPUMemoryState(context: string): Promise<void> {
    await this.sharedSession.logGPUMemoryState(context);
  }

  /**
   * Check if an error message indicates an OOM (Out of Memory) error.
   * These are potentially recoverable by freeing memory and retrying.
   */
  private isOOMError(errorMessage: string): boolean {
    return (
      errorMessage.includes('CUDA driver error: out of memory') ||
      errorMessage.includes('CUDA error: out of memory') ||
      errorMessage.includes('OutOfMemoryError') ||
      errorMessage.includes('Allocation on device')
    );
  }

  /**
   * Check if an error indicates corrupted CUDA allocator state.
   * These are NOT recoverable and require a process restart.
   */
  private isAllocatorCorruption(errorMessage: string): boolean {
    return (
      errorMessage.includes('CUDACachingAllocator') &&
      errorMessage.includes('INTERNAL ASSERT FAILED')
    );
  }

  /**
   * Check if an error indicates CUDA context corruption.
   * These errors occur when the GPU state is corrupted from a previous failure.
   * They are NOT recoverable (unlike OOM) and require a process restart.
   *
   * Common patterns:
   * - "CUDA error: invalid argument" - GPU state is corrupted
   * - "CUDA error: invalid device ordinal" - Device state is corrupted
   * - "CUDA error: initialization error" - CUDA context failed to initialize
   * - "CUDA error: device-side assert" - Kernel assertion failed
   * - "CUDA error: driver shutdown" - Driver crashed
   * - Any other "CUDA error:" that isn't OOM
   */
  private isCUDAContextCorruption(errorMessage: string): boolean {
    // Don't match OOM errors - those are handled separately with retry logic
    if (this.isOOMError(errorMessage)) {
      return false;
    }

    // Don't match allocator corruption - that's handled separately (more specific)
    if (this.isAllocatorCorruption(errorMessage)) {
      return false;
    }

    // Don't match ONNX CUDA errors - those get retry-then-restart handling
    if (this.isONNXCUDAError(errorMessage)) {
      return false;
    }

    // Match ANY "CUDA error:" that we haven't already handled above
    // This is a catch-all for context corruption, driver issues, device problems, etc.
    // Examples: invalid argument, invalid device ordinal, initialization error,
    // device-side assert, driver shutdown, unknown error, etc.
    return errorMessage.includes('CUDA error:');
  }

  /**
   * Check if an error indicates an ONNXRuntime CUDA failure.
   * These errors wrap CUDA failures in the ONNX runtime format and may be transient
   * (e.g., cudaErrorJitCompilerNotFound after driver update, temporary CUDA failures).
   * Strategy: retry once with OOM-style recovery, then restart if retry fails.
   *
   * Common patterns:
   * - "[ONNXRuntimeError] : CUDA failure 719"
   * - "ONNXRuntimeError ... CUDA error"
   * - "ONNXRuntimeError ... cudaErrorJitCompilerNotFound"
   */
  private isONNXCUDAError(errorMessage: string): boolean {
    if (!errorMessage.includes('ONNXRuntimeError')) {
      return false;
    }
    return (
      errorMessage.includes('CUDA failure') ||
      errorMessage.includes('CUDA error') ||
      errorMessage.includes('cudaError')
    );
  }

  /**
   * Check if an error is transient and may succeed on retry.
   * These errors typically occur when a downloaded asset is corrupt or incomplete,
   * and re-downloading (via full job re-execution) may resolve the issue.
   *
   * Common patterns:
   * - "cannot identify image file" - PIL can't open a corrupt/incomplete download
   * - "Truncated File Read" - File was incompletely downloaded
   */
  private isTransientError(errorMessage: string): boolean {
    return (
      errorMessage.includes('cannot identify image file') ||
      errorMessage.includes('Truncated File Read')
    );
  }

  /**
   * Check CUDA health after job completion and handle degradation.
   * If CUDA health is degraded (e.g., pinned memory failure), the worker should restart
   * to prevent cascading failures in subsequent jobs.
   *
   * This catches the "Pin error. cudaHostRegister failed" warning that often precedes
   * "CUDA error: invalid argument" failures in subsequent jobs.
   */
  private async checkAndHandleCUDAHealthDegradation(jobId: string): Promise<void> {
    try {
      const health = await this.sharedSession.checkCUDAHealth();

      if (!health) {
        // Unable to check health (old ComfyUI version or network error)
        return;
      }

      if (health.degraded) {
        logger.warn(`CUDA health degraded after job ${jobId} - pinned memory likely failed`, {
          jobID: jobId,
          healthy: health.healthy,
          degraded: health.degraded,
          cudaOperationsWorking: health.cudaOperationsWorking,
          cudaError: health.cudaError,
        });

        // Trigger restart to prevent cascading failures in subsequent jobs
        // The current job has already completed successfully, so we just need to restart
        // before accepting the next job
        logger.error('CUDA health degraded - triggering restart to prevent cascading failures');
        await logErrorAndExit('Exiting process due to CUDA health degradation (pinned memory failure) - container will restart', 1);
      }
    } catch (error) {
      // Don't let health check failures affect normal operation
      logger.debug(`Failed to check CUDA health: ${(error as Error).message}`);
    }
  }

  /**
   * Get the wait time in milliseconds for a given OOM retry attempt.
   * Uses progressive delays: 10s for first retry, 20s for second.
   */
  private getOOMRetryWaitMs(retryCount: number): number {
    // retryCount 0 = first retry (10s), retryCount 1 = second retry (20s)
    return retryCount === 0 ? 10000 : 20000;
  }

  /**
   * Maximum number of OOM retry attempts before giving up.
   */
  private readonly MAX_OOM_RETRIES = 2;

  /**
   * Attempt to recover from OOM by unloading models and freeing memory.
   * Local workers must prove the physical GPU drained after the async /free request.
   * Remote ComfyUI retains the progressive fixed wait because its GPU is not observable here.
   * Returns true if recovery was successful, false otherwise.
   */
  private async attemptOOMRecovery(
    jobId: string,
    retryCount: number,
    gpuBaseline: PhysicalGpuSnapshot | null,
  ): Promise<boolean> {
    const waitMs = this.getOOMRetryWaitMs(retryCount);
    const waitSec = waitMs / 1000;

    logger.info(`Attempting OOM recovery for job ${jobId} (attempt ${retryCount + 1}/${this.MAX_OOM_RETRIES})...`);
    try {
      // Log GPU memory state BEFORE cleanup
      await this.sharedSession.logGPUMemoryState(`OOM recovery START (attempt ${retryCount + 1})`);

      // Unload all models and free GPU memory
      // Note: /free endpoint only sets flags - actual cleanup is async in ComfyUI's main loop
      await this.sharedSession.unloadModels();

      // Reset all workflow/warmup tracking so next retry does a fresh model load
      this.currentlyLoadedWorkflow = null;
      this.warmupJustCompletedWithUnload = false;
      this.warmupWorkflowId = null;

      // /free only sets flags. On a local production worker, prove the CUDA
      // workload and physical VRAM have actually drained before retrying. A
      // fixed sleep can race the asynchronous cleanup and immediately rerun the
      // same job in the contaminated allocator state.
      if (this.config.isRemoteComfy) {
        logger.info(`Waiting ${waitSec}s for remote ComfyUI to process memory cleanup...`);
        await new Promise(resolve => setTimeout(resolve, waitMs));
      } else {
        logger.info(`Waiting for physical GPU drain after OOM on job ${jobId}...`);
        const drain = await waitForGpuDrain(gpuBaseline);
        if (!drain.drained) {
          logger.error(`OOM recovery could not prove physical GPU drain for job ${jobId}`, {
            baseline: gpuBaseline,
            lastSnapshot: drain.lastSnapshot,
            thresholds: drain.thresholds,
            stableSamples: drain.stableSamples,
          });
          return false;
        }
        logger.info(`Physical GPU drain confirmed after OOM on job ${jobId}`, {
          snapshot: drain.lastSnapshot,
          thresholds: drain.thresholds,
          stableSamples: drain.stableSamples,
        });
      }

      // Log GPU memory state AFTER cleanup
      await this.sharedSession.logGPUMemoryState(`OOM recovery END (attempt ${retryCount + 1})`);

      logger.info(`OOM recovery complete for job ${jobId} - memory should be freed`);
      return true;
    } catch (error) {
      logger.error(`OOM recovery failed for job ${jobId}`, { error: (error as Error).message });
      return false;
    }
  }

  /**
   * Start the periodic render watchdog for an active job.
   *
   * Detects renders that are pathologically slow — the Windows/WDDM VRAM-spill
   * state where steps run 50-100x slower, or a silent wedge with no progress —
   * and self-aborts the worker process. The boot script's EXIT trap then stops
   * ComfyUI and the container exits; Docker's `restart: unless-stopped` brings
   * it back with a clean CUDA context and allocator.
   */
  private startRenderWatchdog(activeJob: ActiveJob): void {
    const watchdogProfile = getWatchdogProfile(
      activeJob.job.workflowId,
      this.config.renderWatchdog,
    );
    const wdConfig = watchdogProfile.config;
    // Restarting this container cannot reset a REMOTE ComfyUI's GPU state, so
    // the abort would only churn jobs against a still-wedged server.
    if (this.config.isRemoteComfy) return;
    this.stopRenderWatchdog(activeJob);
    logger.info(`Job ${activeJob.job.jobID}: render watchdog profile ${watchdogProfile.name}`, {
      workflowId: activeJob.job.workflowId,
      stallFloorSec: wdConfig.stallFloorSec,
      coldStartFloorSec: wdConfig.coldStartFloorSec,
      overrunFloorSec: wdConfig.overrunFloorSec,
    });

    activeJob.watchdogInterval = setInterval(() => {
      // Self-clearing guards: job finished, was cancelled, or this attempt is
      // no longer the registered one. The IDENTITY comparison (not .has())
      // matters: OOM/transient retries re-run the same jobID with a fresh
      // ActiveJob, and a stale interval evaluating the old attempt's frozen
      // timestamps would false-abort the healthy retry.
      if (
        activeJob.cancelled ||
        activeJob.watchdogTriggered ||
        this.activeJobs.get(activeJob.job.jobID) !== activeJob
      ) {
        this.stopRenderWatchdog(activeJob);
        return;
      }
      const eta = activeJob.etaState;
      if (!eta) return;

      const verdict = evaluateWatchdog(
        {
          nowMs: Date.now(),
          inferenceStartMs: eta.inferenceStartTimestamp,
          lastActivityMs: activeJob.lastComfyActivityMs,
          ewmaStepDurationMs: eta.ewmaStepDurationMs,
          sampleCount: eta.sampleCount,
          initialETASeconds: eta.initialETASeconds,
          // Multi-phase workflows go silent between phases; the watchdog needs
          // these to tell that gap apart from a genuinely hung render.
          currentPhase: eta.currentPhase,
          totalPhases: eta.totalPhases,
          stepsInPhase: eta.stepsInPhase,
          maxStepsInPhase: eta.maxStepsInPhase,
        },
        wdConfig,
      );
      if (verdict) {
        activeJob.watchdogTriggered = true;
        this.stopRenderWatchdog(activeJob);
        // Fire and forget: this reports the failure and exits the process.
        void this.handleWatchdogTrigger(activeJob, verdict);
      }
    }, WATCHDOG_CHECK_INTERVAL_MS);
  }

  private stopRenderWatchdog(activeJob: ActiveJob): void {
    if (activeJob.watchdogInterval) {
      clearInterval(activeJob.watchdogInterval);
      activeJob.watchdogInterval = undefined;
    }
  }

  /**
   * A watchdog rule fired: report the job as failed so sogni-socket can refund
   * and complete that output as errored, then exit the process. Mirrors the existing
   * allocator-corruption restart path. We deliberately do NOT try to interrupt
   * ComfyUI first — the whole container is about to die, and a wedged ComfyUI
   * may not answer the interrupt anyway.
   */
  private async handleWatchdogTrigger(activeJob: ActiveJob, verdict: WatchdogVerdict): Promise<void> {
    const { job } = activeJob;
    const message = `Render watchdog (${verdict.rule}): ${verdict.reason}`;
    logger.error('Render watchdog triggered - restarting worker container', {
      jobID: job.jobID,
      workflowId: job.workflowId,
      rule: verdict.rule,
      reason: verdict.reason,
      lastStep: activeJob.lastStep,
      elapsedSec: Math.round((Date.now() - activeJob.startTime) / 1000),
    });

    // Best-effort reporting: whatever happens here, we MUST still exit below —
    // a throw that left the process alive would strand a wedged job with the
    // watchdog already disarmed (the worst possible state). The socket also
    // handles workerDisconnected on our exit, so a failed report still refunds.
    try {
      // Make sure the socket's state machine is consistent before the error
      this.ensureJobStartedSent(activeJob, job, 'watchdog');
      stopETALogging(activeJob.etaState);

      this.sogniSocket.jobResult({
        jobID: job.jobID,
        imgID: job.imageId,
        performedStepCount: activeJob.lastStep,
        lastSeed: activeJob.seed,
        userCanceled: false,
        triggeredNSFWFilter: false,
        timings: ensureCompleteTimings(activeJob.timings),
      });
      this.sogniSocket.jobError({
        error_message: message,
        jobID: job.jobID,
        error: 'genfailure',
        isFromWorker: true,
        imgID: job.imageId,
      });
    } catch (reportError) {
      logger.error('Render watchdog: failed to report job failure before restart', {
        jobID: job.jobID,
        error: (reportError as Error).message,
      });
    }

    await logErrorAndExit(
      `Render watchdog abort: ${message} — exiting so the container restarts with clean GPU state`,
      WATCHDOG_EXIT_CODE,
    );
  }

  /**
   * Auto-select the appropriate template variant based on job assets.
   * This matches the automatic-query worker's behavior for reference images.
   *
   * Context images (hasContextImage1/2/3) are used for:
   *   (Only selected when explicitly requested with hasContextImage1: true)
   * - Qwen Image Edit: Image editing → 'edit', 'edit-2ref', 'edit-3ref'
   *   (Assumes context image by default unless hasContextImage1: false)
   * - Krea 2 Identity Edit: image editing → 'edit', 'edit-2ref'
   *   (Assumes contextImage1 source image by default unless hasContextImage1: false)
   *
   * Priority:
   * 1. If contextImage1+2+3 are provided → 'context-3ref' or 'edit-3ref'
   * 2. If contextImage1+2 are provided → 'context-2ref' or 'edit-2ref'
   * 3. If only contextImage1 is provided → 'context-1ref' or 'edit'
   * 4. If startingImage is provided AND workflow supports i2i → 'i2i'
   * 5. Otherwise → undefined (use default t2i)
   */
  private autoSelectTemplateVariant(job: SogniJobPayload): string | undefined {
    const { clientParams, workflowId } = job;

    // Build a set of provided asset jobFields for quick lookup
    const presentAssets = new Set(
      (job.assets || []).map((a) => a.jobField || a.type)
    );

    // Determine variant prefix based on workflow type.
    // Qwen and Krea identity edit use 'edit' variants.
    const isQwenEditWorkflow = isQwenImageEditWorkflow(workflowId);
    const isKrea2IdentityEdit = isKrea2IdentityEditWorkflow(workflowId);
    const isEditWorkflow = isQwenEditWorkflow || isKrea2IdentityEdit;

    // Qwen/Krea Image Edit assume a context image unless explicitly disabled.
    let expectsContextImage1: boolean;
    if (isEditWorkflow) {
      // Qwen/Krea: expects context image unless explicitly disabled
      expectsContextImage1 = clientParams.hasContextImage1 !== false;
    } else {
      expectsContextImage1 = false;
    }

    const expectsContextImage2 = clientParams.hasContextImage2 === true;
    const expectsContextImage3 = !isKrea2IdentityEdit && clientParams.hasContextImage3 === true;
    // Context images 4-6 are reserved for future non-edit workflows.
    const expectsContextImage4 = !isEditWorkflow && clientParams.hasContextImage4 === true;
    const expectsContextImage5 = !isEditWorkflow && clientParams.hasContextImage5 === true;
    const expectsContextImage6 = !isEditWorkflow && clientParams.hasContextImage6 === true;

    // Check for context/edit images.
    // Count how many context images are expected
    const contextImageCount = [
      expectsContextImage1,
      expectsContextImage2,
      expectsContextImage3,
      expectsContextImage4,
      expectsContextImage5,
      expectsContextImage6
    ].filter(Boolean).length;

    if (isKrea2IdentityEdit) {
      return expectsContextImage2 ? 'edit-2ref' : 'edit';
    }

    // Future context workflows may expose 4-6 reference variants.
    if (!isEditWorkflow && contextImageCount >= 6 && expectsContextImage1 && expectsContextImage2 && expectsContextImage3 && expectsContextImage4 && expectsContextImage5 && expectsContextImage6) {
      // logger.info(`Auto-selecting context-6ref variant for job ${job.jobID} (6 context images)`);
      return 'context-6ref';
    }

    if (!isEditWorkflow && contextImageCount >= 5 && expectsContextImage1 && expectsContextImage2 && expectsContextImage3 && expectsContextImage4 && expectsContextImage5) {
      // logger.info(`Auto-selecting context-5ref variant for job ${job.jobID} (5 context images)`);
      return 'context-5ref';
    }

    if (!isEditWorkflow && contextImageCount >= 4 && expectsContextImage1 && expectsContextImage2 && expectsContextImage3 && expectsContextImage4) {
      // logger.info(`Auto-selecting context-4ref variant for job ${job.jobID} (4 context images)`);
      return 'context-4ref';
    }

    if (expectsContextImage1 && expectsContextImage2 && expectsContextImage3) {
      const variant = isEditWorkflow ? 'edit-3ref' : 'context-3ref';
      // logger.info(`Auto-selecting ${variant} variant for job ${job.jobID} (3 context images)`);
      return variant;
    }

    if (expectsContextImage1 && expectsContextImage2) {
      const variant = isEditWorkflow ? 'edit-2ref' : 'context-2ref';
      // logger.info(`Auto-selecting ${variant} variant for job ${job.jobID} (2 context images)`);
      return variant;
    }

    if (expectsContextImage1) {
      // Edit workflows use 'edit' (not 'edit-1ref'); other context workflows
      // use 'context-1ref'.
      const variant = isEditWorkflow ? 'edit' : 'context-1ref';
      // logger.info(`Auto-selecting ${variant} variant for job ${job.jobID} (1 context image)`);
      return variant;
    }

    // LTX-2.3/LTX-2.5 FLF shares the I2V model ID and selects a keyframes graph.
    const ltx2Variant = selectLtx2TemplateVariant(job);
    if (ltx2Variant) {
      logger.info(`Auto-selecting keyframes variant for job ${job.jobID} (LTX i2v with referenceImageEnd)`);
      return ltx2Variant;
    }

    // MiniMax H3 i2v (standard and turbo): MiniMaxH3ImageToVideo takes first_frame and
    // last_frame as independently optional inputs, so an end frame is honored via a
    // dedicated variant instead of being dropped by the default first-frame-only graph.
    const isMiniMaxH3I2v = workflowId.startsWith('minimax-h3-') && workflowId.includes('_i2v');
    if (isMiniMaxH3I2v && presentAssets.has('referenceImageEnd')) {
      const variant = presentAssets.has('referenceImage') ? 'keyframes' : 'lastframe';
      logger.info(`Auto-selecting ${variant} variant for job ${job.jobID} (MiniMax H3 i2v with referenceImageEnd)`);
      return variant;
    }

    // Check for LTX-2.3/LTX-2.5 v2v ControlNet variants.
    // When controlNetType is specified, use the corresponding control workflow
    const ltx2ControlVariant = selectLtx2ControlVariant(job);
    if (ltx2ControlVariant) {
      logger.info(`Auto-selecting ${ltx2ControlVariant} variant for job ${job.jobID} (LTX-2 v2v with controlNetType=${ltx2ControlVariant})`);
      return ltx2ControlVariant;
    }

    // Check for img2img starting image
    // Workflows that support i2i variant:
    // - z_image_turbo_bf16: Z-Image Turbo
    // - krea2_turbo_fp8_scaled: Krea 2 Turbo
    // - dark_beast_z_image_turbo_v9_bf16: Dark Beast Z-Image Turbo v9
    // - dark_beast_krea2_fp8: Dark Beast KREA 2 黑兽
    // - one_obsession_v22_fp16: One Obsession v22
    // - chroma-v.46-flash_fp8: Chroma Flash
    // - chroma-v48-detail-svd_fp8: Chroma Detail
    // - chroma1-hd_fp8_scaled: Chroma1-HD
    // - qwen_image_2512_fp8: Qwen Image 2512
    // - qwen_image_2512_fp8_lightning: Qwen Image 2512 Lightning
    const i2iWorkflows = [
      'z_image_bf16',
      'z_image_turbo_bf16',
      'krea2_turbo_fp8_scaled',
      'dark_beast_z_image_turbo_v9_bf16',
      'dark_beast_krea2_fp8',
      'one_obsession_v22_fp16',
      'chroma-v.46-flash_fp8',
      'chroma-v48-detail-svd_fp8',
      'chroma1-hd_fp8_scaled',
      'qwen_image_2512_fp8',
      'qwen_image_2512_fp8_lightning',
    ];
    if ((clientParams.hasStartingImage || presentAssets.has('startingImage')) && i2iWorkflows.includes(workflowId)) {
      logger.info(`Auto-selecting i2i variant for job ${job.jobID} (starting image)`);
      return 'i2i';
    }

    // Default: use default template (t2i)
    return undefined;
  }

  /**
   * Run a warmup/test job to prime ComfyUI before connecting to Sogni.
   * This ensures the first real job doesn't have cold-start latency.
   * Warmup jobs are NOT included in ETA benchmark data.
   *
   * @param workflowId - Workflow to use for warmup
   * @param timeoutMs - Maximum time to wait (default 9 minutes like automatic-query)
   */
  async runWarmup(workflowId: WorkflowId, timeoutMs = 540000): Promise<boolean> {
    logger.info(`Running warmup job with workflow: ${workflowId}`);
    let warmupJobId: string | null = null;

    try {
      const template = await this.templates.getTemplate(workflowId);
      if (!template) {
        logger.warn(`No template found for warmup workflow: ${workflowId}`);
        return false;
      }

      // Detect workflow type for appropriate warmup configuration
      const isI2V = workflowId.includes('_i2v');
      const isS2V = workflowId.includes('_s2v');
      const isV2V = workflowId.includes('_v2v');
      const isAnimateMove = workflowId.includes('_animate-move');
      const isAnimateReplace = workflowId.includes('_animate-replace');
      const isAnimate = isAnimateMove || isAnimateReplace;

      // Determine warmup parameters based on workflow type
      let warmupWidth = 512;
      let warmupHeight = 512;
      let warmupFrames = 1;
      let warmupSteps = 4;
      let warmupPrompt = 'hello world';

      if (isS2V) {
        warmupWidth = 640;
        warmupHeight = 640;
        warmupFrames = 77;  // ~4.8s video
        warmupPrompt = 'A person dancing to music, smooth motion';
      } else if (isAnimate) {
        warmupWidth = 512;
        warmupHeight = 768;
        warmupFrames = 49;  // ~3s video (default for animate workflows)
        warmupSteps = 6;    // Animate uses 6 steps for lightning
        warmupPrompt = 'A person moving naturally, smooth motion';
      } else if (isV2V) {
        warmupWidth = 768;
        warmupHeight = 768;
        warmupFrames = 97;  // ~4s video at 24fps
        warmupSteps = 8;    // Distilled uses 8 steps
        warmupPrompt = 'A person dancing with smooth natural movement';
      }

      // Create warmup job with appropriate parameters based on workflow type
      const testJob: SogniJobPayload = {
        jobID: 'warmup-' + Date.now(),
        workflowId,
        clientParams: {
          width: warmupWidth,
          height: warmupHeight,
          frames: warmupFrames,
          steps: warmupSteps,
          positivePrompt: warmupPrompt,
        },
      };
      warmupJobId = testJob.jobID;

      // Build assets map based on workflow type
      const assets: Record<string, { path: string }> = {};

      if (isS2V) {
        // S2V workflows need audio and optionally a reference image
        // Use test assets from worker/test-assets/ or ComfyUI input folder
        const testAudioPath = path.join(__dirname, '../test-assets/placeholder.m4a');
        const testImagePath = path.join(__dirname, '../test-assets/placeholder.jpg');
        assets.audio = { path: testAudioPath };
        assets.referenceImage = { path: testImagePath };
        logger.info(`Using S2V warmup assets: audio=${testAudioPath}, image=${testImagePath}`);
      } else if (isAnimate) {
        // Animate workflows need a reference image and driving/source video
        const testImagePath = path.join(__dirname, '../test-assets/placeholder.jpg');
        const testVideoPath = path.join(__dirname, '../test-assets/placeholder.mp4');
        assets.referenceImage = { path: testImagePath };
        assets.video = { path: testVideoPath };
        logger.info(`Using animate warmup assets: image=${testImagePath}, video=${testVideoPath}`);
      } else if (isV2V) {
        // V2V workflows need a reference video
        const testVideoPath = path.join(__dirname, '../test-assets/placeholder.mp4');
        assets.referenceVideo = { path: testVideoPath };
        logger.info(`Using V2V warmup assets: video=${testVideoPath}`);
      } else if (isI2V) {
        // Use test fixture image for i2v warmup
        // __dirname is worker/dist/ at runtime, so go up one level to worker/
        const testImagePath = path.join(__dirname, '../test/fixtures/slothi.jpg');
        assets.referenceImage = { path: testImagePath };
        logger.info(`Using test image for i2v warmup: ${testImagePath}`);
      }

      let comfyAssets = assets as AssetMap;
      if (Object.keys(comfyAssets).length > 0) {
        comfyAssets = this.config.isRemoteComfy
          ? await this.uploadAssetsToRemoteComfy(comfyAssets, this.sharedSession)
          : await this.stageLocalAssetsForComfyInput(comfyAssets, testJob.jobID);
      }

      const { prompt } = buildWorkflowPrompt(testJob, template, comfyAssets);

      const startTime = Date.now();

      try {
        // Use shared session for warmup (same session as real jobs)
        const promptId = await this.sharedSession.queuePrompt(prompt);

        // Wait for completion with timeout
        let lastLoggedPercent = -10; // Start at -10 so first update at 0% logs
        await Promise.race([
          new Promise<void>((resolve, reject) => {
            this.sharedSession.watchPrompt(promptId, {
              onProgress: (progress) => {
                const percent = Math.round((progress.value / progress.max) * 100);
                if (percent >= lastLoggedPercent + 10) {
                  logger.info(`Warmup progress: ${percent}% (${progress.value}/${progress.max})`);
                  lastLoggedPercent = percent;
                }
              },
              onError: reject,
              onSuccess: resolve,
            });
          }),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('Warmup timeout')), timeoutMs)
          ),
        ]);

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        logger.info(`Warmup completed successfully in ${elapsed}s`);

        // Log GPU memory state after warmup
        await this.sharedSession.logGPUMemoryState('warmup complete');

        // Optionally unload models after warmup to prevent OOM when first real job arrives
        // On Blackwell GPUs (5090, RTX PRO 6000), the unload->reload cycle can cause
        // memory fragmentation leading to OOM. In those cases, keep models loaded.
        if (this.config.unloadModelsAfterWarmup) {
          logger.info('Unloading models after warmup to free memory...');
          try {
            await this.sharedSession.unloadModels();
            // Extended delay for ComfyUI's async /free endpoint to process
            // The /free endpoint only sets flags; actual cleanup happens in the main loop
            // On Blackwell GPUs, this transition is particularly sensitive
            await new Promise(resolve => setTimeout(resolve, 5000));
            // Log GPU memory state after cleanup
            await this.sharedSession.logGPUMemoryState('warmup cleanup complete');
            logger.info('Memory cleanup complete');
          } catch (error) {
            logger.warn('Failed to unload models after warmup', { error: (error as Error).message });
            // Continue anyway - the delay still helps
            await new Promise(resolve => setTimeout(resolve, 5000));
          }

          // IMPORTANT: After unloading, we have no model loaded
          // Set to null so the first job doesn't try to "switch from" a non-existent model
          this.currentlyLoadedWorkflow = null;

          // Track that we just completed warmup with unload - first job may need extra care
          this.warmupJustCompletedWithUnload = true;
          this.warmupWorkflowId = workflowId;
        } else {
          logger.info('Keeping warmup models loaded (UNLOAD_MODELS_AFTER_WARMUP=0)');
          // Model is still loaded - track it for hot start detection
          this.currentlyLoadedWorkflow = workflowId;
          this.warmupJustCompletedWithUnload = false;
          this.warmupWorkflowId = null;
        }

        // Clear listeners after warmup to prevent accumulation
        this.sharedSession.clearListeners();

        return true;
      } catch (error) {
        // Clear listeners even on error
        this.sharedSession.clearListeners();
        throw error;
      }
    } catch (error) {
      const err = error as Error & { node_errors?: Record<string, unknown>; comfyError?: unknown };
      const logData: Record<string, unknown> = { error: err.message };
      if (err.node_errors) logData.node_errors = err.node_errors;
      if (err.comfyError) logData.comfyError = err.comfyError;
      logger.error('Warmup job failed', logData);
      return false;
    } finally {
      if (warmupJobId) {
        await this.cleanupLocalStagedAssets(warmupJobId).catch((err) => {
          logger.debug(`Warmup staged asset cleanup skipped: ${(err as Error).message}`);
        });
      }
    }
  }

  async run(job: SogniJobPayload, oomRetryCount = 0) {
    // Generate imageId if not provided (fallback - main/index.ts should have already done this)
    // This ensures all events have a consistent imageId for job tracking.
    if (!job.imageId) {
      job.imageId = randomUUID().toUpperCase();
      logger.warn(`Job ${job.jobID}: imageId was not set by main/index.ts, generated fallback: ${job.imageId}`);
    }

    const retryLabel = oomRetryCount > 0 ? ` (OOM retry ${oomRetryCount}/${this.MAX_OOM_RETRIES})` : '';
    logger.info(`Starting job ${job.jobID} (${job.workflowId})${retryLabel}`);

    let resolveRunSettled!: () => void;
    const runSettled = new Promise<void>((resolve) => {
      resolveRunSettled = resolve;
    });
    const activeJob: ActiveJob = {
      job,
      session: this.sharedSession, // Reuse shared session for all jobs
      timings: {},
      startTime: Date.now(),
      lastStep: 0,
      sentJobStart: false,
      cancelled: false,
      nsfwFailure: false,
      // Seed and steps will be set after buildWorkflowPrompt (validated and defaulted)
      seed: 0, // Placeholder, will be set after buildWorkflowPrompt
      steps: 0, // Placeholder, will be set after buildWorkflowPrompt
      // Preview tracking (time-based)
      // Previews are enabled if job.previews is truthy (> 0)
      // For image workflows, default to enabled; for video workflows, default to disabled
      previewsEnabled: job.previews !== undefined ? job.previews > 0 : isImageWorkflow(job.workflowId),
      lastPreviewUploadTime: 0,
      nsfwPreviewsDetected: false,
      previewUploadedPendingNotification: false,
      // ETA tracking - will be created below after cold start detection
      etaState: null, // Created after we know if this is a cold start
      // Render watchdog liveness clock (updated on every progress/preview event)
      lastComfyActivityMs: Date.now(),
      gpuBaseline: null,
      completionAbort: new AbortController(),
      runSettled,
      resolveRunSettled,
    };

    this.activeJobs.set(job.jobID, activeJob);

    // Nothing between here and queuePrompt() logs on the happy path, and the render
    // watchdog only starts after it, so a stall in this window is invisible. This
    // stays silent unless a phase overruns.
    const preQueue = watchPreQueuePhases(job.jobID);
    activeJob.preQueue = preQueue;

    try {
      if (!this.config.isRemoteComfy) {
        preQueue.enter('gpu-baseline');
        activeJob.gpuBaseline = await readPhysicalGpuSnapshot();
        if (activeJob.gpuBaseline) {
          logger.debug(`Job ${job.jobID}: captured physical GPU baseline`, {
            ...activeJob.gpuBaseline,
          });
        } else {
          logger.warn(`Job ${job.jobID}: unable to capture physical GPU baseline; cancellation will require an absolute idle-state check`);
        }
      }

      // Check NSFW prompt (skipped for exempt workflows, see safetyFilterAppliesToWorkflow)
      if (!job.disableSafety && safetyFilterAppliesToWorkflow(job.workflowId)) {
        const isNSFWPrompt = checkIfPromptIsNSFW(
          job.clientParams.positivePrompt || '',
          job.clientParams.negativePrompt || '',
          '',
        );

        if (isNSFWPrompt) {
          this.handleNSFWDetected(activeJob);
          return;
        }
      }

      // Detect test jobs (missing required assets for video workflows)
      // Test jobs use baked-in placeholder assets instead of downloading from Sogni
      const testJobResult = detectTestJob(job);

      if (testJobResult.validationError) {
        // Partial assets provided - invalid job configuration
        throw new Error(testJobResult.validationError);
      }

      let assets: AssetMap;
      preQueue.enter('asset-download');
      const assetDownloadStart = Date.now();

      if (testJobResult.isTestJob && testJobResult.substituteAssets) {
        // Test job - use baked-in placeholder assets
        logger.info(`Test job detected for ${job.workflowId}, using placeholder assets`);
        assets = testJobResult.substituteAssets;
        if (!this.config.isRemoteComfy) {
          assets = await this.stageLocalAssetsForComfyInput(assets, job.jobID);
        }
      } else {
        // Normal job - download assets from Sogni
        assets = await this.assetManager.prepare(job);
      }

      activeJob.timings.assetDownload = (Date.now() - assetDownloadStart) / 1000;

      // V2V workflows consume the source by frame index, then time the generated
      // result at the requested FPS. Normalize the source to that exact rate first
      // so motion timing and second-based videoStart offsets stay correct in both
      // directions (for example, a 30fps upload targeting 24fps must drop frames).
      const isV2V = job.workflowId.includes('_v2v');
      if (isV2V && assets.referenceVideo) {
        const videoPath = this.config.isRemoteComfy
          ? assets.referenceVideo.path
          : this.resolveLocalComfyInputPath(assets.referenceVideo.path);
        const metadata = await getVideoMetadata(videoPath);
        const targetFps = (job.clientParams.fps as number) || 24;
        const fpsPlan = planV2VFrameRateNormalization(metadata.fps, targetFps);
        let conformedPath = videoPath;

        if (fpsPlan.mode === 'interpolate') {
          logger.info(
            `V2V FPS interpolation: target ${targetFps}fps > source ${metadata.fps}fps, interpolating video`
          );
          // ComfyUI root is two levels up from worker/dist/
          const comfyRoot = path.resolve(__dirname, '../..');
          conformedPath = await interpolateVideoToFps(
            videoPath,
            targetFps,
            metadata.fps,
            comfyRoot,
          );
        } else if (fpsPlan.mode === 'retime') {
          logger.info(
            `V2V FPS conformance: target ${targetFps}fps < source ${metadata.fps}fps, dropping frames while preserving duration`
          );
          conformedPath = await retimeVideoToFps(videoPath, targetFps, {
            suffix: `_v2v_${targetFps}fps`,
          });
        }

        let conformedMetadata = metadata;
        if (fpsPlan.mode !== 'none') {
          conformedMetadata = await getVideoMetadata(conformedPath);

          // FILM doubles frame rates and can overshoot a non-power-of-two target
          // (for example 15 -> 30 for a requested 24fps). Finish with a cheap,
          // deterministic retime so every path reaches the exact declared rate.
          if (Math.abs(conformedMetadata.fps - targetFps) > V2V_FPS_TOLERANCE) {
            logger.info(
              `V2V FPS final conformance: ${conformedMetadata.fps.toFixed(3)}fps -> ${targetFps}fps`
            );
            conformedPath = await retimeVideoToFps(conformedPath, targetFps, {
              suffix: `_exact_${targetFps}fps`,
            });
            conformedMetadata = await getVideoMetadata(conformedPath);
          }

          if (Math.abs(conformedMetadata.fps - targetFps) > V2V_FPS_TOLERANCE) {
            throw new Error(
              `V2V FPS normalization failed: expected ${targetFps}fps, received ` +
              `${conformedMetadata.fps.toFixed(3)}fps`
            );
          }

          assets.referenceVideo.path = this.config.isRemoteComfy
            ? conformedPath
            : this.toComfyInputReference(conformedPath);
        }

        // Validate the requested LTX 1+8*n frame count only after FPS
        // normalization, since downsampling can reduce the available frame total.
        if (conformedMetadata.frameCount > 0) {
          const frameStep = 8;
          const maxValidN = Math.floor((conformedMetadata.frameCount - 1) / frameStep);
          const maxValidFrames = maxValidN * frameStep + 1;
          const requestedFrames = job.clientParams.frames as number;

          if (requestedFrames > maxValidFrames) {
            logger.warn(
              `V2V frame adjustment: requested ${requestedFrames} frames but the ` +
              `${targetFps}fps source has ${conformedMetadata.frameCount} frames. ` +
              `Adjusting to ${maxValidFrames} frames (${maxValidN}*8+1).`
            );
            job.clientParams.frames = maxValidFrames;
          } else if (fpsPlan.mode !== 'none') {
            logger.info(
              `V2V FPS normalization complete: ${conformedMetadata.frameCount} frames at ` +
              `${conformedMetadata.fps.toFixed(3)}fps; requested ${requestedFrames} frames`
            );
          }
        }
      }

      // MiniMax H3 ref2va: bring every reference video onto the node's documented
      // contract before the graph is built. MiniMaxH3ReferenceToVideo reads
      // ref_video frames as a flat 24fps batch over a 2-15s window and nothing in
      // the graph resamples or clamps, so an unnormalized upload is presented to
      // the model time-distorted. The probe also decides whether the paired
      // ref_video_audios slot may be wired at all (see injectMiniMaxH3References).
      if (isMiniMaxH3ReferenceWorkflow(job.workflowId)) {
        const normalizedPaths = new Set<string>();
        const videoDurations: number[] = [];
        for (const key of MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS) {
          const asset = assets[key];
          if (!asset || normalizedPaths.has(asset.path)) continue;
          const sourcePath = this.config.isRemoteComfy
            ? asset.path
            : this.resolveLocalComfyInputPath(asset.path);
          const result = await normalizeMiniMaxH3ReferenceVideo(sourcePath, `reference video '${key}'`);
          videoDurations.push(result.duration);
          const finalPath = this.config.isRemoteComfy
            ? result.path
            : this.toComfyInputReference(result.path);
          normalizedPaths.add(finalPath);
          // The same file can arrive under several keys; keep every one of them
          // pointing at the normalized copy so de-duplication still collapses them.
          for (const otherKey of MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS) {
            if (assets[otherKey]?.path === asset.path) {
              assets[otherKey] = { ...assets[otherKey], path: finalPath, hasAudio: result.hasAudio };
            }
          }
        }
        validateMiniMaxH3ReferenceDurations('video', videoDurations);

        const audioPaths = new Set<string>();
        const audioDurations: number[] = [];
        for (const key of MINIMAX_H3_REFERENCE_AUDIO_JOB_KEYS) {
          const asset = assets[key];
          if (!asset || audioPaths.has(asset.path)) continue;
          audioPaths.add(asset.path);
          const sourcePath = this.config.isRemoteComfy
            ? asset.path
            : this.resolveLocalComfyInputPath(asset.path);
          audioDurations.push(await getMediaDuration(sourcePath, `reference audio '${key}'`));
        }
        validateMiniMaxH3ReferenceDurations('audio', audioDurations);
      }

      // Measure the upscaler's source while its path is still a local file:
      // the remote upload below replaces paths with ComfyUI input filenames.
      // publishArtifacts compares this against the result to catch a silently
      // black upscale, which the file-size gate cannot see at these sizes.
      // This measurement is an optional safety net, never a gate: if the source
      // cannot be read or decoded the value stays undefined and the result
      // check below is skipped, exactly as it behaved before this existed.
      if (isUpscaleWorkflow(job.workflowId) && assets.startingImage?.path) {
        try {
          activeJob.upscaleSourceMean = await maxChannelMean(
            await fs.readFile(assets.startingImage.path),
          ) ?? undefined;
        } catch (error) {
          logger.warn(`Could not measure upscale source brightness: ${(error as Error).message}`);
        }
      }

      // For remote ComfyUI, upload assets after local preprocessing and replace paths
      // with ComfyUI input filenames.
      if (this.config.isRemoteComfy && Object.keys(assets).length > 0) {
        assets = await this.uploadAssetsToRemoteComfy(assets, activeJob.session);
      }

      // Determine template variant (auto-select based on assets if not explicitly specified)
      let templateVariant = job.clientParams.templateVariant as string | undefined;
      if (!templateVariant) {
        templateVariant = this.autoSelectTemplateVariant(job);
      }

      // Build workflow
      preQueue.enter('workflow-build');
      const template = await this.templates.getTemplate(
        job.workflowId,
        templateVariant,
      );
      const { prompt, steps, seed } = buildWorkflowPrompt(job, template, assets);

      // Update activeJob with validated/defaulted values from buildWorkflowPrompt
      activeJob.steps = steps;
      activeJob.seed = seed; // Use seed from buildWorkflowPrompt (handles -1 → random)

      // Check if we need model init (workflow changed) - detect BEFORE creating ETA state
      // Note: This is the CURRENT state - may differ from when main/index.ts checked it
      // due to another job completing between reception and execution.
      const needsModelInit = this.currentlyLoadedWorkflow !== job.workflowId;

      // CRITICAL: Use job.sentInitiatingModel to determine if we need to send jobStarted.
      // This is set by main/index.ts when it sends 'initiatingModel', and fixes a race condition
      // where another job may complete and change currentlyLoadedWorkflow before this job runs.
      // Without this, if main/index.ts sends 'initiatingModel' but needsModelInit is now false,
      // we would skip setting modelInitStart and never send jobStarted.
      const sentInitiatingModel = job.sentInitiatingModel === true;

      // Log if there's a mismatch (helpful for debugging the race condition)
      if (sentInitiatingModel !== needsModelInit) {
        logger.info(`Job ${job.jobID}: State mismatch detected - main/index.ts sent ${sentInitiatingModel ? 'initiatingModel' : 'jobStarted'} but currentlyLoadedWorkflow is now ${this.currentlyLoadedWorkflow || '(none)'} (needsModelInit=${needsModelInit})`);
      }

      // Log GPU memory state at job start (helpful for troubleshooting OOM)
      preQueue.enter('gpu-memory-probe');
      await this.sharedSession.logGPUMemoryState(`job ${job.jobID} start (workflow: ${job.workflowId}, needsModelInit: ${needsModelInit}, sentInitiatingModel: ${sentInitiatingModel})`);

      // Create ETA state with proper cold start detection
      // Use sentInitiatingModel for ETA purposes since that reflects what event was sent
      activeJob.etaState = createETAState(job.workflowId, job.jobID, job.clientParams, sentInitiatingModel);

      // NOTE: initiatingModel / jobStarted events are sent IMMEDIATELY by main/index.ts
      // when the job is received, BEFORE queuing. This ensures Sogni Socket gets an
      // acknowledgment within the 60-second timeout window.
      //
      // Here we track timing and ensure jobStarted is sent after model init completes.
      // We use sentInitiatingModel (what main/index.ts sent) rather than needsModelInit
      // (current state) to handle the race condition properly.

      if (sentInitiatingModel) {
        // main/index.ts sent initiatingModel - track model init time
        // We must send jobStarted after queuePrompt completes
        logger.info(`Switching workflow from ${this.currentlyLoadedWorkflow || '(none)'} to ${job.workflowId} (sentInitiatingModel=true)`);

        // Clear warmup flags if this is the first job after warmup
        if (this.warmupJustCompletedWithUnload) {
          this.warmupJustCompletedWithUnload = false;
          this.warmupWorkflowId = null;
        }

        // NOTE: We do NOT unload models for workflow switches
        // ComfyUI's load_models_gpu() automatically:
        // - Reuses models already in current_loaded_models (marks them as currently_used)
        // - Only loads NEW models that aren't already loaded
        // - Automatically unloads unused models via free_memory() with keep_loaded parameter
        // This means workflows that share models (e.g., i2v and i2v-speed-lora share VAE,
        // Text Encoder, base UNET, CLIP Vision) will reuse those models automatically.
        // We should only unload in special cases (OOM recovery).

        // initiatingModel event already sent by main/index.ts
        // We MUST set modelInitStart so we send jobStarted after queuePrompt
        activeJob.modelInitStart = Date.now();
        markModelLoadStart(activeJob.etaState);
        this.currentlyLoadedWorkflow = job.workflowId;
      } else {
        // main/index.ts sent jobStarted - start inference timing immediately
        // jobStarted event already sent by main/index.ts
        activeJob.sentJobStart = true;
        activeJob.inferenceStart = Date.now();

        // Still update currentlyLoadedWorkflow for tracking (should be same, but be safe)
        this.currentlyLoadedWorkflow = job.workflowId;

        // Clear warmup flags - if first job is same model, no transition issue
        if (this.warmupJustCompletedWithUnload) {
          logger.info(`First job after warmup uses same model (${job.workflowId}) - no transition cleanup needed`);
          this.warmupJustCompletedWithUnload = false;
          this.warmupWorkflowId = null;
        }
      }

      // START ETA LOGGING EARLY - before queuePrompt
      // This ensures sogni-socket receives heartbeat updates even during model init phase,
      // preventing premature timeout detection. The initial estimate includes model load time
      // if this is a cold start (sentInitiatingModel=true).
      const initialEstimate = getInitialETAEstimate(activeJob.etaState);
      this.sogniSocket.jobETA(initialEstimate.etaSeconds, job.jobID);
      logger.info(
        `Initial ETA estimate (pre-queue): ${formatETA(initialEstimate.etaSeconds)} ` +
        `(${formatETA(initialEstimate.confidenceInterval.min)}-${formatETA(initialEstimate.confidenceInterval.max)}) | ` +
        `model: ${formatETA(initialEstimate.breakdown.modelLoadSeconds)}, ` +
        `infer: ${formatETA(initialEstimate.breakdown.inferenceSeconds)}, ` +
        `post: ${formatETA(initialEstimate.breakdown.postProcessingSeconds)}, ` +
        `upload: ${formatETA(initialEstimate.breakdown.uploadSeconds)}`
      );

      // Start 1-second ETA logging with callback to send jobETA events
      // This runs continuously during model init AND inference, keeping sogni-socket alive
      // Check cancelled flag to avoid sending updates for jobs that were cancelled
      // (race condition: interval may fire one more time after stopETALogging is called)
      startETALogging(activeJob.etaState, (etaSeconds) => {
        if (!activeJob.cancelled) {
          this.sogniSocket.jobETA(etaSeconds, activeJob.job.jobID);
        }
      });

      // Start the render watchdog: periodically checks for pathologically slow
      // renders (WDDM VRAM spill, wedged decode) and restarts the container to
      // reset GPU state. See watchdog.ts for the detection rules.
      this.startRenderWatchdog(activeJob);

      // Queue the prompt with preview streaming enabled when requested
      // Preview streaming is enabled when job.previews > 0 (or default true for image workflows)
      const enablePreviews = activeJob.previewsEnabled;

      //logger.info(`Job ${job.jobID} preview config: enablePreviews=${enablePreviews}, previewsEnabled=${activeJob.previewsEnabled}, job.previews=${job.previews}, workflow=${job.workflowId}`);

      // Cancellation can arrive while assets are downloading or the workflow is
      // being prepared. Never submit a prompt after that terminal decision. No
      // await belongs between this guard and queuePrompt(): cancellation that
      // arrives after submission begins is coordinated by completionAbort below.
      if (activeJob.cancelled) {
        logger.info(`Job ${job.jobID}: cancelled before prompt submission; skipping ComfyUI queue`);
        return;
      }
      preQueue.enter('queue-prompt');
      activeJob.promptId = await activeJob.session.queuePrompt(prompt, { enablePreviews });
      preQueue.stop();

      // If we were doing model init, calculate that time now and start inference
      if (activeJob.modelInitStart) {
        // Use the idempotent helper because cancellation may have sent the
        // required state transition while queuePrompt was in flight.
        this.ensureJobStartedSent(activeJob, job, 'prompt submission');
      }

      // Reset ETA inference start timestamp now that actual inference begins
      // (model loading is complete at this point - queuePrompt returned)
      activeJob.etaState.inferenceStartTimestamp = Date.now();
      logger.info(`Model init complete, inference starting for job ${job.jobID}`);

      // Wait for completion with progress
      await this.awaitCompletion(activeJob);

      // Render finished: stop the watchdog before post-processing/upload,
      // which emit no ComfyUI events and have their own timeouts.
      this.stopRenderWatchdog(activeJob);

      // Check for cancellation during execution
      if (activeJob.cancelled) {
        logger.info(`Job ${job.jobID} was cancelled`);
        return;
      }

      if (activeJob.nsfwFailure) {
        return;
      }

      // Finalize timings
      if (activeJob.inferenceStart) {
        activeJob.timings.inference = (Date.now() - activeJob.inferenceStart) / 1000;
      }

      // Upload artifacts
      const uploadStart = Date.now();
      const artifacts = await this.publishArtifacts(activeJob);
      activeJob.timings.assetUpload = (Date.now() - uploadStart) / 1000;

      // Cancellation may arrive during post-processing or upload. Do not emit a
      // conflicting success after the cancellation path has become terminal.
      if (activeJob.cancelled) {
        logger.info(`Job ${job.jobID} was cancelled during artifact publishing`);
        return;
      }

      // Check if NSFW was detected during artifact processing (final image check)
      // handleNSFWDetected already queued the proper error messages via setTimeout,
      // so we just need to bail out to prevent sending a conflicting success result
      if (activeJob.nsfwFailure) {
        return;
      }

      // Calculate "other" time
      const totalTime = (Date.now() - activeJob.startTime) / 1000;
      const accountedTime = Object.values(activeJob.timings).reduce((sum, t) => sum + (t || 0), 0);
      activeJob.timings.other = Math.max(0, totalTime - accountedTime);

      // Send result with translated step count (user-facing total, not phase-based)
      const finalProgress = getTranslatedProgress(activeJob.etaState);
      const result: JobResultPayload = {
        jobID: job.jobID,
        imgID: job.imageId,
        performedStepCount: finalProgress.totalSteps, // Use user's requested total steps
        lastSeed: activeJob.seed,
        userCanceled: false,
        triggeredNSFWFilter: false,
        timings: ensureCompleteTimings(activeJob.timings),
        prompt_id: activeJob.promptId,
        artifacts,
      };

      this.sogniSocket.jobResult(result);
      this.sogniSocket.jobCompleted(job.jobID);

      // Signal that worker is ready for the next job
      // This is critical for job matching - without this signal, the server may not
      // assign new jobs to this worker even though it's idle
      this.sogniSocket.readyToAcceptJobs(true, `job ${job.jobID} completed`);

      // Record last completed workflow for warmup selection after restart
      recordLastCompletedWorkflow(job.workflowId);

      // Record ETA benchmark data for accuracy tracking
      // Note: ComfyUI doesn't expose VAE decode/video encode timing separately,
      // so we only track upload time. The inference timing includes post-processing.
      if (activeJob.etaState) {
        const uploadMs = (activeJob.timings.assetUpload || 0) * 1000;
        await recordJobCompletion(activeJob.etaState, undefined, uploadMs);
      }

      // Log job completion recap (matching automatic-query format for consistency)
      // Format: "ComfyUI <steps> step <workflow> job done in <time>s" + timings object
      const t = result.timings;
      logger.info(
        `ComfyUI ${activeJob.steps} step ${job.workflowId} job done in ${totalTime.toFixed(2)}s`,
        { jobID: job.jobID, imageId: job.imageId, timings: result.timings }
      );

      // Check CUDA health after job completion - detect pinned memory failures early
      // If CUDA is degraded, restart before accepting more jobs to prevent cascading failures
      await this.checkAndHandleCUDAHealthDegradation(job.jobID);

      // Note: We do NOT unload models after job completion to keep them hot for back-to-back jobs
      // The model switch logic (in run method) handles cleanup when switching to a different workflow
      // This allows same-workflow jobs to reuse loaded models for optimal performance (~23s vs 130s+)
    } catch (error) {
      // CRITICAL: If we sent initiatingModel but never sent jobStarted, we MUST send it now
      // Otherwise sogni-socket will be stuck waiting for jobStarted forever
      this.ensureJobStartedSent(activeJob, job, 'catch block');

      if (!activeJob.cancelled && !activeJob.nsfwFailure) {
        const err = error as Error & { node_errors?: Record<string, unknown>; comfyError?: unknown };

        // Build detailed error message including node errors
        let detailedMessage = err.message;
        if (err.node_errors && Object.keys(err.node_errors).length > 0) {
          // Extract the most useful info from node_errors
          const nodeErrorSummary = Object.entries(err.node_errors)
            .map(([nodeId, nodeErr]) => {
              const ne = nodeErr as { errors?: Array<{ type?: string; message?: string; details?: string }> };
              if (ne.errors?.length) {
                const firstErr = ne.errors[0];
                return `[Node ${nodeId}] ${firstErr.type}: ${firstErr.message}${firstErr.details ? ` - ${firstErr.details}` : ''}`;
              }
              return `[Node ${nodeId}] ${JSON.stringify(nodeErr)}`;
            })
            .join('; ');
          detailedMessage = `${err.message} | ${nodeErrorSummary}`;
        }

        const logData: Record<string, unknown> = {
          jobID: job.jobID,
          error: detailedMessage,
        };
        // A job that never reached ComfyUI failed somewhere the logs are otherwise
        // silent about, so say which phase it died in.
        if (!activeJob.promptId) logData.preQueuePhase = preQueue.current();
        if (err.node_errors) logData.node_errors = err.node_errors;
        if (err.comfyError) logData.comfyError = err.comfyError;
        logger.error('Job failed', logData);

        // Detect CUDA errors - different types require different handling
        const isOOM = this.isOOMError(detailedMessage);
        const isCorruption = this.isAllocatorCorruption(detailedMessage);
        const isCUDAContextCorrupt = this.isCUDAContextCorruption(detailedMessage);
        const isONNXCUDA = this.isONNXCUDAError(detailedMessage);
        const isTransient = this.isTransientError(detailedMessage);

        // Allocator corruption is always fatal - requires restart
        if (isCorruption) {
          logger.error('Fatal allocator corruption detected - triggering restart', {
            jobID: job.jobID,
          });

          this.sogniSocket.jobResult({
            jobID: job.jobID,
            imgID: job.imageId,
            performedStepCount: activeJob.lastStep,
            lastSeed: activeJob.seed,
            userCanceled: false,
            triggeredNSFWFilter: false,
            timings: ensureCompleteTimings(activeJob.timings),
          });
          this.sogniSocket.jobError({
            error_message: detailedMessage,
            jobID: job.jobID,
            error: 'genfailure',
            isFromWorker: true,
            imgID: job.imageId,
          });

          await logErrorAndExit('Exiting process due to allocator corruption (container will restart)', 1);
        }

        // CUDA context corruption (e.g., "invalid argument") is fatal - requires restart
        // Unlike OOM, these errors indicate the GPU state is corrupted and cannot be recovered
        // Continuing to accept jobs would just cause repeated failures (crash loop)
        if (isCUDAContextCorrupt) {
          logger.error('Fatal CUDA context corruption detected - triggering restart', {
            jobID: job.jobID,
            error: detailedMessage,
          });

          this.sogniSocket.jobResult({
            jobID: job.jobID,
            imgID: job.imageId,
            performedStepCount: activeJob.lastStep,
            lastSeed: activeJob.seed,
            userCanceled: false,
            triggeredNSFWFilter: false,
            timings: ensureCompleteTimings(activeJob.timings),
          });
          this.sogniSocket.jobError({
            error_message: detailedMessage,
            jobID: job.jobID,
            error: 'genfailure',
            isFromWorker: true,
            imgID: job.imageId,
          });

          await logErrorAndExit('Exiting process due to CUDA context corruption (container will restart)', 1);
        }

        // ONNXRuntime CUDA errors: retry once with OOM-style recovery, then restart
        // These can be transient (e.g., after driver updates) but corrupt GPU state if persistent
        if (isONNXCUDA && oomRetryCount === 0) {
          logger.warn(`ONNXRuntime CUDA error on job ${job.jobID} - attempting recovery before restart`);

          this.activeJobs.delete(job.jobID);
          stopETALogging(activeJob.etaState);
          this.stopRenderWatchdog(activeJob); // this attempt is dead; the retry gets its own

          const recoverySuccess = await this.attemptOOMRecovery(job.jobID, 0, activeJob.gpuBaseline);
          if (recoverySuccess) {
            logger.info(`Retrying job ${job.jobID} after ONNX CUDA recovery`);
            await this.run(job, 1); // Use oomRetryCount=1 to prevent further ONNX retries
            return;
          }

          logger.error('ONNX CUDA recovery failed - triggering restart');
        }

        if (isONNXCUDA) {
          logger.error('ONNXRuntime CUDA error not recoverable - triggering restart', {
            jobID: job.jobID,
          });

          this.sogniSocket.jobResult({
            jobID: job.jobID,
            imgID: job.imageId,
            performedStepCount: activeJob.lastStep,
            lastSeed: activeJob.seed,
            userCanceled: false,
            triggeredNSFWFilter: false,
            timings: ensureCompleteTimings(activeJob.timings),
          });
          this.sogniSocket.jobError({
            error_message: detailedMessage,
            jobID: job.jobID,
            error: 'genfailure',
            isFromWorker: true,
            imgID: job.imageId,
          });

          await logErrorAndExit('Exiting process due to ONNXRuntime CUDA error (container will restart)', 1);
        }

        // OOM errors are potentially recoverable. A retry is allowed only
        // after cleanup proves that the physical GPU drained.
        if (isOOM && oomRetryCount < this.MAX_OOM_RETRIES && this.config.attemptOOMRecovery) {
          logger.warn(`OOM detected on job ${job.jobID} - attempting recovery (attempt ${oomRetryCount + 1}/${this.MAX_OOM_RETRIES})`);

          // Clean up this job from active jobs before retry
          this.activeJobs.delete(job.jobID);

          // Stop ETA logging and the watchdog for the failed attempt
          // (the retry's fresh ActiveJob starts its own watchdog)
          stopETALogging(activeJob.etaState);
          this.stopRenderWatchdog(activeJob);

          // Attempt memory recovery and prove the physical GPU drained.
          const recoverySuccess = await this.attemptOOMRecovery(
            job.jobID,
            oomRetryCount,
            activeJob.gpuBaseline,
          );

          if (recoverySuccess) {
            logger.info(`Retrying job ${job.jobID} after OOM recovery (attempt ${oomRetryCount + 1})`);
            // Retry the job (recursive call with incremented retry count)
            await this.run(job, oomRetryCount + 1);
            return; // Exit this attempt - retry will handle the rest
          }

          // Do not retry into a CUDA state that failed the physical-drain gate.
          // Falling through sends the normal job error and restarts the worker.
          logger.error(`OOM recovery failed for job ${job.jobID} - triggering restart`);
        }

        // If we get here and it's an OOM (all retries exhausted or recovery disabled),
        // it's fatal and requires restart
        if (isOOM) {
          logger.error('OOM error not recoverable after all retries - triggering restart', {
            jobID: job.jobID,
            retryCount: oomRetryCount,
          });

          this.sogniSocket.jobResult({
            jobID: job.jobID,
            imgID: job.imageId,
            performedStepCount: activeJob.lastStep,
            lastSeed: activeJob.seed,
            userCanceled: false,
            triggeredNSFWFilter: false,
            timings: ensureCompleteTimings(activeJob.timings),
          });
          this.sogniSocket.jobError({
            error_message: detailedMessage,
            jobID: job.jobID,
            error: 'genfailure',
            isFromWorker: true,
            imgID: job.imageId,
          });

          await logErrorAndExit('Exiting process due to unrecoverable OOM (container will restart)', 1);
        }

        // Transient errors (corrupt downloads) - retry once, then fall through to Tier 3
        // Re-executing the job re-downloads assets, which may fix corrupt/incomplete files
        if (isTransient && oomRetryCount === 0) {
          logger.warn(`Transient error on job ${job.jobID} - retrying after 3s delay`, {
            error: detailedMessage,
          });

          this.activeJobs.delete(job.jobID);
          stopETALogging(activeJob.etaState);
          this.stopRenderWatchdog(activeJob); // this attempt is dead; the retry gets its own

          await new Promise(resolve => setTimeout(resolve, 3000));

          logger.info(`Retrying job ${job.jobID} after transient error`);
          await this.run(job, 1); // Use oomRetryCount=1 to prevent further transient retries
          return;
        }

        // Send error result with timings
        const result: JobResultPayload = {
          jobID: job.jobID,
          imgID: job.imageId,
          performedStepCount: activeJob.lastStep,
          lastSeed: activeJob.seed,
          userCanceled: false,
          triggeredNSFWFilter: false,
          timings: ensureCompleteTimings(activeJob.timings),
        };

        this.sogniSocket.jobResult(result);
        this.sogniSocket.jobError({
          error_message: detailedMessage,
          jobID: job.jobID,
          error: 'genfailure',
          isFromWorker: true,
          imgID: job.imageId,
        });

        // Signal that worker is ready for the next job despite the error
        // This is critical for job matching - without this signal, the server may not
        // assign new jobs to this worker even though it's idle
        this.sogniSocket.readyToAcceptJobs(true, `job ${job.jobID} failed`);
      }
      // Don't re-throw - error has been fully handled (logged + sent to Sogni)
    } finally {
      // Ensure ETA logging and both watchdogs are stopped
      preQueue.stop();
      stopETALogging(activeJob.etaState);
      this.stopRenderWatchdog(activeJob);

      // Clean up downloaded assets (always, even on failure/cancellation)
      // This ensures disk space is freed for Docker deployments
      await this.assetManager.cleanup(job.jobID).catch(() => {});
      await this.cleanupLocalStagedAssets(job.jobID).catch(() => {});

      // Clean up any remaining output artifacts (for local ComfyUI only)
      // This catches artifacts from failed/cancelled jobs that didn't go through publishArtifacts
      if (!this.config.isRemoteComfy && activeJob.promptId) {
        await this.cleanupJobArtifacts(activeJob).catch((err) => {
          logger.debug(`Artifact cleanup skipped: ${err.message}`);
        });
      }

      if (this.activeJobs.get(job.jobID) === activeJob) {
        this.activeJobs.delete(job.jobID);
      }

      // Clear event listeners to prevent accumulation across jobs
      // (session stays open for reuse, but listeners from this job are cleaned up)
      try {
        this.sharedSession.clearListeners();
      } finally {
        activeJob.resolveRunSettled();
      }
    }
  }

  /**
   * Cancel an active job.
   * Implements proper cancellation flow:
   * 1. Send readyToAcceptJobs:false to prevent new job assignments
   * 2. Interrupt ComfyUI and wait for it to be ready
   * 3. Send job result/completion notifications
   * 4. Send readyToAcceptJobs:true when ComfyUI is ready
   *
   * @param jobId - Job ID to cancel
   * @param userCanceled - Whether this was a user-initiated cancellation (artist cancelled)
   * @param skipNotifications - If true, don't send notifications to Sogni (e.g., when socket is disconnected)
   * @param reason - The reason for cancellation (for logging)
   */
  async cancel(
    jobId: string,
    userCanceled = false,
    skipNotifications = false,
    reason = 'unknown',
    { interruptTimeoutMs = 300000 }: { interruptTimeoutMs?: number } = {},
  ): Promise<void> {
    const activeJob = this.activeJobs.get(jobId);
    if (!activeJob) {
      logger.warn(`Cancel requested for job ${jobId} but job not found in active jobs (reason: ${reason})`);
      return;
    }

    // Log detailed cancellation info including reason
    const logParts = [`Cancelling job ${jobId}`];
    logParts.push(`reason: ${reason}`);
    if (userCanceled) logParts.push('type: artist cancelled');
    if (skipNotifications) logParts.push('notifications: skipped (socket disconnected)');
    logParts.push(`step: ${activeJob.lastStep}/${activeJob.steps}`);
    // A job cancelled before it ever reached ComfyUI has no step to report, so say
    // which setup phase it was in instead.
    if (!activeJob.promptId && activeJob.preQueue) {
      logParts.push(`pre-queue phase: ${activeJob.preQueue.current()}`);
    }
    logger.info(logParts.join(', '));

    activeJob.cancelled = true;

    // CRITICAL: Ensure jobStarted is sent if initiatingModel was sent
    // This must happen before any notifications to maintain state consistency
    if (!skipNotifications) {
      this.ensureJobStartedSent(activeJob, activeJob.job, 'cancellation');
    }

    // Stop ETA logging
    stopETALogging(activeJob.etaState);
    this.stopRenderWatchdog(activeJob);

    // Step 1: Tell Sogni we're not ready for new jobs while aborting
    // This prevents new job assignments during the abort process
    if (!skipNotifications) {
      this.sogniSocket.readyToAcceptJobs(false, `aborting job ${jobId} (${reason})`);
    }

    // Step 2: Interrupt ComfyUI and wait for it to be fully ready
    // This ensures the job is completely aborted before we accept new work
    logger.info(`Job ${jobId}: Sending interrupt to ComfyUI and waiting for ready state...`);
    const interruptSuccess = await activeJob.session.interruptAndWaitForReady(interruptTimeoutMs);

    if (!interruptSuccess) {
      await logErrorAndExit(
        `Job ${jobId}: ComfyUI did not confirm interrupt completion; restarting worker`,
        1,
        { jobID: jobId, reason },
      );
    }
    logger.info(`Job ${jobId}: ComfyUI confirmed interrupt complete`);

    // Release run() even when ComfyUI did not emit execution_interrupted. This
    // is intentionally after interruptAndWaitForReady(): freeing the queue slot
    // earlier could let another prompt start while the cancelled prompt is
    // still winding down.
    activeJob.completionAbort.abort();

    // Step 3: Send cancellation result and error notification (unless socket is disconnected)
    if (!skipNotifications) {
      const result: JobResultPayload = {
        jobID: jobId,
        imgID: activeJob.job.imageId,
        performedStepCount: activeJob.lastStep,
        lastSeed: activeJob.seed,
        userCanceled,
        // Preserve NSFW flag if job was cancelled due to NSFW detection
        triggeredNSFWFilter: activeJob.nsfwFailure === true,
        timings: ensureCompleteTimings(activeJob.timings),
      };

      this.sogniSocket.jobResult(result);

      // ALWAYS send jobError for cancelled jobs so the client knows what happened
      // This prevents the client from waiting indefinitely for a result
      if (activeJob.nsfwFailure) {
        // Job was cancelled due to NSFW detection - send sensitiveContent error
        this.sogniSocket.jobError({
          error_message: 'Sensitive content detected.',
          jobID: jobId,
          error: 'sensitiveContent',
          isFromWorker: true,
          imgID: activeJob.job.imageId,
        });
        this.sogniSocket.jobCompleted(jobId);
      } else if (userCanceled) {
        // Artist cancelled - send specific error type
        this.sogniSocket.jobError({
          error_message: 'Job cancelled by artist',
          jobID: jobId,
          error: 'artistCanceled',
          isFromWorker: true,
          imgID: activeJob.job.imageId,
        });
      } else {
        // System/unexpected cancellation - send generic cancellation error
        this.sogniSocket.jobError({
          error_message: `Job cancelled: ${reason}`,
          jobID: jobId,
          error: 'jobCancelled',
          isFromWorker: true,
          imgID: activeJob.job.imageId,
        });
        this.sogniSocket.jobCompleted(jobId);
      }
    }

    // run() may still be preparing a prompt or unwinding an in-flight prompt
    // submission. Keep the worker unavailable until that execution path has
    // crossed its finally boundary; otherwise a new job can overlap it.
    await activeJob.runSettled;

    // Step 4: Queue completion is necessary but not sufficient on WSL/WDDM:
    // a CUDA kernel can still own the GPU after ComfyUI reports the prompt done.
    // Refuse new work until the queue is empty and physical GPU metrics are idle.
    try {
      let queueStatus = await this.sharedSession.getQueueStatus();
      if (queueStatus.running > 0 || queueStatus.pending > 0) {
        logger.warn(`Job ${jobId}: ComfyUI queue not empty after interrupt (running: ${queueStatus.running}, pending: ${queueStatus.pending}), waiting...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        queueStatus = await this.sharedSession.getQueueStatus();
      }
      if (queueStatus.running > 0 || queueStatus.pending > 0) {
        await logErrorAndExit(
          `Job ${jobId}: ComfyUI queue remained active after interrupt; restarting worker`,
          1,
          { jobID: jobId, reason, ...queueStatus },
        );
      }
    } catch (error) {
      await logErrorAndExit(
        `Job ${jobId}: Could not prove ComfyUI queue drained after interrupt; restarting worker`,
        1,
        { jobID: jobId, reason, error: (error as Error).message },
      );
    }

    await this.sharedSession.unloadModels();
    this.currentlyLoadedWorkflow = null;
    this.warmupJustCompletedWithUnload = false;
    this.warmupWorkflowId = null;

    if (!this.config.isRemoteComfy) {
      logger.info(`Job ${jobId}: waiting for physical GPU drain after interrupt`);
      const drain = await waitForGpuDrain(activeJob.gpuBaseline ?? null);
      if (!drain.drained) {
        await logErrorAndExit(
          `Job ${jobId}: GPU did not physically drain after interrupt; restarting worker`,
          1,
          {
            jobID: jobId,
            reason,
            baseline: activeJob.gpuBaseline ?? null,
            lastSnapshot: drain.lastSnapshot,
            thresholds: drain.thresholds,
            stableSamples: drain.stableSamples,
          },
        );
      }
      logger.info(`Job ${jobId}: physical GPU drain confirmed`, {
        snapshot: drain.lastSnapshot,
        thresholds: drain.thresholds,
        stableSamples: drain.stableSamples,
      });
    }

    if (!skipNotifications) {
      logger.info(`Job ${jobId}: Abort complete, signaling ready for new jobs`);
      this.sogniSocket.readyToAcceptJobs(true, `abort complete for job ${jobId}`);
    }
  }

  /**
   * Close the shared ComfySession (called on shutdown).
   */
  shutdown(): void {
    this.sharedSession.close();
  }

  /**
   * Get the shared ComfySession for health monitoring.
   * Used to access crash detection events and health status.
   */
  getComfySession(): ComfySession {
    return this.sharedSession;
  }

  /**
   * Get ComfyUI health status for monitoring.
   */
  getComfyHealthStatus(): {
    connected: boolean;
    healthy: boolean;
    crashDetected: boolean;
    consecutiveFailures: number;
    lastHealthCheckMs: number;
  } {
    return this.sharedSession.getHealthStatus();
  }

  /**
   * Check if ComfyUI is currently healthy.
   */
  isComfyHealthy(): boolean {
    return this.sharedSession.isComfyHealthy();
  }

  /**
   * Check if a ComfyUI crash has been detected.
   */
  hasComfyCrashed(): boolean {
    return this.sharedSession.hasCrashBeenDetected();
  }

  /**
   * Get the currently loaded workflow ID.
   * Used by main/index.ts to determine whether to send initiatingModel or jobStarted
   * immediately when a job is received.
   */
  getCurrentlyLoadedWorkflow(): WorkflowId | null {
    return this.currentlyLoadedWorkflow;
  }

  /**
   * Cancel all active jobs due to socket disconnect.
   * This interrupts ComfyUI without trying to send notifications.
   */
  async cancelAllDueToDisconnect(): Promise<void> {
    if (this.disconnectCancellation) {
      await this.disconnectCancellation;
      return;
    }

    const activeJobIds = Array.from(this.activeJobs.keys());

    if (activeJobIds.length === 0) {
      return;
    }

    logger.info(`Socket disconnected - cancelling ${activeJobIds.length} active job(s): ${activeJobIds.join(', ')}`);

    // A lost Socket connection is not allowed to hold the fleet for ComfyUI's
    // generic five-minute interrupt ceiling. If the old prompt cannot prove it
    // stopped within 15 seconds, cancel() exits the worker and the container's
    // normal restart path gives the replacement process a clean GPU lifecycle.
    const cancellation = Promise.all(
      activeJobIds.map(jobId => this.cancel(
        jobId,
        false,
        true,
        'socket disconnected',
        { interruptTimeoutMs: 15000 },
      ))
    ).then(() => undefined);
    this.disconnectCancellation = cancellation;
    try {
      await cancellation;
    } finally {
      if (this.disconnectCancellation === cancellation) {
        this.disconnectCancellation = null;
      }
    }
  }

  /**
   * Cancel all active jobs during worker graceful shutdown (SIGINT/SIGTERM).
   * Unlike cancelAllDueToDisconnect(), the socket is (usually) still alive
   * here, so by default we notify the server with the same terminal failure
   * shape used for a normal worker-side job failure (see the generic
   * catch-all in run()) instead of staying silent. Pass `notify: false` when
   * the caller already knows the socket is dead - the ComfyUI interrupt still
   * runs so the GPU isn't left rendering an orphaned prompt.
   *
   * Notifications are sent FIRST (synchronous socket writes) so they have the
   * best chance of reaching the server before the process exits. The ComfyUI
   * interrupt happens afterward and is bounded by interruptTimeoutMs so a slow
   * or wedged ComfyUI can't blow through the container's stop grace period -
   * we proceed with shutdown regardless of whether the interrupt confirmed.
   */
  async cancelAllForShutdown(
    reason: string,
    { notify = true, interruptTimeoutMs = 5000 }: { notify?: boolean; interruptTimeoutMs?: number } = {},
  ): Promise<void> {
    const activeJobIds = Array.from(this.activeJobs.keys());

    if (activeJobIds.length === 0) {
      return;
    }

    logger.info(`Graceful shutdown - cancelling ${activeJobIds.length} active job(s)${notify ? '' : ' (socket dead, no notifications)'}: ${activeJobIds.join(', ')}`);

    for (const jobId of activeJobIds) {
      const activeJob = this.activeJobs.get(jobId);
      if (!activeJob) {
        continue;
      }

      // Stop the render watchdog first so it can't fire mid-shutdown and race
      // our own termination (it would otherwise send a second jobError and
      // call logErrorAndExit()).
      this.stopRenderWatchdog(activeJob);
      stopETALogging(activeJob.etaState);
      activeJob.cancelled = true;

      if (notify) {
        // CRITICAL: Ensure jobStarted is sent if initiatingModel was sent, to
        // keep sogni-socket's state machine consistent before the terminal error.
        this.ensureJobStartedSent(activeJob, activeJob.job, 'graceful shutdown');

        // Send the same terminal failure shape used for a normal worker-side
        // job failure (see the generic catch-all error handler in run()).
        const result: JobResultPayload = {
          jobID: jobId,
          imgID: activeJob.job.imageId,
          performedStepCount: activeJob.lastStep,
          lastSeed: activeJob.seed,
          userCanceled: false,
          triggeredNSFWFilter: activeJob.nsfwFailure === true,
          timings: ensureCompleteTimings(activeJob.timings),
        };
        this.sogniSocket.jobResult(result);
        this.sogniSocket.jobError({
          error_message: reason,
          jobID: jobId,
          error: 'genfailure',
          isFromWorker: true,
          imgID: activeJob.job.imageId,
        });
      }

      this.activeJobs.delete(jobId);
    }

    // All active jobs share sharedSession, so a single bounded interrupt covers
    // them. Proceed with shutdown regardless of the result - the process is
    // exiting either way.
    try {
      const interruptSuccess = await this.sharedSession.interruptAndWaitForReady(interruptTimeoutMs);
      if (!interruptSuccess) {
        logger.warn(`Graceful shutdown: ComfyUI did not confirm interrupt within ${interruptTimeoutMs}ms`);
      }
    } catch (error) {
      logger.warn(`Graceful shutdown: Failed to interrupt ComfyUI: ${(error as Error).message}`);
    }
  }

  /**
   * CRITICAL: Ensure jobStarted is sent if initiatingModel was sent.
   * This MUST be called before any exit point (error, cancellation, NSFW, etc.)
   * to guarantee sogni-socket state transitions properly.
   *
   * Without this, sogni-socket can get stuck in "initiatingModel" state forever
   * if an error occurs before we reach the normal jobStarted send point.
   */
  private ensureJobStartedSent(activeJob: ActiveJob, job: SogniJobPayload, context: string): void {
    // Only send if:
    // 1. main/index.ts sent initiatingModel (job.sentInitiatingModel === true)
    // 2. We haven't already sent jobStarted (activeJob.sentJobStart === false)
    if (job.sentInitiatingModel && !activeJob.sentJobStart) {
      logger.info(`Job ${job.jobID}: Sending jobStarted in ${context} (initiatingModel was sent but jobStarted wasn't)`);

      // Calculate model init time if we had started tracking it
      if (activeJob.modelInitStart) {
        activeJob.timings.modelInit = (Date.now() - activeJob.modelInitStart) / 1000;
        delete activeJob.modelInitStart;

        if (activeJob.etaState) {
          markModelLoadComplete(activeJob.etaState);
        }
      }

      this.sogniSocket.jobStarted(job.jobID, job.imageId);
      activeJob.sentJobStart = true;
      activeJob.inferenceStart = Date.now();
    }
  }

  /**
   * Handle NSFW content detection.
   */
  private handleNSFWDetected(activeJob: ActiveJob): void {
    activeJob.nsfwFailure = true;
    activeJob.cancelled = true;

    // CRITICAL: Ensure jobStarted is sent if initiatingModel was sent
    // Keep the state-transition log neutral. Worker operators can view local
    // logs, so the artist's safety-filter outcome must remain private.
    this.ensureJobStartedSent(activeJob, activeJob.job, 'early completion');

    // Stop ETA logging
    stopETALogging(activeJob.etaState);

    const { jobID, imageId } = activeJob.job;

    // Send result with NSFW flag
    const result: JobResultPayload = {
      jobID,
      imgID: imageId,
      performedStepCount: activeJob.lastStep,
      lastSeed: activeJob.seed,
      userCanceled: false,
      triggeredNSFWFilter: true,
      timings: ensureCompleteTimings(activeJob.timings),
    };

    // Add a delay to ensure any pending operations complete
    setTimeout(() => {
      this.sogniSocket.jobResult(result);
      this.sogniSocket.jobError({
        error_message: 'Sensitive content detected.',
        jobID,
        error: 'sensitiveContent',
        isFromWorker: true,
        imgID: imageId,
      });
      this.sogniSocket.jobCompleted(jobID);

      // Signal that worker is ready for the next job
      // This is critical for job matching - without this signal, the server may not
      // assign new jobs to this worker even though it's idle
      this.sogniSocket.readyToAcceptJobs(true, `job ${jobID} completed`);
    }, 1000);
  }

  private async awaitCompletion(activeJob: ActiveJob): Promise<void> {
    const { session, promptId, job } = activeJob;
    if (!promptId) throw new Error('No prompt ID');

    // Cancellation can race queuePrompt(): the first interrupt may observe an
    // empty queue immediately before queuePrompt submits this prompt. If the
    // cancellation signal is already settled, interrupt once more now that the
    // prompt ID exists so no orphaned render is left running.
    if (activeJob.completionAbort.signal.aborted) {
      logger.info(`Job ${job.jobID}: cancellation completed during prompt submission, confirming ComfyUI is stopped`);
      const interruptSuccess = await session.interruptAndWaitForReady();
      if (!interruptSuccess) {
        await logErrorAndExit(
          `Job ${job.jobID}: ComfyUI did not stop after cancellation raced prompt submission; restarting worker`,
          1,
          { jobID: job.jobID },
        );
      }
      return;
    }

    let lastLoggedPercent = -10; // Start at -10 so first update logs

    // Enable preview streaming for both image and video workflows when previewsEnabled is true
    const enablePreviews = activeJob.previewsEnabled;

    // Track last progress from ComfyUI for use in sendProgressUpdate
    let lastComfyProgress: { value: number; max: number; node: string } | null = null;

    /**
     * Helper to send progress update to socket.
     * Called for every step AND after each preview upload.
     * @param hasImage - Whether a preview image is ready
     * @param progress - Optional progress from ComfyUI (use lastComfyProgress if not provided)
     */
    const sendProgressUpdate = (
      hasImage: boolean,
      progress?: { value: number; max: number; node: string }
    ) => {
      if (activeJob.etaState) {
        // Use provided progress, or fall back to last known ComfyUI progress
        const currentProgress = progress || lastComfyProgress || {
          value: activeJob.lastStep,
          max: activeJob.steps,
          node: '',
        };
        const etaResult = updateETAState(activeJob.etaState, currentProgress);

        this.sogniSocket.jobProgress(
          job.jobID,
          job.imageId,
          {
            value: etaResult.translatedCurrentStep,
            max: etaResult.translatedTotalSteps,
          },
          hasImage,
          etaResult.etaSeconds,
          etaResult.confidenceInterval
        );

        return etaResult;
      } else {
        // Fallback when ETA state is not available
        this.sogniSocket.jobProgress(
          job.jobID,
          job.imageId,
          {
            value: activeJob.lastStep,
            max: activeJob.steps,
          },
          hasImage,
          0,
          { min: 0, max: 0 }
        );
        return null;
      }
    };

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        activeJob.completionAbort.signal.removeEventListener('abort', onCancellationComplete);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const onCancellationComplete = () => {
        if (settled) return;
        logger.info(`Job ${job.jobID}: cancellation completed, releasing job queue`);
        settle();
      };

      activeJob.completionAbort.signal.addEventListener('abort', onCancellationComplete, { once: true });
      if (activeJob.completionAbort.signal.aborted) {
        onCancellationComplete();
        return;
      }

      session.watchPrompt(promptId, {
        // Called for EVERY step from ComfyUI - sends progress to socket immediately
        onProgress: async (progress: { value: number; max: number; node: string }) => {
          activeJob.lastStep = progress.value;
          activeJob.lastComfyActivityMs = Date.now(); // Render watchdog liveness
          lastComfyProgress = progress; // Store for use in sendProgressUpdate

          // Check if we have a preview that was uploaded and needs to be notified
          const hasImageToNotify = activeJob.previewUploadedPendingNotification && !activeJob.nsfwFailure;

          // Send progress to socket for EVERY step - pass actual ComfyUI progress
          const etaResult = sendProgressUpdate(hasImageToNotify, progress);

          // Reset the preview notification flag after sending
          if (hasImageToNotify) {
            activeJob.previewUploadedPendingNotification = false;
          }

          // Log progress every 10% (logging is throttled, but socket events are not)
          if (etaResult) {
            const percent = Math.round((progress.value / progress.max) * 100);
            if (percent >= lastLoggedPercent + 10) {
              const phaseInfo = etaResult.totalPhases > 1
                ? ` [phase ${etaResult.currentPhase}/${etaResult.totalPhases}]`
                : '';
              logger.info(
                `Job ${job.jobID} progress: ${etaResult.overallProgress}% (${progress.value}/${progress.max})${phaseInfo} ETA: ${formatETA(etaResult.etaSeconds)} [step ${etaResult.translatedCurrentStep}/${etaResult.translatedTotalSteps}]${hasImageToNotify ? ' [preview]' : ''}`
              );
              lastLoggedPercent = percent;
            }
          }
        },

        // Handle preview images from ComfyUI (time-based throttling)
        // Works for both image and video workflows
        onPreview: async (previewData: PreviewData) => {
          try {
            const currentStep = previewData.step;
            const now = Date.now();
            activeJob.lastComfyActivityMs = now; // Render watchdog liveness
            const timeSinceLastPreview = now - activeJob.lastPreviewUploadTime;

            // Skip if job is done/cancelled
            if (activeJob.cancelled || activeJob.nsfwFailure) {
              return;
            }

            // Skip if previews are disabled for this job
            if (!activeJob.previewsEnabled) {
              return;
            }

            // Skip if there's already a pending upload (don't queue)
            if (activeJob.pendingPreviewUpload) {
              return;
            }

            // Time-based throttling: minimum 2 seconds between uploads
            if (activeJob.lastPreviewUploadTime > 0 && timeSinceLastPreview < PREVIEW_THROTTLE_MS) {
              return;
            }

            // logger.info(`[PREVIEW] Job ${job.jobID} uploading preview at step ${currentStep}/${previewData.maxSteps}`);

            // Convert PNG to JPEG for consistency (all previews are JPEG)
            let uploadBuffer = previewData.buffer;
            let contentType = 'image/jpeg';

            if (previewData.mimeType === 'image/png' || previewData.mimeType.includes('png')) {
              try {
                const { convertPngToJpeg } = await import('./services/imageConvert.js');
                const jpegBuffer = await convertPngToJpeg(previewData.buffer, true); // true = isPreview (high compression)
                if (jpegBuffer) {
                  uploadBuffer = jpegBuffer;
                } else {
                  logger.warn(`[PREVIEW] Job ${job.jobID} step ${currentStep}: PNG to JPEG conversion failed`);
                  contentType = previewData.mimeType;
                }
              } catch (convertError) {
                logger.warn(`[PREVIEW] Job ${job.jobID} step ${currentStep}: conversion error`);
                contentType = previewData.mimeType;
              }
            }

            // Run NSFW check on preview (skipped for video - too slow - and upscalers)
            if (!job.disableSafety && safetyFilterAppliesToWorkflow(job.workflowId)) {
              try {
                const base64 = uploadBuffer.toString('base64');
                const { isNSFW } = await detectNSFW(base64, job.workflowId);
                if (isNSFW) {
                  activeJob.nsfwPreviewsDetected = true;
                  //logger.info(`[PREVIEW] Job ${job.jobID} step ${currentStep}: NSFW detected, skipping`);
                  return;
                }
              } catch (nsfwError) {
                logger.warn(`[PREVIEW] Job ${job.jobID} step ${currentStep}: NSFW check failed`);
                return;
              }
            }

            // Mark upload time BEFORE starting (prevents concurrent uploads)
            activeJob.lastPreviewUploadTime = now;

            // Start the upload
            activeJob.pendingPreviewUpload = this.sogniAssets.upload('image', {
              jobId: job.jobID,
              imageId: job.imageId,
              buffer: uploadBuffer,
              contentType,
              artifactType: 'preview',
            });

            try {
              const uploadSuccess = await activeJob.pendingPreviewUpload;

              // Check if job finished during upload
              if (activeJob.cancelled || activeJob.nsfwFailure) {
                return;
              }

              if (uploadSuccess) {
                // Send IMMEDIATE progress update with hasImage=true
                // This notifies the client right away, not on next step
                sendProgressUpdate(true);
                // logger.info(`[PREVIEW] Job ${job.jobID} step ${currentStep}: uploaded and notified`);
              } else {
                // Upload failed - reset time to retry sooner
                activeJob.lastPreviewUploadTime = 0;
              }
            } catch (uploadError) {
              logger.error(`[PREVIEW] Job ${job.jobID} step ${currentStep}: upload failed`, {
                error: (uploadError as Error).message
              });
              activeJob.lastPreviewUploadTime = 0;
            } finally {
              delete activeJob.pendingPreviewUpload;
            }
          } catch (handlerError) {
            logger.error(`[PREVIEW] Job ${job.jobID}: handler error`, {
              error: (handlerError as Error).message
            });
          }
        },

        onError: (error: Error) => {
          if (!activeJob.cancelled) {
            settle(error);
          } else {
            settle();
          }
        },
        onSuccess: () => {
          settle();
        },
        // CRITICAL: Handle execution_interrupted event for proper cancellation cleanup
        // Without this, awaitCompletion() would hang forever when a job is cancelled,
        // blocking the job queue and preventing new jobs from running
        onInterrupted: () => {
          logger.info(`Job ${job.jobID}: execution_interrupted received in awaitCompletion`);
          if (activeJob.cancelled) {
            // JobRunner.cancel() owns the result/error notifications for a
            // coordinated cancellation. Resolve so run() can unwind through
            // its cancelled guard without emitting a conflicting result.
            settle();
            return;
          }

          // An interrupt that did not come through JobRunner.cancel() is still
          // terminal, but it is never a successful prompt completion. Reject so
          // run() follows its failure path instead of publishing partial
          // artifacts or recording the interrupted duration as ETA history.
          settle(new Error(`ComfyUI execution interrupted for job ${job.jobID}`));
        },
      }, { enablePreviews });
    });
  }

  private async publishArtifacts(activeJob: ActiveJob): Promise<JobResultPayload['artifacts']> {
    const { session, promptId, job } = activeJob;
    if (!promptId) return [];

    const artifacts = await session.collectArtifacts(promptId);
    const uploads: NonNullable<JobResultPayload['artifacts']> = [];

    for (const artifact of artifacts) {
      // For remote ComfyUI, download via API; for local, read from filesystem
      let buffer = this.config.isRemoteComfy
        ? await session.downloadArtifact(artifact)
        : await fs.readFile(artifact.path);
      const resource = this.detectResource(artifact.path);
      const videoExtension = path.extname(artifact.path).toLowerCase();
      const isVideoArtifact = ['.mp4', '.mov'].includes(videoExtension);

      // Validate file size to detect corrupt/malformed artifacts
      if (resource === 'image' && !validateImageSize(buffer)) {
        const sizeKB = (buffer.length / 1024).toFixed(1);
        logger.warn(`Corrupt image detected: file size too small (${sizeKB}KB)`);
        throw new Error('Corrupt image: file size too small');
      }

      // RTX VSR can return an entirely black frame with no error on some
      // cards, and the size gate above cannot see it: a black upscale is far
      // larger than MIN_VALID_IMAGE_SIZE at every resolution this workflow
      // produces. Only reject when the source carried real picture data, so a
      // deliberately black source is still upscaled normally.
      if (
        resource === 'image' &&
        isUpscaleWorkflow(job.workflowId) &&
        activeJob.upscaleSourceMean !== undefined &&
        activeJob.upscaleSourceMean >= IMAGE_SIGNAL_MIN_MEAN
      ) {
        const outputMean = await maxChannelMean(buffer);
        if (outputMean !== null && outputMean <= BLACK_IMAGE_MAX_MEAN) {
          logger.warn(
            `Black upscale detected: source mean ${activeJob.upscaleSourceMean.toFixed(2)} ` +
            `became ${outputMean.toFixed(2)}`,
          );
          throw new Error('Corrupt image: upscaler returned a black frame');
        }
      }

      if (resource === 'media' && !validateVideoSize(buffer, job.clientParams.frames)) {
        const sizeKB = (buffer.length / 1024).toFixed(1);
        logger.warn(`Corrupt video detected: file size too small (${sizeKB}KB)`);
        throw new Error('Corrupt video: file size too small');
      }

      // Apply video frame trimming if requested (for seamless stitching of transitions)
      // This trims the last frame from the video using FFmpeg before upload
      if (resource === 'media' && job.clientParams.trimEndFrame) {
        const fps = job.clientParams.fps || 16;

        if (!this.config.isRemoteComfy) {
          // Local ComfyUI: trim the file directly
          logger.info('Trimming last frame from video');
          await trimVideoFrames(artifact.path, true, fps);
          buffer = await fs.readFile(artifact.path);
        } else {
          // Remote ComfyUI: write buffer to temp file, trim, read back
          const tempDir = path.join(__dirname, '../temp');
          await fs.mkdir(tempDir, { recursive: true });
          const tempPath = path.join(tempDir, `trim_${randomUUID()}.mp4`);

          try {
            await fs.writeFile(tempPath, buffer);
            logger.info('Trimming last frame from remote video');
            await trimVideoFrames(tempPath, true, fps);
            buffer = await fs.readFile(tempPath);
          } finally {
            // Clean up temp file
            await fs.unlink(tempPath).catch(() => {});
          }
        }
      }

      // Audio-capable video models generate audio in-step with the video. When
      // clients opt out, strip the final video audio stream without re-encoding.
      if (resource === 'media' && isVideoArtifact && isVideoWorkflow(job.workflowId) && job.clientParams.generateAudio === false) {
        if (!this.config.isRemoteComfy) {
          logger.info('Stripping audio from generated video');
          await stripAudioFromVideo(artifact.path);
          buffer = await fs.readFile(artifact.path);
        } else {
          const tempDir = path.join(__dirname, '../temp');
          await fs.mkdir(tempDir, { recursive: true });
          const tempPath = path.join(tempDir, `strip_audio_${randomUUID()}${videoExtension || '.mp4'}`);

          try {
            await fs.writeFile(tempPath, buffer);
            logger.info('Stripping audio from remote generated video');
            await stripAudioFromVideo(tempPath);
            buffer = await fs.readFile(tempPath);
          } finally {
            await fs.unlink(tempPath).catch(() => {});
          }
        }
      }

      // Run NSFW check on final images (disabled for video and upscale workflows, or when disableSafety is true)
      if (!job.disableSafety && safetyFilterAppliesToWorkflow(job.workflowId) && resource === 'image') {
        const base64 = buffer.toString('base64');

        // Run safety content check
        const safetyStart = Date.now();
        const { isNSFW } = await detectNSFW(base64, job.workflowId);
        activeJob.timings.safeContent = (Date.now() - safetyStart) / 1000;

        if (isNSFW) {
          this.handleNSFWDetected(activeJob);
          return [];
        }
      }

      // Validate metadata for all images (not just when NSFW check is enabled)
      // Disabled for video workflows which don't embed metadata the same way,
      // and for pure upscalers, whose graphs have no prompt, steps or seed to
      // embed - extractMetadataFromComfyUIWorkflow requires all three and would
      // reject every artifact.
      if (!isVideoWorkflow(job.workflowId) && !isUpscaleWorkflow(job.workflowId) && resource === 'image') {
        const base64 = buffer.toString('base64');
        const validation = validateMetadata(
          base64,
          {
            Steps: activeJob.steps,
            Size: `${job.clientParams.width}x${job.clientParams.height}`,
            Seed: activeJob.seed,
            Prompt: job.clientParams.positivePrompt,
            NegativePrompt: job.clientParams.negativePrompt,
          },
          job.workflowId,
        );

        if (!validation.valid) {
          const failedChecks = Object.entries(validation.results)
            .filter(([_, r]) => !r.valid)
            .map(([k, r]) => `${k}: ${r.reason || `expected "${r.expected}", got "${r.found}"`}`)
            .join(', ');

          logger.warn(`Malformed image detected: ${failedChecks}`);
          throw new Error(`Malformed image: ${failedChecks}`);
        }
      }

      // Convert image format if requested. Image workflows default to JPG so
      // consumers receive a smaller asset; PNG and WebP are explicit choices.
      // Prompt/workflow metadata is preserved unless the artist opted out.
      let uploadBuffer = buffer;
      let contentType = this.detectMime(artifact.path);

      if (resource === 'image') {
        const effectiveFormat: 'png' | 'jpg' | 'webp' =
          job.outputFormat === 'png' || job.outputFormat === 'webp' ? job.outputFormat : 'jpg';
        const sourceFormat = path.extname(artifact.path).toLowerCase().replace('.', '');
        const converted = await convertImageFormat(
          buffer,
          effectiveFormat,
          sourceFormat,
          job.embedPromptMetadata !== false,
        );
        uploadBuffer = converted.buffer;
        contentType = converted.contentType;
      }

      // Convert audio format if requested (e.g., FLAC → MP3 for smaller file size)
      if (resource === 'media' && job.outputFormat && ['mp3', 'wav', 'flac'].includes(job.outputFormat)) {
        const converted = await convertAudioFormat(buffer, artifact.path, job.outputFormat);
        uploadBuffer = converted.buffer;
        contentType = converted.contentType;
      }

      // Upload the artifact - use imageId for images, id for media
      const uploadPayload = {
        jobId: job.jobID,
        buffer: uploadBuffer,
        contentType,
        artifactType: 'complete',
        ...(resource === 'image' ? { imageId: job.imageId } : { id: job.imageId }),
      };
      const ok = await this.sogniAssets.upload(resource, uploadPayload);

      // Fail the job if the final artifact upload failed
      if (!ok) {
        throw new Error(`Failed to upload final ${resource} artifact`);
      }

      // Clean up local file after successful upload (for local ComfyUI only)
      // This saves disk space, especially important for Docker deployments
      if (!this.config.isRemoteComfy && ok) {
        try {
          await fs.unlink(artifact.path);
          logger.debug(`Cleaned up local artifact: ${artifact.path}`);
        } catch (cleanupError) {
          // Don't fail the job if cleanup fails - file will be cleaned up eventually
          logger.warn(`Failed to clean up artifact ${artifact.path}: ${(cleanupError as Error).message}`);
        }
      }

      uploads.push({
        nodeId: artifact.nodeId,
        file: path.basename(artifact.path),
        success: ok,
      });
    }

    return uploads;
  }

  private detectResource(filePath: string) {
    const ext = path.extname(filePath).toLowerCase();
    if (['.mp4', '.mov'].includes(ext)) {
      return 'media' as const;
    }
    if (['.wav', '.flac', '.mp3', '.ogg', '.m4a'].includes(ext)) {
      return 'media' as const;
    }
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return 'image' as const;
    }
    return 'image' as const;
  }

  /**
   * Clean up any artifacts generated for a job.
   * Called in finally block to catch failed/cancelled jobs.
   * For Docker deployments, this prevents disk space from filling up.
   */
  private async cleanupJobArtifacts(activeJob: ActiveJob): Promise<void> {
    if (!activeJob.promptId) return;

    try {
      // Collect artifacts from ComfyUI history
      const artifacts = await activeJob.session.collectArtifacts(activeJob.promptId);

      for (const artifact of artifacts) {
        try {
          // Check if file still exists (may have been cleaned up in publishArtifacts)
          await fs.access(artifact.path);
          await fs.unlink(artifact.path);
          logger.debug(`Cleaned up artifact: ${artifact.path}`);
        } catch {
          // File doesn't exist or can't be deleted - that's fine
        }
      }
    } catch {
      // Can't get artifacts (job may have failed before generating any)
    }
  }

  private detectMime(filePath: string) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.mp4':
        return 'video/mp4';
      case '.mov':
        return 'video/quicktime';
      case '.png':
        return 'image/png';
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.webp':
        return 'image/webp';
      case '.wav':
        return 'audio/wav';
      case '.flac':
        return 'audio/flac';
      case '.mp3':
        return 'audio/mpeg';
      case '.ogg':
        return 'audio/ogg';
      case '.m4a':
        return 'audio/mp4';
      default:
        return 'application/octet-stream';
    }
  }
}
