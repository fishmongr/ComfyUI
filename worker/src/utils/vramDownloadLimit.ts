export const BYTES_PER_GIB = 1024 * 1024 * 1024;

/**
 * Treat 23GB as a 24GB-class GPU for model file gating.
 *
 * Some 24GB cards can report slightly below 24GB after driver/container
 * accounting. Workflow filtering already uses 23GB for 24GB-class video
 * models, so the per-file download limit needs the same tolerance.
 */
export function getVramDownloadFileLimitGB(detectedVramGB: number): number {
  return detectedVramGB === 23 ? 24 : detectedVramGB;
}

export function getVramDownloadFileLimitBytes(detectedVramGB: number): number {
  return getVramDownloadFileLimitGB(detectedVramGB) * BYTES_PER_GIB;
}
