import { randomInt } from 'node:crypto';
import {
  SogniJobPayload,
  isAudioWorkflow as isAudioWorkflowId,
  isVideoWorkflow as isVideoWorkflowId,
} from '../types.js';
import {
  NodeFieldRef,
  WorkflowTemplateInstance,
  WorkflowTemplateDescriptor,
} from './templateManager.js';

/**
 * Generate a random seed for ComfyUI.
 * Uses the same range as automatic-query (0 to 2^32-1).
 */
function getRandomSeed(): number {
  return Math.floor(Math.random() * 4294967296);
}

export interface AssetMap {
  [key: string]: {
    path: string;
    mimeType?: string;
    /** Pixel dimensions retained from image validation, when available. */
    width?: number;
    height?: number;
    /**
     * Set ONLY by code that has probed the file: true when it carries an audio
     * stream, false when it was probed and is silent. Left undefined when the
     * asset was never probed. MiniMax H3 ref2va uses this to decide whether a
     * reference video's soundtrack slot may be wired at all - see
     * injectMiniMaxH3References.
     */
    hasAudio?: boolean;
  };
}

export interface BuildResult {
  prompt: Record<string, unknown>;
  seed: number;
  frames: number;
  /** Number of diffusion steps (validated and defaulted) */
  steps: number;
  /** Final output FPS (may be doubled if interpolation is enabled) */
  outputFps: number;
  /** Whether FILM interpolation was applied */
  interpolated: boolean;
  /**
   * Dimensions the graph will actually emit. These match the requested size
   * unless it had to be clamped into the template's range — models that can only
   * decode to a coarse grid render one grid cell larger and are cropped back.
   */
  outputWidth: number;
  outputHeight: number;
}

export interface BuildOptions {
  /**
   * If true, skip the manifest limits (min/max clamping).
   * Used for warmup jobs that need minimal frames.
   */
  skipLimits?: boolean;
}

/**
 * Supported interpolation methods.
 * - 'film': FILM VFI - doubles frame rate (16fps -> 32fps)
 * - 'rife': RIFE VFI - alternative interpolation method
 * - 'none': No interpolation
 */
export type InterpolationMethod = 'film' | 'rife' | 'none';

/**
 * Native/base fps for WAN 2.2 video generation models.
 * WAN generates at 16fps natively.
 * Higher fps requires frame interpolation (FILM/RIFE) to maintain video duration.
 */
const WAN_NATIVE_FPS = 16;

/**
 * Default fps for LTX-2 video generation models.
 * LTX-2 accepts fps directly, so no interpolation is needed for higher frame rates.
 * This constant is used only as a fallback when a template does not declare fps.
 */
const LTX2_NATIVE_FPS = 24;
const MINIMAX_H3_NATIVE_FPS = 24;

/**
 * ACE-Step's LM plans a musical ending inside the duration stated in its CoT
 * metadata. Give that plan a small look-ahead while still generating exactly
 * five semantic codes per requested output second.
 */
const ACE_COMPOSER_HORIZON_MULTIPLIER = 1.25;
const ACE_SEMANTIC_CODES_PER_SECOND = 5;

/**
 * Get the native fps for a given workflow.
 * Different video models have different native generation rates.
 */
function getNativeFps(workflowId: string): number {
  if (workflowId.startsWith('minimax-h3-')) {
    return MINIMAX_H3_NATIVE_FPS;
  }
  if (isLtx2Workflow(workflowId)) {
    return LTX2_NATIVE_FPS;
  }
  return WAN_NATIVE_FPS;
}

/**
 * Check if a workflow is an LTX-2 video workflow.
 * LTX-2 accepts fps directly, so no interpolation is ever needed.
 */
function isLtx2Workflow(workflowId: string): boolean {
  return workflowId.startsWith('ltx23-') || workflowId.startsWith('ltx25-');
}

function isMiniMaxH3Workflow(workflowId: string): boolean {
  return workflowId.startsWith('minimax-h3-');
}

/**
 * H3 task of a workflow id, read from the id's task segment rather than its tail
 * so speed variants (`..._i2v_turbo`) stay on the same code paths as the plain
 * checkpoint they wrap.
 */
function miniMaxH3Task(workflowId: string): 't2v' | 'i2v' | 'flf2v' | 'r2v' | null {
  if (!isMiniMaxH3Workflow(workflowId)) return null;
  for (const task of ['flf2v', 'i2v', 't2v', 'r2v'] as const) {
    if (workflowId.includes(`_${task}`)) return task;
  }
  return null;
}

/**
 * MiniMax H3 ref2va (reference-to-video): MiniMaxH3ReferenceToVideo conditions on
 * a whole reference SET, delivered through four Autogrow inputs that serialise
 * into the API graph as dotted, ZERO-indexed keys:
 *
 *   ref_images.ref_image_0..8            up to 9 IMAGE  -> "<Picture i>: "
 *   ref_videos.ref_video_0..2            up to 3 IMAGE  (24fps frame batches,
 *                                        2-15s) -> "<Video k>: "
 *   ref_video_audios.ref_video_audio_0..2  up to 3 AUDIO, the soundtrack of the
 *                                        SAME-NUMBERED ref_video -> "<Audio j>: "
 *   ref_audios.ref_audio_0..2            up to 3 AUDIO standalone -> "<Audio j>: "
 *
 * Those labels are literal text the tokenizer splices in front of each reference
 * before the prompt itself (comfy/text_encoders/minimax.py, MiniMaxH3Tokenizer.
 * tokenize_with_weights), which is why a prompt addresses references with exactly
 * the same tags. Ordinals are 1-based PER TYPE; the JSON keys are 0-indexed.
 *
 * The node reads ref_video frames as 24fps and the trained window is 2-15s, but
 * nothing in the graph resamples or clamps an uploaded clip - the worker does
 * that before the graph is built (normalizeMiniMaxH3ReferenceVideo).
 */
export function isMiniMaxH3ReferenceWorkflow(workflowId: string): boolean {
  return miniMaxH3Task(workflowId) === 'r2v';
}

const MINIMAX_H3_MAX_REFERENCE_IMAGES = 9;
const MINIMAX_H3_MAX_REFERENCE_VIDEOS = 3;
const MINIMAX_H3_MAX_REFERENCE_AUDIOS = 3;
const MINIMAX_H3_MAX_REFERENCE_FILES = 12;

/**
 * Build a numbered job-key list, e.g. referenceImage1..referenceImage9.
 */
