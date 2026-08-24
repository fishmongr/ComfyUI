import { logger } from '../logger.js';
import { isUpscaleWorkflow, isVideoWorkflow, WorkflowId } from '../types.js';

let nsfwTextPattern: RegExp | null = null;

/**
 * Escape a string before embedding it in a regex.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
}

/**
 * Create a term boundary pattern for regex matching.
 * \b breaks on terms ending in punctuation like "18+", so use explicit
 * ASCII word-char guards around the escaped term.
 */
function createTermBoundaryPattern(term: string): string {
  return `(?<![A-Za-z0-9_])${escapeRegExp(term)}(?![A-Za-z0-9_])`;
}

/**
 * Initialize NSFW prompt terms from the Sogni API worker config.
 * There is intentionally no embedded fallback list in the worker image.
 */
export function initializeNSFWTextTerms(terms: unknown): void {
  nsfwTextPattern = null;

  if (!Array.isArray(terms)) {
    throw new Error('NSFW text terms missing from Sogni API worker config');
  }

  const normalizedTerms = Array.from(new Set(
    terms
      .filter((term): term is string => typeof term === 'string')
      .map(term => term.trim().toLowerCase())
      .filter(Boolean),
  ));

  if (normalizedTerms.length === 0) {
    throw new Error('NSFW text terms from Sogni API worker config are empty');
  }

  nsfwTextPattern = new RegExp(
    normalizedTerms
      .map(createTermBoundaryPattern)
      .join('|'),
    'i',
  );

  logger.info(`NSFW text filter loaded (${normalizedTerms.length} terms)`);
}

/**
 * Check if a prompt contains NSFW terms.
 *
 * Note: Only checks positivePrompt and stylePrompt.
 * negativePrompt is excluded to avoid false positives
 * (e.g., "no nudity" in negative prompt would incorrectly flag).
 */
export function checkIfPromptIsNSFW(
  positivePrompt: string,
  _negativePrompt: string,
  stylePrompt: string,
): boolean {
  // Only check positive and style prompts - negative prompts often contain
  // NSFW terms to exclude them (e.g., "no nudity") which causes false flags
  const combinedPrompt = `${positivePrompt} ${stylePrompt}`.toLowerCase();

  if (!nsfwTextPattern) {
    throw new Error('NSFW text filter is not initialized');
  }

  // Do not log the detection result. Worker operators can view local logs, and
  // whether an artist's prompt triggered the filter is private job data.
  return nsfwTextPattern.test(combinedPrompt);
}

/**
 * Result of NSFW image detection.
 */
export interface NSFWDetectionResult {
  isNSFW: boolean;
  predictions?: {
    porn: number;
    sexy: number;
    hentai: number;
    neutral: number;
    drawing: number;
  };
}

// NSFW model instance (lazy loaded)
let nsfwModel: unknown = null;
let nsfwModelLoading = false;
let nsfwModelError: Error | null = null;

/**
 * Load the NSFW detection model.
 * Uses nsfwjs with MobileNetV2Mid model.
 */
export async function loadNSFWModel(): Promise<boolean> {
  if (nsfwModel) {
    return true;
  }

  if (nsfwModelLoading) {
    // Wait for existing load to complete
    while (nsfwModelLoading) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return nsfwModel !== null;
  }

  if (nsfwModelError) {
    return false;
  }

  nsfwModelLoading = true;

  try {
    // Dynamic import to avoid loading tensorflow at startup
    const tf = await import('@tensorflow/tfjs');
    const nsfw = await import('nsfwjs-patched');

    tf.enableProdMode();

    const loadStartTime = Date.now();
    logger.info('Loading NSFW detection model...');

    nsfwModel = await nsfw.load('MobileNetV2Mid', { type: 'graph' });

    logger.info(`NSFW model loaded in ${Date.now() - loadStartTime}ms`);
    return true;
  } catch (error) {
    nsfwModelError = error as Error;
    logger.warn('Failed to load NSFW model', { error: (error as Error).message });
    return false;
  } finally {
    nsfwModelLoading = false;
  }
}

/**
 * Whether the output safety classifier applies to a workflow at all.
 *
 * Video workflows skip it because the check is too slow per frame. Upscalers
 * skip it because their output is the artist's own source image at a larger
 * size: a classifier hit there rejects nothing the artist does not already
 * hold, so in practice it only ever produced false positives that burned a
 * render and failed the job. The socket also forces disableSafety on upscale
 * jobs; this keeps the worker correct on its own if that flag is ever absent.
 */
