/**
 * Workflow IDs matching the Sogni API format.
 * These correspond to entries in the worker config endpoint.
 *
 * Video Workflows (Wan 2.2):
 * - LightX2V versions use 4-step LoRA distillation for faster generation.
 * - Non-LightX2V versions use full 20-step sampling for higher quality.
 *
 * Image Workflows:
 * - z_image_turbo_bf16: Fast text-to-image (6B params, 16GB+ VRAM)
 * - dark_beast_z_image_turbo_v9_bf16: Dark Beast Z-Image Turbo v9 community fine-tune (16GB+ VRAM)
 * - krea2_identity_edit_v1_2: Krea 2 Turbo identity-preserving image editing LoRA (16GB+ VRAM)
 * - krea2_identity_edit_sogni_v0_3_alpha: Sogni-trained Krea 2 identity edit v0.3 Alpha (16GB+ VRAM)
 * - dark_beast_krea2_fp8: Dark Beast KREA 2 黑兽 community fine-tune (16GB+ VRAM)
 * - dark_beast_krea2_identity_edit_v1_2: Dark Beast KREA 2 identity edit with Krea2 Identity LoRA (16GB+ VRAM)
 * - one_obsession_v22_fp16: One Obsession v22 Illustrious checkpoint (16GB+ VRAM)
 * - flux2_dev_fp8: High-quality text/image-to-image (FP8 quantized, 24GB+ VRAM)
 * - qwen_image_edit_2511_fp8: Image editing with natural language (24GB+ VRAM)
 * - qwen_image_edit_2511_fp8_lightning: Fast 4-step image editing with LoRA (24GB+ VRAM)
 * - qwen_image_2512_fp8: High-quality T2I with enhanced realism (16GB+ VRAM)
 * - qwen_image_2512_fp8_lightning: Fast 4-step T2I with Lightning LoRA (16GB+ VRAM)
 *
 * Note: Multi-angle workflows (character turnaround, scene perspectives) use qwen_image_edit_2511_fp8
 * with layered latent generation (variant: multi-angle-character, multi-angle-scene)
 *
 * FLUX.1 Image Workflows (migrated from Forge worker):
 * - flux1-schnell-fp8: Fast 4-step text-to-image (16GB+ VRAM)
 * - chroma-v.46-flash_fp8: Fast 10-step high-quality text-to-image (16GB+ VRAM)
 * - chroma-v48-detail-svd_fp8: High-detail 20-step text-to-image (16GB+ VRAM)
 * - chroma1-hd_fp8_scaled: Final Chroma1-HD high-resolution text-to-image (16GB+ VRAM)
 * - flux1-krea-dev_fp8_scaled: Premium high-quality text-to-image (16GB+ VRAM)
 */
