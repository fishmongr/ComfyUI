import fs from 'node:fs/promises';
import path from 'node:path';
import { SogniJobPayload, AssetReference } from '../types.js';
import { SogniAssetClient, AssetResource } from '../sogni/assets.js';
import { AssetMap } from '../workflows/builder.js';
import { httpClient } from '../utils/httpClient.js';

interface DownloadPlan {
  key: string;
  ref: AssetReference;
}


export class JobAssetManager {
  private readonly rootDir: string;

  constructor(private readonly sogniAssets: SogniAssetClient, baseDir?: string) {
    this.rootDir = baseDir || path.resolve(process.cwd(), 'downloads', 'comfy-assets');
  }

  async prepare(job: SogniJobPayload): Promise<AssetMap> {
    const jobDir = path.join(this.rootDir, job.jobID);
    await fs.mkdir(jobDir, { recursive: true });
    const assets: AssetMap = {};

    // All explicitly listed assets are required - fail if any cannot be downloaded
    for (const plan of this.buildPlan(job)) {
      const targetPath = path.join(
        jobDir,
        plan.ref.filename || `${plan.key}-${Date.now()}`,
      );
      const { buffer, error } = await this.resolveBuffer(job, plan.ref);
      if (!buffer) {
        const reason = error ? `: ${error}` : '';
        throw new Error(`Asset '${plan.key}' could not be downloaded${reason}`);
      }
      await fs.writeFile(targetPath, buffer);
      assets[plan.key] = { path: targetPath };
    }
    return assets;
  }

  private buildPlan(job: SogniJobPayload): DownloadPlan[] {
    const refs: AssetReference[] = job.assets || [];
    return refs.map((ref: AssetReference) => ({
      key: ref.jobField || ref.type,
      ref,
    }));
  }

  /**
   * Resolve an asset reference to a buffer.
   * Returns { buffer, error } where buffer is null on failure and error contains the reason.
   */
  private async resolveBuffer(
    job: SogniJobPayload,
    ref: AssetReference
  ): Promise<{ buffer: Buffer | null; error?: string }> {
    try {
      if (ref.localPath) {
        const buffer = await fs.readFile(ref.localPath);
        return { buffer };
      }
      if (ref.url) {
        const response = await httpClient.get<ArrayBuffer>(ref.url, {
          responseType: 'arraybuffer',
          timeout: 60000,
        });
        return { buffer: Buffer.from(response.data) };
      }

      const resource = this.mapResource(ref.type);
      const assetId = ref.metadata?.assetId as string | undefined;

      // Use imageId for image resources, id for media resources
      const buffer = resource === 'image'
        ? await this.sogniAssets.download({
            resource,
            jobId: job.jobID,
            imageId: assetId,
            type: ref.signedDownloadType || ref.type,
          })
        : await this.sogniAssets.download({
            resource,
            jobId: job.jobID,
            id: assetId,
            type: ref.signedDownloadType || ref.type,
          });

      if (!buffer) {
        return { buffer: null, error: 'Download returned empty response' };
      }
      return { buffer };
    } catch (err) {
      return { buffer: null, error: (err as Error).message };
    }
  }

  /**
   * Map asset types to API resource endpoints.
   * - image: Static images (PNG, JPG, WebP)
   * - media: Video and audio files
   */
  private mapResource(type: string): AssetResource {
    switch (type) {
      case 'image':
        return 'image';

      case 'video':
      case 'audio':
        return 'media';

      default:
        // Default to image for unknown types (backwards compatible)
        return 'image';
    }
  }
}
