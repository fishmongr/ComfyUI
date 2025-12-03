/**
 * Workflow IDs matching the Sogni API format.
 * These correspond to entries in the worker config endpoint.
 *
 * Lightning versions use 4-step LoRA distillation for faster generation.
 * Non-lightning versions use full 20-step sampling for higher quality.
 */
export type WorkflowId =
  // Lightning (4-step LoRA distillation)
  | 'wan_v2.2-14b-fp8-lightning_text-to-video'
  | 'wan_v2.2-14b-fp8-lightning_image-to-video'
  | 'wan_v2.2-14b-fp8-lightning_sound-to-video'
  | 'wan_v2.2-14b-fp8-lightning_animate-move'
  | 'wan_v2.2-14b-fp8-lightning_animate-replace'
  // Full (20-step, no LoRA)
  | 'wan_v2.2-14b-fp8_text-to-video'
  | 'wan_v2.2-14b-fp8_image-to-video'
  | 'wan_v2.2-14b-fp8_sound-to-video'
  | 'wan_v2.2-14b-fp8_animate-move'
  | 'wan_v2.2-14b-fp8_animate-replace';

export interface AssetReference {
  type: 'image' | 'video' | 'audio' | 'motion' | 'mask' | 'camera';
  url?: string;
  signedDownloadType?: 'image' | 'video' | 'asset';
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
  interpolation?: 'film' | 'rife' | 'none';
  crf?: number;
  templateVariant?: string;
  motionPreset?: string;
  lightning?: boolean; // Use 4-step LoRA for faster generation (default: true)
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
  disableSafety?: boolean;
}

export interface JobLifecycleEvent {
  jobID: string;
  imageId?: string;
  promptId?: string;
  clientId: string;
}

export interface ArtifactUploadRequest {
  jobId: string;
  imageId?: string;
  type: 'video' | 'image' | 'preview' | 'metadata';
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
  // All WAN workflows produce video
  return workflowId.startsWith('wan_');
}