function numberedKeys(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

/** Canonical numbered reference fields emitted by sogni-socket, in prompt order. */
const MINIMAX_H3_REFERENCE_IMAGE_JOB_KEYS: readonly string[] = numberedKeys(
  'referenceImage',
  MINIMAX_H3_MAX_REFERENCE_IMAGES,
);

export const MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS: readonly string[] = numberedKeys(
  'referenceVideo',
  MINIMAX_H3_MAX_REFERENCE_VIDEOS,
);

export const MINIMAX_H3_REFERENCE_AUDIO_JOB_KEYS: readonly string[] = numberedKeys(
  'referenceAudio',
  MINIMAX_H3_MAX_REFERENCE_AUDIOS,
);

/** Every job-asset key ref2va reads, for test-job detection and error text. */
export const MINIMAX_H3_REFERENCE_JOB_KEYS: readonly string[] = [
  ...MINIMAX_H3_REFERENCE_IMAGE_JOB_KEYS,
  ...MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS,
  ...MINIMAX_H3_REFERENCE_AUDIO_JOB_KEYS,
];

/**
 * LoadImage node ids used for the image reference slots, in order. '5' and '6'
 * ship in r2v.json; the rest are injected. These match the manifest asset entries.
 */
const MINIMAX_H3_REFERENCE_LOADER_NODE_IDS: readonly string[] = [
  '5', '6', '70', '71', '72', '73', '74', '75', '76',
];

/**
 * Per reference-video slot: the injected LoadVideo node id and the
 * GetVideoComponents node id that demuxes it. GetVideoComponents outputs are
 * [0] images, [1] audio, [2] fps - so ONE loader feeds both `ref_videos`
 * (frames) and `ref_video_audios` (that video's own soundtrack).
 */
const MINIMAX_H3_REFERENCE_VIDEO_NODE_IDS: readonly { load: string; components: string }[] = [
  { load: '80', components: '81' },
  { load: '82', components: '83' },
  { load: '84', components: '85' },
];

/** LoadAudio node ids for the standalone reference-audio slots, in order. */
const MINIMAX_H3_REFERENCE_AUDIO_NODE_IDS: readonly string[] = ['90', '91', '92'];

/**
 * Collect one reference kind for a ref2va job, compacted into submission order.
 *
 * Paths are de-duplicated defensively: presenting one downloaded object to the
 * model twice would both waste a slot and shift every later ordinal.
 *
 * Over-cap sets are NOT truncated here. sogni-socket rejects them before the job
 * is priced, so more distinct references than the node has slots means something
 * upstream is wrong, and injectMiniMaxH3References fails the job rather than
 * silently dropping a reference the artist paid for and wrote a prompt around.
 */
function collectMiniMaxH3References(assets: AssetMap, jobKeys: readonly string[]): string[] {
  const paths: string[] = [];
  for (const key of jobKeys) {
    const assetPath = assets[key]?.path;
    if (assetPath && !paths.includes(assetPath)) {
      paths.push(assetPath);
    }
  }
  return paths;
}

/**
 * One reference video slot: the file plus whether the worker PROVED it carries a
 * soundtrack.
 *
 * `hasAudio` is deliberately tri-state. Only `true` - meaning the worker probed
 * the file and found an audio stream - wires the paired
 * `ref_video_audios.ref_video_audio_N` key. See injectMiniMaxH3References for why.
 */
export interface MiniMaxH3ReferenceVideo {
  path: string;
  hasAudio?: boolean;
}

/**
 * Collect the reference videos, compacted into submission order and carrying the
 * probe result the reference-video normalisation pass recorded on the asset.
 */
function collectMiniMaxH3ReferenceVideos(assets: AssetMap): MiniMaxH3ReferenceVideo[] {
  const videos: MiniMaxH3ReferenceVideo[] = [];
  for (const key of MINIMAX_H3_REFERENCE_VIDEO_JOB_KEYS) {
    const asset = assets[key];
    if (asset?.path && !videos.some((video) => video.path === asset.path)) {
      videos.push({ path: asset.path, hasAudio: asset.hasAudio });
    }
  }
  return videos;
}

/**
 * Wire a ref2va job's reference set onto the MiniMaxH3ReferenceToVideo node.
 *
 * Every dotted Autogrow key the template ships with is dropped first and only the
 * filled slots are re-added, so no key can survive pointing at a loader node that
 * is no longer in the graph (ComfyUI would reject the prompt), and no orphan
 * loader is left behind to be executed for nothing.
 *
 * Reference videos are loaded with LoadVideo -> GetVideoComponents. The frames
 * output feeds `ref_videos.ref_video_N`; the SAME node's audio output feeds the
 * same-numbered `ref_video_audios.ref_video_audio_N`, which is exactly what that
 * input means ("Soundtrack of the same-numbered reference video").
 *
 * The soundtrack key is wired ONLY when the worker has proved the file carries an
 * audio stream (`hasAudio === true`, set by the reference-video normalisation
 * pass in jobRunner, which ffprobes every reference video). For a silent clip
 * GetVideoComponents returns None on its audio output, and while
 * MiniMaxH3ReferenceToVideo does guard the value (`if soundtrack is not None`)
 * and ComfyUI's dynamic-input assembly does carry a None through
 * (comfy_api/latest/_io.py build_nested_inputs), that path has never been
 * executed on a GPU here - so the key is omitted entirely rather than staked on a
 * runtime null. An unprobed reference video is treated the same way.
 *
 * NOTE the ordinal consequence: a reference video WITH sound emits its own
 * <Audio j> label before its <Video k> (comfy_extras/nodes_minimax_h3.py), so
 * standalone reference audios are numbered after it.
 *
 * @returns the number of slots wired per reference kind, plus how many of the
 *          videos contributed a paired soundtrack
 */
export function injectMiniMaxH3References(
  graph: Record<string, unknown>,
  references: { images: string[]; videos: MiniMaxH3ReferenceVideo[]; audios: string[] },
): { images: number; videos: number; audios: number; videoAudios: number } {
  const { images: imagePaths, videos, audios: audioPaths } = references;
  if (imagePaths.length === 0 && videos.length === 0) {
    throw new Error(
      audioPaths.length > 0
        ? 'MiniMax H3 ref2va audio references require at least one reference image or video'
        : 'MiniMax H3 ref2va requires at least one reference image or video',
    );
  }
  const overCap: [string, number, number][] = [
    ['reference images', imagePaths.length, MINIMAX_H3_MAX_REFERENCE_IMAGES],
    ['reference videos', videos.length, MINIMAX_H3_MAX_REFERENCE_VIDEOS],
    ['reference audios', audioPaths.length, MINIMAX_H3_MAX_REFERENCE_AUDIOS],
  ];
  for (const [label, got, max] of overCap) {
    if (got > max) {
      throw new Error(`MiniMax H3 ref2va accepts at most ${max} ${label}, got ${got}`);
    }
  }
  const totalReferences = imagePaths.length + videos.length + audioPaths.length;
  if (totalReferences > MINIMAX_H3_MAX_REFERENCE_FILES) {
    throw new Error(
      `MiniMax H3 ref2va accepts at most ${MINIMAX_H3_MAX_REFERENCE_FILES} total reference files, ` +
        `got ${totalReferences} (${imagePaths.length} image, ${videos.length} video, ${audioPaths.length} audio)`,
    );
  }

  const referenceEntry = Object.entries(graph).find(
    ([, node]) => (node as Record<string, unknown>).class_type === 'MiniMaxH3ReferenceToVideo',
  );
  if (!referenceEntry) {
    throw new Error('MiniMax H3 ref2va template has no MiniMaxH3ReferenceToVideo node');
  }
  const inputs = (referenceEntry[1] as Record<string, unknown>).inputs as
    | Record<string, unknown>
    | undefined;
  if (!inputs) {
    throw new Error('MiniMax H3 ref2va MiniMaxH3ReferenceToVideo node has no inputs');
  }

  for (const key of Object.keys(inputs)) {
    if (
      key.startsWith('ref_images.ref_image_') ||
      key.startsWith('ref_videos.ref_video_') ||
      key.startsWith('ref_video_audios.ref_video_audio_') ||
      key.startsWith('ref_audios.ref_audio_')
    ) {
      delete inputs[key];
    }
  }

  const putNode = (nodeId: string, classType: string, title: string, nodeInputs: Record<string, unknown>) => {
    const existing = graph[nodeId] as Record<string, unknown> | undefined;
    if (existing && existing.class_type !== classType) {
      throw new Error(
        `MiniMax H3 ref2va would overwrite node ${nodeId} (${String(existing.class_type)}) with a ${classType}`,
      );
    }
    graph[nodeId] = { _meta: { title }, class_type: classType, inputs: nodeInputs };
  };

  imagePaths.forEach((imagePath, index) => {
    const nodeId = MINIMAX_H3_REFERENCE_LOADER_NODE_IDS[index];
    putNode(nodeId, 'LoadImage', `Reference Image ${index + 1}`, { image: imagePath });
    inputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
  });

  let videoAudios = 0;
  videos.forEach((video, index) => {
    const { load, components } = MINIMAX_H3_REFERENCE_VIDEO_NODE_IDS[index];
    putNode(load, 'LoadVideo', `Reference Video ${index + 1}`, { file: video.path });
    putNode(components, 'GetVideoComponents', `Reference Video ${index + 1} Components`, { video: [load, 0] });
    inputs[`ref_videos.ref_video_${index}`] = [components, 0];
    if (video.hasAudio === true) {
      inputs[`ref_video_audios.ref_video_audio_${index}`] = [components, 1];
      videoAudios += 1;
    }
  });

  audioPaths.forEach((audioPath, index) => {
    const nodeId = MINIMAX_H3_REFERENCE_AUDIO_NODE_IDS[index];
    putNode(nodeId, 'LoadAudio', `Reference Audio ${index + 1}`, { audio: audioPath });
    inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
  });

  const unusedNodeIds = [
    ...MINIMAX_H3_REFERENCE_LOADER_NODE_IDS.slice(imagePaths.length),
    ...MINIMAX_H3_REFERENCE_VIDEO_NODE_IDS.slice(videos.length).flatMap(({ load, components }) => [components, load]),
    ...MINIMAX_H3_REFERENCE_AUDIO_NODE_IDS.slice(audioPaths.length),
  ];
  for (const nodeId of unusedNodeIds) {
    if (graph[nodeId]) {
      removeNodeAndReferences(graph, nodeId);
    }
  }

  return {
    images: imagePaths.length,
    videos: videos.length,
    audios: audioPaths.length,
    videoAudios,
  };
}

function alignMiniMaxH3Frames(value: number, bounds?: { min?: number; max?: number }): number {
  const min = bounds?.min ?? 124;
  const max = bounds?.max ?? 362;
  let aligned = Math.max(min, Math.ceil(value));
  aligned += (5 - (aligned % 17) + 17) % 17;
  if (aligned > max) {
    aligned = max - ((max - 5) % 17 + 17) % 17;
  }
  return aligned;
}

/**
 * Check if a workflow is an LTX-2 audio-input workflow (ia2v or a2v).
 * These workflows accept audio file input and generate video synchronized to the audio.
 */
function isLtx2AudioWorkflow(workflowId: string): boolean {
  return workflowId.includes('_ia2v') || workflowId.includes('_a2v');
}

/**
 * Smallest user-facing output grid for LTX-2.
 *
 * LTX-2 renders in two stages: stage 1 runs at half the requested output size and
 * stage 2 upscales it 2x, so the worker converts user-facing OUTPUT dimensions
 * into stage-1 INPUT dimensions by halving them.
 *
 * Stage-1 pixels must be a multiple of 32 because the LTX-2 VAE is 32x spatial:
 * EmptyLTXVLatentVideo allocates `[.., height // 32, width // 32]` and the decode
 * multiplies back by 32. Halving therefore makes 64 the natural user-facing grid,
 * which is exactly what every template's `limits.*.step` already advertises.
 */
const LTX2_MIN_OUTPUT_GRID = 64;

/**
 * Output grid for one axis of an LTX-2 template, taken from the template's own
 * `limits.<axis>.step` so the advertised constraint and the enforced one cannot
 * drift apart.
 *
 * Most templates want the 64 default. Templates that attach a `ref0.5` IC-LoRA —
 * the union-control LoRA behind v2v canny/depth/pose/detailer — declare 128,
 * because that LoRA's safetensors metadata carries `reference_downscale_factor=2`
 * and LTXAddVideoICLoRAGuide raises "Latent spatial size WxH must be divisible by
 * latent_downscale_factor" unless the stage-1 latent dims are even, i.e. unless
 * stage-1 pixels are a multiple of 64.
 *
 * A declared step that is not a positive multiple of 64 cannot describe a
 * reachable LTX-2 output size, so it is ignored in favour of the default.
 */
function ltx2OutputGrid(bounds?: { step?: number }): number {
  const step = bounds?.step;
  if (
    typeof step === 'number' &&
    Number.isFinite(step) &&
    step >= LTX2_MIN_OUTPUT_GRID &&
    step % LTX2_MIN_OUTPUT_GRID === 0
  ) {
    return step;
  }
  return LTX2_MIN_OUTPUT_GRID;
}

/**
 * Snap an output dimension UP to the grid so a request is never silently
 * under-served, staying inside the template's own max (and never below one grid
 * cell). Anything the caller asked for above the grid is trimmed back off with a
 * center crop after decode, so the delivered size still matches the request.
 */
function alignOutputToGrid(value: number, grid: number, bounds?: { max?: number }): number {
  let aligned = Math.ceil(value / grid) * grid;
  const max = bounds?.max;
  if (typeof max === 'number' && aligned > max) {
    aligned = Math.floor(max / grid) * grid;
  }
  return Math.max(grid, aligned);
}

/**
 * LoRA specification for injection.
 */
export interface LoraSpec {
  /** LoRA filename (must be in models/loras/) */
  name: string;
  /** LoRA strength (workflow-specific range, default 1.0) */
  strength: number;
}

const KREA2_LORA_WORKFLOW_IDS = new Set([
  'krea2_turbo_fp8_scaled',
  'krea2_identity_edit_v1_2',
  'krea2_identity_edit_sogni_v0_3_alpha',
  'dark_beast_krea2_fp8',
  'dark_beast_krea2_identity_edit_v1_2',
]);
/**
 * Hard strength bounds for Krea 2 LoRAs, matching LoraLoaderModelOnly's own
 * strength_model range in nodes.py. The Krea 2 slider LoRAs are bipolar: a
 * negative strength applies the inverse effect (less detail, cooler light,
 * younger) rather than meaning "off", so the sign must survive to the graph.
 * Per-LoRA ranges are enforced upstream from the API LoRA catalog; this is only
 * the backstop that keeps the node from rejecting the prompt.
 */
const KREA2_LORA_MAX_STRENGTH = 100;
const KREA2_LORA_MIN_STRENGTH = -100;

function isKrea2LoraWorkflow(workflowId: string): boolean {
  return KREA2_LORA_WORKFLOW_IDS.has(workflowId);
}

/** Clamp to the node's accepted range while preserving negative (inverse) strengths. */
export function clampKrea2LoraStrength(strength: number): number {
  if (!Number.isFinite(strength)) {
    return 1.0;
  }
  return Math.max(KREA2_LORA_MIN_STRENGTH, Math.min(KREA2_LORA_MAX_STRENGTH, strength));
}

/**
 * Validate that LoRA injection is supported for the given workflow.
 * LoRA availability is validated via the config API during download in main/index.ts,
 * so this function only checks workflow compatibility.
 *
 * @param loras - Array of LoRA filenames (already resolved from LoRA IDs)
 * @param workflowId - The workflow ID to validate against
 * @throws Error if LoRA injection is not supported for the workflow
 */
export function validateLoras(loras: string[], workflowId: string): void {
  const supportsLoraInjection =
    workflowId.startsWith('qwen_image_edit_') ||
    workflowId.startsWith('ltx23-') ||
    isKrea2LoraWorkflow(workflowId);
  if (!supportsLoraInjection) {
    if (loras.length > 0) {
      throw new Error(`LoRA injection is not supported for workflow '${workflowId}'`);
    }
    return;
  }

  // LoRA files are validated via config API during download (main/index.ts)
  // No hardcoded validation needed - allows dynamic LoRA additions via API
  console.log(`[LoRA] Validated ${loras.length} LoRA(s) for workflow ${workflowId}`);
}

export function buildWorkflowPrompt(
  job: SogniJobPayload,
  template: WorkflowTemplateInstance,
  assets: AssetMap,
  options: BuildOptions = {},
): BuildResult {
  const graph = clone(template.graph);
  const defaults = (template.descriptor.metadata?.defaults as Record<string, unknown>) || {};
  const limits = options.skipLimits ? {} : (template.descriptor.limits || {});

  const rawWidth = job.clientParams.width ?? numberDefault(defaults.width) ?? 640;
  const rawHeight = job.clientParams.height ?? numberDefault(defaults.height) ?? 640;

  // The size the caller asked for, once it is inside the template's range. For
  // LTX-2 this stays the size we are contracted to deliver; `width`/`height`
  // below become the stage-1 input size the graph is actually configured with.
  const requestedWidth = clamp(rawWidth, limits.width);
  const requestedHeight = clamp(rawHeight, limits.height);

  let width = requestedWidth;
  let height = requestedHeight;
  let outputWidth = requestedWidth;
  let outputHeight = requestedHeight;
  const hasConfiguredDimensions = Boolean(
    template.descriptor.parameters?.width && template.descriptor.parameters?.height,
  );

  if (isMiniMaxH3Workflow(job.workflowId)) {
    const maxPixels = Number(template.descriptor.metadata?.maxPixels);
    if (!Number.isFinite(maxPixels) || maxPixels <= 0) {
      throw new Error(`MiniMax H3 workflow '${job.workflowId}' is missing a valid metadata.maxPixels limit`);
    }
    if (requestedWidth * requestedHeight > maxPixels) {
      throw new Error(
        `MiniMax H3 resolution ${requestedWidth}x${requestedHeight} exceeds the ${maxPixels}-pixel workflow limit`,
      );
    }
  }

  // LTX-2 2-stage pipeline: the caller specifies OUTPUT dimensions, the graph needs
  // stage-1 INPUT dimensions (half), which stage 2 upscales 2x.
  // e.g. 1536x1024 requested → stage 1 runs 768x512 → upscaled back to 1536x1024.
  //
  // Snap the output up to the template's grid (see ltx2OutputGrid) and halve that.
  // Flooring to a hardcoded 64 *after* halving is what previously turned the
  // advertised 64 grid into a real 128 one, silently generating 1088x1920 as
  // 1024x1920.
  if (isLtx2Workflow(job.workflowId) && hasConfiguredDimensions) {
    outputWidth = alignOutputToGrid(requestedWidth, ltx2OutputGrid(limits.width), limits.width);
    outputHeight = alignOutputToGrid(requestedHeight, ltx2OutputGrid(limits.height), limits.height);
    width = outputWidth / 2;
    height = outputHeight / 2;
    console.log(
      `[BUILDER] LTX-2 size: requested ${requestedWidth}x${requestedHeight} → stage-1 ${width}x${height} → output ${outputWidth}x${outputHeight}`,
    );
  }

  let frames = clamp(
    job.clientParams.frames ?? numberDefault(defaults.frames) ?? 81,
    limits.frames,
  );
  if (isMiniMaxH3Workflow(job.workflowId)) {
    frames = alignMiniMaxH3Frames(frames, limits.frames);
  }
  const shift = pickNumber(job, ['shift', 'samplingShift']) ?? numberDefault(defaults.shift) ?? 8;

  // Get model-specific native fps (WAN=16fps, LTX-2=24fps)
  const nativeFps = getNativeFps(job.workflowId);
  let requestedFps = pickNumber(job, ['fps', 'frameRate']) ?? numberDefault(defaults.fps) ?? nativeFps;
  if (isMiniMaxH3Workflow(job.workflowId)) {
    // MiniMax H3 muxes its 24fps video with jointly generated REAL-TIME 32kHz stereo
    // audio, and the H3 branch below never interpolates, so any other container fps
    // plays the picture fast or slow against its own soundtrack. sogni-socket is the
    // primary enforcer (it coerces fps to 24 before dispatch); this pin only keeps a
    // non-socket caller from producing A/V-desynced output. Force rather than throw
    // so socket-coerced jobs keep working unchanged.
    if (requestedFps !== MINIMAX_H3_NATIVE_FPS) {
      console.warn(`[BUILDER] MiniMax H3 renders at ${MINIMAX_H3_NATIVE_FPS}fps only; overriding requested fps=${requestedFps}`);
    }
    requestedFps = MINIMAX_H3_NATIVE_FPS;
  }

  // Handle seed: -1 means "generate random seed" (matching automatic-query behavior)
  const rawSeed = pickNumber(job, ['seed']);
  let seed = rawSeed;
  if (seed === undefined || seed === null || seed === -1) {
    seed = getRandomSeed();
  }
  console.log(`[BUILDER] Seed: clientParams.seed=${rawSeed}, resolved=${seed} (${rawSeed === seed ? 'user-provided' : 'randomized'}) for ${job.workflowId}`);

  // Determine interpolation method:
  // 1. LTX-2 workflows NEVER use interpolation (fps is passed directly)
  // 2. Explicit interpolation parameter takes precedence for other workflows
  // 3. Auto-enable FILM when requested fps > native fps for WAN workflows
  //    This maintains video duration: 81 frames @ 16fps = 5s, doubled to ~161 frames @ 32fps = 5s
  // 4. 'none' explicitly disables interpolation even if fps > native
  const explicitInterpolation = job.clientParams.interpolation as InterpolationMethod | undefined;
  let interpolationMethod: InterpolationMethod;
  let shouldInterpolate: boolean;

  // LTX-2 and MiniMax H3 pass their native fps directly - never interpolate
  const isLtx2 = isLtx2Workflow(job.workflowId);
  const isMiniMaxH3 = isMiniMaxH3Workflow(job.workflowId);

  if (isLtx2 || isMiniMaxH3) {
    interpolationMethod = 'none';
    shouldInterpolate = false;
  } else if (explicitInterpolation === 'none') {
    // Explicit 'none' - no interpolation, use requested fps directly (may shorten video)
    interpolationMethod = 'none';
    shouldInterpolate = false;
  } else if (explicitInterpolation === 'film' || explicitInterpolation === 'rife') {
    // Explicit interpolation method requested
    interpolationMethod = explicitInterpolation;
    shouldInterpolate = true;
  } else if (requestedFps > nativeFps) {
    // Auto-enable FILM when fps > native (e.g., 32fps requested for WAN which is native 16fps)
    // This is industry standard: interpolate frames to increase fps while maintaining duration
    interpolationMethod = 'film';
    shouldInterpolate = true;
  } else {
    // No interpolation needed
    interpolationMethod = 'none';
    shouldInterpolate = false;
  }

  // Calculate generation fps and output fps:
  // - Generation always happens at native fps (model's native rate) when interpolating
  // - Output fps is always the requested fps (achieved via interpolation if > native)
  const generationFps = shouldInterpolate ? nativeFps : requestedFps;
  const outputFps = requestedFps;

  setParam(graph, template.descriptor, 'positivePrompt', pickPrompt(job));
  setParam(graph, template.descriptor, 'negativePrompt', pickNegative(job, defaults));
  // Most two-stage LTX graphs expose their Stage 1 latent dimensions and need
  // the requested output halved here. The official in/outpaint graphs are the
  // inverse: their public width/height widgets size the Stage 2 reference
  // canvas, and the graph itself derives Stage 1 with a 0.5x resize. Feeding
  // those graphs `width`/`height` would halve them twice and make the final
  // preservation blend output Stage 1 resolution.
  const dimensionParametersUseOutputSize =
    template.descriptor.metadata?.dimensionParametersUseOutputSize === true;
  setParam(graph, template.descriptor, 'width', dimensionParametersUseOutputSize ? outputWidth : width);
  setParam(graph, template.descriptor, 'height', dimensionParametersUseOutputSize ? outputHeight : height);
  setParam(graph, template.descriptor, 'frames', frames);
  setParam(graph, template.descriptor, 'seed', seed);
  setParam(graph, template.descriptor, 'shift', shift);
  // Set fps to generation fps (native rate) - CreateVideo fps updated after interpolation injection
  setParam(graph, template.descriptor, 'fps', generationFps);

  // Handle strength for img2img workflows
  const strength = job.clientParams.strength;

  if (strength !== undefined) {
    setParam(graph, template.descriptor, 'strength', strength);
  }

  // Handle first/last frame strengths for keyframe workflows (LTX-2 i2v-keyframes)
  const firstFrameStrength = job.clientParams.firstFrameStrength;
  const lastFrameStrength = job.clientParams.lastFrameStrength;

  if (firstFrameStrength !== undefined) {
    setParam(graph, template.descriptor, 'firstFrameStrength', firstFrameStrength);
  }
  if (lastFrameStrength !== undefined) {
    setParam(graph, template.descriptor, 'lastFrameStrength', lastFrameStrength);
  }

  // Handle steps parameter with special logic for 2-pass workflows (i2v and t2v)
  // For 2-pass workflows, we need to:
  // 1. Set steps on both samplers
  // 2. Calculate start_at_step and end_at_step: first pass uses 0 to steps/2, second pass uses steps/2 to steps
  //
  // Default steps based on workflow type:
  // - lightx2v workflows (speed lora): 4 steps
  // - HQ workflows (non-lightx2v): 25 steps
  // - Image workflows may have their own defaults in manifest
  const isLightx2vWorkflow = job.workflowId.includes('_lightx2v') || job.workflowId.includes('_lightning');
  const isVideoWorkflow = job.workflowId.startsWith('wan_');
  const defaultSteps = isVideoWorkflow
    ? (isLightx2vWorkflow ? 4 : 25)
    : undefined; // Image workflows use manifest defaults

  // Get steps from job, manifest defaults, or computed defaults
  let steps = pickNumber(job, ['steps']) ?? numberDefault(defaults.steps) ?? defaultSteps;

  // Apply min/max validation with workflow-appropriate limits
  if (steps !== undefined) {
    const stepsLimit = limits.steps || {
      min: isVideoWorkflow ? (isLightx2vWorkflow ? 4 : 20) : 2,
      max: isVideoWorkflow ? (isLightx2vWorkflow ? 8 : 40) : 60,
    };
    steps = clamp(steps, stepsLimit);

    const stepsRef = template.descriptor.parameters?.steps;
    if (stepsRef) {
      // Check if this is a 2-pass workflow (i2v or t2v)
      const isTwoPass = job.workflowId.includes('_i2v') || job.workflowId.includes('_t2v');

      if (isTwoPass && Array.isArray(stepsRef)) {
        // 2-pass workflow: set steps on both samplers and calculate step ranges
        const stepsPerPass = Math.floor(steps / 2);
        const firstPassEnd = stepsPerPass;
        const secondPassStart = stepsPerPass;

        // First pass (high noise): steps 0 to steps/2
        if (stepsRef[0]) {
          setNodeValue(graph, stepsRef[0], steps);
          const firstNode = graph[stepsRef[0].node] as Record<string, unknown> | undefined;
          if (firstNode && typeof firstNode === 'object' && 'inputs' in firstNode) {
            const inputs = firstNode.inputs as Record<string, unknown>;
            inputs.start_at_step = 0;
            inputs.end_at_step = firstPassEnd;
          }
        }

        // Second pass (low noise): steps steps/2 to steps
        if (stepsRef[1]) {
          setNodeValue(graph, stepsRef[1], steps);
          const secondNode = graph[stepsRef[1].node] as Record<string, unknown> | undefined;
          if (secondNode && typeof secondNode === 'object' && 'inputs' in secondNode) {
            const inputs = secondNode.inputs as Record<string, unknown>;
            inputs.start_at_step = secondPassStart;
            inputs.end_at_step = steps;
          }
        }
      } else {
        // Single-pass workflow or single sampler: just set steps
        setParam(graph, template.descriptor, 'steps', steps);
      }
    }
  }

  // Handle teacacheThreshold for Wan22 t2v and i2v workflows (full versions only)
  // TeaCache is dynamically injected ONLY when threshold > 0
  // This ensures workflows work even without TeaCache custom node installed
  //
  // Note: Lightning/LightX2V workflows use LoRA distillation and have a different
  // node structure (UNETLoader → LoRA → ModelSampling). TeaCache injection is
  // only supported for full workflows (UNETLoader → ModelSampling).
  const isT2V = job.workflowId.includes('_t2v');
  const isI2V = job.workflowId.includes('_i2v');
  const isLightning = job.workflowId.includes('_lightx2v') || job.workflowId.includes('_lightning');

  if ((isT2V || isI2V) && !isLightning) {
    // Determine threshold: clientParams takes precedence, then job.teaCache boolean
    let teacacheThreshold: number | undefined;
    if (job.clientParams.teacacheThreshold !== undefined) {
      teacacheThreshold = job.clientParams.teacacheThreshold as number;
    } else if (job.teaCache !== undefined) {
      teacacheThreshold = job.teaCache
        ? (isT2V ? 0.15 : 0.2)
        : 0.0;
    }

    // Only inject TeaCache nodes if threshold > 0
    if (teacacheThreshold !== undefined && teacacheThreshold > 0) {
      const modelType = isT2V ? 'wan2.1_t2v_14B_ret_mode' : 'wan2.1_i2v_720p_14B_ret_mode';
      const injectedCount = injectTeaCacheNodes(graph, teacacheThreshold, modelType);
      if (injectedCount === 0) {
        console.warn(`TeaCache injection requested (threshold=${teacacheThreshold}) but no eligible nodes found in workflow ${job.workflowId}`);
      }
    }
  }

  // Handle animate workflows - video trimming and audio duration
  // IMPORTANT: Always use 16fps (BASE_FPS) for the driving video offset calculation,
  // NOT the output fps. The driving video is resampled to 16fps in the workflow,
  // and the output fps (e.g., 32fps) is only for post-generation frame interpolation.
  const isAnimateWorkflow = job.workflowId.includes('_animate');
  if (isAnimateWorkflow) {
    const BASE_VIDEO_FPS = 16; // Driving video is always resampled to 16fps in animate workflows
    const ANIMATE_SKIPPED_FRAMES = 1; // ImageFromBatch batch_index=1 skips 1 frame

    // Handle videoStart if provided - converts seconds to frame offset
    if (job.clientParams.videoStart !== undefined) {
      const videoStartSeconds = job.clientParams.videoStart as number;
      const videoFrameOffset = Math.round(videoStartSeconds * BASE_VIDEO_FPS);
      setParam(graph, template.descriptor, 'videoFrameOffset', videoFrameOffset);

      // Set audio start to match video offset
      // Must offset by skipped frames to keep audio in sync with video
      const audioStartOffset = ANIMATE_SKIPPED_FRAMES / BASE_VIDEO_FPS; // 1/16 = 0.0625 seconds
      const audioStart = videoStartSeconds + audioStartOffset;
      setParam(graph, template.descriptor, 'audioStart', audioStart);

      console.log(`Animate workflow: videoStart=${videoStartSeconds}s → videoFrameOffset=${videoFrameOffset} frames (at ${BASE_VIDEO_FPS}fps base), audioStart=${audioStart.toFixed(4)}s (offset by ${audioStartOffset}s for ${ANIMATE_SKIPPED_FRAMES} skipped frame)`);
    }

    // CRITICAL FIX: Always compute audioDuration from frames
    // The animate workflow skips 1 frame (batch_index=1), so actual output = frames - 1
    // If client provides explicit videoDuration, use that; otherwise compute from frames
    const outputFrames = frames - ANIMATE_SKIPPED_FRAMES;
    const computedDurationSeconds = outputFrames / BASE_VIDEO_FPS;
    const audioDuration = (job.clientParams.videoDuration as number) ?? computedDurationSeconds;
    setParam(graph, template.descriptor, 'audioDuration', audioDuration);

    console.log(`Animate workflow: audioDuration=${audioDuration}s (computed from ${outputFrames} output frames at ${BASE_VIDEO_FPS}fps = ${computedDurationSeconds.toFixed(2)}s)`);
  }

  // Handle S2V workflows - audio trimming and dynamic batching
  const isS2V = isS2VWorkflowId(job.workflowId);
  if (isS2V) {
    // Auto-compute audioDuration based on video length (frames/fps) if not explicitly provided
    // S2V workflow skips first 3 frames (ImageFromBatch batch_index=3), so actual output = frames - 3
    const outputFrames = frames - 3;
    const videoFps = (job.clientParams.fps as number) ?? numberDefault(defaults.fps) ?? 16;
    const videoDurationSeconds = outputFrames / videoFps;

    // Use client-provided audioDuration if set, otherwise match video duration
    const audioDuration = (job.clientParams.audioDuration as number) ?? videoDurationSeconds;
    setParam(graph, template.descriptor, 'audioDuration', audioDuration);

    // Use client-provided audioStart if set, otherwise default to 0
    const audioStart = (job.clientParams.audioStart as number) ?? 0;
    setParam(graph, template.descriptor, 'audioStart', audioStart);

    console.log(`S2V workflow: audioDuration=${audioDuration}s (video: ${outputFrames} frames at ${videoFps}fps = ${videoDurationSeconds.toFixed(2)}s), audioStart=${audioStart}s`);
  }

  // Handle LTX-2 v2v workflows - compute audio trim duration and video start offset
  const isLtx2V2V = isLtx2 && job.workflowId.includes('_v2v');
  if (isLtx2V2V) {
    const audioDuration = frames / requestedFps;
    setParam(graph, template.descriptor, 'audioDuration', audioDuration);

    // Handle videoStart if provided - converts seconds to frame offset
    // Unlike animate workflows (which use hardcoded 16fps), V2V uses the actual requested fps
    // since LoadVideo extracts raw frames at the source video's native fps
    if (job.clientParams.videoStart !== undefined) {
      const videoStartSeconds = job.clientParams.videoStart as number;
      const videoFrameOffset = Math.round(videoStartSeconds * requestedFps);
      setParam(graph, template.descriptor, 'videoFrameOffset', videoFrameOffset);

      // Set audio start to match video offset (in seconds for Video Slice node)
      // No frame skip adjustment needed for V2V (batch_index defaults to 0, unlike animate which starts at 1)
      setParam(graph, template.descriptor, 'audioStart', videoStartSeconds);

      console.log(`LTX-2 v2v workflow: videoStart=${videoStartSeconds}s → videoFrameOffset=${videoFrameOffset} frames (at ${requestedFps}fps), audioStart=${videoStartSeconds}s`);
    }

    console.log(`LTX-2 v2v workflow: audioDuration=${audioDuration}s (${frames} frames at ${requestedFps}fps)`);
  }

  // Handle LTX-2 audio-input workflows (ia2v, a2v) - compute audio trim duration to match output video
  const isLtx2Audio = isLtx2 && isLtx2AudioWorkflow(job.workflowId);
  if (isLtx2Audio) {
    const audioDuration = frames / requestedFps;
    setParam(graph, template.descriptor, 'audioDuration', audioDuration);
    const audioStart = (job.clientParams.audioStart as number) ?? 0;
    setParam(graph, template.descriptor, 'audioStart', audioStart);
    console.log(`LTX-2 audio workflow: audioDuration=${audioDuration}s (${frames} frames at ${requestedFps}fps), audioStart=${audioStart}s`);
  }

  // Handle S2V workflows with dynamic batching
  // The S2V model is optimized for 77-frame batches. For longer videos, we inject
  // WanSoundImageToVideoExtend nodes dynamically to generate additional batches.
  if (isS2V && frames > S2V_BATCH_FRAMES) {
    // Get sampler config from job params or defaults
    const samplerConfig = {
      seed: seed,
      steps: steps ?? (isLightx2vWorkflow ? 4 : 20),
      cfg: (job.clientParams.cfg as number) ?? numberDefault(defaults.cfg) ?? (isLightx2vWorkflow ? 1.0 : 6.0),
      sampler_name: (job.clientParams.sampler as string) ?? stringDefault(defaults.sampler) ?? 'uni_pc',
      scheduler: (job.clientParams.scheduler as string) ?? stringDefault(defaults.scheduler) ?? 'simple',
    };

    const { batchCount, injected } = injectS2VExtendBatches(graph, frames, samplerConfig);
    if (injected) {
      console.log(`S2V workflow ${job.workflowId}: injected ${batchCount - 1} extend batches for ${frames} frames`);
    }
  }

  // Apply any additional parameters from manifest that are in clientParams
  // Note: lightning is handled at template selection time, not here
  const handledParams = new Set([
    'positivePrompt', 'negativePrompt', 'width', 'height', 'frames',
    'seed', 'shift', 'fps', 'filenamePrefix', 'prompt', 'text', 'lightning',
    'interpolation', // Handled separately
    'strength', // Handled above (img2img)
    'firstFrameStrength', // Handled above (keyframe workflows)
    'lastFrameStrength', // Handled above (keyframe workflows)
    'steps', // Handled above
    'hasStartingImage', // Asset metadata, not workflow params
    'teacacheThreshold', // Handled above (via clientParams or teaCache property)
    'generateAudio', // Output post-processing option handled in jobRunner
    'videoStart', // Handled above (converted to videoFrameOffset)
    'audioStart', // Handled above (S2V and LTX-2 audio workflows)
    'audioDuration', // Handled above (animate, S2V, LTX-2 v2v, and LTX-2 audio workflows)
    'identityGuidanceScale', // Handled by injectLTXVReferenceAudio (ID-LoRA)
  ]);

  if (isAudioWorkflowId(job.workflowId)) {
    const duration = resolveTemplateParamValue(
      job,
      template.descriptor,
      defaults,
      'duration',
    );
    const outputDuration = clampIfNumeric(duration, limits.duration);
    const durationRefs = template.descriptor.parameters?.duration;
    const composerMode = job.clientParams.composerMode
      ?? (typeof defaults.composerMode === 'boolean' ? defaults.composerMode : true);

    if (
      composerMode
      && typeof outputDuration === 'number'
      && Array.isArray(durationRefs)
      && durationRefs.length > 1
    ) {
      const plannerDuration = clampIfNumeric(
        Math.ceil(outputDuration * ACE_COMPOSER_HORIZON_MULTIPLIER),
        limits.duration,
      );
      const semanticTokenCount =
        Math.ceil(outputDuration) * ACE_SEMANTIC_CODES_PER_SECOND;

      setNodeValue(graph, durationRefs[0], plannerDuration);
      setNodeValue(graph, {
        node: durationRefs[0].node,
        path: 'inputs.min_tokens',
      }, semanticTokenCount);
      setNodeValue(graph, {
        node: durationRefs[0].node,
        path: 'inputs.max_tokens',
      }, semanticTokenCount);
      durationRefs.slice(1).forEach((ref) => {
        setNodeValue(graph, ref, outputDuration);
      });
      handledParams.add('duration');
    }
  }

  for (const [key, ref] of Object.entries(template.descriptor.parameters ?? {})) {
    if (handledParams.has(key)) continue;
    const value = resolveTemplateParamValue(job, template.descriptor, defaults, key);
    if (value !== undefined) {
      validateAllowedValue(template.descriptor, key, value);
      setParam(graph, template.descriptor, key, clampIfNumeric(value, limits[key]));
    }
  }

  applyBetaSamplingSchedulerOverride(graph, template.descriptor, job, defaults);

  // Process assets and track which job keys are present
  const providedAssetKeys = new Set<string>();
  const defaultAssets = template.defaultAssets ?? {};

  // Check if this is a real job (not a test job) by seeing if any requireAtLeastOneOf assets are provided
  // If any asset from that constraint group is present, we know it's a real job and should NOT use
  // defaultAsset fallbacks for the other assets in that group
  const validation = template.descriptor.validation;
  const requireAtLeastOneOfKeys = validation?.requireAtLeastOneOf ?? [];
  const hasAnyRequiredAsset = requireAtLeastOneOfKeys.length > 0 &&
    requireAtLeastOneOfKeys.some((key) => assets[key]);

  Object.entries(template.descriptor.assets ?? {}).forEach(([assetKey, ref]) => {
    // Skip assets marked for dynamic injection - they'll be handled by injection code
    // This is used for Qwen multi-ref images where nodes are created at runtime
    if ((ref as unknown as Record<string, unknown>).dynamicInjection) {
      const lookupKeys = Array.isArray(ref.jobKey)
        ? ref.jobKey
        : ref.jobKey
          ? [ref.jobKey]
          : [assetKey];
      // Still track as provided for validation purposes
      lookupKeys.forEach((key) => {
        if (assets[key]) {
          providedAssetKeys.add(key);
        }
      });
      return; // Skip node value setting - injection code will handle it
    }

    const lookupKeys = Array.isArray(ref.jobKey)
      ? ref.jobKey
      : ref.jobKey
        ? [ref.jobKey]
        : [assetKey];

    const asset = lookupKeys
      .map((key) => assets[key])
      .find((entry) => Boolean(entry));

    // Check if this asset is part of a requireAtLeastOneOf constraint group
    const isPartOfRequireAtLeastOneOf = lookupKeys.some((key) =>
      requireAtLeastOneOfKeys.includes(key)
    );

    if (asset) {
      // Track which job keys were provided
      lookupKeys.forEach((key) => {
        if (assets[key]) {
          providedAssetKeys.add(key);
        }
      });
      setNodeValue(graph, ref, asset.path);
    } else if (ref.defaultAsset && defaultAssets[ref.defaultAsset]) {
      // Only use defaultAsset fallback if:
      // - This asset is NOT part of a requireAtLeastOneOf group, OR
      // - This is an explicit socket test job with none of those assets provided.
      // Real jobs must not silently render against placeholder context images.
      const shouldUseDefault = !isPartOfRequireAtLeastOneOf ||
        (!hasAnyRequiredAsset && job.isTest === true);

      if (shouldUseDefault) {
        // Use default asset from manifest (for test jobs only)
        const defaultPath = defaultAssets[ref.defaultAsset];
        setNodeValue(graph, ref, defaultPath);
        // Track as provided so validation passes
        lookupKeys.forEach((key) => providedAssetKeys.add(key));

        // Apply any default overrides (e.g., set bypass=true when using placeholder)
        const defaultOverrides = (ref as unknown as Record<string, unknown>).defaultOverrides as
          Array<{ node: string; path: string; value: unknown }> | undefined;
        if (defaultOverrides) {
          for (const override of defaultOverrides) {
            if (graph[override.node]) {
              setNodeValue(graph, { node: override.node, path: override.path }, override.value);
            }
          }
        }
      } else {
        // Real job with some assets provided - treat missing asset as truly optional
        if (ref.optional) {
          // Check if we should bypass a node instead of just removing the asset node
          const bypassNode = (ref as unknown as Record<string, unknown>).bypassNode as string | undefined;
          const bypassPassthrough = (ref as unknown as Record<string, unknown>).bypassPassthrough as string | undefined;
          if (bypassNode && graph[bypassNode]) {
            // Remove the asset's loader node since it would fail validation
            removeNodeAndReferences(graph, ref.node);
            // Remove the bypass node and rewire its outputs to its input source
            if (bypassPassthrough) {
              removeNodeAndRewire(graph, bypassNode, bypassPassthrough);
            } else {
              // Fallback: just remove the bypass node and references if no passthrough specified
              removeNodeAndReferences(graph, bypassNode);
            }
          } else {
            removeNodeAndReferences(graph, ref.node);
          }
        } else {
          throw new Error(`Missing required asset '${assetKey}' for workflow ${template.descriptor.id}`);
        }
      }
    } else if (ref.optional) {
      // Check if we should bypass a node instead of just removing the asset node
      const bypassNode = (ref as unknown as Record<string, unknown>).bypassNode as string | undefined;
      const bypassPassthrough = (ref as unknown as Record<string, unknown>).bypassPassthrough as string | undefined;
      if (bypassNode && graph[bypassNode]) {
        // Remove the asset's loader node since it would fail validation
        removeNodeAndReferences(graph, ref.node);
        // Remove the bypass node and rewire its outputs to its input source
        if (bypassPassthrough) {
          removeNodeAndRewire(graph, bypassNode, bypassPassthrough);
        } else {
          // Fallback: just remove the bypass node and references if no passthrough specified
          removeNodeAndReferences(graph, bypassNode);
        }
      } else {
        // Remove optional asset node and any references to it
        removeNodeAndReferences(graph, ref.node);
      }
    } else {
      throw new Error(`Missing required asset '${assetKey}' for workflow ${template.descriptor.id}`);
    }
  });

  // Validate requireAtLeastOneOf constraint
  if (requireAtLeastOneOfKeys.length > 0) {
    const hasAtLeastOne = requireAtLeastOneOfKeys.some(
      (key) => providedAssetKeys.has(key)
    );
    if (!hasAtLeastOne) {
      throw new Error(
        `Workflow ${template.descriptor.id} requires at least one of: ${requireAtLeastOneOfKeys.join(', ')}`
      );
    }
  }

  // Wire the reference set for MiniMax H3 ref2va. Every reference slot is
  // dynamicInjection in the manifest, so this is the only code that touches the
  // node's ref_images.* / ref_videos.* / ref_video_audios.* / ref_audios.* keys
  // and their loader nodes.
  if (isMiniMaxH3ReferenceWorkflow(job.workflowId)) {
    const wired = injectMiniMaxH3References(graph, {
      images: collectMiniMaxH3References(assets, MINIMAX_H3_REFERENCE_IMAGE_JOB_KEYS),
      videos: collectMiniMaxH3ReferenceVideos(assets),
      audios: collectMiniMaxH3References(assets, MINIMAX_H3_REFERENCE_AUDIO_JOB_KEYS),
    });
    console.log(
      `[BUILDER] MiniMax H3 ref2va: wired ${wired.images} reference image(s), ` +
        `${wired.videos} video(s) (${wired.videoAudios} with a paired soundtrack), ` +
        `${wired.audios} standalone audio(s)`,
    );
  }

  // Inject additional context images for Qwen Image Edit workflows
  // This allows using a single base template instead of separate 1ref/2ref/3ref files
  // Note: Qwen Image Edit only supports up to 3 context images (1 base + 2 injected)
  console.log(`[LoRA] Checking workflow for LoRA injection: ${job.workflowId}, isQwenImageEdit=${isQwenImageEditWorkflowId(job.workflowId)}`);
  if (isQwenImageEditWorkflowId(job.workflowId)) {
    // Check for context images 2-3 (either via flag or direct asset)
    for (let i = 2; i <= 3; i++) {
      const assetKey = `contextImage${i}` as keyof typeof assets;
      if (assets[assetKey]) {
        const injected = injectQwenContextImage(graph, i as 2 | 3, assets[assetKey].path);
        if (injected) {
          console.log(`Injected context image ${i} for Qwen workflow ${job.workflowId}`);
        }
      }
    }

    // Inject LoRAs from clientParams arrays
    // Example: loras: ['multiple-angles-lora.safetensors'], loraStrengths: [0.9]
    const loraNames = job.clientParams.loras as string[] | undefined;
    const loraStrengths = job.clientParams.loraStrengths as number[] | undefined;

    // Debug logging for LoRA injection
    console.log(`[LoRA] clientParams.loras=${JSON.stringify(loraNames)}, clientParams.loraStrengths=${JSON.stringify(loraStrengths)}`);

    if (loraNames && loraNames.length > 0) {
      // Validate all LoRAs are supported (throws if not)
      validateLoras(loraNames, job.workflowId);

      // Build LoRA specs from arrays
      const loras: LoraSpec[] = loraNames.map((name, i) => {
        // Normalize filename
        const filename = name.endsWith('.safetensors') ? name : `${name}.safetensors`;
        // Get strength from array or default to 1.0
        const strength = loraStrengths?.[i] ?? 1.0;
        // Clamp strength to valid range
        const clampedStrength = Math.max(0, Math.min(2, strength));
        return { name: filename, strength: clampedStrength };
      });

      console.log(`Injecting ${loras.length} LoRA(s) for Qwen workflow`);
      const injected = injectQwenLoras(graph, loras);
      if (injected) {
        console.log(`Injected LoRAs: ${loras.map(l => `${l.name}@${l.strength}`).join(', ')}`);
      } else {
        throw new Error('Failed to inject LoRAs into Qwen workflow graph');
      }
    }
  }

  // Inject LoRAs from clientParams arrays for LTX-2.3 workflows.
  // Example: loras: ['transition'], loraStrengths: [1.0] activates the ValiantCat
  // transition LoRA. LoRA IDs are resolved to filenames before reaching the worker;
  // injectLtxLoras chains LoraLoaderModelOnly nodes off the UNETLoader and rewires
  // the model consumers (CFGGuider, etc.).
  if (job.workflowId.startsWith('ltx23-')) {
    const loraNames = job.clientParams.loras as string[] | undefined;
    const loraStrengths = job.clientParams.loraStrengths as number[] | undefined;
    if (loraNames && loraNames.length > 0) {
      console.log(`[LoRA] LTX clientParams.loras=${JSON.stringify(loraNames)}, loraStrengths=${JSON.stringify(loraStrengths)}`);
      validateLoras(loraNames, job.workflowId);
      const loras: LoraSpec[] = loraNames.map((name, i) => {
        const filename = name.endsWith('.safetensors') ? name : `${name}.safetensors`;
        const strength = loraStrengths?.[i] ?? 1.0;
        const clampedStrength = Math.max(0, Math.min(2, strength));
        return { name: filename, strength: clampedStrength };
      });
      const injected = injectLtxLoras(graph, loras);
      if (injected) {
        console.log(`Injected LTX LoRA(s): ${loras.map(l => `${l.name}@${l.strength}`).join(', ')}`);
      } else {
        throw new Error('Failed to inject LoRAs into LTX-2.3 workflow graph');
      }
    }

    // For templates that ship the spatiotemporal decode (10Eros), swap in the
    // cheaper spatial-only decode for short clips. Tile count keys off the size
    // the decode actually produces. No-op on templates using other decodes.
    const decodeMode = optimizeLtxDecode(graph, frames, outputWidth);
    if (decodeMode !== 'none') {
      console.log(`[LTX] VAE decode: ${decodeMode} (frames=${frames})`);
    }
  }

  // Inject LoRAs from clientParams arrays for supported Krea 2 image workflows.
  // This composes with both direct UNETLoader consumers and the Identity Edit
  // LoRA chain by inserting a model-only LoRA before the current consumers.
  // Example: loras: ['krea2-filter-bypass-3'], loraStrengths: [1.0]
  if (isKrea2LoraWorkflow(job.workflowId)) {
    const loraNames = job.clientParams.loras as string[] | undefined;
    const loraStrengths = job.clientParams.loraStrengths as number[] | undefined;
    if (loraNames && loraNames.length > 0) {
      console.log(`[LoRA] Krea2 clientParams.loras=${JSON.stringify(loraNames)}, loraStrengths=${JSON.stringify(loraStrengths)}`);
      validateLoras(loraNames, job.workflowId);
      const loras: LoraSpec[] = loraNames.map((name, i) => {
        const filename = name.endsWith('.safetensors') ? name : `${name}.safetensors`;
        const strength = loraStrengths?.[i] ?? 1.0;
        return { name: filename, strength: clampKrea2LoraStrength(strength) };
      });
      const injected = injectKrea2Loras(graph, loras);
      if (injected) {
        console.log(`Injected Krea2 LoRA(s): ${loras.map(l => `${l.name}@${l.strength}`).join(', ')}`);
      } else {
        throw new Error('Failed to inject LoRAs into Krea2 workflow graph');
      }
    }
  }

  // Inject additional context images for Flux.2 Dev workflows (images 4, 5, 6)
  // The base workflow (flux2_dev_context_triple.json) supports 3 context images via manifest.
  // Images 4-6 are dynamically injected here when provided, extending the conditioning chain.
  // Note: Flux.2 Dev supports up to 6 context images for multi-reference generation.
  if (isFlux2DevWorkflowId(job.workflowId)) {
    let lastInjectedMethodNodeId: string | null = null;

    // Check for context images 4-6 and inject them in order
    for (let i = 4; i <= 6; i++) {
      const assetKey = `contextImage${i}` as keyof typeof assets;
      if (assets[assetKey]) {
        const { success, finalMethodNodeId } = injectFluxContextImage(
          graph,
          i as 4 | 5 | 6,
          assets[assetKey].path,
        );
        if (success && finalMethodNodeId) {
          console.log(`Injected context image ${i} for Flux.2 Dev workflow (method node: ${finalMethodNodeId})`);
          lastInjectedMethodNodeId = finalMethodNodeId;
        } else {
          console.warn(`Failed to inject context image ${i} for Flux.2 Dev workflow`);
        }
      }
    }

    // If any images were injected, rewire the BasicGuider to use the final method selector
    if (lastInjectedMethodNodeId) {
      const rewired = rewireBasicGuiderConditioning(graph, lastInjectedMethodNodeId);
      if (rewired) {
        console.log(`Rewired BasicGuider to use context image conditioning from node ${lastInjectedMethodNodeId}`);
      }
    }
  }

  // Inject ID-LoRA reference audio for LTX-2.3 speaker identity transfer.
  // Requires sogni-socket to send asset with jobField: 'referenceAudio' (distinct from 'audio'
  // which is used for a2v/ia2v audio-input workflows). Excluded for a2v/ia2v which already
  // have their own audio pipeline.
  if (job.workflowId.startsWith('ltx23-') && !isLtx2AudioWorkflow(job.workflowId) && assets.referenceAudio) {
    const identityGuidanceScale = (job.clientParams.identityGuidanceScale as number) ?? 3.0;
    const injected = injectLTXVReferenceAudio(graph, assets.referenceAudio.path, identityGuidanceScale);
    if (injected) {
      console.log(`Injected ID-LoRA reference audio for ${job.workflowId} (guidance=${identityGuidanceScale})`);
    } else {
      console.warn(`Failed to inject ID-LoRA reference audio for ${job.workflowId}`);
    }
  }

  // Inject FILM/RIFE interpolation if needed (explicit or auto-enabled for high fps)
  if (shouldInterpolate) {
    injectFrameInterpolation(graph, interpolationMethod as 'film' | 'rife', outputFps);
  }

  // LTX-2 can only decode to a multiple of its grid, so a request that is not on
  // the grid (e.g. a true 1080x1920) is generated one grid cell larger and the
  // surplus trimmed off here. Dormant whenever the request is already aligned.
  if (hasConfiguredDimensions && (outputWidth !== requestedWidth || outputHeight !== requestedHeight)) {
    // mp4/h264 needs even dimensions, and the crop can only ever shrink.
    const cropWidth = Math.min(outputWidth, Math.floor(requestedWidth / 2) * 2);
    const cropHeight = Math.min(outputHeight, Math.floor(requestedHeight / 2) * 2);
    if (injectOutputCrop(graph, outputWidth, outputHeight, cropWidth, cropHeight)) {
      outputWidth = cropWidth;
      outputHeight = cropHeight;
    }
  }

  // Build the filename only after any grid-alignment crop has established the
  // actual delivered dimensions. For two-stage LTX workflows, `width` and
  // `height` are the half-resolution Stage 1 inputs and must never be exposed
  // as the output size in saved filenames.
  setParam(
    graph,
    template.descriptor,
    'filenamePrefix',
    buildFilename(
      job,
      template.descriptor.id,
      outputWidth,
      outputHeight,
      frames,
      outputFps,
      seed,
    ),
  );

  // Ensure steps has a value for return (should always be set by this point)
  const finalSteps = steps ?? (isVideoWorkflow ? (isLightx2vWorkflow ? 4 : 25) : 20);

  return {
    prompt: graph,
    seed,
    frames,
    steps: finalSteps,
    outputFps,
    interpolated: shouldInterpolate,
    outputWidth,
    outputHeight,
  };
}

/**
 * Center-crop the rendered frames to an exact size just before they are muxed
 * into a video, so callers get the dimensions they asked for even when those
 * dimensions are not reachable by the model's own decode grid.
 *
 * Inserted between the graph's single CreateVideo node and whatever currently
 * feeds its `images` input, which keeps it independent of how each template
 * arrives at its frames (direct VAE decode, pyramid blend, interpolation, ...).
 */
function injectOutputCrop(
  graph: Record<string, unknown>,
  generatedWidth: number,
  generatedHeight: number,
  cropWidth: number,
  cropHeight: number,
): boolean {
  if (cropWidth >= generatedWidth && cropHeight >= generatedHeight) {
    return false;
  }

  const videoEntry = Object.entries(graph).find(
    ([, node]) => (node as Record<string, unknown>).class_type === 'CreateVideo',
  );
  if (!videoEntry) {
    console.warn('Cannot crop output: no CreateVideo node found');
    return false;
  }

  const [, videoNode] = videoEntry;
  const videoInputs = (videoNode as Record<string, unknown>).inputs as
    | Record<string, unknown>
    | undefined;
  const imagesSource = videoInputs?.images;
  if (!videoInputs || !Array.isArray(imagesSource)) {
    console.warn('Cannot crop output: CreateVideo has no linked images input');
    return false;
  }

  const existingIds = Object.keys(graph)
    .map((id) => parseInt(id, 10))
    .filter((id) => !isNaN(id));
  const cropNodeId = String(Math.max(...existingIds) + 1);

  graph[cropNodeId] = {
    _meta: { title: `Crop to ${cropWidth}x${cropHeight}` },
    class_type: 'ImageCrop',
    inputs: {
      image: imagesSource,
      width: cropWidth,
      height: cropHeight,
      x: Math.floor((generatedWidth - cropWidth) / 2),
      y: Math.floor((generatedHeight - cropHeight) / 2),
    },
  };
  videoInputs.images = [cropNodeId, 0];

  console.log(
    `[BUILDER] Cropping output ${generatedWidth}x${generatedHeight} → ${cropWidth}x${cropHeight}`,
  );
  return true;
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Remove a node from the graph and any references to it in other nodes.
 * This is used for optional assets that aren't provided.
 */
function removeNodeAndReferences(graph: Record<string, unknown>, nodeId: string) {
  // Delete the node itself
  delete graph[nodeId];

  // Find and remove any references to this node in other nodes
  for (const [, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    for (const [inputKey, inputValue] of Object.entries(inputs)) {
      // ComfyUI references are arrays like ["nodeId", slotIndex]
      if (Array.isArray(inputValue) && inputValue[0] === nodeId) {
        delete inputs[inputKey];
      }
    }
  }
}

/**
 * Remove a node from the graph and rewire its outputs to its input source.
 *
 * This is used when we need to skip a processing node (like LTXVImgToVideoInplace)
 * but maintain the data flow. For example:
 *
 * Before: Node24 (latent) → Node25 (process) → Node26 (use latent)
 * After:  Node24 (latent) → Node26 (use latent)
 *
 * @param graph - The workflow graph to modify
 * @param nodeId - The node to remove
 * @param inputKeyToPassthrough - Which input of the removed node should be passed through to downstream nodes
 *                                 (e.g., 'latent' for LTXVImgToVideoInplace)
 */
function removeNodeAndRewire(
  graph: Record<string, unknown>,
  nodeId: string,
  inputKeyToPassthrough: string,
) {
  const nodeToRemove = graph[nodeId] as Record<string, unknown> | undefined;
  if (!nodeToRemove) {
    console.warn(`[Rewire] Node ${nodeId} not found, cannot rewire`);
    return;
  }

  const nodeInputs = nodeToRemove.inputs as Record<string, unknown> | undefined;
  if (!nodeInputs) {
    console.warn(`[Rewire] Node ${nodeId} has no inputs, cannot rewire`);
    delete graph[nodeId];
    return;
  }

  // Get the source that was feeding into this node's passthrough input
  const passthroughSource = nodeInputs[inputKeyToPassthrough];
  if (!Array.isArray(passthroughSource) || passthroughSource.length < 2) {
    console.warn(`[Rewire] Node ${nodeId} has no valid '${inputKeyToPassthrough}' input to passthrough`);
    delete graph[nodeId];
    return;
  }

  const [sourceNodeId, sourceSlot] = passthroughSource as [string, number];

  // Find all nodes that reference this node's outputs and rewire them
  for (const [otherNodeId, node] of Object.entries(graph)) {
    if (otherNodeId === nodeId) continue;
    if (!node || typeof node !== 'object') continue;

    const otherNodeObj = node as Record<string, unknown>;
    const otherInputs = otherNodeObj.inputs as Record<string, unknown> | undefined;
    if (!otherInputs) continue;

    for (const [inputKey, inputValue] of Object.entries(otherInputs)) {
      // ComfyUI references are arrays like ["nodeId", slotIndex]
      if (Array.isArray(inputValue) && inputValue[0] === nodeId) {
        // Rewire this input to use the passthrough source instead
        otherInputs[inputKey] = [sourceNodeId, sourceSlot];
      }
    }
  }

  // Now remove the node
  delete graph[nodeId];
}

function pickPrompt(job: SogniJobPayload) {
  return job.clientParams.positivePrompt ?? job.clientParams.prompt ?? job.clientParams.text ?? '';
}

function pickNegative(job: SogniJobPayload, defaults: Record<string, unknown>) {
  const negativePrompt = job.clientParams.negativePrompt;
  if (typeof negativePrompt === 'string' && negativePrompt.trim().length > 0) {
    return negativePrompt;
  }
  return stringDefault(defaults.negativePrompt) ?? '';
}

function numberDefault(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function stringDefault(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function pickNumber(job: SogniJobPayload, keys: string[]) {
  for (const key of keys) {
    const value = job.clientParams[key as keyof typeof job.clientParams];
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

function setParam(
  graph: Record<string, unknown>,
  descriptor: WorkflowTemplateDescriptor,
  key: string,
  value: unknown,
) {
  if (value === undefined || value === null) {
    return;
  }
  const ref = descriptor.parameters?.[key] as NodeFieldRef | NodeFieldRef[] | undefined;
  if (!ref) {
    return;
  }
  if (Array.isArray(ref)) {
    ref.forEach((r) => setNodeValue(graph, r, value));
    return;
  }
  setNodeValue(graph, ref, value);
}

function applyBetaSamplingSchedulerOverride(
  graph: Record<string, unknown>,
  descriptor: WorkflowTemplateDescriptor,
  job: SogniJobPayload,
  defaults: Record<string, unknown>,
) {
  const scheduler = (job.clientParams.scheduler as string | undefined) ?? stringDefault(defaults.scheduler);
  if (scheduler !== 'beta_sampling') {
    return;
  }
  if (!['chroma-v48-detail-svd_fp8', 'chroma1-hd_fp8_scaled'].includes(descriptor.workflowId)) {
    return;
  }

  const schedulerRef = descriptor.parameters?.scheduler as NodeFieldRef | NodeFieldRef[] | undefined;
  if (!schedulerRef || Array.isArray(schedulerRef)) {
    return;
  }

  const node = graph[schedulerRef.node] as Record<string, unknown> | undefined;
  const inputs = node?.inputs as Record<string, unknown> | undefined;
  if (!node || node.class_type !== 'BasicScheduler' || !inputs) {
    return;
  }

  if (descriptor.variant === 'i2i') {
    inputs.scheduler = 'beta';
    return;
  }

  graph[schedulerRef.node] = {
    ...node,
    class_type: 'BetaSamplingScheduler',
    inputs: {
      model: inputs.model,
      steps: inputs.steps,
      alpha: 0.45,
      beta: 0.45,
    },
    _meta: {
      title: 'BetaSamplingScheduler',
    },
  };
}

function resolveTemplateParamValue(
  job: SogniJobPayload,
  descriptor: WorkflowTemplateDescriptor,
  defaults: Record<string, unknown>,
  key: string,
): unknown {
  const clientValue = job.clientParams[key as keyof typeof job.clientParams];
  if (clientValue !== undefined) {
    return clientValue;
  }

  if (key === 'duration') {
    const durationSeconds = job.clientParams.durationSeconds;
    if (durationSeconds !== undefined) {
      return durationSeconds;
    }
  }

  const defaultValue = defaults[key];
  if (defaultValue !== undefined) {
    return defaultValue;
  }

  return descriptor.limits?.[key]?.default;
}

function clampIfNumeric(value: unknown, bounds?: { min?: number; max?: number }): unknown {
  if (typeof value !== 'number') {
    return value;
  }
  return clamp(value, bounds);
}

function validateAllowedValue(
  descriptor: WorkflowTemplateDescriptor,
  key: string,
  value: unknown,
): void {
  const allowed = descriptor.allowedValues?.[key];
  if (!allowed?.length || allowed.includes(value)) {
    return;
  }
  throw new Error(
    `Invalid value for ${key}: ${String(value)}. Allowed values: ${allowed.map(String).join(', ')}`,
  );
}

function setNodeValue(
  graph: Record<string, unknown>,
  ref: NodeFieldRef,
  value: unknown,
) {
  const node = graph[ref.node];
  if (!node || typeof node !== 'object') {
    throw new Error(`Node ${ref.node} missing in template`);
  }
  const segments = ref.path.split('.');
  let target: any = node;
  for (let i = 0; i < segments.length - 1; i += 1) {
    // DynamicCombo inputs are serialized by Comfy as literal dotted keys such
    // as `resize_type.width`. Prefer an existing literal remainder before
    // descending as though every dot represented a nested object.
    const literalRemainder = segments.slice(i).join('.');
    if (literalRemainder in target) {
      target[literalRemainder] = value;
      return;
    }
    const segment = segments[i];
    if (!(segment in target)) {
      if (ref.optional) {
        return;
      }
      target[segment] = {};
    }
    target = target[segment];
  }
  target[segments.at(-1)!] = value;
}

function clamp(value: number, bounds?: { min?: number; max?: number }) {
  if (!bounds) {
    return value;
  }
  if (typeof bounds.min === 'number' && value < bounds.min) {
    return bounds.min;
  }
  if (typeof bounds.max === 'number' && value > bounds.max) {
    return bounds.max;
  }
  return value;
}

function buildFilename(
  job: SogniJobPayload,
  workflowId: string,
  width: number,
  height: number,
  frames: number,
  fps: number,
  seed: number,
) {
  // Extract model type from workflow ID (e.g., "wan22-t2v-lightning" or "wan22-t2v-full")
  const modelName = workflowId.replace(/^wan_v2\.2-14b-fp8_?/, '').replace(/_/g, '-') || workflowId;
  if (isAudioWorkflowId(job.workflowId)) {
    return `audio/${job.jobID}_${modelName}_seed${seed}`;
  }
  // Image workflows shouldn't carry video traits (folder name, frames count,
  // fps suffix) in the SaveImage filename_prefix that ComfyUI bakes into PNG
  // metadata. They produce a single still, so we use a clean image-style
  // prefix instead of the video template.
  const isVideo = isVideoWorkflowId(job.workflowId);
  if (!isVideo) {
    return `image/${job.jobID}_${modelName}_seed${seed}_${width}x${height}`;
  }
  return `video/${job.jobID}_${modelName}_seed${seed}_${width}x${height}_${frames}f_${fps}fps`;
}

/**
 * Inject frame interpolation (FILM or RIFE) into the workflow graph.
 *
 * This dynamically modifies the graph to:
 * 1. Find the CreateVideo node
 * 2. Find which node outputs images to CreateVideo
 * 3. Insert a VFI node between them (doubling frame count)
 * 4. Update CreateVideo fps to the new doubled rate
 *
 * The result is a single output video at 2x the original fps.
 */
function injectFrameInterpolation(
  graph: Record<string, unknown>,
  method: 'film' | 'rife',
  targetFps: number,
) {
  // Find the CreateVideo node
  const createVideoEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'CreateVideo';
  });

  if (!createVideoEntry) {
    // No CreateVideo node found - workflow might use different video output
    // Try to find SaveVideo and work backwards
    console.warn('No CreateVideo node found, skipping interpolation injection');
    return;
  }

  const [createVideoId, createVideoNode] = createVideoEntry;
  const cvInputs = (createVideoNode as Record<string, unknown>).inputs as Record<string, unknown>;

  // Get the source node that provides images to CreateVideo
  const imagesInput = cvInputs.images;
  if (!Array.isArray(imagesInput) || imagesInput.length < 2) {
    console.warn('CreateVideo images input not found or invalid');
    return;
  }

  const [sourceNodeId, sourceSlot] = imagesInput as [string, number];

  // Generate a unique node ID for the VFI node
  // Find the highest existing node ID and add 1
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  const vfiNodeId = String(Math.max(...existingIds, 0) + 100); // Add 100 to avoid conflicts

  // Create the VFI node based on method
  const vfiNode = createVFINode(method, sourceNodeId, sourceSlot);
  graph[vfiNodeId] = vfiNode;

  // Rewire CreateVideo to use VFI output instead of original source
  cvInputs.images = [vfiNodeId, 0];

  // Update CreateVideo fps to the doubled rate
  cvInputs.fps = targetFps;
}

/**
 * Create a VFI (Video Frame Interpolation) node configuration.
 */
function createVFINode(
  method: 'film' | 'rife',
  sourceNodeId: string,
  sourceSlot: number,
): Record<string, unknown> {
  if (method === 'film') {
    return {
      inputs: {
        ckpt_name: 'film_net_fp32.pt',
        frames: [sourceNodeId, sourceSlot],
        clear_cache_after_n_frames: 10,
        multiplier: 2, // Double the frame count (16fps -> 32fps)
      },
      class_type: 'FILM VFI',
      _meta: {
        title: 'FILM Frame Interpolation (2x)',
      },
    };
  } else {
    // RIFE interpolation
    return {
      inputs: {
        ckpt_name: 'rife47.pth', // RIFE 4.7 - default and well-tested
        frames: [sourceNodeId, sourceSlot],
        clear_cache_after_n_frames: 10,
        multiplier: 2,
        fast_mode: true,
        ensemble: false, // ensemble=true is higher quality but 2x slower
        scale_factor: 1.0,
      },
      class_type: 'RIFE VFI',
      _meta: {
        title: 'RIFE Frame Interpolation (2x)',
      },
    };
  }
}

/**
 * Dynamically inject TeaCache nodes into a Wan 2-pass workflow.
 *
 * TeaCache is inserted between UNETLoader and ModelSamplingSD3 nodes.
 * This is only called when teacacheThreshold > 0, so workflows work
 * without TeaCache installed when the parameter is not passed or is 0.
 *
 * Structure before: UNETLoader -> ModelSamplingSD3
 * Structure after:  UNETLoader -> TeaCache -> ModelSamplingSD3
 *
 * @returns Number of TeaCache nodes injected (typically 2 for 2-pass workflows)
 */
function injectTeaCacheNodes(
  graph: Record<string, unknown>,
  threshold: number,
  modelType: string,
): number {
  // Find the highest existing node ID to generate unique IDs for new nodes
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  let nextNodeId = Math.max(...existingIds, 0) + 100;
  let injectedCount = 0;

  // Find ModelSamplingSD3 nodes that reference UNETLoader nodes
  // These are the connection points where we need to insert TeaCache
  for (const [, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;

    if (nodeObj.class_type !== 'ModelSamplingSD3') continue;

    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    // Check if model input is a reference to another node
    const modelInput = inputs.model;
    if (!Array.isArray(modelInput) || modelInput.length < 2) continue;

    const [sourceNodeId, sourceSlot] = modelInput as [string, number];
    const sourceNode = graph[sourceNodeId] as Record<string, unknown> | undefined;
    if (!sourceNode) continue;

    // Only inject TeaCache if the source is a UNETLoader (not LoRA or other)
    // This ensures we don't inject into lightning workflows which have:
    // UNETLoader -> LoraLoaderModelOnly -> ModelSamplingSD3
    if (sourceNode.class_type !== 'UNETLoader') continue;

    // Create a new TeaCache node
    const teaCacheNodeId = String(nextNodeId++);
    graph[teaCacheNodeId] = {
      inputs: {
        model: [sourceNodeId, sourceSlot],
        model_type: modelType,
        rel_l1_thresh: threshold,
        start_percent: 0.2,
        end_percent: 0.9,
        cache_device: 'cuda',
      },
      class_type: 'TeaCache',
      _meta: {
        title: `TeaCache (threshold=${threshold})`,
      },
    };

    // Rewire ModelSamplingSD3 to use TeaCache output instead of UNETLoader
    inputs.model = [teaCacheNodeId, 0];
    injectedCount++;
  }

  return injectedCount;
}

/**
 * Inject LTXVReferenceAudio + ID-LoRA into LTX-2.3 workflows for speaker identity transfer.
 *
 * Adds 4 nodes:
 * - LoadAudio: loads the reference audio file
 * - TrimAudioDuration: trims to 5s (model trained on 5s clips; longer degrades quality)
 * - LoraLoaderModelOnly: applies ID-LoRA TalkVid-3K weights to the model
 * - LTXVReferenceAudio: encodes ref audio and patches model with identity guidance
 *
 * Wiring:
 * - Model: UNETLoader → ID-LoRA → LTXVReferenceAudio → (all previous UNETLoader consumers)
 * - Conditioning: CLIPTextEncode → LTXVReferenceAudio → LTXVConditioning (rewired inputs)
 *
 * The ref_audio key propagates through LTXVConditioning and LTXVCropGuides via
 * conditioning_set_values shallow copy, so both Stage 1 and Stage 2 receive it.
 * The post_cfg_function identity guidance survives through model.clone() in LoRA loaders.
 */
function injectLTXVReferenceAudio(
  graph: Record<string, unknown>,
  referenceAudioPath: string,
  identityGuidanceScale: number = 3.0,
): boolean {
  // Find the LTXVConditioning node to determine conditioning source
  const condNode = findNodeByClassType(graph, 'LTXVConditioning');
  if (!condNode) {
    console.warn('[ID-LoRA] LTXVConditioning node not found, skipping injection');
    return false;
  }
  const condInputs = condNode.node.inputs as Record<string, unknown>;
  const positiveSource = condInputs.positive; // e.g. ["20", 0]
  const negativeSource = condInputs.negative; // e.g. ["21", 0]
  if (!Array.isArray(positiveSource) || !Array.isArray(negativeSource)) {
    console.warn('[ID-LoRA] LTXVConditioning conditioning inputs are not node references');
    return false;
  }

  // Find the UNETLoader node
  const unetNode = findNodeByClassType(graph, 'UNETLoader');
  if (!unetNode) {
    console.warn('[ID-LoRA] UNETLoader node not found, skipping injection');
    return false;
  }

  // Find the LTXVAudioVAELoader node
  const audioVaeNode = findNodeIdByClassType(graph, 'LTXVAudioVAELoader');
  if (!audioVaeNode) {
    console.warn('[ID-LoRA] LTXVAudioVAELoader node not found, skipping injection');
    return false;
  }

  // Generate unique node IDs
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  let nextNodeId = Math.max(...existingIds, 0) + 100;

  const loadAudioId = String(nextNodeId++);
  const trimAudioId = String(nextNodeId++);
  const idLoraId = String(nextNodeId++);
  const refAudioId = String(nextNodeId++);

  // 1. Add LoadAudio node for the reference audio clip
  graph[loadAudioId] = {
    inputs: {
      audio: referenceAudioPath,
    },
    class_type: 'LoadAudio',
    _meta: { title: 'Load Reference Audio (ID-LoRA)' },
  };

  // 2. Trim to 5 seconds — ID-LoRA was trained on 5s reference clips;
  //    longer audio degrades speaker identity transfer quality
  graph[trimAudioId] = {
    inputs: {
      audio: [loadAudioId, 0],
      start_index: 0.0,
      duration: 5.0,
    },
    class_type: 'TrimAudioDuration',
    _meta: { title: 'Trim Reference Audio (5s)' },
  };

  // 3. Add LoraLoaderModelOnly for ID-LoRA weights
  graph[idLoraId] = {
    inputs: {
      model: [unetNode.id, 0],
      lora_name: 'LTX-2.3-ID-LoRA-TalkVid-3K.safetensors',
      strength_model: 1.0,
    },
    class_type: 'LoraLoaderModelOnly',
    _meta: { title: 'ID-LoRA TalkVid-3K' },
  };

  // 4. Add LTXVReferenceAudio node
  graph[refAudioId] = {
    inputs: {
      model: [idLoraId, 0],
      positive: positiveSource, // steal from LTXVConditioning's source
      negative: negativeSource, // steal from LTXVConditioning's source
      reference_audio: [trimAudioId, 0],
      audio_vae: [audioVaeNode, 0],
      identity_guidance_scale: identityGuidanceScale,
      start_percent: 0.0,
      end_percent: 1.0,
    },
    class_type: 'LTXVReferenceAudio',
    _meta: { title: 'LTXV Reference Audio (ID-LoRA)' },
  };

  // 5. Rewire LTXVConditioning to receive conditioning from LTXVReferenceAudio
  condInputs.positive = [refAudioId, 1]; // output 1 = positive
  condInputs.negative = [refAudioId, 2]; // output 2 = negative

  // 6. Rewire all nodes that consumed UNETLoader's model output to use
  //    LTXVReferenceAudio's model output instead
  for (const [nodeId, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    // Skip our newly created nodes
    if (nodeId === loadAudioId || nodeId === trimAudioId || nodeId === idLoraId || nodeId === refAudioId) continue;

    const nodeObj = node as Record<string, unknown>;
    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    // Check the 'model' input — if it references the UNETLoader, rewire to refAudio
    const modelInput = inputs.model;
    if (Array.isArray(modelInput) && modelInput[0] === unetNode.id && modelInput[1] === 0) {
      inputs.model = [refAudioId, 0]; // output 0 = model
    }
  }

  console.log(`[ID-LoRA] Injected reference audio pipeline: LoadAudio(${loadAudioId}) → Trim5s(${trimAudioId}) → ID-LoRA(${idLoraId}) → RefAudio(${refAudioId})`);
  return true;
}

/**
 * Inject additional context images into Qwen Image Edit workflows.
 *
 * Qwen's TextEncodeQwenImageEditPlus node supports optional image2 and image3 inputs.
 * This function dynamically adds the LoadImage and FluxKontextImageScale nodes
 * when additional context images are provided, wiring them to the TextEncode nodes.
 *
 * This allows us to use a single base template instead of separate 1ref/2ref/3ref files.
 * Note: Qwen Image Edit only supports up to 3 context images total.
 *
 * Node structure added for each image:
 * - LoadImage (79 for image2, 80 for image3)
 * - FluxKontextImageScale (391 for image2, 392 for image3)
 * - Wire to TextEncode nodes 110 and 111
 *
 * @param graph - The workflow graph to modify
 * @param imageNum - Which image to inject (2 or 3)
 * @param imagePath - Path to the image file
 * @returns true if injection was successful
 */
export function injectQwenContextImage(
  graph: Record<string, unknown>,
  imageNum: 2 | 3,
  imagePath: string,
): boolean {
  // Node IDs following the existing convention from hardcoded templates
  // image2 -> loadImage 79, scale 391
  // image3 -> loadImage 80, scale 392
  const loadImageIdMap: Record<number, string> = { 2: '79', 3: '80' };
  const scaleIdMap: Record<number, string> = { 2: '391', 3: '392' };
  const loadImageId = loadImageIdMap[imageNum];
  const scaleId = scaleIdMap[imageNum];
  const inputKey = `image${imageNum}`;

  // Find the TextEncode nodes (110 = negative, 111 = positive)
  const textEncode110 = graph['110'] as Record<string, unknown> | undefined;
  const textEncode111 = graph['111'] as Record<string, unknown> | undefined;

  if (!textEncode110 || !textEncode111) {
    console.warn(`Cannot inject context image ${imageNum}: TextEncode nodes 110/111 not found`);
    return false;
  }

  // Verify these are TextEncodeQwenImageEditPlus nodes
  if (textEncode110.class_type !== 'TextEncodeQwenImageEditPlus' ||
      textEncode111.class_type !== 'TextEncodeQwenImageEditPlus') {
    console.warn(`Cannot inject context image ${imageNum}: nodes 110/111 are not TextEncodeQwenImageEditPlus`);
    return false;
  }

  // Inject LoadImage node
  graph[loadImageId] = {
    _meta: { title: `Load Context Image ${imageNum}` },
    class_type: 'LoadImage',
    inputs: {
      image: imagePath,
    },
  };

  // Inject FluxKontextImageScale node (scales image for Qwen processing)
  graph[scaleId] = {
    class_type: 'FluxKontextImageScale',
    inputs: {
      image: [loadImageId, 0],
    },
  };

  // Wire the scaled image to both TextEncode nodes
  const inputs110 = textEncode110.inputs as Record<string, unknown>;
  const inputs111 = textEncode111.inputs as Record<string, unknown>;

  inputs110[inputKey] = [scaleId, 0];
  inputs111[inputKey] = [scaleId, 0];

  return true;
}

/**
 * Check if a workflow is a Qwen Image Edit workflow that supports dynamic context images.
 */
function isQwenImageEditWorkflowId(workflowId: string): boolean {
  return workflowId.startsWith('qwen_image_edit_');
}

/**
 * Check if a workflow is a Flux.2 Dev workflow that supports dynamic context images.
 */
function isFlux2DevWorkflowId(workflowId: string): boolean {
  return workflowId === 'flux2_dev_fp8';
}

/**
 * Inject additional context images (4, 5, 6) into Flux.2 Dev workflows.
 *
 * Flux.2 Dev supports up to 6 context images for multi-reference generation.
 * The base workflow (flux2_dev_context_triple.json) has nodes for images 1-3.
 * This function dynamically adds nodes for images 4-6 when provided.
 *
 * Node structure for each additional image:
 * - LoadImage (84/85/86) - loads the image file
 * - FluxKontextImageScale (87/88/89) - scales to optimal resolution
 * - VAEEncode (90/91/92) - encodes to latent space
 * - ReferenceLatent (93/94/95) - adds latent to conditioning chain
 * - FluxKontextMultiReferenceLatentMethod (96/97/98) - method selector
 *
 * The conditioning chain is:
 * ... → 74 (existing final) → 93 → 96 → 94 → 97 → 95 → 98 → BasicGuider (22)
 *
 * @param graph - The workflow graph to modify
 * @param imageNum - Which image to inject (4, 5, or 6)
 * @param imagePath - Path to the image file
 * @param vaeNodeId - The VAE node ID to use for encoding (typically '10')
 * @returns Object with success status and the final method selector node ID
 */
export function injectFluxContextImage(
  graph: Record<string, unknown>,
  imageNum: 4 | 5 | 6,
  imagePath: string,
  vaeNodeId: string = '10',
): { success: boolean; finalMethodNodeId: string | null } {
  // Node ID mapping for images 4, 5, 6
  // Using IDs that won't conflict with existing nodes (max existing is ~74)
  const nodeIdMap: Record<number, { load: string; scale: string; encode: string; ref: string; method: string }> = {
    4: { load: '84', scale: '87', encode: '90', ref: '93', method: '96' },
    5: { load: '85', scale: '88', encode: '91', ref: '94', method: '97' },
    6: { load: '86', scale: '89', encode: '92', ref: '95', method: '98' },
  };

  const nodeIds = nodeIdMap[imageNum];

  // Find the previous conditioning source:
  // - For image 4: it's node 74 (the existing final FluxKontextMultiReferenceLatentMethod)
  // - For image 5: it's node 96 (image 4's method selector)
  // - For image 6: it's node 97 (image 5's method selector)
  const prevMethodNodeId = imageNum === 4 ? '74' : String(95 + (imageNum - 4));
  const prevMethodNode = graph[prevMethodNodeId] as Record<string, unknown> | undefined;

  if (!prevMethodNode) {
    console.warn(`Cannot inject context image ${imageNum}: Previous method node ${prevMethodNodeId} not found`);
    return { success: false, finalMethodNodeId: null };
  }

  // Verify the VAE node exists
  const vaeNode = graph[vaeNodeId] as Record<string, unknown> | undefined;
  if (!vaeNode) {
    console.warn(`Cannot inject context image ${imageNum}: VAE node ${vaeNodeId} not found`);
    return { success: false, finalMethodNodeId: null };
  }

  // 1. Create LoadImage node
  graph[nodeIds.load] = {
    _meta: { title: `Load Reference Image ${imageNum}` },
    class_type: 'LoadImage',
    inputs: {
      image: imagePath,
    },
  };

  // 2. Create FluxKontextImageScale node
  graph[nodeIds.scale] = {
    _meta: { title: `Scale Reference Image ${imageNum}` },
    class_type: 'FluxKontextImageScale',
    inputs: {
      image: [nodeIds.load, 0],
    },
  };

  // 3. Create VAEEncode node
  graph[nodeIds.encode] = {
    _meta: { title: `Encode Reference Image ${imageNum} to Latent` },
    class_type: 'VAEEncode',
    inputs: {
      pixels: [nodeIds.scale, 0],
      vae: [vaeNodeId, 0],
    },
  };

  // 4. Create ReferenceLatent node (chains from previous method selector)
  graph[nodeIds.ref] = {
    _meta: { title: `Add Reference Latent ${imageNum} to Conditioning (chained)` },
    class_type: 'ReferenceLatent',
    inputs: {
      conditioning: [prevMethodNodeId, 0],
      latent: [nodeIds.encode, 0],
    },
  };

  // 5. Create FluxKontextMultiReferenceLatentMethod node
  graph[nodeIds.method] = {
    _meta: { title: imageNum === 6 ? 'Multi-Reference Method Selector (final)' : `Multi-Reference Method Selector (Image ${imageNum})` },
    class_type: 'FluxKontextMultiReferenceLatentMethod',
    inputs: {
      conditioning: [nodeIds.ref, 0],
      reference_latents_method: 'index',
    },
  };

  return { success: true, finalMethodNodeId: nodeIds.method };
}

/**
 * Rewire the BasicGuider to use a new conditioning source.
 * This is called after injecting additional context images to update the final connection.
 */
function rewireBasicGuiderConditioning(
  graph: Record<string, unknown>,
  newConditioningNodeId: string,
): boolean {
  // Find the BasicGuider node (typically node 22)
  const basicGuiderEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'BasicGuider';
  });

  if (!basicGuiderEntry) {
    console.warn('Cannot rewire conditioning: BasicGuider node not found');
    return false;
  }

  const [, basicGuiderNode] = basicGuiderEntry;
  const inputs = (basicGuiderNode as Record<string, unknown>).inputs as Record<string, unknown>;
  inputs.conditioning = [newConditioningNodeId, 0];

  return true;
}

/**
 * S2V batch configuration constants.
 * The Wan 2.2 S2V model is optimized for 77-frame chunks.
 */
const S2V_BATCH_FRAMES = 77;

/**
 * Check if a workflow is an S2V workflow that supports dynamic batching.
 */
function isS2VWorkflowId(workflowId: string): boolean {
  return workflowId.includes('_s2v');
}

/**
 * Dynamically inject S2V extend batches into the workflow graph when frames > 77.
 *
 * The S2V model is optimized for 77-frame batches. For longer videos, we dynamically
 * inject WanSoundImageToVideoExtend nodes to generate additional batches, then
 * concatenate all latents together and trim to the exact requested frame count.
 *
 * Structure:
 * - Base: WanSoundImageToVideo (77 frames) → KSampler → latent
 * - For each extend batch:
 *   - WanSoundImageToVideoExtend (77 frames) → KSampler → LatentConcat
 * - Overbake fix: LatentCut + LatentConcat (duplicate first frame)
 * - VAEDecode → ImageFromBatch (trim to exact frames)
 *
 * @param graph - The workflow graph to modify
 * @param requestedFrames - Total number of frames requested
 * @param samplerConfig - Configuration for the KSampler nodes (seed, steps, cfg, etc.)
 * @returns Object containing the number of batches and whether injection was performed
 */
export function injectS2VExtendBatches(
  graph: Record<string, unknown>,
  requestedFrames: number,
  samplerConfig: {
    seed: number;
    steps: number;
    cfg: number;
    sampler_name: string;
    scheduler: string;
  },
): { batchCount: number; injected: boolean } {
  // Only inject if frames > 77
  const batchCount = Math.ceil(requestedFrames / S2V_BATCH_FRAMES);
  if (batchCount <= 1) {
    return { batchCount: 1, injected: false };
  }

  // Find key nodes in the base workflow
  const firstS2VNode = findNodeByClassType(graph, 'WanSoundImageToVideo');
  const firstKSamplerNodeId = findKSamplerForS2V(graph, firstS2VNode?.id);
  const vaeLoaderNodeId = findNodeIdByClassType(graph, 'VAELoader');
  const audioEncoderEncodeNodeId = findNodeIdByClassType(graph, 'AudioEncoderEncode');
  const loadImageNodeId = findNodeIdByClassType(graph, 'LoadImage');
  const modelSamplingNodeId = findNodeIdByClassType(graph, 'ModelSamplingSD3');
  const positivePromptNodeId = findNodeIdByClassType(graph, 'CLIPTextEncode', 'Positive');
  const negativePromptNodeId = findNodeIdByClassType(graph, 'CLIPTextEncode', 'Negative');
  const vaeDecodeNodeId = findNodeIdByClassType(graph, 'VAEDecode');
  const imageFromBatchNodeId = findNodeIdByClassType(graph, 'ImageFromBatch');
  const createVideoNodeId = findNodeIdByClassType(graph, 'CreateVideo');

  // Validate required nodes exist
  if (!firstS2VNode || !firstKSamplerNodeId || !vaeLoaderNodeId ||
      !audioEncoderEncodeNodeId || !loadImageNodeId || !modelSamplingNodeId ||
      !vaeDecodeNodeId) {
    console.warn('S2V extend injection: Missing required base nodes');
    return { batchCount, injected: false };
  }

  // CRITICAL: Reset the base WanSoundImageToVideo node's length to 77 frames
  // The workflow was already set to total frames (e.g., 121), but each batch
  // should only generate 77 frames. Without this, the audio conditioning
  // tensor shapes will mismatch and cause einops errors.
  const firstS2VInputs = firstS2VNode.node.inputs as Record<string, unknown>;
  firstS2VInputs.length = S2V_BATCH_FRAMES;

  // Generate unique node IDs starting from a high number to avoid conflicts
  const existingIds = Object.keys(graph).map(id => parseInt(id, 10)).filter(n => !isNaN(n));
  let nextNodeId = Math.max(...existingIds, 0) + 200;

  // Track the current "cumulative latent" - starts with first batch's KSampler output
  let prevKSamplerNodeId = firstKSamplerNodeId;
  let prevLatentConcatNodeId: string | null = null;

  // Inject extend batches
  for (let batchNum = 2; batchNum <= batchCount; batchNum++) {
    // The video_latent input for extend nodes:
    // - Batch 2: Takes from first batch's KSampler
    // - Batch 3+: Takes from previous LatentConcat (cumulative latent)
    const videoLatentSource = prevLatentConcatNodeId ?? prevKSamplerNodeId;

    // Create WanSoundImageToVideoExtend node
    const extendNodeId = String(nextNodeId++);
    graph[extendNodeId] = {
      inputs: {
        positive: positivePromptNodeId ? [positivePromptNodeId, 0] : [firstS2VNode.id, 0],
        negative: negativePromptNodeId ? [negativePromptNodeId, 0] : [firstS2VNode.id, 1],
        vae: [vaeLoaderNodeId, 0],
        video_latent: [videoLatentSource, 0],
        audio_encoder_output: [audioEncoderEncodeNodeId, 0],
        ref_image: [loadImageNodeId, 0],
        length: S2V_BATCH_FRAMES,
      },
      class_type: 'WanSoundImageToVideoExtend',
      _meta: {
        title: `S2V Extend (Batch ${batchNum})`,
      },
    };

    // Create KSampler for this batch
    const kSamplerNodeId = String(nextNodeId++);
    graph[kSamplerNodeId] = {
      inputs: {
        seed: samplerConfig.seed + batchNum - 1, // Slightly different seed for each batch
        steps: samplerConfig.steps,
        cfg: samplerConfig.cfg,
        sampler_name: samplerConfig.sampler_name,
        scheduler: samplerConfig.scheduler,
        denoise: 1.0,
        model: [modelSamplingNodeId, 0],
        positive: [extendNodeId, 0],
        negative: [extendNodeId, 1],
        latent_image: [extendNodeId, 2],
      },
      class_type: 'KSampler',
      _meta: {
        title: `KSampler (Batch ${batchNum})`,
      },
    };

    // Create LatentConcat to merge this batch with previous batches
    const latentConcatNodeId = String(nextNodeId++);
    graph[latentConcatNodeId] = {
      inputs: {
        samples1: [prevLatentConcatNodeId ?? prevKSamplerNodeId, 0],
        samples2: [kSamplerNodeId, 0],
        dim: 't',
      },
      class_type: 'LatentConcat',
      _meta: {
        title: batchNum === batchCount ? 'Concat All Batches' : `Concat Batch 1-${batchNum}`,
      },
    };

    // Update tracking for next iteration
    prevKSamplerNodeId = kSamplerNodeId;
    prevLatentConcatNodeId = latentConcatNodeId;
  }

  // Now add the overbake fix nodes: LatentCut + LatentConcat
  const finalLatentNodeId = prevLatentConcatNodeId!;

  // LatentCut - extracts first frame from final latent
  const latentCutNodeId = String(nextNodeId++);
  graph[latentCutNodeId] = {
    inputs: {
      samples: [finalLatentNodeId, 0],
      dim: 't',
      index: 0,
      amount: 1,
    },
    class_type: 'LatentCut',
    _meta: {
      title: 'Cut First Frame (Fix Overbake)',
    },
  };

  // LatentConcat - prepends extracted frame (duplicates first frame)
  const overbakeFixConcatNodeId = String(nextNodeId++);
  graph[overbakeFixConcatNodeId] = {
    inputs: {
      samples1: [latentCutNodeId, 0],
      samples2: [finalLatentNodeId, 0],
      dim: 't',
    },
    class_type: 'LatentConcat',
    _meta: {
      title: 'Duplicate First Frame (Overbake Fix)',
    },
  };

  // Update VAEDecode to take from the overbake-fixed latent
  if (vaeDecodeNodeId) {
    const vaeDecodeNode = graph[vaeDecodeNodeId] as Record<string, unknown>;
    const inputs = vaeDecodeNode.inputs as Record<string, unknown>;
    inputs.samples = [overbakeFixConcatNodeId, 0];
  }

  // Update ImageFromBatch to trim to exact requested frames
  // The overbake fix adds 1 frame, then we skip first 3 frames due to VAE artifacts
  // So we need to calculate the correct batch_index and length
  if (imageFromBatchNodeId) {
    const imageFromBatchNode = graph[imageFromBatchNodeId] as Record<string, unknown>;
    const inputs = imageFromBatchNode.inputs as Record<string, unknown>;
    // Skip first 3 frames (overbake artifact), then take exactly requestedFrames
    inputs.batch_index = 3;
    inputs.length = requestedFrames;
  }

  console.log(`S2V extend injection: ${batchCount} batches for ${requestedFrames} frames`);
  return { batchCount, injected: true };
}

/**
 * Find a node by class type, optionally filtering by title substring.
 */
function findNodeByClassType(
  graph: Record<string, unknown>,
  classType: string,
  titleContains?: string,
): { id: string; node: Record<string, unknown> } | null {
  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    if (nodeObj.class_type !== classType) continue;
    if (titleContains) {
      const meta = nodeObj._meta as Record<string, unknown> | undefined;
      const title = meta?.title as string | undefined;
      if (!title || !title.includes(titleContains)) continue;
    }
    return { id, node: nodeObj };
  }
  return null;
}

/**
 * Find a node ID by class type, optionally filtering by title substring.
 */
function findNodeIdByClassType(
  graph: Record<string, unknown>,
  classType: string,
  titleContains?: string,
): string | null {
  const result = findNodeByClassType(graph, classType, titleContains);
  return result?.id ?? null;
}

/**
 * Find the KSampler node that takes input from the S2V node.
 */
function findKSamplerForS2V(
  graph: Record<string, unknown>,
  s2vNodeId: string | undefined,
): string | null {
  if (!s2vNodeId) return null;

  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    if (nodeObj.class_type !== 'KSampler') continue;

    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    // Check if this KSampler takes latent_image from the S2V node
    const latentInput = inputs.latent_image;
    if (Array.isArray(latentInput) && latentInput[0] === s2vNodeId) {
      return id;
    }
  }
  return null;
}

/**
 * Inject one or more LoRAs into Qwen Image Edit 2511 workflows.
 *
 * This function dynamically adds LoraLoader nodes between the UNETLoader and
 * ModelSamplingAuraFlow nodes. Multiple LoRAs are chained in sequence.
 *
 * Supports industry-standard <lora:name:strength> syntax parsed from prompts:
 * - <lora:multiple-angles:0.9> - Single LoRA
 * - <lora:lora1:0.8> <lora:lora2:0.6> - Multiple chained LoRAs
 *
 * Example usage with Multiple Angles LoRA:
 * - Prompt: "<lora:qwen-image-edit-2511-multiple-angles-lora:0.9> <sks> front view eye-level shot"
 *
 * Available camera poses for Multiple Angles LoRA (96 combinations):
 * - Azimuths: front, front-right quarter, right side, back-right quarter, back,
 *   back-left quarter, left side, front-left quarter
 * - Elevations: low-angle (-30°), eye-level (0°), elevated (30°), high-angle (60°)
 * - Distances: close-up (×0.6), medium shot (×1.0), wide shot (×1.8)
 *
 * @param graph - The workflow graph to modify
 * @param loras - Array of LoRA specifications with name and strength
 * @returns true if injection was successful
 */
export function injectQwenLoras(
  graph: Record<string, unknown>,
  loras: LoraSpec[],
): boolean {
  if (loras.length === 0) {
    return true; // Nothing to inject
  }

  // Find the UNETLoader node (typically node 37)
  const unetLoaderEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'UNETLoader';
  });

  if (!unetLoaderEntry) {
    console.warn('Cannot inject LoRA: UNETLoader node not found');
    return false;
  }

  const [unetLoaderId] = unetLoaderEntry;

  // Find the CLIPLoader node (typically node 38)
  const clipLoaderEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'CLIPLoader';
  });

  if (!clipLoaderEntry) {
    console.warn('Cannot inject LoRA: CLIPLoader node not found');
    return false;
  }

  const [clipLoaderId] = clipLoaderEntry;

  // Find the ModelSamplingAuraFlow node
  const modelSamplingEntry = Object.entries(graph).find(([, node]) => {
    const n = node as Record<string, unknown>;
    return n.class_type === 'ModelSamplingAuraFlow';
  });

  if (!modelSamplingEntry) {
    console.warn('Cannot inject LoRA: ModelSamplingAuraFlow node not found');
    return false;
  }

  const [, modelSamplingNode] = modelSamplingEntry;
  const modelSamplingInputs = (modelSamplingNode as Record<string, unknown>).inputs as Record<string, unknown>;

  // Find what currently feeds into ModelSamplingAuraFlow
  // This could be UNETLoader directly, or an existing LoraLoader chain (e.g., Lightning LoRA)
  const currentModelInput = modelSamplingInputs?.model;
  if (!Array.isArray(currentModelInput)) {
    console.warn('Cannot inject LoRA: ModelSamplingAuraFlow has invalid model input');
    return false;
  }

  const currentModelSourceId = currentModelInput[0] as string;

  // Trace the LoRA chain to find the last LoRA's CLIP output, or use CLIPLoader if no existing LoRAs
  // We need to find what's currently providing CLIP to TextEncode nodes
  let lastLoraClipSourceId = clipLoaderId;
  let lastLoraClipOutputIndex = 0;

  // Check if there's an existing LoRA chain by following model connections back to UNETLoader
  let currentNodeId = currentModelSourceId;
  const loraChain: string[] = [];

  while (currentNodeId !== unetLoaderId) {
    const currentNode = graph[currentNodeId] as Record<string, unknown> | undefined;
    if (!currentNode) break;

    if (currentNode.class_type === 'LoraLoader') {
      loraChain.push(currentNodeId);
      const inputs = currentNode.inputs as Record<string, unknown>;
      const modelInput = inputs?.model;
      if (Array.isArray(modelInput)) {
        currentNodeId = modelInput[0] as string;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // If there's an existing LoRA chain, use the last LoRA's outputs as our starting point
  if (loraChain.length > 0) {
    // The first in the chain is the last LoRA (closest to ModelSamplingAuraFlow)
    lastLoraClipSourceId = loraChain[0];
    lastLoraClipOutputIndex = 1; // LoraLoader CLIP output is index 1
    console.log(`Found existing LoRA chain with ${loraChain.length} LoRA(s), will chain after them`);
  }

  // Find TextEncode nodes - they might use CLIPLoader directly or an existing LoRA's CLIP output
  const textEncodeNodes = Object.entries(graph).filter(([, node]) => {
    const n = node as Record<string, unknown>;
    if (!n.class_type?.toString().startsWith('TextEncode')) return false;
    const inputs = n.inputs as Record<string, unknown>;
    const clipInput = inputs?.clip;
    if (!Array.isArray(clipInput)) return false;
    // Match if connected to CLIPLoader or any LoRA in the chain
    const sourceId = clipInput[0] as string;
    return sourceId === clipLoaderId || loraChain.includes(sourceId);
  });

  // Get the next available node ID
  const existingIds = Object.keys(graph).map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));
  let nextNodeId = Math.max(...existingIds) + 1;

  // Track current model and clip sources
  // Start from the current source feeding ModelSamplingAuraFlow (could be UNETLoader or last LoRA)
  let currentModelSource: [string, number] = [currentModelSourceId, 0];
  let currentClipSource: [string, number] = [lastLoraClipSourceId, lastLoraClipOutputIndex];

  // Create LoraLoaderModelOnly nodes for each LoRA, chaining them in sequence
  // Using LoraLoaderModelOnly because these LoRAs (like Multiple Angles) are model-only
  // and should NOT affect CLIP/text encoding. Affecting CLIP can cause artifacts.
  for (const lora of loras) {
    const loraLoaderNodeId = String(nextNodeId++);

    graph[loraLoaderNodeId] = {
      _meta: { title: `LoRA: ${lora.name}` },
      class_type: 'LoraLoaderModelOnly',
      inputs: {
        model: currentModelSource,
        lora_name: lora.name,
        strength_model: lora.strength,
      },
    };

    // Update model source for next LoRA in chain (or final connection)
    // Note: LoraLoaderModelOnly only outputs model (index 0), no clip output
    currentModelSource = [loraLoaderNodeId, 0];

    console.log(`Injected LoRA '${lora.name}' (model-only) with strength ${lora.strength}`);
  }

  // Rewire ModelSamplingAuraFlow to use final LoRA output
  modelSamplingInputs.model = currentModelSource;

  // TextEncode nodes keep their original CLIP connection (no rewiring needed)
  // since LoraLoaderModelOnly doesn't affect CLIP

  return true;
}

