import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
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

const MIN_IMAGE_ASSET_DIMENSION = 8;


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

      // Normalize image assets to PIL-compatible format (PNG)
      // Users may upload AVIF, HEIC, or other formats that PIL cannot open,
      // causing "cannot identify image file" errors in ComfyUI's LoadImage node.
      // sharp supports these formats and can convert them to PNG.
      let finalBuffer = buffer;
      let imageWidth: number | undefined;
      let imageHeight: number | undefined;
      const isImageAsset = this.mapResource(plan.ref.type) === 'image';
      if (isImageAsset && !isPilCompatible(buffer)) {
        const format = detectFormatName(buffer);
        logger.info(`Normalizing ${format} image to PNG for PIL compatibility`, {
          jobId: job.jobID,
          asset: plan.key,
          originalFormat: format,
          originalSize: buffer.length,
        });
        try {
          finalBuffer = await sharp(buffer).png().toBuffer();
          // Ensure the file has .png extension after conversion
          finalTargetPath = finalTargetPath.replace(/\.[^.]+$/, '.png');
          if (!finalTargetPath.endsWith('.png')) {
            finalTargetPath += '.png';
          }
        } catch (err) {
          throw new Error(
            `Asset '${plan.key}' is not a valid image (detected as ${format}, ` +
            `${buffer.length} bytes): ${(err as Error).message}`
          );
        }
      }

      if (isImageAsset) {
        let dimensions: { width?: number; height?: number; orientation?: number };
        try {
          dimensions = await sharp(finalBuffer).metadata();
        } catch (err) {
          throw new Error(
            `Asset '${plan.key}' is not a valid image (${finalBuffer.length} bytes): ` +
            `${(err as Error).message}`
          );
        }
        // ComfyUI applies PIL's exif_transpose when it loads an image. Mirror
        // that geometry here so a camera JPEG stored sideways is validated
        // against the dimensions the H3 node will actually receive.
        const swapsAxes = dimensions.orientation !== undefined &&
          dimensions.orientation >= 5 && dimensions.orientation <= 8;
        const width = (swapsAxes ? dimensions.height : dimensions.width) ?? 0;
        const height = (swapsAxes ? dimensions.width : dimensions.height) ?? 0;
        if (width < MIN_IMAGE_ASSET_DIMENSION || height < MIN_IMAGE_ASSET_DIMENSION) {
          throw new Error(
            `Asset '${plan.key}' is ${width}x${height}; image assets must be at least ` +
            `${MIN_IMAGE_ASSET_DIMENSION}x${MIN_IMAGE_ASSET_DIMENSION} pixels. ` +
            'Remove and re-add the image before retrying.'
          );
        }
        imageWidth = width;
        imageHeight = height;
      }

      await fs.writeFile(finalTargetPath, finalBuffer);

      // Process video assets to handle WebM transcoding
      // WebM videos often have missing/incomplete metadata that breaks ComfyUI's
      // LoadVideo and GetVideoComponents nodes (used in animate-move/replace workflows)
      let finalPath = finalTargetPath;
      if (plan.ref.type === 'video') {
        finalPath = await processVideoAsset(finalTargetPath);
      }

      assets[plan.key] = {
        path: finalPath,
        ...(imageWidth !== undefined && imageHeight !== undefined
          ? { width: imageWidth, height: imageHeight }
          : {}),
      };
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
        const signedDownloadType = ref.signedDownloadType || ref.type;
        const contentType = inferAssetContentType(job, ref);

        // Use imageId for image resources, id for media resources
        const buffer = resource === 'image'
          ? await this.sogniAssets.download({
              resource,
              jobId: job.jobID,
              imageId: assetId,
              type: signedDownloadType,
              contentType,
            })
          : await this.sogniAssets.download({
              resource,
              jobId: job.jobID,
              id: assetId,
              type: signedDownloadType,
              contentType,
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
   * - contextImage1/2/3: Context images for multi-reference image editing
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
    // WAV: RIFF....WAVE
    if (buffer.length >= 12 &&
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x41 && buffer[10] === 0x56 && buffer[11] === 0x45) {
      return '.wav';
    }
    // AVIF/HEIC: ISO BMFF container with 'ftyp' at offset 4
    if (buffer.length >= 12 &&
        buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
      const brand = buffer.subarray(8, 12).toString('ascii');
      if (brand === 'M4A ' || brand === 'M4B ' || brand.toLowerCase().startsWith('m4a')) return '.m4a';
      if (brand === 'isom' || brand === 'mp42' || brand === 'mp41') return assetType === 'audio' ? '.m4a' : '.mp4';
      if (brand === 'avif' || brand === 'avis') return '.avif';
      if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return '.heic';
    }
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    return '.mp3';
  }
  if (buffer.length >= 2 && buffer[0] === 0xFF && (buffer[1] & 0xE0) === 0xE0) {
    return '.mp3';
  }

  // Fallback by asset type
  switch (assetType) {
    case 'video': return '.mp4';
    case 'audio': return '.m4a';
    default: return '.png';
  }
}