export type WorkflowId =
  // Video: Wan 2.2 LightX2V (4-step LoRA distillation)
  | 'wan_v2.2-14b-fp8_t2v_lightx2v'
  | 'wan_v2.2-14b-fp8_i2v_lightx2v'
  | 'wan_v2.2-14b-fp8_s2v_lightx2v'
  | 'wan_v2.2-14b-fp8_animate-move_lightx2v'
  | 'wan_v2.2-14b-fp8_animate-replace_lightx2v'
  // Video: Wan 2.2 Full (20-step, no LoRA)
  | 'wan_v2.2-14b-fp8_t2v'
  | 'wan_v2.2-14b-fp8_i2v'
  | 'wan_v2.2-14b-fp8_s2v'
  // Video: LTX-2.3 (22B parameter model, 24GB+ VRAM)
  | 'ltx23-22b-fp8_t2v_distilled'
  | 'ltx23-22b-fp8_i2v_distilled'
  | 'ltx23-22b-fp8_a2v_distilled'
  | 'ltx23-22b-fp8_ia2v_distilled'
  // Video: LTX-2.3 Dev (22B non-distilled, 32GB+ VRAM)
  | 'ltx23-22b-fp8_t2v_dev'
  | 'ltx23-22b-fp8_i2v_dev'
  | 'ltx23-22b-fp8_a2v_dev'
  | 'ltx23-22b-fp8_ia2v_dev'
  | 'ltx23-22b-fp8_v2v_distilled'
  | 'ltx23-22b-fp8_v2v_dev'
  // Video: LTX-2.5 official INT8 ConvRot checkpoints
  | 'ltx25-22b-int8_t2v_distilled'
  | 'ltx25-22b-int8_i2v_distilled'
  | 'ltx25-22b-int8_a2v_distilled'
  | 'ltx25-22b-int8_ia2v_distilled'
  | 'ltx25-22b-int8_t2v_dev'
  | 'ltx25-22b-int8_i2v_dev'
  | 'ltx25-22b-int8_a2v_dev'
  | 'ltx25-22b-int8_ia2v_dev'
  | 'ltx25-22b-int8_v2v_distilled'
  | 'ltx25-22b-int8_v2v_dev'
  // Video: LTX-2.3 10Eros v1.4 finetune (uncensored i2v, full fp8mixed checkpoint, 32GB+ VRAM)
  | 'ltx23-22b-10eros-v1.4-fp8mixed_i2v'
  // Video: MiniMax H3 FL2VA pruned FP8 (initially 32GB+ VRAM)
  | 'minimax-h3-fl2va-fp8_t2v'
  | 'minimax-h3-fl2va-fp8_i2v'
  | 'minimax-h3-fl2va-fp8_flf2v'
  // Video: MiniMax H3 Turbo - same FL2VA checkpoint plus the 4-step turbo LoRA,
  // defaulting to ER-SDE while ModelSamplingAV carries audio on its native schedule.
  | 'minimax-h3-fl2va-fp8_t2v_turbo'
  | 'minimax-h3-fl2va-fp8_i2v_turbo'
  | 'minimax-h3-fl2va-fp8_flf2v_turbo'
  // Video: MiniMax H3 REF2VA pruned FP8 (separate checkpoint, 32GB+ VRAM)
  // Reference-to-video: 1-9 reference images guide identity/style/setting.
  // References are guidance, not keyframes - nothing is pinned to a frame index.
  | 'minimax-h3-ref2va-fp8_r2v'
  // Image: Z-Image BF16 models (16GB+ VRAM)
  // Uses templateVariant='i2i' for image-to-image, default is t2i
  | 'z_image_bf16'
  | 'z_image_turbo_bf16'
  // Image: Krea 2 Turbo FP8 (16GB+ VRAM, distilled 8-step DiT, Qwen3-VL-4B text encoder)
  // Uses templateVariant='i2i' for image-to-image, default is t2i
  | 'krea2_turbo_fp8_scaled'
  // Image: Krea 2 Identity Edit v1.2 (16GB+ VRAM, Krea2Edit nodes + LoRA)
  // Uses contextImage1 as the source/scene and contextImage2 as the optional person/reference.
  | 'krea2_identity_edit_v1_2'
  | 'krea2_identity_edit_sogni_v0_3_alpha'
  | 'dark_beast_krea2_identity_edit_v1_2'
  // Image: Dark Beast community fine-tunes + One Obsession checkpoint (16GB+ VRAM)
  // Use templateVariant='i2i' for image-to-image, default is t2i
  | 'dark_beast_z_image_turbo_v9_bf16'
  | 'dark_beast_krea2_fp8'
  | 'one_obsession_v22_fp16'
  // Image: Flux.2 Dev FP8 (24GB+ VRAM, FP8 quantized)
  // Uses templateVariant='context-1ref', 'context-2ref', 'context-3ref' for context images
  | 'flux2_dev_fp8'
  // Image: Qwen Image Edit 2511 FP8 (24GB+ VRAM)
  // Image editing with natural language prompts
  // Full version uses 20 steps, lightning uses 4-step LoRA for fast switching
  | 'qwen_image_edit_2511_fp8'
  | 'qwen_image_edit_2511_fp8_lightning'
  // Image: Qwen Image 2512 FP8 (16GB+ VRAM)
  // High-quality text-to-image with enhanced realism
  // Note: Multi-angle workflows use qwen_image_edit_2511_fp8 with variants
  | 'qwen_image_2512_fp8'
  | 'qwen_image_2512_fp8_lightning'
  // Image: FLUX.1 models (migrated from Forge worker, 16GB+ VRAM)
  // Fast text-to-image models based on FLUX.1 architecture
  | 'flux1-schnell-fp8'
  | 'chroma-v.46-flash_fp8'
  | 'chroma-v48-detail-svd_fp8'
  | 'chroma1-hd_fp8_scaled'
  | 'flux1-krea-dev_fp8_scaled'
  // Image: NVIDIA RTX Video Super Resolution (any RTX GPU, ~2.4GB VRAM at 8K)
  // Pure upscaler - no weights, no prompt, no diffusion. Requires the `ngx`
  // driver capability and the nvidia-vfx SDK baked into the worker image.
  | 'rtx_vsr_pro'
  // Audio: ACE-Step 1.5 (8GB+ VRAM)
  // High-fidelity music generation with 4B LM composer
  | 'ace_step_1.5_sft'
  // Audio: ACE-Step 1.5 Turbo (8GB+ VRAM)
  // Fast music generation in 4-16 steps, no CFG support
  | 'ace_step_1.5_turbo'
  // Audio: ACE-Step 1.5 XL (20GB+ VRAM)
  // 4B DiT variants using the same 4B LM composer
  | 'ace_step_1.5_xl_sft'
  | 'ace_step_1.5_xl_turbo';

