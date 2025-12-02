import { logger } from '../logger.js';
import { isVideoWorkflow, WorkflowId } from '../types.js';

/**
 * NSFW terms list for prompt checking.
 * This is a simplified version - the full list would be more comprehensive.
 */
const NSFW_TERMS = new Set([
  'nude', 'naked', 'nsfw', 'porn', 'xxx', 'explicit', 'hentai',
  'pornographic', 'sexual', 'genitals', 'erotic', 'lewd',
]);

/**
 * Check if a prompt contains NSFW terms.
 * Currently returns false for video workflows (disabled).
 */
export function checkIfPromptIsNSFW(
  positivePrompt: string,
  negativePrompt: string,
  stylePrompt: string,
  workflowId?: WorkflowId,
): boolean {
  // Skip NSFW prompt check for video workflows
  if (workflowId && isVideoWorkflow(workflowId)) {
    return false;
  }

  const combinedPrompt = `${positivePrompt} ${negativePrompt} ${stylePrompt}`.toLowerCase();

  for (const term of NSFW_TERMS) {
    // Use word boundary matching
    const pattern = new RegExp(`\\b${term}\\b`, 'i');
    if (pattern.test(combinedPrompt)) {
      logger.warn(`NSFW term detected in prompt: ${term}`);
      return true;
    }
  }

  return false;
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

/**
 * Detect NSFW content in an image.
 * Currently returns false for video workflows (disabled).
 *
 * Future implementation will use nsfwjs/tensorflow.
 */
export async function detectNSFW(
  _base64Image: string,
  workflowId?: WorkflowId,
): Promise<NSFWDetectionResult> {
  // Skip NSFW image detection for video workflows
  if (workflowId && isVideoWorkflow(workflowId)) {
    return { isNSFW: false };
  }

  // TODO: Implement actual NSFW detection for image workflows
  // This will require:
  // 1. npm install @tensorflow/tfjs-node nsfwjs
  // 2. Load the model on startup
  // 3. Classify images during job execution
  //
  // For now, return false (assume safe)
  return { isNSFW: false };
}

/**
 * Initialize NSFW detection model.
 * Call this on worker startup.
 */
export async function initializeNSFWModel(): Promise<void> {
  // TODO: Load nsfwjs model when adding image workflow support
  // const tf = require('@tensorflow/tfjs-node');
  // const nsfw = require('nsfwjs');
  // tf.enableProdMode();
  // model = await nsfw.load();
  logger.info('NSFW detection: disabled for video workflows');
}