/**
 * Inject one or more LoRAs into a Krea 2 workflow.
 *
 * Krea 2 LoRAs are model-only here. Current Krea 2 templates use direct
 * UNETLoader -> KSampler sampling, but this also supports older graphs where
 * UNETLoader feeds ModelSamplingAuraFlow before the sampler.
 *
 * @param graph - The workflow graph to modify
 * @param loras - Array of LoRA specifications with name and strength
 * @returns true if injection was successful
 */
export function injectKrea2Loras(
  graph: Record<string, unknown>,
  loras: LoraSpec[],
): boolean {
  return injectModelOnlyLoras(graph, loras, 'Krea2');
}

/**
 * Chain model-only LoRA nodes after UNETLoader and rewire all current direct
 * model consumers to the final LoRA output.
 */
function injectModelOnlyLoras(
  graph: Record<string, unknown>,
  loras: LoraSpec[],
  label: string,
): boolean {
  if (loras.length === 0) {
    return true;
  }

  const unetLoaderEntry = Object.entries(graph).find(([, node]) => {
    return (node as Record<string, unknown>).class_type === 'UNETLoader';
  });
  if (!unetLoaderEntry) {
    console.warn(`Cannot inject ${label} LoRA: UNETLoader node not found`);
    return false;
  }
  const [unetLoaderId] = unetLoaderEntry;

  const modelConsumers: { nodeId: string; inputKey: string }[] = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    const inputs = (node as Record<string, unknown>).inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (key === 'model' && Array.isArray(value) && value[0] === unetLoaderId) {
        modelConsumers.push({ nodeId, inputKey: key });
      }
    }
  }
  if (modelConsumers.length === 0) {
    console.warn(`Cannot inject ${label} LoRA: no model consumers of UNETLoader found`);
    return false;
  }

  const existingIds = Object.keys(graph).map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));
  let nextNodeId = Math.max(...existingIds) + 1;

  let currentModelSource: [string, number] = [unetLoaderId, 0];
  for (const lora of loras) {
    const loraLoaderNodeId = String(nextNodeId++);
    graph[loraLoaderNodeId] = {
      _meta: { title: `LoRA: ${lora.name}` },
      class_type: 'LoraLoaderModelOnly',
      inputs: {
        model: currentModelSource,
        lora_name: lora.name,
        strength_model: lora.strength,
      },
    };
    currentModelSource = [loraLoaderNodeId, 0];
    console.log(`Injected ${label} LoRA '${lora.name}' (model-only) with strength ${lora.strength}`);
  }

  for (const { nodeId, inputKey } of modelConsumers) {
    const inputs = (graph[nodeId] as Record<string, unknown>).inputs as Record<string, unknown>;
    inputs[inputKey] = currentModelSource;
  }

  return true;
}

