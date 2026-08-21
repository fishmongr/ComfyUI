import extractChunks from 'png-chunks-extract';
import { decode as decodeText } from 'png-chunk-text';
import sharp from 'sharp';
import { logger } from '../logger.js';
import { isVideoWorkflow, WorkflowId } from '../types.js';

/**
 * Decode iTXt (international text) PNG chunk.
 * iTXt structure: keyword + null + compression + compression_type + language + translated_keyword + null + text
 */
function decodeITXtChunk(data: Buffer): { keyword: string; text: string } | null {
  try {
    let pos = 0;

    // Read keyword until null byte
    const keywordBytes: number[] = [];
    while (pos < data.length && data[pos] !== 0) {
      keywordBytes.push(data[pos]);
      pos += 1;
    }
    const keyword = Buffer.from(keywordBytes).toString('utf8');

    // Skip past the null separator and compression flags (1 null byte + 2 compression bytes)
    pos += 3;

    // Skip language tag until null byte
    while (pos < data.length && data[pos] !== 0) pos += 1;
    pos += 1; // skip null byte

    // Skip translated keyword until null byte
    while (pos < data.length && data[pos] !== 0) pos += 1;
    pos += 1; // skip null byte

    // Remaining data is the text content
    const textBytes = data.subarray(pos);
    const rawText = textBytes.toString('utf8');

    // Handle case where text is ASCII codes
    if (rawText.includes(',')) {
      const asciiCodes = rawText.split(',').map(Number);
      if (!asciiCodes.some(Number.isNaN)) {
        // Verify all numbers are valid
        const text = Buffer.from(asciiCodes).toString('utf8');
        return { keyword, text };
      }
    }

    // Fallback to direct UTF-8 decoding
    return { keyword, text: rawText };
  } catch {
    return null;
  }
}

/**
 * Normalize a string for comparison.
 * Removes all special characters and whitespace, converts to lowercase.
 */
function normalizeString(str: string | undefined): string {
  return str ? str.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
}

/**
 * Extracted PNG metadata.
 */
export interface PngMetadata {
  Prompt: string;
  NegativePrompt: string;
  Steps: number;
  Size: string;
  ModelHash: string;
  Seed: number;
}

/**
 * ComfyUI workflow node interface.
 */
interface ComfyUINode {
  class_type: string;
  inputs: Record<string, any>;
  _meta?: { title?: string };
}

/**
 * ComfyUI workflow interface.
 */
interface ComfyUIWorkflow {
  [nodeId: string]: ComfyUINode;
}

/**
 * Extract metadata from ComfyUI workflow JSON.
 */
