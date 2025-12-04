import axios, { AxiosRequestConfig } from 'axios';
import Agent from 'agentkeepalive';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';

const { HttpsAgent } = Agent;

export type AssetResource = 'image' | 'video' | 'asset';

export interface SignedUrlRequest {
  resource: AssetResource;
  jobId: string;
  imageId?: string;
  assetId?: string;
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
   */
  async download(req: SignedUrlRequest): Promise<Buffer | null> {
    try {
      const { downloadUrl } = await this.fetchSignedUrl(req, 'download');
      if (!downloadUrl) {
        logger.warn('Download URL missing from Sogni response', {
          jobId: req.jobId,
          resource: req.resource,
        });
        return null;
      }
      const response = await axios.get<ArrayBuffer>(downloadUrl, {
        responseType: 'arraybuffer',
        timeout: this.config.downloadTimeoutMs,
        httpsAgent: this.httpsAgent,
      });
      return Buffer.from(response.data);
    } catch (error) {
      logger.warn('Failed to download asset from Sogni', {
        error: (error as Error).message,
        jobId: req.jobId,
        resource: req.resource,
      });
      return null;
    }
  }

  /**
   * Upload an artifact to Sogni via signed URL.
   * Implements retry logic matching automatic-query behavior.
   *
   * @param resource - The resource type ('video', 'image', or 'asset')
   * @param payload - Upload details including buffer and metadata
   */
  async upload(
    resource: AssetResource,
    payload: {
      jobId: string;
      imageId?: string;
      buffer: Buffer;
      contentType: string;
      artifactType: string;
    },
  ): Promise<boolean> {
    const startTime = Date.now();

    const attemptUpload = async (retriesLeft: number): Promise<boolean> => {
      try {
        const { uploadUrl } = await this.fetchSignedUrl(
          {
            resource,
            jobId: payload.jobId,
            imageId: payload.imageId,
            type: payload.artifactType,
          },
          'upload',
        );

        if (!uploadUrl) {
          logger.warn('Upload URL missing from Sogni response', {
            jobId: payload.jobId,
            resource,
            type: payload.artifactType,
          });
          return false;
        }

        await axios.put(uploadUrl, payload.buffer, {
          headers: {
            'Content-Type': payload.contentType,
            'Content-Length': payload.buffer.length,
          },
          timeout: this.config.artifactUploadTimeoutMs,
          httpsAgent: this.httpsAgent,
        });

        const duration = ((Date.now() - startTime) / 1000).toFixed(2);
        // Only log if upload takes longer than 3 seconds (matching automatic-query)
        if (Number(duration) > 3 && payload.artifactType !== 'preview') {
          logger.info(`Asset upload to Sogni ${payload.artifactType} ${payload.jobId} took ${duration}s`);
        }

        return true;
      } catch (error) {
        const errorMessage = (error as Error).message;

        // Don't retry preview uploads (they are optional and frequently requested)
        if (retriesLeft > 0 && payload.artifactType !== 'preview') {
          logger.warn(
            `Retrying upload for ${payload.artifactType} ${payload.jobId}. Attempts left: ${retriesLeft}`,
            { error: errorMessage }
          );
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
          return attemptUpload(retriesLeft - 1);
        }

        logger.error(
          `Failed to upload ${payload.artifactType} ${payload.jobId} after ${MAX_UPLOAD_RETRIES} attempts`,
          { error: errorMessage }
        );
        return false;
      }
    };

    return attemptUpload(MAX_UPLOAD_RETRIES);
  }

  /**
   * Fetch a signed URL for upload or download.
   * Matches the API format used by automatic-query.
   */
  private async fetchSignedUrl(
    req: SignedUrlRequest,
    op: 'download' | 'upload',
  ): Promise<{ uploadUrl?: string; downloadUrl?: string }> {
    const url = `${this.config.sogniHosts.api}/v1/${req.resource}/${op}Url`;

    const config: AxiosRequestConfig = {
      method: 'GET',
      url,
      headers: { 'Content-Type': 'application/json' },
      data: {
        type: req.type,
        jobId: req.jobId,
        imageId: req.imageId,
      },
      timeout: 10000,
      httpsAgent: this.httpsAgent,
    };

    const response = await axios.request<SignedUrlResponse>(config);

    // Handle both response formats (nested data or flat)
    const data = response.data.data || response.data;
    return {
      uploadUrl: data.uploadUrl,
      downloadUrl: data.downloadUrl,
    };
  }
}