/**
 * Inject one or more LoRAs into an LTX-2.3 workflow.
 *
 * Chains LoraLoaderModelOnly nodes off the UNETLoader (the LTX-2.3 transformer) and
 * rewires every node that consumed the UNETLoader's model output (e.g. CFGGuider) to
 * the end of the chain. LTX-2.3 LoRAs are model-only and do not touch CLIP/text, so
 * only `model` connections are rewired. Works across the LTX i2v/t2v/keyframes graphs
 * (any number of model consumers) and composes with an existing IC-LoRA chain.
 *
 * @param graph - The workflow graph to modify
 * @param loras - Array of LoRA specifications with name and strength
 * @returns true if injection was successful
 */
/**
 * Frame count at/below which LTX-2.3's spatiotemporal VAE decode collapses to a
 * single temporal chunk. LTX's VAE downscales time ~8x, and the template's
 * temporal_tile_length is 16 latent frames, so ~121 pixel frames is the largest
 * clip that fits one chunk. At/below this the spatiotemporal node does no
 * temporal work — it only spends extra on its finer 4x4 spatial tiling — so we
 * swap in the cheaper spatial-only decode. Above it, temporal chunking is
 * required (single-shot decode OOMs / crashes on long clips), so we keep it.
 */
const LTX_SPATIAL_ONLY_DECODE_MAX_FRAMES = 121;

