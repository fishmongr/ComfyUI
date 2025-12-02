import { logger } from '../logger.js';
import { isVideoWorkflow, WorkflowId } from '../types.js';

/**
 * Expected metadata for validation.
 */
export interface ExpectedMetadata {
  ModelHash?: string;
  Steps?: number;
  Size?: string;
  Seed?: number;
  Prompt?: string;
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

// Minimum file size to be considered valid (20KB - corrupt images are usually smaller)
const MIN_VALID_FILE_SIZE = 20000;
const MIN_VALID_BASE64_SIZE = Math.ceil(MIN_VALID_FILE_SIZE * 1.37);

/**
 * Normalize a string for comparison.
 */
function normalizeString(str: string | undefined): string {
  return str ? str.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
}

/**
 * Extract metadata from PNG chunks.
 * ComfyUI embeds metadata in tEXt chunks.
 */
export function extractMetadataFromPng(_base64Image: string): Record<string, string> | null {
  // TODO: Implement PNG chunk parsing for image workflows
  // This will require:
  // 1. npm install png-chunks-extract png-chunk-text
  // 2. Parse tEXt chunks from PNG buffer
  // 3. Extract ComfyUI workflow/prompt metadata
  //
  // For now, return null (no metadata extraction for video)
  return null;
}

/**
 * Validate image metadata against expected values.
 * Used to detect corrupted or malformed images.
 *
 * Currently disabled for video workflows.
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
  const isValidFileSize = base64Image.length >= MIN_VALID_BASE64_SIZE;
  if (!isValidFileSize) {
    logger.warn('Image file size too small, may be corrupted', {
      size: base64Image.length,
      minRequired: MIN_VALID_BASE64_SIZE,
    });
    return {
      valid: false,
      results: {
        FileSize: {
          valid: false,
          expected: MIN_VALID_BASE64_SIZE,
          found: base64Image.length,
          reason: 'Image file too small',
        },
      },
    };
  }

  // Extract metadata from PNG
  const metadata = extractMetadataFromPng(base64Image);
  if (!metadata) {
    // For now, pass validation if we can't extract metadata
    // This will be stricter when image workflow support is added
    return {
      valid: true,
      results: {
        Metadata: { valid: true, reason: 'Metadata extraction not implemented' },
      },
    };
  }

  // Validate each field
  const results: MetadataValidationResult['results'] = {};

  if (expected.Prompt) {
    results.Prompt = {
      valid: normalizeString(metadata.Prompt) === normalizeString(expected.Prompt),
      expected: expected.Prompt,
      found: metadata.Prompt,
    };
  }

  if (expected.ModelHash) {
    results.ModelHash = {
      valid: metadata.ModelHash === expected.ModelHash,
      expected: expected.ModelHash,
      found: metadata.ModelHash,
    };
  }

  if (expected.Steps !== undefined) {
    const foundSteps = Number(metadata.Steps);
    results.Steps = {
      valid: foundSteps >= expected.Steps,
      expected: expected.Steps,
      found: metadata.Steps,
    };
  }

  if (expected.Size) {
    results.Size = {
      valid: metadata.Size === expected.Size,
      expected: expected.Size,
      found: metadata.Size,
    };
  }

  if (expected.Seed !== undefined) {
    results.Seed = {
      valid: metadata.Seed === String(expected.Seed),
      expected: expected.Seed,
      found: metadata.Seed,
    };
  }

  const allValid = Object.values(results).every(r => r.valid);

  return { valid: allValid, results };
}

