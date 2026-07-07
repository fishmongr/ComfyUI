/**
 * Per-job memory budget guard for LTX-2.3 long videos.
 *
 * The LTX-2.3 2-stage pipeline offloads model weights to system RAM on smaller
 * GPUs, and CPU-side latent/decode buffers scale with the total pixel volume of
 * the request (width × height × frames). A 505-frame 1088x1920 IA2V job peaks
 * at ~102GB python RSS on a 24GB RTX 4090 (measured July 2026), which the
 * kernel OOM-kills on typical worker hosts — the worker then exits and the job
 * dies as "workerDisconnected" after ~10 minutes of wasted compute.
 *
 * sogni-socket applies the same tiers at routing time; this guard is defense in
 * depth so a worker never grinds into an OOM crash on a job it cannot hold.
 *
 * Verified data points (frame-MP = width × height × frames / 1e6):
 * - 1055 frame-MP crashed every <=32GB VRAM worker; completed on 48GB/96GB GPUs
 * - 496 frame-MP crashed a 24GB worker with typical RAM
 * - all shapes <=320 frame-MP complete on 24GB workers
 * - a 24GB GPU with 125GB system RAM completes 1055 frame-MP (slowly)
 */

const LTX23_LONG_VIDEO_MIN_FRAMES = 122; // at/below 121 frames all current shapes fit 24GB
const LTX23_LONG_VIDEO_FRAME_MP_ANY_GPU = 320;
const LTX23_LONG_VIDEO_FRAME_MP_32GB_GPU = 600;
const LTX23_LONG_VIDEO_MIN_VRAM_GB = 30; // 32GB-class GPUs (RTX 5090 etc.)
const LTX23_LONG_VIDEO_HIGH_VRAM_GB = 40; // 48GB-class GPUs verified for max frame-MP jobs
const LTX23_LONG_VIDEO_MIN_RAM_GB = 96; // big system RAM absorbs offload + decode buffers

export interface VideoBudgetVerdict {
  allowed: boolean;
  /** Human-readable rejection reason (only set when allowed is false) */
  reason?: string;
}

/**
 * Check whether an LTX-2.3 video job fits this worker's memory budget.
 * Non-LTX workflows and short videos are always allowed.
 *
 * @param workflowId - Job workflow id (e.g. 'ltx23-22b-fp8_ia2v_distilled')
 * @param params - Requested output dimensions and frame count
 * @param vramGB - Detected GPU VRAM in GB (null when detection failed — fail open)
 * @param ramGB - Detected system RAM in GB
 */
export function checkLtxVideoBudget(
  workflowId: string,
  params: { width?: number; height?: number; frames?: number },
  vramGB: number | null,
  ramGB: number,
): VideoBudgetVerdict {
  if (!workflowId.startsWith('ltx23-')) {
    return { allowed: true };
  }

  const width = Number(params.width) || 0;
  const height = Number(params.height) || 0;
  const frames = Number(params.frames) || 0;

  if (frames < LTX23_LONG_VIDEO_MIN_FRAMES || width <= 0 || height <= 0) {
    return { allowed: true };
  }

  // Unknown VRAM -> fail open (matches sogni-socket behavior)
  if (vramGB === null || !Number.isFinite(vramGB) || vramGB <= 0) {
    return { allowed: true };
  }

  const frameMegapixels = (width * height * frames) / 1_000_000;
  const bigRam = ramGB >= LTX23_LONG_VIDEO_MIN_RAM_GB;

  if (frameMegapixels > LTX23_LONG_VIDEO_FRAME_MP_32GB_GPU) {
    const hasHighVram = vramGB >= LTX23_LONG_VIDEO_HIGH_VRAM_GB;
    const has32GBVramAndBigRam = vramGB >= LTX23_LONG_VIDEO_MIN_VRAM_GB && bigRam;
    if (!hasHighVram && !has32GBVramAndBigRam) {
      return {
        allowed: false,
        reason:
          `${width}x${height}x${frames}f (${Math.round(frameMegapixels)} frame-MP) needs ` +
          `>=${LTX23_LONG_VIDEO_HIGH_VRAM_GB}GB VRAM or >=${LTX23_LONG_VIDEO_MIN_VRAM_GB}GB VRAM with ` +
          `>=${LTX23_LONG_VIDEO_MIN_RAM_GB}GB RAM; this worker has ${vramGB}GB VRAM / ${ramGB}GB RAM`,
      };
    }
  } else if (frameMegapixels > LTX23_LONG_VIDEO_FRAME_MP_ANY_GPU) {
    if (vramGB < LTX23_LONG_VIDEO_MIN_VRAM_GB && !bigRam) {
      return {
        allowed: false,
        reason:
          `${width}x${height}x${frames}f (${Math.round(frameMegapixels)} frame-MP) needs ` +
          `>=${LTX23_LONG_VIDEO_MIN_VRAM_GB}GB VRAM or >=${LTX23_LONG_VIDEO_MIN_RAM_GB}GB RAM; ` +
          `this worker has ${vramGB}GB VRAM / ${ramGB}GB RAM`,
      };
    }
  }

  return { allowed: true };
}
