import axios, { AxiosRequestConfig } from 'axios';
import Agent from 'agentkeepalive';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';

const { HttpsAgent } = Agent;

/**
 * Resource types for signed URL requests.
 * - image: Static images (PNG, JPG, WebP) - uses imageId parameter
 * - media: Video and audio files (MP4, WAV, MP3) - uses id parameter
 */
export type AssetResource = 'image' | 'media';

export interface SignedUrlRequest {
  resource: AssetResource;
  jobId: string;
  imageId?: string; // For image resource
  id?: string; // For media resource
  type?: string;
}

interface SignedUrlResponse {
  data?: {
    uploadUrl?: string;
    downloadUrl?: string;
  };
  uploadUrl?: string;
  downloadUrl?: string;
}

// Constants matching automatic-query
const MAX_UPLOAD_RETRIES = 3;
const RETRY_DELAY_MS = 1000;

export class SogniAssetClient {
  private readonly httpsAgent: Agent.HttpsAgent;

  constructor(private readonly config: WorkerConfig) {
    this.httpsAgent = new HttpsAgent({
      maxSockets: 100,
      maxFreeSockets: 20,
      timeout: 60000,
      freeSocketTimeout: 300000,
      ...(config.sogniEnv === 'local' ? { rejectUnauthorized: false } : {}),
    });
  }

  /**
   * Download an asset from Sogni using a signed URL.
   * Supports both direct URLs and signed download requests.
   * Throws on failure so caller can handle the error appropriately.
   */
  async download(req: SignedUrlRequest): Promise<Buffer | null> {
    const { downloadUrl } = await this.fetchSignedUrl(req, 'download');
    if (!downloadUrl) {
      logger.warn('Download URL missing from Sogni response', {
        jobId: req.jobId,
        resource: req.resource,
      });
      throw new Error('Download URL missing from Sogni response');
    }
    try {
      const response = await axios.get<ArrayBuffer>(downloadUrl, {
        responseType: 'arraybuffer',
        timeout: this.config.downloadTimeoutMs,
        httpsAgent: this.httpsAgent,
      });
      return Buffer.from(response.data);
    } catch (error) {
      const axiosError = error as { response?: { status?: number; statusText?: string }; message?: string };
      const status = axiosError.response?.status;
      const statusText = axiosError.response?.statusText || '';
      const errorMsg = status
        ? `Download failed: ${status} ${statusText}`
        : `Download failed: ${axiosError.message || 'Unknown error'}`;

      logger.warn('Failed to download asset from Sogni', {
        error: errorMsg,
        jobId: req.jobId,
        resource: req.resource,
      });
      throw new Error(errorMsg);
    }
  }

  /**
   * Upload an artifact to Sogni via signed URL.
   * Implements retry logic matching automatic-query behavior.
   *
   * @param resource - The resource type ('image' or 'media')
   * @param payload - Upload details including buffer and metadata
   */
  async upload(
    resource: AssetResource,
    payload: {
      jobId: string;
      imageId?: string; // For image resource
      id?: string; // For media resource
      buffer: Buffer;
      contentType: string;
      artifactType: string;
    },
  ): Promise<boolean> {
    const startTime = Date.now();
    const isPreview = payload.artifactType === 'preview';

    // Previews should always be JPEG (matching automatic-query behavior)
    const effectiveContentType = isPreview ? 'image/jpeg' : payload.contentType;

    // Log preview uploads for debugging
    if (isPreview) {
      logger.info(`[PREVIEW-UPLOAD] Starting ${resource} upload: jobId=${payload.jobId}, imageId=${payload.imageId}, size=${payload.buffer.length} bytes, contentType=${effectiveContentType}`);
    }

    const attemptUpload = async (retriesLeft: number): Promise<boolean> => {
      try {
        if (isPreview) {
          logger.info(`[PREVIEW-UPLOAD] Fetching signed URL for ${payload.jobId}...`);
        }

        const { uploadUrl } = await this.fetchSignedUrl(
          {
            resource,
            jobId: payload.jobId,
            imageId: payload.imageId,
            id: payload.id,
            type: payload.artifactType,
          },
          'upload',
        );

        if (!uploadUrl) {
          logger.warn('Upload URL missing from Sogni response', {
            jobId: payload.jobId,
            resource,
            type: payload.artifactType,
            imageId: payload.imageId,
          });
          return false;
        }

        if (isPreview) {
          logger.info(`[PREVIEW-UPLOAD] Got signed URL for ${payload.jobId}, uploading ${payload.buffer.length} bytes as ${effectiveContentType}...`);
        }

        await axios.put(uploadUrl, payload.buffer, {
          headers: {
            'Content-Type': effectiveContentType,
            'Content-Length': payload.buffer.length,
          },
          timeout: this.config.artifactUploadTimeoutMs,
          httpsAgent: this.httpsAgent,
        });

        const duration = ((Date.now() - startTime) / 1000).toFixed(2);

        if (isPreview) {
          logger.info(`[PREVIEW-UPLOAD] Upload complete for ${payload.jobId} in ${duration}s`);
        } else if (Number(duration) > 3) {
          // Only log non-preview uploads if they take longer than 3 seconds (matching automatic-query)
          logger.info(`Asset upload to Sogni ${payload.artifactType} ${payload.jobId} took ${duration}s`);
        }

        return true;
      } catch (error) {
        const errorMessage = (error as Error).message;

        if (isPreview) {
          logger.warn(`[PREVIEW-UPLOAD] Failed for ${payload.jobId}: ${errorMessage}`);
        }

        // Don't retry preview uploads (they are optional and frequently requested)
        if (retriesLeft > 0 && !isPreview) {
          logger.warn(
            `Retrying upload for ${payload.artifactType} ${payload.jobId}. Attempts left: ${retriesLeft}`,
            { error: errorMessage }
          );
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
          return attemptUpload(retriesLeft - 1);
        }

        if (!isPreview) {
          logger.error(
            `Failed to upload ${payload.artifactType} ${payload.jobId} after ${MAX_UPLOAD_RETRIES} attempts`,
            { error: errorMessage }
          );
        }
        return false;
      }
    };

    return attemptUpload(MAX_UPLOAD_RETRIES);
  }

  /**
   * Fetch a signed URL for upload or download.
   * Image endpoints use imageId, media endpoints use id.
   */
  private async fetchSignedUrl(
    req: SignedUrlRequest,
    op: 'download' | 'upload',
  ): Promise<{ uploadUrl?: string; downloadUrl?: string }> {
    const url = `${this.config.sogniHosts.api}/v1/${req.resource}/${op}Url`;

    // Build request body based on resource type
    const data: Record<string, string | undefined> = {
      type: req.type,
      jobId: req.jobId,
    };

    // Image endpoints use imageId, media endpoints use id
    if (req.resource === 'image') {
      data.imageId = req.imageId;
    } else {
      data.id = req.id;
    }

    const config: AxiosRequestConfig = {
      method: 'GET',
      url,
      headers: { 'Content-Type': 'application/json' },
      data,
      timeout: 10000,
      httpsAgent: this.httpsAgent,
    };

    const response = await axios.request<SignedUrlResponse>(config);

    // Handle both response formats (nested data or flat)
    const responseData = response.data.data || response.data;
    return {
      uploadUrl: responseData.uploadUrl,
      downloadUrl: responseData.downloadUrl,
    };
  }
}