function extractMetadataFromComfyUIWorkflow(workflow: ComfyUIWorkflow): PngMetadata | null {
  try {
    let positivePrompt = '';
    let negativePrompt = '';
    let steps: number | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let modelName: string | null = null;
    let seed: number | null = null;

    // Extract information from different node types
    for (const [nodeId, node] of Object.entries(workflow)) {
      const { class_type, inputs } = node;

      switch (class_type) {
        case 'KSampler':
        case 'KSamplerAdvanced':
          // Extract sampling parameters (direct values)
          if (typeof inputs.steps === 'number') steps = inputs.steps;
          if (typeof inputs.seed === 'number') seed = inputs.seed;
          break;

        // SamplerCustomAdvanced doesn't expose steps/seed directly.
        // Steps come from its scheduler and seed comes from RandomNoise.
        case 'SamplerCustomAdvanced':
          // This node references other nodes for its parameters
          // We'll extract from the referenced nodes below
          break;

        // Custom scheduler nodes contain steps. Keep legacy node types here so
        // metadata remains readable for outputs made by older worker releases.
        case 'Flux2Scheduler':
        case 'BasicScheduler':
        case 'BetaSamplingScheduler':
          if (typeof inputs.steps === 'number') steps = inputs.steps;
          break;

        // OptimalStepsScheduler (used by Chroma, FLUX, Wan models)
        case 'OptimalStepsScheduler':
          if (typeof inputs.steps === 'number') steps = inputs.steps;
          break;

        // Custom sampler workflows use RandomNoise for seed.
        case 'RandomNoise':
          if (typeof inputs.noise_seed === 'number') seed = inputs.noise_seed;
          break;

        // MiniMax H3 carries the prompt and dimensions on the conditioning node
        case 'MiniMaxH3ImageToVideo':
        case 'MiniMaxH3ReferenceToVideo':
          if (typeof inputs.prompt === 'string') {
            positivePrompt += inputs.prompt + ' ';
          }
          if (typeof inputs.width === 'number') width = inputs.width;
          if (typeof inputs.height === 'number') height = inputs.height;
          break;

        case 'Krea2EditGroundedEncode':
        case 'TextEncodeQwenImageEditPlus':
        case 'CLIPTextEncode':
        case 'CLIPTextEncodeFlux':
          // Determine if this is a positive or negative conditioning node
          // Negative nodes are identified by title containing "negative" (case-insensitive)
          const nodeTitle = node._meta?.title?.toLowerCase() ?? '';
          const isNegative = nodeTitle.includes('negative');

          // Extract prompt text (direct values)
          let promptText = '';
          if (typeof inputs.text === 'string') {
            promptText += inputs.text + ' ';
          }
          if (typeof inputs.prompt === 'string') {
            promptText += inputs.prompt + ' ';
          }

          if (isNegative) {
            negativePrompt += promptText;
          } else {
            positivePrompt += promptText;
          }
          break;

        case 'UNETLoader':
        case 'UnetLoaderGGUF':
        case 'CheckpointLoaderSimple':
          // Extract model information (direct values)
          if (typeof inputs.unet_name === 'string') {
            modelName = inputs.unet_name;
          }
          if (typeof inputs.ckpt_name === 'string') {
            modelName = inputs.ckpt_name;
          }
          break;

        case 'EmptyLatentImage':
        case 'EmptySD3LatentImage':
        case 'EmptyFlux2LatentImage':
          // Extract image dimensions (direct values)
          if (typeof inputs.width === 'number') width = inputs.width;
          if (typeof inputs.height === 'number') height = inputs.height;
          break;

        case 'ImageScale':
          // Extract output dimensions from ImageScale node (used by Qwen workflows)
          // ImageScale is the final output resizer, so its dimensions are the actual output size
          if (typeof inputs.width === 'number') width = inputs.width;
          if (typeof inputs.height === 'number') height = inputs.height;
          break;

        case 'SaveImage':
          // Could potentially extract output settings here
          break;
      }
    }

    // Clean up prompts
    positivePrompt = positivePrompt.trim();
    negativePrompt = negativePrompt.trim();

    // For ComfyUI, we may not always have dimensions in the workflow
    // Use defaults or skip validation for size if not available
    const defaultWidth = 512;
    const defaultHeight = 512;

    // Validate we have the required fields.
    //
    // An empty positive prompt is NOT a missing metadata block. Artists routinely
    // submit edit and img2img renders with no prompt at all — the reference image
    // carries the intent — and the builder writes that through as `text: ''`
    // (workflows/builder.ts pickPrompt). Treating that as "no metadata found"
    // discarded a fully rendered, already-paid-for image: 829 of them fleet-wide in
    // the week to 2026-08-19, ~0.1-0.2% of image jobs, every model, every GPU.
    // Because it is a property of the request, all four images of a 4-up project
    // failed identically on four different workers.
    //
    // Steps and seed are what actually prove the block was read: they come from the
    // sampler nodes and cannot be blank on a real render. A prompt that is missing
    // when one was requested is still caught, one layer up — validateMetadata
    // compares against the expected prompt, so '' vs a real prompt fails there and
    // '' vs '' passes, which is the correct answer in both cases.
    if (steps === null || seed === null) {
      return null;
    }

    // Use defaults for missing dimensions
    if (width === null) width = defaultWidth;
    if (height === null) height = defaultHeight;

    return {
      Prompt: positivePrompt,
      NegativePrompt: negativePrompt,
      Steps: steps,
      Size: `${width}x${height}`,
      ModelHash: modelName || 'unknown', // Use model name as hash placeholder
      Seed: seed,
    };
  } catch (error) {
    logger.error('Error extracting metadata from ComfyUI workflow:', { error: (error as Error).message });
    return null;
  }
}

/**
 * Extract metadata from PNG tEXt and iTXt chunks.
 * SD/Forge/ComfyUI embed generation parameters in these chunks.
 */