/**
 * Optimize the LTX-2.3 VAE decode node for the requested frame count.
 *
 * The 10Eros templates ship LTXVSpatioTemporalTiledVAEDecode (safe for the full
 * 25-505 frame range). For short clips that is ~30% slower than a spatial-only
 * decode for no benefit, so downgrade to LTXVTiledVAEDecode (3x3 tiles at >=1920
 * output width, else 2x2) when frames <= LTX_SPATIAL_ONLY_DECODE_MAX_FRAMES.
 * Long clips keep the spatiotemporal node untouched.
 *
 * @returns 'spatial' | 'spatiotemporal' | 'none' describing what was applied.
 */
export function optimizeLtxDecode(
  graph: Record<string, unknown>,
  frames: number,
  outputWidth: number,
): 'spatial' | 'spatiotemporal' | 'none' {
  const decodeEntry = Object.entries(graph).find(([, node]) => {
    return (node as Record<string, unknown>).class_type === 'LTXVSpatioTemporalTiledVAEDecode';
  });
  if (!decodeEntry) return 'none';
  if (frames > LTX_SPATIAL_ONLY_DECODE_MAX_FRAMES) return 'spatiotemporal';

  const [decodeId, decodeNode] = decodeEntry as [string, Record<string, unknown>];
  const stInputs = decodeNode.inputs as Record<string, unknown>;
  const tiles = outputWidth >= 1920 ? 3 : 2;
  graph[decodeId] = {
    _meta: { title: 'LTXV Tiled VAE Decode (spatial-only, short clip)' },
    class_type: 'LTXVTiledVAEDecode',
    inputs: {
      vae: stInputs.vae,
      latents: stInputs.latents,
      horizontal_tiles: tiles,
      vertical_tiles: tiles,
      overlap: 6,
      last_frame_fix: stInputs.last_frame_fix ?? false,
      working_device: stInputs.working_device ?? 'auto',
      working_dtype: stInputs.working_dtype ?? 'auto',
    },
  };
  return 'spatial';
}

