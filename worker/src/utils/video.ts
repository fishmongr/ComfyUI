import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../logger.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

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
 * Encoder settings shared by every re-encode in this module, so a change to
 * quality or container flags lands on all of them at once.
 */
const H264_ENCODE_ARGS: readonly string[] = [
  '-c:v', 'libx264',
  '-preset', 'fast',
  '-crf', '18',
  '-pix_fmt', 'yuv420p',
  '-c:a', 'aac',
  '-b:a', '192k',
  '-movflags', '+faststart',
];

/**
 * Re-encode a video through a single video filter, then prove the result is real.
 *
 * Every filtered re-encode here (motion interpolation, reference-video retiming)
 * needs the same three things: consistent encoder settings, a check that ffmpeg
 * actually produced a usable file rather than exiting 0 on a stub, and removal of
 * the partial output when it did not. Kept in one place so those cannot drift
 * apart between callers.
 *
 * Runs ffmpeg via execFile, so paths containing spaces or shell metacharacters
 * are passed through as literal arguments rather than being re-parsed by a shell.
 *
 * @param trimSeconds - when set, caps output duration (ffmpeg `-t`)
 * @throws Error if ffmpeg fails or the output is missing/too small to be a video
 */
async function encodeWithVideoFilter(options: {
  inputPath: string;
  outputPath: string;
  filter: string;
  trimSeconds?: number;
  timeoutMs: number;
}): Promise<void> {
  const { inputPath, outputPath, filter, trimSeconds, timeoutMs } = options;

  const args = [
    '-y',
    '-i', inputPath,
    ...(trimSeconds !== undefined ? ['-t', trimSeconds.toFixed(3)] : []),
    '-filter:v', filter,
    ...H264_ENCODE_ARGS,
    outputPath,
  ];

  try {
    await execFileAsync('ffmpeg', args, { timeout: timeoutMs });
    const stats = await fs.stat(outputPath);
    if (stats.size < 1000) {
      throw new Error(`output file is suspiciously small (${stats.size} bytes)`);
    }
  } catch (error) {
    await fs.unlink(outputPath).catch(() => {});
    throw error;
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
      '-show_entries', 'stream=r_frame_rate,duration,nb_frames:format=duration',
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

    // Some containers only carry the duration at the format level, not on the
    // video stream, so fall back to it rather than reporting 0.
    const duration = parseFloat(stream.duration) || parseFloat(data.format?.duration) || 0;
    const frameCount = parseInt(stream.nb_frames, 10) || Math.round(duration * fps);

    return { fps, duration, frameCount };
  } catch (error) {
    logger.warn(`Failed to get video metadata: ${(error as Error).message}`);
    // Return defaults
    return { fps: 16, duration: 0, frameCount: 0 };
  }
}

/**
 * Plan how a V2V conditioning clip reaches the exact FPS declared by the job.
 *
 * V2V workflows address the source by frame number, then encode the generated
 * result at the requested FPS. Leaving a 30fps source untouched for a 24fps job
 * therefore slows the reference motion and makes second-based frame offsets
 * point at the wrong moment. Sources above the target only need deterministic
 * frame dropping; sources below it keep the existing motion-interpolation path.
 */
export const V2V_FPS_TOLERANCE = 0.01;

export type V2VFrameRateNormalizationMode = 'none' | 'retime' | 'interpolate';

export interface V2VFrameRateNormalizationPlan {
  mode: V2VFrameRateNormalizationMode;
  sourceFps: number;
  targetFps: number;
}

export function planV2VFrameRateNormalization(
  sourceFps: number,
  targetFps: number,
): V2VFrameRateNormalizationPlan {
  if (!Number.isFinite(sourceFps) || sourceFps <= 0) {
    throw new Error(`V2V source FPS must be positive; received ${sourceFps}`);
  }
  if (!Number.isFinite(targetFps) || targetFps <= 0) {
    throw new Error(`V2V target FPS must be positive; received ${targetFps}`);
  }

  if (Math.abs(sourceFps - targetFps) <= V2V_FPS_TOLERANCE) {
    return { mode: 'none', sourceFps, targetFps };
  }

  return {
    mode: sourceFps > targetFps ? 'retime' : 'interpolate',
    sourceFps,
    targetFps,
  };
}