export function extractMetadataFromPng(base64Image: string): PngMetadata | null {
  try {
    const buffer = Buffer.from(base64Image, 'base64');
    const chunks = extractChunks(buffer);

    // Handle both tEXt and iTXt chunks
    // text will typically be in tEXt chunk ISO-8859-1 encoding
    // but depending on the prompt (like if it has ... in it) it will be in iTXt which uses UTF-8
    const textChunks = chunks
      .filter((chunk: { name: string; data: Buffer }) => chunk.name === 'tEXt' || chunk.name === 'iTXt')
      .map((chunk: { name: string; data: Buffer }) => {
        try {
          if (chunk.name === 'iTXt') {
            return decodeITXtChunk(chunk.data);
          }
          return decodeText(chunk.data);
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Array<{ keyword: string; text: string }>;

    // First try ComfyUI workflow format (prompt chunk contains JSON)
    const promptChunk = textChunks.find((tc) => tc.keyword === 'prompt');
    if (promptChunk) {
      try {
        const workflow = JSON.parse(promptChunk.text) as ComfyUIWorkflow;
        const metadata = extractMetadataFromComfyUIWorkflow(workflow);
        if (metadata) {
          return metadata;
        }
      } catch {
        // Fall through to Automatic1111 format
      }
    }

    // Fall back to Automatic1111 format (parameters chunk)
    const parametersChunk = textChunks.find((tc) => tc.keyword === 'parameters');
    if (!parametersChunk) {
      return null;
    }

    const parametersString = parametersChunk.text;

    // Extract prompt first - it's everything before "Negative prompt:" or the first newline with parameters
    const promptMatch = parametersString.match(/^([^\n]+?)(?:\nNegative prompt:|(?=\nSteps:))/s);
    const Prompt = promptMatch ? promptMatch[1].trim() : null;

    // Extract negative prompt (between "Negative prompt:" and the parameters line)
    const negativeMatch = parametersString.match(/Negative prompt:\s*([^\n]*?)(?=\n[A-Z])/s);
    const NegativePrompt = negativeMatch ? negativeMatch[1].trim() : '';

    // Use simpler regex patterns but with word boundaries
    const stepsMatch = parametersString.match(/\bSteps:\s*(\d+)/);
    const sizeMatch = parametersString.match(/\bSize:\s*(\d+x\d+)/);
    const modelHashMatch = parametersString.match(/\bModel hash:\s*([\da-f]+)/i);
    const seedMatch = parametersString.match(/\bSeed:\s*(\d+)/);

    // Extract values if they exist, otherwise null
    const Steps = stepsMatch ? Number(stepsMatch[1]) : null;
    const Size = sizeMatch ? sizeMatch[1] : null;
    const ModelHash = modelHashMatch ? modelHashMatch[1] : null;
    const Seed = seedMatch ? Number(seedMatch[1]) : null;

    if (!Prompt || !Steps || !Size || !ModelHash || !Seed) {
      return null;
    }

    return {
      Prompt,
      NegativePrompt,
      Steps,
      Size,
      ModelHash,
      Seed,
    };
  } catch (error) {
    logger.error('Error extracting metadata from PNG:', { error: (error as Error).message });
    return null;
  }
}

/**
 * Expected metadata for validation.
 */
export interface ExpectedMetadata {
  ModelHash?: string;
  Steps?: number;
  Size?: string;
  Seed?: number;
  Prompt?: string;
  NegativePrompt?: string;
}

/**
 * Result of metadata validation.
 */
export interface MetadataValidationResult {
  valid: boolean;
  results: {
    [key: string]: {
      valid: boolean;
      expected?: unknown;
      found?: unknown;
      reason?: string;
    };
  };
}

// Minimum file size to be considered valid (corrupt files are usually smaller)
// Images: 20KB minimum - a corrupt all-black PNG is typically < 5KB
export const MIN_VALID_IMAGE_SIZE = 20000;
const MIN_VALID_IMAGE_BASE64_SIZE = Math.ceil(MIN_VALID_IMAGE_SIZE * 1.37); // ~37% larger for base64

// Videos: 30KB minimum normally, 10KB for short videos (<= 33 frames, ~2s at 16fps)
const MIN_VALID_VIDEO_SIZE = 30000;
const MIN_VALID_VIDEO_SIZE_SHORT = 10000;

/**
 * Validate image metadata against expected values.
 * Used to detect corrupted or malformed images.
 *
 * Disabled for video workflows.
 */
export function validateMetadata(
  base64Image: string,
  expected: ExpectedMetadata,
  workflowId?: WorkflowId,
): MetadataValidationResult {
  // Skip metadata validation for video workflows
  if (workflowId && isVideoWorkflow(workflowId)) {
    return {
      valid: true,
      results: {
        videoWorkflow: { valid: true, reason: 'Metadata validation skipped for video' },
      },
    };
  }

  // Check minimum file size
  const isValidFileSize = base64Image.length >= MIN_VALID_IMAGE_BASE64_SIZE;
  if (!isValidFileSize) {
    return {
      valid: false,
      results: {
        Prompt: { valid: false, reason: 'File size too small' },
        ModelHash: { valid: false, reason: 'File size too small' },
        Steps: { valid: false, reason: 'File size too small' },
        Size: { valid: false, reason: 'File size too small' },
        Seed: { valid: false, reason: 'File size too small' },
      },
    };
  }

  // Extract metadata from PNG
  const metadata = extractMetadataFromPng(base64Image);
  if (!metadata) {
    return {
      valid: false,
      results: {
        Prompt: { valid: false, reason: 'No metadata found' },
        NegativePrompt: { valid: false, reason: 'No metadata found' },
        ModelHash: { valid: false, reason: 'No metadata found' },
        Steps: { valid: false, reason: 'No metadata found' },
        Size: { valid: false, reason: 'No metadata found' },
        Seed: { valid: false, reason: 'No metadata found' },
      },
    };
  }

  // Validate each field
  const results: MetadataValidationResult['results'] = {
    Prompt: {
      valid: expected.Prompt ? normalizeString(metadata.Prompt) === normalizeString(expected.Prompt) : true,
      expected: expected.Prompt,
      found: metadata.Prompt,
    },
    NegativePrompt: {
      // Only validate negative prompt if the workflow actually embeds one (non-empty in PNG)
      // Some workflows use ConditioningZeroOut instead of CLIPTextEncode for negative,
      // which means the negative prompt isn't embedded in the PNG metadata
      valid: expected.NegativePrompt !== undefined && metadata.NegativePrompt
        ? normalizeString(metadata.NegativePrompt) === normalizeString(expected.NegativePrompt)
        : true,
      expected: expected.NegativePrompt,
      found: metadata.NegativePrompt,
    },
    ModelHash: {
      valid: expected.ModelHash ? metadata.ModelHash === expected.ModelHash : true,
      expected: expected.ModelHash,
      found: metadata.ModelHash,
    },
    Steps: {
      // due to factors like guide image, steps may be higher than expected
      valid: expected.Steps !== undefined ? metadata.Steps >= expected.Steps : true,
      expected: expected.Steps,
      found: metadata.Steps,
    },
    Size: {
      valid: expected.Size ? metadata.Size === expected.Size : true,
      expected: expected.Size,
      found: metadata.Size,
    },
    Seed: {
      valid: expected.Seed !== undefined ? metadata.Seed === expected.Seed : true,
      expected: expected.Seed,
      found: metadata.Seed,
    },
  };

  const allValid = Object.values(results).every((r) => r.valid);

  return { valid: allValid, results };
}

/**
 * Validate video file size.
 * Used to detect corrupted or malformed videos.
 *
 * @param buffer - The video file buffer
 * @param requestedFrames - Number of frames requested (optional)
 * @returns true if the video size is valid, false otherwise
 */
export function validateVideoSize(buffer: Buffer, requestedFrames?: number): boolean {
  const minSize = requestedFrames !== undefined && requestedFrames <= 33
    ? MIN_VALID_VIDEO_SIZE_SHORT
    : MIN_VALID_VIDEO_SIZE;
  return buffer.length >= minSize;
}

/**
 * Validate image file size from a buffer.
 * Used to detect corrupted or malformed images.
 *
 * @param buffer - The image file buffer
 * @returns true if the image size is valid, false otherwise
 */
export function validateImageSize(buffer: Buffer): boolean {
  return buffer.length >= MIN_VALID_IMAGE_SIZE;
}

// Channel means on the 0-255 scale. An image whose brightest channel averages
// at or below BLACK_IMAGE_MAX_MEAN is indistinguishable from a black frame; a
// source whose brightest channel averages at least IMAGE_SIGNAL_MIN_MEAN
// carried real picture information. The gap between the two keeps a merely
// dark-but-valid image out of both buckets.
export const BLACK_IMAGE_MAX_MEAN = 1.0;
export const IMAGE_SIGNAL_MIN_MEAN = 5.0;

/**
 * Largest per-channel mean brightness (0-255) in an image, or null when the
 * buffer could not be decoded.
 *
 * MIN_VALID_IMAGE_SIZE only catches a black frame while the file stays tiny,
 * which stops being true as resolution grows: a solid-black PNG measures ~12KB
 * at 2048px square but ~48KB at 4096px and ~671KB at 15360px, and the JPEG we
 * emit above 7680px is larger still. Upscaler output is large by definition, so
 * detecting a black result there needs the pixels, not the file size.
 *
 * The image is shrunk to a 32px box first, so the cost is a decode plus a few
 * thousand bytes of arithmetic rather than a full-resolution scan.
 */
export async function maxChannelMean(buffer: Buffer): Promise<number | null> {
  try {
    // limitInputPixels is disabled because a 16K square exceeds sharp's default
    // ceiling, and this only ever reads an artifact the worker just produced.
    const { data, info } = await sharp(buffer, {
      sequentialRead: true,
      limitInputPixels: false,
    })
      .resize(32, 32, { fit: 'inside' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.channels < 1 || data.length === 0) return null;

    const totals = new Array<number>(info.channels).fill(0);
    for (let i = 0; i < data.length; i += info.channels) {
      for (let c = 0; c < info.channels; c += 1) totals[c] += data[i + c];
    }
    const pixels = data.length / info.channels;
    return Math.max(...totals.map(total => total / pixels));
  } catch (error) {
    logger.warn(`Could not measure image brightness: ${(error as Error).message}`);
    return null;
  }
}