export function injectLtxLoras(
  graph: Record<string, unknown>,
  loras: LoraSpec[],
): boolean {
  if (loras.length === 0) {
    return true;
  }

  // Find the LTX-2.3 base transformer loader. Most LTX templates load the
  // transformer via UNETLoader; the 10Eros finetune loads a full checkpoint via
  // CheckpointLoaderSimple (MODEL is output 0 for both, so consumers look identical).
  const unetLoaderEntry = Object.entries(graph).find(([, node]) => {
    return (node as Record<string, unknown>).class_type === 'UNETLoader';
  }) ?? Object.entries(graph).find(([, node]) => {
    return (node as Record<string, unknown>).class_type === 'CheckpointLoaderSimple';
  });
  if (!unetLoaderEntry) {
    console.warn('Cannot inject LTX LoRA: no UNETLoader or CheckpointLoaderSimple node found');
    return false;
  }
  const [unetLoaderId] = unetLoaderEntry;

  // Collect every node consuming the UNETLoader model output BEFORE adding any LoRA
  // nodes (otherwise the first injected LoRA would be treated as a consumer of itself).
  const modelConsumers: { nodeId: string; inputKey: string }[] = [];
  for (const [nodeId, node] of Object.entries(graph)) {
    const inputs = (node as Record<string, unknown>).inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (key === 'model' && Array.isArray(value) && value[0] === unetLoaderId) {
        modelConsumers.push({ nodeId, inputKey: key });
      }
    }
  }
  if (modelConsumers.length === 0) {
    console.warn('Cannot inject LTX LoRA: no model consumers of UNETLoader found');
    return false;
  }

  // Next available numeric node id.
  const existingIds = Object.keys(graph).map((id) => parseInt(id, 10)).filter((id) => !isNaN(id));
  let nextNodeId = Math.max(...existingIds) + 1;

  // Chain LoraLoaderModelOnly nodes off the UNETLoader.
  let currentModelSource: [string, number] = [unetLoaderId, 0];
  for (const lora of loras) {
    const loraLoaderNodeId = String(nextNodeId++);
    graph[loraLoaderNodeId] = {
      _meta: { title: `LoRA: ${lora.name}` },
      class_type: 'LoraLoaderModelOnly',
      inputs: {
        model: currentModelSource,
        lora_name: lora.name,
        strength_model: lora.strength,
      },
    };
    currentModelSource = [loraLoaderNodeId, 0];
    console.log(`Injected LTX LoRA '${lora.name}' (model-only) with strength ${lora.strength}`);
  }

  // Rewire all original model consumers to the end of the LoRA chain.
  for (const { nodeId, inputKey } of modelConsumers) {
    const inputs = (graph[nodeId] as Record<string, unknown>).inputs as Record<string, unknown>;
    inputs[inputKey] = currentModelSource;
  }

  return true;
}
