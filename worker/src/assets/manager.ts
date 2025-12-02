import fs from 'node:fs/promises';
import path from 'node:path';
import axios from 'axios';
import { SogniJobPayload, AssetReference } from '../types.js';
import { SogniAssetClient, AssetResource } from '../sogni/assets.js';
import { logger } from '../logger.js';
import { AssetMap } from '../workflows/builder.js';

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

    for (const plan of this.buildPlan(job)) {
      const targetPath = path.join(
        jobDir,
        plan.ref.filename || `${plan.key}-${Date.now()}`,
      );
      const data = await this.resolveBuffer(job, plan.ref);
      if (!data) {
        logger.warn(`Asset ${plan.key} could not be resolved for job ${job.jobID}`);
        continue;
      }
      await fs.writeFile(targetPath, data);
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

  private async resolveBuffer(job: SogniJobPayload, ref: AssetReference): Promise<Buffer | null> {
    if (ref.localPath) {
      return fs.readFile(ref.localPath);
    }
    if (ref.url) {
      const response = await axios.get<ArrayBuffer>(ref.url, {
        responseType: 'arraybuffer',
        timeout: 60000,
      });
      return Buffer.from(response.data);
    }
    const resource = this.mapResource(ref.type);
    return this.sogniAssets.download({
      resource,
      jobId: job.jobID,
      assetId: ref.metadata?.assetId as string | undefined,
      type: ref.type,
    });
  }

  private mapResource(type: string): AssetResource {
    switch (type) {
      case 'image':
      case 'mask':
        return 'image';
      case 'video':
      case 'audio':
        return 'video';
      default:
        return 'asset';
    }
  }
}

