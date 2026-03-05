import fs from 'node:fs/promises';
import path from 'node:path';
import { SogniJobPayload, AssetReference } from '../types.js';
import { SogniAssetClient, AssetResource } from '../sogni/assets.js';
import { AssetMap } from '../workflows/builder.js';
import { httpClient } from '../utils/httpClient.js';
import { logger } from '../logger.js';
import { processVideoAsset } from '../utils/video.js';

interface DownloadPlan {
  key: string;
  ref: AssetReference;
}


export class JobAssetManager {
  private readonly rootDir: string;

  constructor(private readonly sogniAssets: SogniAssetClient, baseDir?: string) {
    this.rootDir = baseDir || path.resolve(process.cwd(), 'downloads', 'comfy-assets');
  }

  /**
   * Prepare assets for a job by downloading them to a job-specific directory.
   */
  async prepare(job: SogniJobPayload): Promise<AssetMap> {
    const jobDir = path.join(this.rootDir, job.jobID);
    await fs.mkdir(jobDir, { recursive: true });
    const assets: AssetMap = {};

    // All explicitly listed assets are required - fail if any cannot be downloaded
    for (const plan of this.buildPlan(job)) {
      // Generate filename - add extension if not provided
      let filename = plan.ref.filename || `${plan.key}-${Date.now()}`;
      const targetPath = path.join(jobDir, filename);
      const { buffer, error } = await this.resolveBuffer(job, plan.ref);
      if (!buffer) {
        const reason = error ? `: ${error}` : '';
        throw new Error(`Asset '${plan.key}' could not be downloaded${reason}`);
      }

      // Detect file extension from magic bytes if missing
      // PIL's Image.open() can fail on extensionless files with certain formats
      let finalTargetPath = targetPath;
      if (!path.extname(filename)) {
        const ext = detectExtensionFromBuffer(buffer, plan.ref.type);
        finalTargetPath = targetPath + ext;
      }
      await fs.writeFile(finalTargetPath, buffer);

      // Process video assets to handle WebM transcoding
      // WebM videos often have missing/incomplete metadata that breaks ComfyUI's
      // LoadVideo and GetVideoComponents nodes (used in animate-move/replace workflows)
      let finalPath = finalTargetPath;
      if (plan.ref.type === 'video') {
        finalPath = await processVideoAsset(finalTargetPath);
      }

      assets[plan.key] = { path: finalPath };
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
   * Retries up to 3 times with exponential backoff (2s, 5s, 10s) if download fails.
   */
  private async resolveBuffer(
    job: SogniJobPayload,
    ref: AssetReference
  ): Promise<{ buffer: Buffer | null; error?: string }> {
    const attemptDownload = async (): Promise<{ buffer: Buffer | null; error?: string }> => {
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
    };

    const retryDelays = [2000, 5000, 10000]; // Exponential backoff: 2s, 5s, 10s
    const maxAttempts = retryDelays.length + 1; // 4 total attempts

    // First attempt
    let lastResult = await attemptDownload();
    if (lastResult.buffer) {
      return lastResult;
    }

    // Retry with exponential backoff
    for (let attempt = 1; attempt < maxAttempts; attempt++) {
      const delay = retryDelays[attempt - 1];
      logger.info(`Asset download failed for ${ref.jobField || ref.type}, retrying after ${delay / 1000}s (attempt ${attempt + 1}/${maxAttempts})...`, {
        jobId: job.jobID,
        error: lastResult.error,
      });

      await new Promise(resolve => setTimeout(resolve, delay));

      lastResult = await attemptDownload();
      if (lastResult.buffer) {
        logger.info(`Asset download succeeded on attempt ${attempt + 1} for ${ref.jobField || ref.type}`, {
          jobId: job.jobID,
        });
        return lastResult;
      }
    }

    // All attempts failed
    return lastResult;
  }

  /**
   * Map asset types to API resource endpoints.
   * - image: Static images (PNG, JPG, WebP)
   * - media: Video and audio files
   *
   * Also maps standard Sogni asset types:
   * - startingImage: Guide image for img2img workflows
   * - contextImage1/2/3: Context images for Flux.2 and Qwen Image Edit
   * - cnImage: ControlNet guidance image
   */
  private mapResource(type: string): AssetResource {
    switch (type) {
      case 'image':
      case 'startingImage': // img2img guide image (Sogni platform standard)
      case 'contextImage1': // Context image 1 (edit source or reference)
      case 'contextImage2': // Context image 2
      case 'contextImage3': // Context image 3
      case 'contextImage4': // Context image 4
      case 'contextImage5': // Context image 5
      case 'contextImage6': // Context image 6
      case 'cnImage': // ControlNet image
        return 'image';

      case 'video':
      case 'audio':
        return 'media';

      default:
        // Default to image for unknown types (backwards compatible)
        return 'image';
    }
  }

  /**
   * Clean up downloaded assets for a completed job.
   * Removes the job-specific directory and all its contents.
   *
   * Important for Docker deployments to prevent disk space exhaustion.
   */
  async cleanup(jobId: string): Promise<void> {
    const jobDir = path.join(this.rootDir, jobId);
    try {
      await fs.rm(jobDir, { recursive: true, force: true });
      logger.debug(`Cleaned up job assets: ${jobDir}`);
    } catch (error) {
      // Don't fail if cleanup fails - directory may not exist or already be cleaned
      logger.warn(`Failed to cleanup job assets for ${jobId}: ${(error as Error).message}`);
    }
  }

  /**
   * Clean up old job directories that may have been left behind.
   * Useful for Docker containers that may have crashed without proper cleanup.
   *
   * @param maxAgeMs - Maximum age in milliseconds (default: 24 hours)
   */
  async cleanupOldJobs(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
    await JobAssetManager.cleanupStaleDirectories(this.rootDir, maxAgeMs);
  }

  /**
   * Static method to clean up stale job directories.
   * Can be called at startup without a full JobAssetManager instance.
   *
   * @param baseDir - Base directory for job assets (default: downloads/comfy-assets)
   * @param maxAgeMs - Maximum age in milliseconds (default: 24 hours)
   */
  static async cleanupStaleDirectories(
    baseDir?: string,
    maxAgeMs = 24 * 60 * 60 * 1000
  ): Promise<void> {
    const rootDir = baseDir || path.resolve(process.cwd(), 'downloads', 'comfy-assets');

    try {
      const entries = await fs.readdir(rootDir, { withFileTypes: true });
      const now = Date.now();
      let cleanedCount = 0;

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const dirPath = path.join(rootDir, entry.name);
        try {
          const stats = await fs.stat(dirPath);
          const age = now - stats.mtimeMs;

          if (age > maxAgeMs) {
            await fs.rm(dirPath, { recursive: true, force: true });
            cleanedCount++;
            logger.debug(`Cleaned up stale job directory: ${entry.name} (age: ${Math.round(age / 1000 / 60)}min)`);
          }
        } catch {
          // Ignore errors for individual directories
        }
      }

      if (cleanedCount > 0) {
        logger.info(`Cleaned up ${cleanedCount} stale job asset directories`);
      }
    } catch (error) {
      // Root directory may not exist yet - that's fine
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`Failed to cleanup old jobs: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Clean up old output files from ComfyUI output directory.
   * Important for Docker deployments to prevent disk space exhaustion.
   *
   * @param comfyRoot - ComfyUI root directory
   * @param maxAgeMs - Maximum age in milliseconds (default: 24 hours)
   */
  static async cleanupStaleOutputFiles(
    comfyRoot: string,
    maxAgeMs = 24 * 60 * 60 * 1000
  ): Promise<void> {
    const outputDirs = [
      path.join(comfyRoot, 'output', 'video'),
      path.join(comfyRoot, 'output', 'image'),
      path.join(comfyRoot, 'output'),
    ];

    let totalCleaned = 0;
    let totalSizeFreed = 0;

    for (const outputDir of outputDirs) {
      try {
        const entries = await fs.readdir(outputDir, { withFileTypes: true });
        const now = Date.now();

        for (const entry of entries) {
          if (entry.isDirectory()) continue; // Skip subdirectories

          const filePath = path.join(outputDir, entry.name);
          try {
            const stats = await fs.stat(filePath);
            const age = now - stats.mtimeMs;

            if (age > maxAgeMs) {
              await fs.unlink(filePath);
              totalCleaned++;
              totalSizeFreed += stats.size;
              logger.debug(`Cleaned up stale output: ${entry.name} (age: ${Math.round(age / 1000 / 60)}min)`);
            }
          } catch {
            // Ignore errors for individual files
          }
        }
      } catch (error) {
        // Directory may not exist - that's fine
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.debug(`Could not scan output directory ${outputDir}: ${(error as Error).message}`);
        }
      }
    }

    if (totalCleaned > 0) {
      const sizeMB = (totalSizeFreed / 1024 / 1024).toFixed(1);
      logger.info(`Cleaned up ${totalCleaned} stale output files (freed ${sizeMB}MB)`);
    }
  }
}

/**
 * Detect file extension from buffer magic bytes.
 * Returns the appropriate extension (with dot) for the detected format,
 * or a sensible default based on asset type.
 */
function detectExtensionFromBuffer(buffer: Buffer, assetType: string): string {
  if (buffer.length >= 4) {
    // PNG: 89 50 4E 47
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
      return '.png';
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
      return '.jpg';
    }
    // WebP: RIFF....WEBP
    if (buffer.length >= 12 &&
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
      return '.webp';
    }
    // GIF: GIF8
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
      return '.gif';
    }
    // BMP: BM
    if (buffer[0] === 0x42 && buffer[1] === 0x4D) {
      return '.bmp';
    }
  }

  // Fallback by asset type
  switch (assetType) {
    case 'video': return '.mp4';
    case 'audio': return '.m4a';
    default: return '.png';
  }
}
