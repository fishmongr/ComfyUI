/**
 * Workflow IDs matching the Sogni API format.
 * These correspond to entries in the worker config endpoint.
 */
export type WorkflowId =
  | 'wan/v2.2-14b/text-to-video'
  | 'wan/v2.2-14b/image-to-video'
  | 'wan/v2.2-14b/sound-to-video'
  | 'wan/v2.2-14b/animate/move'
  | 'wan/v2.2-14b/animate/replace';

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
  [key: string]: unknown;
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

