import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../logger.js';

const execAsync = promisify(exec);

/**
 * WebM magic bytes: 0x1A 0x45 0xDF 0xA3 (EBML header)
 */
const WEBM_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/**
 * Check if a file is a WebM video by examining its magic bytes.
 * WebM files start with the EBML header: 0x1A 0x45 0xDF 0xA3
 *
 * @param filePath - Path to the file to check
 * @returns true if the file is a WebM video
 */
export async function isWebMFile(filePath: string): Promise<boolean> {
  try {
    const fd = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(4);
    await fd.read(buffer, 0, 4, 0);
    await fd.close();
    return buffer.equals(WEBM_MAGIC);
  } catch {
    return false;
  }
}

/**
 * Check if a file path has a WebM extension.
 *
 * @param filePath - Path to check
 * @returns true if the file has a .webm extension
 */
export function hasWebMExtension(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.webm';
}

/**
 * Check if ffmpeg is available on the system.
 *
 * @returns true if ffmpeg is available
 */
export async function isFFmpegAvailable(): Promise<boolean> {
  try {
    await execAsync('ffmpeg -version');
    return true;
  } catch {
    return false;
  }
}

/**
 * Transcode a WebM video to MP4 with proper metadata.
 *
 * WebM videos often have missing or incomplete metadata (fps, duration, frame count)
 * that causes issues with ComfyUI's LoadVideo and GetVideoComponents nodes.
 * Transcoding to MP4 ensures proper metadata is written.
 *
 * @param inputPath - Path to the input WebM file
 * @param outputPath - Path for the output MP4 file (optional, defaults to same path with .mp4 extension)
 * @returns Path to the transcoded MP4 file, or the original path if transcoding fails
 */
export async function transcodeWebMToMP4(
  inputPath: string,
  outputPath?: string
): Promise<string> {
  // Generate output path if not provided
  const mp4Path = outputPath || inputPath.replace(/\.webm$/i, '.mp4');

  // If input and output are the same (non-webm file), just return the input
  if (inputPath === mp4Path) {
    logger.warn(`Cannot transcode: input and output paths are identical: ${inputPath}`);
    return inputPath;
  }

  try {
    // Check if ffmpeg is available
    const ffmpegAvailable = await isFFmpegAvailable();
    if (!ffmpegAvailable) {
      logger.warn('ffmpeg not available, skipping WebM transcoding');
      return inputPath;
    }

    // Transcode using ffmpeg with settings optimized for compatibility:
    // - Copy video codec if possible (faster), re-encode if needed
    // - Use AAC for audio (widely compatible)
    // - Force keyframe at start for seeking
    // - Write proper moov atom at start for streaming/metadata
    //
    // The -y flag overwrites output without asking.
    // The -vsync cfr ensures constant frame rate (important for metadata).
    const cmd = [
      'ffmpeg',
      '-y',
      '-i', `"${inputPath}"`,
      '-c:v', 'libx264',        // Re-encode video to H.264 for compatibility
      '-preset', 'fast',        // Fast encoding preset
      '-crf', '18',             // High quality (lower = better, 18 is visually lossless)
      '-c:a', 'aac',            // AAC audio codec
      '-b:a', '192k',           // Audio bitrate
      '-vsync', 'cfr',          // Constant frame rate (ensures proper fps metadata)
      '-movflags', '+faststart', // Move moov atom to start for streaming
      '-pix_fmt', 'yuv420p',    // Ensure compatibility with most players
      `"${mp4Path}"`,
    ].join(' ');

    logger.info(`Transcoding WebM to MP4: ${inputPath} -> ${mp4Path}`);
    const startTime = Date.now();

    const { stderr } = await execAsync(cmd, {
      timeout: 300000, // 5 minute timeout for transcoding
    });

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    logger.info(`WebM transcoding completed in ${duration}s: ${mp4Path}`);

    // Verify the output file exists and has content
    try {
      const stats = await fs.stat(mp4Path);
      if (stats.size < 1000) {
        logger.warn(`Transcoded file is suspiciously small (${stats.size} bytes), keeping original`);
        await fs.unlink(mp4Path).catch(() => {});
        return inputPath;
      }
    } catch {
      logger.warn('Failed to verify transcoded file, keeping original');
      return inputPath;
    }

    // Optionally delete the original WebM file to save space
    try {
      await fs.unlink(inputPath);
      logger.debug(`Deleted original WebM file: ${inputPath}`);
    } catch {
      // Non-fatal - original file may be locked or already deleted
    }

    return mp4Path;
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);
    logger.error(`WebM transcoding failed: ${errorMessage}`);

    // Clean up partial output file if it exists
    try {
      await fs.unlink(mp4Path);
    } catch {
      // Ignore cleanup errors
    }

    // Return original path on failure - let ComfyUI try to handle it
    return inputPath;
  }
}

/**
 * Process a video file, transcoding from WebM to MP4 if necessary.
 *
 * This function checks if the input is a WebM file and transcodes it to MP4
 * to ensure proper metadata (fps, duration, frame count) that ComfyUI's
 * video nodes require.
 *
 * @param filePath - Path to the video file
 * @returns Path to the processed video file (may be different if transcoded)
 */
export async function processVideoAsset(filePath: string): Promise<string> {
  // Check if file is WebM by magic bytes (more reliable than extension)
  const isWebM = await isWebMFile(filePath);

  if (!isWebM) {
    // Also check by extension in case magic bytes check fails
    if (!hasWebMExtension(filePath)) {
      return filePath; // Not a WebM file, return as-is
    }
    logger.debug(`File has .webm extension but unexpected magic bytes: ${filePath}`);
  }

  logger.info(`Detected WebM video, transcoding to MP4 for metadata compatibility: ${filePath}`);
  return transcodeWebMToMP4(filePath);
}