/**
 * Report whether a media file carries at least one audio stream.
 *
 * @throws Error if ffprobe cannot read the file - callers use this to decide
 *         whether a graph input may be wired, so a guess is worse than a failure.
 */
export async function hasAudioStream(filePath: string): Promise<boolean> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'a',
    '-show_entries', 'stream=index',
    '-of', 'json',
    filePath,
  ], { timeout: 30000 });
  const data = JSON.parse(stdout);
  return Array.isArray(data.streams) && data.streams.length > 0;
}

/**
 * Return the first audio stream's duration, or null for a silent file.
 *
 * Prefer stream duration so a short video with an accidentally longer audio
 * track is visible to the reference normalizer. Containers that omit it fall
 * back to format duration.
 */
export async function getAudioStreamDuration(filePath: string): Promise<number | null> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=duration:format=duration',
    '-of', 'json',
    filePath,
  ], { timeout: 30000 });
  const data = JSON.parse(stdout);
  if (!Array.isArray(data.streams) || data.streams.length === 0) return null;
  const duration = Number(data.streams[0]?.duration) || Number(data.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Could not read the audio-stream duration from ${filePath}`);
  }
  return duration;
}

/**
 * MiniMax H3 ref2va reference-video contract.
 *
 * MiniMaxH3ReferenceToVideo reads a reference clip's frames as a plain 24fps
 * batch: it samples every FPS // 2 = 12th frame for Qwen and labels those samples
 * "<0.0 seconds>", "<0.5 seconds>", ... (comfy/text_encoders/minimax.py). Nothing
 * in the graph resamples, so a 30fps or 60fps upload is presented to the model as
 * a slowed-down clip with wrong timestamps, and a clip longer than the trained
 * 15s window burns reference tokens on frames the model was never trained to read.
 */
export const MINIMAX_H3_REF_VIDEO_FPS = 24;
export const MINIMAX_H3_REF_VIDEO_MIN_SECONDS = 2;
export const MINIMAX_H3_REF_VIDEO_MAX_SECONDS = 15;
export const MINIMAX_H3_REF_VIDEO_TOTAL_MAX_SECONDS = 15;
export const MINIMAX_H3_REF_AUDIO_MIN_SECONDS = 2;
export const MINIMAX_H3_REF_AUDIO_MAX_SECONDS = 15;
export const MINIMAX_H3_REF_AUDIO_TOTAL_MAX_SECONDS = 15;

const MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS = 0.05;

/** Tolerance for "already 24fps": 23.976 (24000/1001) is NOT close enough. */
const REF_VIDEO_FPS_TOLERANCE = 0.01;

export interface ReferenceVideoPlan {
  /** True when the file has to be re-encoded to satisfy the contract. */
  transcode: boolean;
  /** Frame rate the re-encode targets. */
  targetFps: number;
  /** Seconds of source kept (the clamp), always <= MINIMAX_H3_REF_VIDEO_MAX_SECONDS. */
  keepSeconds: number;
  /** Human-readable reasons the re-encode is needed; empty when transcode is false. */
  reasons: string[];
}

/**
 * Validate one official MiniMax H3 reference-duration budget.
 *
 * The model accepts up to three videos and three standalone audio clips, but
 * each kind still has a combined 15-second budget. Keeping this pure makes the
 * worker-side ffprobe enforcement independently testable.
 */
export function validateMiniMaxH3ReferenceDurations(
  kind: 'video' | 'audio',
  durations: readonly number[],
): number {
  const minSeconds = kind === 'video'
    ? MINIMAX_H3_REF_VIDEO_MIN_SECONDS
    : MINIMAX_H3_REF_AUDIO_MIN_SECONDS;
  const maxSeconds = kind === 'video'
    ? MINIMAX_H3_REF_VIDEO_MAX_SECONDS
    : MINIMAX_H3_REF_AUDIO_MAX_SECONDS;
  const maxTotalSeconds = kind === 'video'
    ? MINIMAX_H3_REF_VIDEO_TOTAL_MAX_SECONDS
    : MINIMAX_H3_REF_AUDIO_TOTAL_MAX_SECONDS;
  const plural = `${kind}s`;

  durations.forEach((duration, index) => {
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error(
        `MiniMax H3 reference ${kind} ${index + 1}: could not read a duration from the file.`,
      );
    }
    if (
      duration < minSeconds - MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS ||
      duration > maxSeconds + MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS
    ) {
      throw new Error(
        `MiniMax H3 reference ${kind} ${index + 1} is ${duration.toFixed(2)}s; reference ` +
        `${plural} must each be ${minSeconds}-${maxSeconds}s.`,
      );
    }
  });

  const totalSeconds = durations.reduce((total, duration) => total + duration, 0);
  if (totalSeconds > maxTotalSeconds + MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS) {
    throw new Error(
      `MiniMax H3 reference ${plural} total ${totalSeconds.toFixed(2)}s; combined reference ` +
      `${plural} must not exceed ${maxTotalSeconds}s.`,
    );
  }
  return totalSeconds;
}

/** Read an audio or video container duration and fail closed when it is absent. */
export async function getMediaDuration(filePath: string, label = 'reference media'): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'json',
      filePath,
    ], { timeout: 30000 });
    const duration = Number(JSON.parse(stdout).format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error('ffprobe returned no positive duration');
    }
    return duration;
  } catch (error) {
    throw new Error(
      `MiniMax H3 ${label}: could not read a duration from the file: ${(error as Error).message}`,
    );
  }
}

/**
 * Decide what has to happen to a reference video before it reaches the graph.
 *
 * Pure so it can be exercised without ffmpeg. Fails hard rather than padding: a
 * clip under the trained minimum cannot be repaired without inventing frames.
 *
 * @throws Error if the duration is unknown or below MINIMAX_H3_REF_VIDEO_MIN_SECONDS
 */
export function planMiniMaxH3ReferenceVideo(
  metadata: { fps: number; duration: number },
  label = 'reference video',
  audioDuration: number | null = null,
): ReferenceVideoPlan {
  const { fps, duration } = metadata;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(
      `MiniMax H3 ${label}: could not read a duration from the file, so it cannot be ` +
      `normalized to ${MINIMAX_H3_REF_VIDEO_FPS}fps within the ` +
      `${MINIMAX_H3_REF_VIDEO_MIN_SECONDS}-${MINIMAX_H3_REF_VIDEO_MAX_SECONDS}s window. ` +
      'Re-upload it as an MP4.'
    );
  }
  if (duration < MINIMAX_H3_REF_VIDEO_MIN_SECONDS - MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS) {
    throw new Error(
      `MiniMax H3 ${label} is ${duration.toFixed(2)}s; reference videos must be at least ` +
      `${MINIMAX_H3_REF_VIDEO_MIN_SECONDS}s (the trained window is ` +
      `${MINIMAX_H3_REF_VIDEO_MIN_SECONDS}-${MINIMAX_H3_REF_VIDEO_MAX_SECONDS}s at ` +
      `${MINIMAX_H3_REF_VIDEO_FPS}fps). Use a longer clip.`
    );
  }

  const keepSeconds = Math.min(duration, MINIMAX_H3_REF_VIDEO_MAX_SECONDS);
  const reasons: string[] = [];
  if (!Number.isFinite(fps) || Math.abs(fps - MINIMAX_H3_REF_VIDEO_FPS) > REF_VIDEO_FPS_TOLERANCE) {
    reasons.push(`${Number.isFinite(fps) ? fps.toFixed(3) : 'unknown'}fps -> ${MINIMAX_H3_REF_VIDEO_FPS}fps`);
  }
  if (keepSeconds < duration) {
    reasons.push(`${duration.toFixed(2)}s -> ${keepSeconds.toFixed(2)}s`);
  }
  if (
    audioDuration !== null &&
    audioDuration > keepSeconds + MINIMAX_H3_REF_DURATION_TOLERANCE_SECONDS
  ) {
    reasons.push(`soundtrack ${audioDuration.toFixed(2)}s -> ${keepSeconds.toFixed(2)}s`);
  }

  return {
    transcode: reasons.length > 0,
    targetFps: MINIMAX_H3_REF_VIDEO_FPS,
    keepSeconds,
    reasons,
  };
}

/**
 * Retime a video so its container declares exactly `targetFps`, optionally
 * trimming the tail.
 *
 * This is deliberately NOT interpolateVideoToFps, which solves the opposite
 * problem. That function RAISES a frame rate by synthesising intermediate frames
 * (FILM, then ffmpeg minterpolate) so motion stays smooth and duration is
 * preserved, and by design returns the input untouched when the target is at or
 * below the source. Retiming instead makes the declared rate exactly right by
 * dropping or duplicating whole frames. It has to work downwards - the common
 * case is a 30 or 60fps upload - which the interpolator cannot do, and it must
 * not invent motion, because the consumer is reading these frames as conditioning
 * rather than playing them back.
 *
 * Use interpolateVideoToFps when the output is watched; use this when a node
 * reads frames as a fixed-rate batch.
 *
 * @param trimSeconds - when set, caps output duration
 * @returns path to the retimed file (a new file alongside the input)
 * @throws Error if ffmpeg is unavailable or the encode fails
 */
export async function retimeVideoToFps(
  inputPath: string,
  targetFps: number,
  options: { trimSeconds?: number; suffix?: string; timeoutMs?: number } = {},
): Promise<string> {
  const { trimSeconds, suffix = `_${targetFps}fps`, timeoutMs = 300000 } = options;

  if (!(await isFFmpegAvailable())) {
    throw new Error(`ffmpeg not available to retime ${inputPath} to ${targetFps}fps`);
  }

  const baseName = path.basename(inputPath, path.extname(inputPath));
  const outputPath = path.join(path.dirname(inputPath), `${baseName}${suffix}.mp4`);

  await encodeWithVideoFilter({
    inputPath,
    outputPath,
    filter: `fps=${targetFps}`,
    trimSeconds,
    timeoutMs,
  });

  return outputPath;
}

/**
 * Bring one MiniMax H3 reference video onto the node's 24fps / 2-15s contract.
 *
 * Retiming happens here rather than in the graph because ComfyUI has no
 * frame-rate node: LoadVideo -> GetVideoComponents hands the node whatever rate
 * the container declares, and MiniMaxH3ReferenceToVideo then samples every
 * FPS // 2 frame and labels the samples "<0.0 seconds>", "<0.5 seconds>", ...
 * assuming 24 (comfy_extras/nodes_minimax_h3.py). A 60fps upload is therefore
 * described to the model as running 2.5x slow.
 *
 * The soundtrack is preserved because ref_video_audios feeds the same clip's
 * audio to the model; the returned `hasAudio` is probed from the file that will
 * actually be loaded.
 *
 * @returns the path to use (may differ from the input) and its probed audio state
 * @throws Error if the clip is shorter than 2s, unreadable, or ffmpeg is missing
 */
export async function normalizeMiniMaxH3ReferenceVideo(
  inputPath: string,
  label = 'reference video',
): Promise<{ path: string; hasAudio: boolean; fps: number; duration: number }> {
  const metadata = await getVideoMetadata(inputPath);
  const audioDuration = await getAudioStreamDuration(inputPath);
  const plan = planMiniMaxH3ReferenceVideo(metadata, label, audioDuration);

  if (!plan.transcode) {
    const hasAudio = audioDuration !== null;
    logger.info(
      `MiniMax H3 ${label} already conforms: ${MINIMAX_H3_REF_VIDEO_FPS}fps, ` +
      `${metadata.duration.toFixed(2)}s, audio=${hasAudio}`
    );
    return { path: inputPath, hasAudio, fps: metadata.fps, duration: metadata.duration };
  }

  logger.info(`Normalizing MiniMax H3 ${label}: ${plan.reasons.join(', ')}`);
  const startMs = Date.now();

  let outputPath: string;
  try {
    outputPath = await retimeVideoToFps(inputPath, plan.targetFps, {
      trimSeconds: plan.keepSeconds,
      suffix: '_h3ref',
    });
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);
    logger.error(`MiniMax H3 ${label} normalization failed: ${errorMessage}`);
    throw new Error(`MiniMax H3 ${label} normalization failed: ${errorMessage}`);
  }

  const normalized = await getVideoMetadata(outputPath);
  const hasAudio = (await getAudioStreamDuration(outputPath)) !== null;
  const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
  logger.info(
    `MiniMax H3 ${label} normalized in ${elapsed}s: ${normalized.fps.toFixed(3)}fps, ` +
    `${normalized.duration.toFixed(2)}s, ${normalized.frameCount} frames, audio=${hasAudio}`
  );

  // The source is a per-job download; replacing it keeps the job directory small.
  await fs.unlink(inputPath).catch(() => {});

  return {
    path: outputPath,
    hasAudio,
    fps: normalized.fps,
    duration: normalized.duration,
  };
}

/**
 * Trim frames from the start and/or end of a video using FFmpeg.
 *
 * This function uses frame-accurate trimming by re-encoding the video.
 * The re-encode is necessary because cutting on non-keyframes with stream copy
 * can cause playback issues.
 *
 * @param inputPath - Path to the input video file
 * @param trimEndFrame - Whether to trim the last frame from the video
 * @param fps - Frame rate of the video (used to calculate time offsets)
 * @returns Path to the trimmed video file (replaces original)
 */
export async function trimVideoFrames(
  inputPath: string,
  trimEndFrame: boolean,
  fps?: number
): Promise<string> {
  // Skip if nothing to trim
  if (!trimEndFrame) {
    return inputPath;
  }

  // Check if ffmpeg is available
  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    logger.warn('ffmpeg not available for video trimming, skipping');
    return inputPath;
  }

  try {
    // Get video metadata
    let videoFps = fps;
    let totalFrames = 0;
    const metadata = await getVideoMetadata(inputPath);
    videoFps = videoFps || metadata.fps;
    totalFrames = metadata.frameCount;

    // Calculate end time: total duration minus 1 frame
    const totalDuration = totalFrames / videoFps!;
    const endTime = totalDuration - (1 / videoFps!);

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
      '-to', endTime.toFixed(4),
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '18',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-movflags', '+faststart',
      '-pix_fmt', 'yuv420p',
      `"${tempPath}"`,
    ].join(' ');

    logger.info(`Trimming last frame from video: fps=${videoFps}`);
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
 * Remove audio streams from a video without re-encoding the video stream.
 *
 * This is intentionally a stream-copy remux (`-c:v copy -an`) so audio-capable
 * video workflows can still generate audio in-step with the model, then discard
 * the audio cheaply when the client requests a silent upload.
 *
 * @param inputPath - Path to the input video file
 * @returns Path to the stripped video file (replaces original)
 * @throws Error if ffmpeg is unavailable or stripping fails
 */
export async function stripAudioFromVideo(inputPath: string): Promise<string> {
  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    throw new Error('ffmpeg not available for audio stripping');
  }

  const ext = path.extname(inputPath) || '.mp4';
  const baseName = path.basename(inputPath, path.extname(inputPath));
  const dir = path.dirname(inputPath);
  const tempPath = path.join(dir, `${baseName}_noaudio${ext}`);

  try {
    logger.info(`Stripping audio from video: ${inputPath}`);
    const startMs = Date.now();

    await execFileAsync('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-map', '0:v:0',
      '-c:v', 'copy',
      '-an',
      '-movflags', '+faststart',
      tempPath,
    ], { timeout: 300000 });

    const durationSec = ((Date.now() - startMs) / 1000).toFixed(1);
    logger.info(`Audio stripping completed in ${durationSec}s`);

    const stats = await fs.stat(tempPath);
    if (stats.size < 1000) {
      await fs.unlink(tempPath).catch(() => {});
      throw new Error(`Audio-stripped file is suspiciously small (${stats.size} bytes)`);
    }

    await fs.rename(tempPath, inputPath);

    return inputPath;
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    const errorMessage = (error as Error).message || String(error);
    logger.error(`Audio stripping failed: ${errorMessage}`);
    throw new Error(`Audio stripping failed: ${errorMessage}`);
  }
}

/**
 * Try to interpolate video using FILM via Python script.
 * FILM (Frame Interpolation for Large Motion) provides neural network-based
 * interpolation with excellent quality, especially for complex motion.
 *
 * @param inputPath - Path to the input video file
 * @param comfyRoot - Path to ComfyUI root directory
 * @returns Path to interpolated video, or null if FILM unavailable/failed
 */
async function tryFilmInterpolation(
  inputPath: string,
  comfyRoot: string
): Promise<string | null> {
  const scriptPath = path.join(comfyRoot, 'scripts', 'interpolate_pipeline.py');

  // Check if script exists
  try {
    await fs.access(scriptPath);
    logger.info(`FILM script found: ${scriptPath}`);
  } catch {
    logger.warn(`FILM interpolation script not found at: ${scriptPath}`);
    return null;
  }

  try {
    // Generate output path - default to .mp4 if input has no extension
    const ext = path.extname(inputPath) || '.mp4';
    const baseName = path.basename(inputPath, path.extname(inputPath));
    const dir = path.dirname(inputPath);
    const outputPath = path.join(dir, `${baseName}_film${ext}`);

    // Call Python script with FILM method (RIFE is not implemented in the script)
    const cmd = `python "${scriptPath}" "${inputPath}" --method film --output "${outputPath}"`;

    logger.info(`Running FILM interpolation: ${inputPath} -> ${outputPath}`);
    const startTime = Date.now();

    const { stdout, stderr } = await execAsync(cmd, {
      timeout: 600000, // 10 minute timeout
      cwd: comfyRoot,
    });

    // Log script output for debugging
    if (stdout) logger.debug(`FILM stdout: ${stdout}`);
    if (stderr) logger.debug(`FILM stderr: ${stderr}`);

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);

    // Verify output exists
    const stats = await fs.stat(outputPath);
    if (stats.size < 1000) {
      await fs.unlink(outputPath).catch(() => {});
      throw new Error(`FILM output file is suspiciously small (${stats.size} bytes)`);
    }

    logger.info(`FILM interpolation completed in ${duration}s: ${outputPath}`);
    return outputPath;
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);
    logger.warn(`FILM interpolation failed: ${errorMessage}`);
    return null;
  }
}

/**
 * Interpolate video using FFmpeg's minterpolate filter (fallback method).
 *
 * @param inputPath - Path to the input video file
 * @param targetFps - Target frame rate
 * @returns Path to interpolated video, or null if failed
 */
async function tryFfmpegInterpolation(
  inputPath: string,
  targetFps: number
): Promise<string | null> {
  // Check if ffmpeg is available
  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    logger.warn('ffmpeg not available for video interpolation');
    return null;
  }

  try {
    // Generate output path - default to .mp4 if input has no extension
    const ext = path.extname(inputPath) || '.mp4';
    const baseName = path.basename(inputPath, path.extname(inputPath));
    const dir = path.dirname(inputPath);
    const outputPath = path.join(dir, `${baseName}_${targetFps}fps${ext}`);

    logger.info(`Running FFmpeg minterpolate: ${inputPath} -> ${targetFps}fps`);
    const startTime = Date.now();

    // mi_mode=mci: motion compensated interpolation (highest quality)
    // mc_mode=aobmc: adaptive overlapped block motion compensation
    // me_mode=bidir: bidirectional motion estimation
    // vsbmc=1: variable-size block motion compensation
    await encodeWithVideoFilter({
      inputPath,
      outputPath,
      filter: `minterpolate=fps=${targetFps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`,
      timeoutMs: 600000, // 10 minute timeout
    });

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    logger.info(`FFmpeg interpolation completed in ${duration}s: ${outputPath}`);
    return outputPath;
  } catch (error) {
    const errorMessage = (error as Error).message || String(error);
    logger.warn(`FFmpeg interpolation failed: ${errorMessage}`);
    return null;
  }
}

/**
 * Interpolate a video to a target FPS.
 *
 * Uses RIFE (neural network) for high-quality interpolation if available,
 * falls back to FFmpeg minterpolate if RIFE is unavailable.
 *
 * This preserves video duration when changing frame rates by generating
 * intermediate frames.
 *
 * @param inputPath - Path to the input video file
 * @param targetFps - Target frame rate
 * @param sourceFps - Source frame rate (from video metadata)
 * @param comfyRoot - Optional path to ComfyUI root (for RIFE script)
 * @returns Path to the interpolated video file
 */
export async function interpolateVideoToFps(
  inputPath: string,
  targetFps: number,
  sourceFps: number,
  comfyRoot?: string
): Promise<string> {
  // No interpolation needed if target FPS is same or lower than source
  if (targetFps <= sourceFps) {
    logger.info(`No interpolation needed: target ${targetFps}fps <= source ${sourceFps}fps`);
    return inputPath;
  }

  logger.info(`Interpolating video from ${sourceFps}fps to ${targetFps}fps`);

  // Calculate how many 2x passes FILM needs (FILM does 2x per pass)
  const multiplierNeeded = targetFps / sourceFps;
  const passesNeeded = Math.ceil(Math.log2(multiplierNeeded));

  let currentPath = inputPath;
  let currentFps = sourceFps;

  // Try FILM first (if comfyRoot provided and script exists)
  // FILM provides excellent quality neural network interpolation
  if (comfyRoot && passesNeeded > 0) {
    logger.info(`FILM: need ${passesNeeded} pass(es) for ${multiplierNeeded.toFixed(2)}x interpolation`);

    for (let pass = 0; pass < passesNeeded; pass++) {
      logger.info(`FILM pass ${pass + 1}/${passesNeeded} starting...`);
      const filmResult = await tryFilmInterpolation(currentPath, comfyRoot);

      if (filmResult) {
        // Clean up previous intermediate file (but not the original input)
        if (currentPath !== inputPath) {
          await fs.unlink(currentPath).catch(() => {});
        }
        currentPath = filmResult;
        currentFps *= 2;
        logger.info(`FILM pass ${pass + 1}/${passesNeeded} complete: now at ${currentFps}fps`);
      } else {
        // FILM failed, break and try FFmpeg fallback
        logger.warn(`FILM pass ${pass + 1} failed, falling back to FFmpeg`);
        break;
      }
    }

    // If we achieved target FPS (or higher) with FILM, we're done
    if (currentFps >= targetFps) {
      // Clean up original if we created a new file
      if (currentPath !== inputPath) {
        await fs.unlink(inputPath).catch(() => {});
      }
      logger.info(`FILM interpolation complete: achieved ${currentFps}fps (target: ${targetFps}fps)`);
      return currentPath;
    }
  }

  // Fall back to FFmpeg minterpolate for remaining interpolation (or all of it)
  if (currentFps < targetFps) {
    logger.info(`FFmpeg fallback: interpolating from ${currentFps}fps to ${targetFps}fps`);
    const ffmpegResult = await tryFfmpegInterpolation(currentPath, targetFps);

    if (ffmpegResult) {
      // Clean up intermediate files
      if (currentPath !== inputPath) {
        await fs.unlink(currentPath).catch(() => {});
      }
      await fs.unlink(inputPath).catch(() => {});
      logger.info(`FFmpeg interpolation complete: ${ffmpegResult}`);
      return ffmpegResult;
    } else {
      logger.error('FFmpeg interpolation also failed');
    }
  }

  // If all interpolation methods failed, return whatever we have
  if (currentPath !== inputPath) {
    // We have a partially interpolated file, use it
    await fs.unlink(inputPath).catch(() => {});
    logger.warn(`Using partially interpolated video at ${currentFps}fps`);
    return currentPath;
  }

  // Complete failure - return original
  logger.error('All interpolation methods failed, using original video (duration will be wrong!)');
  return inputPath;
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

/**
 * Audio format MIME types for conversion.
 */
const AUDIO_FORMAT_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
};

/**
 * Convert an audio file to a different format using ffmpeg.
 *
 * @param inputBuffer - Buffer containing the source audio
 * @param inputPath - Original file path (used to determine source format)
 * @param targetFormat - Target format: 'mp3', 'wav', or 'flac'
 * @returns Object with converted buffer and MIME content type
 */
export async function convertAudioFormat(
  inputBuffer: Buffer,
  inputPath: string,
  targetFormat: string
): Promise<{ buffer: Buffer; contentType: string }> {
  const srcExt = path.extname(inputPath).toLowerCase().replace('.', '');
  if (srcExt === targetFormat) {
    // Already in the requested format
    return {
      buffer: inputBuffer,
      contentType: AUDIO_FORMAT_MIME[targetFormat] || `audio/${targetFormat}`,
    };
  }

  const ffmpegAvailable = await isFFmpegAvailable();
  if (!ffmpegAvailable) {
    logger.warn('ffmpeg not available for audio conversion, uploading as-is');
    return {
      buffer: inputBuffer,
      contentType: AUDIO_FORMAT_MIME[srcExt] || `audio/${srcExt}`,
    };
  }

  const tempDir = path.join(__dirname, '../../temp');
  await fs.mkdir(tempDir, { recursive: true });

  const id = `audio_${Date.now()}`;
  const tempInput = path.join(tempDir, `${id}.${srcExt}`);
  const tempOutput = path.join(tempDir, `${id}.${targetFormat}`);

  try {
    await fs.writeFile(tempInput, inputBuffer);

    const codecArgs: string[] = [];
    switch (targetFormat) {
      case 'mp3':
        codecArgs.push('-c:a', 'libmp3lame', '-q:a', '0');
        break;
      case 'wav':
        codecArgs.push('-c:a', 'pcm_s16le');
        break;
      case 'flac':
        codecArgs.push('-c:a', 'flac');
        break;
      default:
        throw new Error(`Unsupported audio target format: ${targetFormat}`);
    }

    const cmd = [
      'ffmpeg', '-y',
      '-i', `"${tempInput}"`,
      ...codecArgs,
      `"${tempOutput}"`,
    ].join(' ');

    logger.info(`Converting audio ${srcExt} -> ${targetFormat}`);
    const startTime = Date.now();

    await execAsync(cmd, { timeout: 120000 });

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    logger.info(`Audio conversion completed in ${duration}s`);

    const outputBuffer = await fs.readFile(tempOutput);
    return {
      buffer: outputBuffer,
      contentType: AUDIO_FORMAT_MIME[targetFormat] || `audio/${targetFormat}`,
    };
  } finally {
    await fs.unlink(tempInput).catch(() => {});
    await fs.unlink(tempOutput).catch(() => {});
  }
}