function inferAssetContentType(job: SogniJobPayload, ref: AssetReference): string | undefined {
  const metadataContentType = getMetadataString(ref.metadata, [
    'contentType',
    'mimeType',
    'mimetype',
    'mime',
  ]);
  if (metadataContentType) return metadataContentType;

  const key = ref.jobField || ref.type;
  const clientParams = job.clientParams || {};
  const clientParamKeys = [
    `${key}ContentType`,
    `${ref.type}ContentType`,
  ];
  if (key === 'referenceAudio') {
    clientParamKeys.push('referenceAudioIdentityContentType');
  }
  if (key === 'audio') {
    clientParamKeys.push('referenceAudioContentType');
  }
  for (const paramKey of clientParamKeys) {
    const value = clientParams[paramKey];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }

  return ref.filename ? contentTypeFromFilename(ref.filename) : undefined;
}

function getMetadataString(metadata: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!metadata) return undefined;
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return undefined;
}

function contentTypeFromFilename(filename: string): string | undefined {
  switch (path.extname(filename).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.m4a':
      return 'audio/mp4';
    case '.mp4':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    default:
      return undefined;
  }
}

/**
 * Check if a buffer contains an image format that PIL/Pillow can natively open.
 * PIL supports: PNG, JPEG, WebP, GIF, BMP, TIFF.
 * PIL does NOT support: AVIF, HEIC/HEIF (without pillow-heif plugin).
 */
function isPilCompatible(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;

  // PNG
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return true;
  // JPEG
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return true;
  // WebP
  if (buffer.length >= 12 &&
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return true;
  // GIF
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return true;
  // BMP
  if (buffer[0] === 0x42 && buffer[1] === 0x4D) return true;
  // TIFF (II or MM)
  if ((buffer[0] === 0x49 && buffer[1] === 0x49) || (buffer[0] === 0x4D && buffer[1] === 0x4D)) return true;

  return false;
}

/**
 * Detect a human-readable format name from buffer magic bytes for logging.
 */
function detectFormatName(buffer: Buffer): string {
  if (buffer.length < 4) return `unknown (${buffer.length} bytes)`;

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'PNG';
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'JPEG';
  if (buffer.length >= 12 &&
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'WebP';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'GIF';
  if (buffer[0] === 0x42 && buffer[1] === 0x4D) return 'BMP';

  // ISO BMFF (AVIF, HEIC, HEIF)
  if (buffer.length >= 12 &&
      buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'AVIF';
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return 'HEIC';
    return `ISO-BMFF/${brand}`;
  }

  // Check for HTML/XML error responses
  const head = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf8');
  if (head.startsWith('<?xml') || head.startsWith('<html') || head.startsWith('<!DOCTYPE')) {
    return `HTML/XML response (starts with: ${head.substring(0, 40)}...)`;
  }

  // Show first bytes for debugging
  const hexBytes = Array.from(buffer.subarray(0, 8)).map(b => b.toString(16).padStart(2, '0')).join(' ');
  return `unknown (magic: ${hexBytes})`;
}
