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
 * @returns Path to the transcoded MP4 file
 * @throws Error if transcoding fails
 */
export async function transcodeWebMToMP4(
  inputPath: string,
  outputPath?: string
): Promise<string> {
  // Generate output path if not provided
  let mp4Path = outputPath || inputPath.replace(/\.webm$/i, '.mp4');

  // If input and output are the same (file has no .webm extension), append .mp4
  if (inputPath === mp4Path) {
    mp4Path = inputPath + '.mp4';
  }

  // Check if ffmpeg is available
  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    throw new Error('ffmpeg not available for WebM transcoding');
  }

  try {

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
    const stats = await fs.stat(mp4Path);
    if (stats.size < 1000) {
      await fs.unlink(mp4Path).catch(() => {});
      throw new Error(`Transcoded file is suspiciously small (${stats.size} bytes)`);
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

    // Re-throw to fail the job
    throw new Error(`WebM transcoding failed: ${errorMessage}`);
  }
}

/**
 * Get video metadata (fps, duration, frame count) using ffprobe.
 *
 * @param filePath - Path to the video file
 * @returns Video metadata object
 */
export async function getVideoMetadata(filePath: string): Promise<{
  fps: number;
  duration: number;
  frameCount: number;
}> {
  try {
    const cmd = [
      'ffprobe',
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=r_frame_rate,duration,nb_frames',
      '-of', 'json',
      `"${filePath}"`,
    ].join(' ');

    const { stdout } = await execAsync(cmd, { timeout: 30000 });
    const data = JSON.parse(stdout);
    const stream = data.streams?.[0] || {};

    // Parse frame rate (format: "num/den")
    let fps = 16; // default
    if (stream.r_frame_rate) {
      const [num, den] = stream.r_frame_rate.split('/').map(Number);
      if (den && den > 0) fps = num / den;
    }

    const duration = parseFloat(stream.duration) || 0;
    const frameCount = parseInt(stream.nb_frames, 10) || Math.round(duration * fps);

    return { fps, duration, frameCount };
  } catch (error) {
    logger.warn(`Failed to get video metadata: ${(error as Error).message}`);
    // Return defaults
    return { fps: 16, duration: 0, frameCount: 0 };
  }
}

/**
 * Trim frames from the start and/or end of a video using FFmpeg.
 *
 * This function uses frame-accurate trimming by re-encoding the video.
 * The re-encode is necessary because cutting on non-keyframes with stream copy
 * can cause playback issues.
 *
 * @param inputPath - Path to the input video file
 * @param trimStartFrames - Number of frames to trim from the start
 * @param trimEndFrames - Number of frames to trim from the end
 * @param fps - Frame rate of the video (used to calculate time offsets)
 * @returns Path to the trimmed video file (replaces original)
 */
export async function trimVideoFrames(
  inputPath: string,
  trimStartFrames: number,
  trimEndFrames: number,
  fps?: number
): Promise<string> {
  // Skip if nothing to trim
  if (trimStartFrames <= 0 && trimEndFrames <= 0) {
    return inputPath;
  }

  // Check if ffmpeg is available
  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    logger.warn('ffmpeg not available for video trimming, skipping');
    return inputPath;
  }

  try {
    // Get video metadata if fps not provided
    let videoFps = fps;
    let totalFrames = 0;
    if (!videoFps || trimEndFrames > 0) {
      const metadata = await getVideoMetadata(inputPath);
      videoFps = videoFps || metadata.fps;
      totalFrames = metadata.frameCount;
    }

    // Calculate time offsets
    const startTime = trimStartFrames / videoFps!;
    let endTime: number | undefined;

    if (trimEndFrames > 0 && totalFrames > 0) {
      // Calculate end time: total duration minus frames to trim from end
      const totalDuration = totalFrames / videoFps!;
      endTime = totalDuration - (trimEndFrames / videoFps!);
    }

    // Generate temporary output path
    const ext = path.extname(inputPath);
    const baseName = path.basename(inputPath, ext);
    const dir = path.dirname(inputPath);
    const tempPath = path.join(dir, `${baseName}_trimmed${ext}`);

    // Build FFmpeg command
    // Using re-encode for frame-accurate cutting (stream copy may not cut on exact frame)
    const cmd = [
      'ffmpeg',
      '-y',
      '-i', `"${inputPath}"`,
      ...(startTime > 0 ? ['-ss', startTime.toFixed(4)] : []),
      ...(endTime !== undefined ? ['-to', endTime.toFixed(4)] : []),
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '18',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-movflags', '+faststart',
      '-pix_fmt', 'yuv420p',
      `"${tempPath}"`,
    ].join(' ');

    logger.info(`Trimming video: start=${trimStartFrames} frames, end=${trimEndFrames} frames, fps=${videoFps}`);
    const startMs = Date.now();

    await execAsync(cmd, { timeout: 300000 }); // 5 minute timeout

    const durationSec = ((Date.now() - startMs) / 1000).toFixed(1);
    logger.info(`Video trimming completed in ${durationSec}s`);

    // Verify the output file exists and has content
    const stats = await fs.stat(tempPath);
    if (stats.size < 1000) {
      await fs.unlink(tempPath).catch(() => {});
      throw new Error(`Trimmed file is suspiciously small (${stats.size} bytes)`);
    }

    // Replace original with trimmed version
    await fs.unlink(inputPath);
    await fs.rename(tempPath, inputPath);

    logger.info(`Trimmed video saved: ${inputPath}`);
    return inputPath;
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);
    logger.error(`Video trimming failed: ${errorMessage}`);
    // Return original file path on failure (don't break the job)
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
