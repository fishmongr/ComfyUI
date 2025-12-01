import axios, { AxiosRequestConfig } from 'axios';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';

export type AssetResource = 'image' | 'video' | 'asset';
export interface SignedUrlRequest {
  resource: AssetResource;
  jobId: string;
  assetId?: string;
  type?: string;
}

interface SignedUrlResponse {
  uploadUrl?: string;
  downloadUrl?: string;
}

export class SogniAssetClient {
  constructor(private readonly config: WorkerConfig) {}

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

  async upload(
    resource: AssetResource,
    payload: {
      jobId: string;
      buffer: Buffer;
      contentType: string;
      artifactType: string;
    },
  ): Promise<boolean> {
    try {
      const { uploadUrl } = await this.fetchSignedUrl(
        { resource, jobId: payload.jobId, type: payload.artifactType },
        'upload',
      );
      if (!uploadUrl) {
        logger.warn('Upload URL missing from Sogni response', payload);
        return false;
      }
      await axios.put(uploadUrl, payload.buffer, {
        headers: {
          'Content-Type': payload.contentType,
          'Content-Length': payload.buffer.length,
        },
        timeout: this.config.artifactUploadTimeoutMs,
      });
      return true;
    } catch (error) {
      logger.error('Failed to upload artifact to Sogni', {
        error: (error as Error).message,
        jobId: payload.jobId,
        resource,
      });
      return false;
    }
  }

  private async fetchSignedUrl(
    req: SignedUrlRequest,
    op: 'download' | 'upload',
  ): Promise<SignedUrlResponse> {
    const url = `${this.config.sogniHosts.api}/v1/${req.resource}/${op}Url`;
    const config: AxiosRequestConfig = {
      method: 'GET',
      url,
      headers: { 'Content-Type': 'application/json' },
      data: {
        jobId: req.jobId,
        assetId: req.assetId,
        type: req.type,
      },
    };
    const response = await axios.request<SignedUrlResponse>(config);
    return response.data;
  }
}