export function safetyFilterAppliesToWorkflow(workflowId: WorkflowId): boolean {
  return !isVideoWorkflow(workflowId) && !isUpscaleWorkflow(workflowId);
}

/**
 * Detect NSFW content in an image.
 * Disabled for video and upscale workflows (see safetyFilterAppliesToWorkflow).
 *
 * @param base64Image - Base64 encoded image
 * @param workflowId - Optional workflow ID used to skip exempt workflows
 * @param convertToJpg - Whether to convert PNG to JPEG before detection (better accuracy)
 */
export async function detectNSFW(
  base64Image: string,
  workflowId?: WorkflowId,
  convertToJpg = true,
): Promise<NSFWDetectionResult> {
  // Skip NSFW image detection for workflows the filter does not apply to
  if (workflowId && !safetyFilterAppliesToWorkflow(workflowId)) {
    return { isNSFW: false };
  }

  // Load model if not already loaded
  if (!nsfwModel) {
    const loaded = await loadNSFWModel();
    if (!loaded) {
      logger.warn('NSFW detection skipped - model not available');
      return { isNSFW: false };
    }
  }

  try {
    const tf = await import('@tensorflow/tfjs');

    let imageBuffer: Buffer = Buffer.from(base64Image, 'base64');

    // Convert to JPEG if requested (can improve detection accuracy)
    if (convertToJpg) {
      try {
        const sharp = await import('sharp');
        const resized = await sharp.default(imageBuffer)
          .resize(224, 224, { fit: 'inside' })
          .jpeg({ quality: 90 })
          .toBuffer();
        imageBuffer = resized as Buffer;
      } catch {
        // If sharp fails, continue with original buffer
      }
    }

    // Decode image to tensor using CPU TensorFlow
    // First, decode the image buffer to raw pixels
    const sharp = await import('sharp');
    const { data, info } = await sharp.default(imageBuffer)
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Create tensor from pixel data
    const imageTensor = tf.tensor3d(new Uint8Array(data), [info.height, info.width, info.channels]);

    // Classify the image
    const model = nsfwModel as { classify: (tensor: unknown) => Promise<Array<{ className: string; probability: number }>> };
    const predictions = await model.classify(imageTensor);

    // Dispose tensor to free memory
    (imageTensor as { dispose: () => void }).dispose();

    // Extract probabilities
    const porn = predictions.find(p => p.className === 'Porn')?.probability || 0;
    const sexy = predictions.find(p => p.className === 'Sexy')?.probability || 0;
    const hentai = predictions.find(p => p.className === 'Hentai')?.probability || 0;
    const neutral = predictions.find(p => p.className === 'Neutral')?.probability || 0;
    const drawing = predictions.find(p => p.className === 'Drawing')?.probability || 0;

    // Check thresholds (same as automatic-query)
    const isPorn = porn > 0.5;
    const isSexy = sexy > 0.5;
    const isHentai = hentai > 0.5;
    const isNSFW = isPorn || isSexy || isHentai;

    return {
      isNSFW,
      predictions: { porn, sexy, hentai, neutral, drawing },
    };
  } catch (error) {
    logger.error('NSFW detection failed', { error: (error as Error).message });
    return { isNSFW: false };
  }
}

/**
 * Initialize NSFW detection.
 * Call this on worker startup.
 *
 * @param preload - If true, load the model immediately (blocking).
 *                  If false or unset, model will load on first use.
 *                  Can also be controlled via PRELOAD_NSFW_MODEL env var.
 */
export async function initializeNSFWModel(preload?: boolean): Promise<void> {
  const shouldPreload = preload ?? process.env.PRELOAD_NSFW_MODEL === '1';

  if (shouldPreload) {
    logger.info('NSFW detection: preloading model...');
    const startTime = Date.now();
    const loaded = await loadNSFWModel();
    if (loaded) {
      logger.info(`NSFW model preloaded in ${Date.now() - startTime}ms`);
    } else {
      logger.warn('NSFW model preload failed - will retry on first use');
    }
  } else {
    logger.info('NSFW detection: available (model will load on first use)');
  }
}

/**
 * Check if NSFW model is loaded.
 */
export function isNSFWModelLoaded(): boolean {
  return nsfwModel !== null;
}