export interface AssetReference {
  type: 'image' | 'video' | 'audio';
  url?: string;
  /** The type to use when requesting a signed download URL from the API */
  signedDownloadType?: string;
  filename?: string;
  localPath?: string;
  jobField?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowParameters {
  width: number;
  height: number;
  frames: number;
  fps?: number;
  durationSeconds?: number;
  seed?: number;
  shift?: number;
  steps?: number;
  negativePrompt?: string;
  positivePrompt?: string;
  guidance?: number;
  cfg?: number; // CFG scale for image models
  sampler?: string; // Sampler name (e.g., 'res_multistep', 'euler')
  scheduler?: string; // Scheduler name (e.g., 'simple', 'normal')
  vae?: string; // VAE filename for workflows that expose a VAE choice
  teacacheThreshold?: number; // TeaCache optimization threshold (0.0 = disabled, 0.15 for T2V, 0.2 for I2V)
  identityGuidanceScale?: number; // ID-LoRA identity guidance scale (0=disabled, default 3.0)
  interpolation?: 'film' | 'rife' | 'none';
  crf?: number;
  templateVariant?: string;
  motionPreset?: string;
  lightning?: boolean; // Use 4-step LoRA for faster generation (default: true)
  // Image-to-image parameters (matching automatic-query)
  strength?: number; // Denoising strength for img2img (0.0-1.0, default 1.0 = full regeneration)
  // Guide image parameters (startingImage)
  hasStartingImage?: boolean; // Whether a starting image is provided for img2img
  // Context/reference image parameters (for Flux.2 Dev and Qwen Image Edit)
  hasContextImage1?: boolean; // Whether first context image is provided
  hasContextImage2?: boolean; // Whether second context image is provided
  hasContextImage3?: boolean; // Whether third context image is provided
  hasContextImage4?: boolean; // Whether fourth context image is provided
  hasContextImage5?: boolean; // Whether fifth context image is provided
  hasContextImage6?: boolean; // Whether sixth context image is provided
  contextMethod?: 'offset' | 'index' | 'uxo/uno'; // Multi-reference blending method
  contextSizing?: string; // Optional sizing mode for context images
  contextReduce?: boolean; // Whether to reduce context image size
  groundingPx?: number; // Krea 2 Identity Edit grounding resolution for Qwen3-VL image encoding
  refBoost?: number; // Krea 2 Identity Edit reference-fidelity dial
  refBoostA?: number; // Krea 2 Identity Edit first-reference/scene fidelity dial
  // LoRA ID for runtime downloading (feature LoRAs only)
  // Worker fetches LoRA config and downloads if needed before job execution
  loraId?: string;
  // Optional LoRAs for Qwen Image Edit 2511 workflows
  // Arrays allow multiple LoRAs to be chained in sequence
  // Example: loras: ['multiple-angles-lora.safetensors'], loraStrengths: [0.9]
  loras?: string[]; // Array of LoRA filenames to load (must be in models/loras/)
  // Array of LoRA strengths (default 1.0). Most workflows clamp to 0-2.
  // Krea 2 workflows clamp to -100..100: the Krea 2 slider LoRAs are bipolar,
  // so a negative strength is the inverse effect, not "off". Per-LoRA ranges
  // come from the API LoRA catalog and are enforced before the job reaches here.
  // Zero-strength entries are discarded before any LoRA asset is resolved.
  loraStrengths?: number[];
  // Audio/video start parameters (in seconds)
  audioStart?: number; // Start time in audio file (seconds)
  audioDuration?: number; // Duration of audio to use (seconds)
  videoStart?: number; // Start time in video file (seconds) - converted to frames in builder
  // Frame trimming for seamless video stitching
  trimEndFrame?: boolean; // Trim last frame from output video
  generateAudio?: boolean; // For audio-capable video workflows, false strips audio before upload
  [key: string]: unknown;
}

/**
 * Job timings for analytics.
 * Matches the automatic-query worker format.
 */
export interface JobTimings {
  assetDownload: number;
  modelInit: number;
  inference: number;
  safeContent: number;
  assetUpload: number;
  other: number;
}

/** Output format for generated media */
export type OutputFormat = 'png' | 'jpg' | 'webp' | 'mp3' | 'wav' | 'flac';

/** @deprecated Use OutputFormat instead */
export type ImageOutputFormat = OutputFormat;

export interface SogniJobPayload {
  jobID: string;
  imageId?: string;
  workflowId: WorkflowId;
  clientParams: WorkflowParameters;
  assets?: AssetReference[];
  previews?: number;
  cancelToken?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
  /** True for socket-assigned worker validation/priming jobs. */
  isTest?: boolean;
  disableSafety?: boolean;
  /** Output format for images - 'jpg' (default), 'png', or 'webp' */
  outputFormat?: ImageOutputFormat;
  /** Preserve prompt/workflow metadata in image exports. Defaults to true. */
  embedPromptMetadata?: boolean;
  /** Enable TeaCache optimization for Wan22 t2v and i2v workflows (default: false) */
  teaCache?: boolean;
  /**
   * Whether main/index.ts sent 'initiatingModel' for this job.
   * Set by main/index.ts when the workflow differs from the currently loaded one.
   * Used by jobRunner.ts to ensure 'jobStarted' is sent after model init completes,
   * even if currentlyLoadedWorkflow changes due to another job completing first.
   * This fixes a race condition where main/index.ts sends 'initiatingModel' but
   * jobRunner.ts determines needsModelInit=false (because another job updated the state),
   * causing 'jobStarted' to never be sent.
   */
  sentInitiatingModel?: boolean;
}

export interface JobLifecycleEvent {
  jobID: string;
  imageId?: string;
  promptId?: string;
  clientId: string;
}

export interface ArtifactUploadRequest {
  jobId: string;
  imageId?: string; // For image resources
  id?: string; // For media resources
  type: 'media' | 'image' | 'preview';
  mimeType: string;
  data: Buffer;
  filename: string;
}

/**
 * Full job result payload sent to Sogni.
 * Matches the automatic-query worker format.
 */
export interface JobResultPayload {
  jobID: string;
  imgID?: string;
  performedStepCount: number;
  lastSeed: number;
  userCanceled: boolean;
  triggeredNSFWFilter: boolean;
  timings: JobTimings;
  prompt_id?: string;
  artifacts?: Array<{
    nodeId: string;
    file: string;
    success: boolean;
  }>;
}

/**
 * Checks if a workflow produces video output.
 * Used to disable image-specific features like NSFW detection.
 */
export function isVideoWorkflow(workflowId: WorkflowId): boolean {
  return workflowId.startsWith('wan_') ||
    workflowId.startsWith('ltx23-') ||
    workflowId.startsWith('ltx25-') ||
    workflowId.startsWith('minimax-h3-');
}

/**
 * Checks if a workflow produces image output.
 * Used to enable image-specific features like NSFW detection.
 */
export function isImageWorkflow(workflowId: WorkflowId): boolean {
  // Image workflow IDs don't have suffixes - t2i/i2i/edit are template variants
  // Note: Multi-angle workflows use qwen_image_edit_2511_fp8 with variants
  return workflowId === 'z_image_bf16' ||
    workflowId === 'z_image_turbo_bf16' ||
    workflowId === 'krea2_turbo_fp8_scaled' ||
    workflowId === 'krea2_identity_edit_v1_2' ||
    workflowId === 'krea2_identity_edit_sogni_v0_3_alpha' ||
    workflowId === 'dark_beast_krea2_identity_edit_v1_2' ||
    workflowId === 'dark_beast_z_image_turbo_v9_bf16' ||
    workflowId === 'dark_beast_krea2_fp8' ||
    workflowId === 'one_obsession_v22_fp16' ||
    workflowId === 'flux2_dev_fp8' ||
    // Qwen Image Edit 2511 (also handles multi-angle variants)
    workflowId === 'qwen_image_edit_2511_fp8' ||
    workflowId === 'qwen_image_edit_2511_fp8_lightning' ||
    // Qwen Image 2512
    workflowId === 'qwen_image_2512_fp8' ||
    workflowId === 'qwen_image_2512_fp8_lightning' ||
    // FLUX.1 models (migrated from Forge worker)
    workflowId === 'flux1-schnell-fp8' ||
    workflowId === 'chroma-v.46-flash_fp8' ||
    workflowId === 'chroma-v48-detail-svd_fp8' ||
    workflowId === 'chroma1-hd_fp8_scaled' ||
    workflowId === 'flux1-krea-dev_fp8_scaled' ||
    // NVIDIA RTX Video Super Resolution (upscaler)
    workflowId === 'rtx_vsr_pro';
}

/**
 * Checks if a workflow is a pure upscaler: an existing image is enlarged with
 * no prompt, no sampler and no seed. Such graphs cannot carry the generation
 * metadata (prompt + steps + seed) that `validateMetadata` requires, so they
 * are exempt from that check.
 */
export function isUpscaleWorkflow(workflowId: WorkflowId): boolean {
  return workflowId === 'rtx_vsr_pro';
}

/**
 * Checks if a workflow uses the Krea 2 Identity Edit LoRA flow.
 */
export function isKrea2IdentityEditWorkflow(workflowId: WorkflowId): boolean {
  return workflowId === 'krea2_identity_edit_v1_2' ||
    workflowId === 'krea2_identity_edit_sogni_v0_3_alpha' ||
    workflowId === 'dark_beast_krea2_identity_edit_v1_2';
}

/**
 * Checks if a workflow produces audio output.
 */
export function isAudioWorkflow(workflowId: WorkflowId): boolean {
  return workflowId.startsWith('ace_step_');
}

/**
 * Checks if a workflow is a Qwen Image Edit workflow.
 * Used to select appropriate template variants and parameters.
 */
export function isQwenImageEditWorkflow(workflowId: WorkflowId): boolean {
  return workflowId === 'qwen_image_edit_2511_fp8' ||
    workflowId === 'qwen_image_edit_2511_fp8_lightning';
}

/**
 * Checks if a workflow is a Qwen Image 2512 workflow.
 * Used to select appropriate template variants and parameters.
 * Note: Multi-angle workflows use qwen_image_edit_2511_fp8 with variants.
 */
export function isQwenImage2512Workflow(workflowId: WorkflowId): boolean {
  return workflowId === 'qwen_image_2512_fp8' ||
    workflowId === 'qwen_image_2512_fp8_lightning';
}
