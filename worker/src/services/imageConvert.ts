import sharp from 'sharp';
import extractChunks from 'png-chunks-extract';
import { decode as decodeText } from 'png-chunk-text';
import { logger } from '../logger.js';

/**
 * High-quality JPEG conversion settings for final images.
 * Matches the automatic-query worker for consistency.
 */
const JPEG_OPTIONS: sharp.JpegOptions = {
  quality: 92, // High quality but reasonable file size
  progressive: false, // Baseline JPEG for faster loading
  mozjpeg: true, // Use mozjpeg encoder for better compression
  chromaSubsampling: '4:4:4', // Full color information (no subsampling)
  trellisQuantisation: true, // Helps optimize quality
  overshootDeringing: false, // Reduces artifacts
  optimiseCoding: true, // Better encoding
};

/** High-quality WebP settings for final image exports. */
const WEBP_OPTIONS: sharp.WebpOptions = {
  quality: 92,
  smartSubsample: true,
  effort: 4,
};

/**
 * High-compression JPEG settings for preview thumbnails.
 * ComfyUI previews are already low quality (latent2rgb), so we compress heavily
 * to minimize bandwidth and storage while maintaining acceptable preview quality.
 */
const PREVIEW_JPEG_OPTIONS: sharp.JpegOptions = {
  quality: 60, // High compression for previews (they're already low quality)
  progressive: false, // Baseline JPEG for faster loading
  mozjpeg: true, // Use mozjpeg encoder for better compression
  chromaSubsampling: '4:2:0', // Standard chroma subsampling (saves bandwidth)
  trellisQuantisation: true, // Optimize compression
  overshootDeringing: true, // Reduce artifacts at lower quality
  optimiseCoding: true, // Better encoding
  optimizeScans: true, // Further optimize
};

/**
 * Decode iTXt (international text) PNG chunk.
 * iTXt supports UTF-8 encoding, unlike tEXt which uses ISO-8859-1.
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
    return { keyword, text: textBytes.toString('utf8') };
  } catch {
    return null;
  }
}

/**
 * Extract text chunks from PNG buffer.
 * Returns a map of keyword -> text for all tEXt and iTXt chunks.
 */
function extractPngTextChunks(pngBuffer: Buffer): Map<string, string> {
  const textMap = new Map<string, string>();

  try {
    const chunks = extractChunks(pngBuffer);

    for (const chunk of chunks) {
      if (chunk.name !== 'tEXt' && chunk.name !== 'iTXt') continue;

      try {
        let decoded: { keyword: string; text: string } | null = null;

        if (chunk.name === 'iTXt') {
          decoded = decodeITXtChunk(chunk.data);
        } else {
          decoded = decodeText(chunk.data);
        }

        if (decoded) {
          textMap.set(decoded.keyword, decoded.text);
        }
      } catch {
        // Skip malformed chunks
      }
    }
  } catch (error) {
    logger.debug('Failed to extract PNG chunks', { error: (error as Error).message });
  }

  return textMap;
}

/**
 * Extract compact description from prompt JSON.
 * Returns a human-readable summary for EXIF ImageDescription field.
 * Limited to ~2KB to stay well within EXIF field limits.
 */
function extractPromptDescription(promptJson: string): string {
  try {
    const prompt = JSON.parse(promptJson);

    // Look for text prompt in common node types
    for (const node of Object.values(prompt) as Array<{ class_type?: string; inputs?: Record<string, unknown> }>) {
      if (!node || typeof node !== 'object') continue;
      const inputs = node.inputs;
      if (!inputs) continue;

      // Check common prompt input names
      const textFields = ['text', 'prompt', 'positive', 'positivePrompt'];
      for (const field of textFields) {
        const value = inputs[field];
        if (typeof value === 'string' && value.length > 0) {
          // Return truncated prompt if it's too long
          if (value.length > 2000) {
            return value.slice(0, 2000) + '...';
          }
          return value;
        }
      }
    }
  } catch {
    // Not valid JSON or unexpected structure
  }

  // Fallback: return truncated raw prompt
  if (promptJson.length > 2000) {
    return promptJson.slice(0, 2000) + '...';
  }
  return promptJson;
}

/**
 * Build EXIF metadata object from PNG text chunks.
 *
 * JPEG supports embedding metadata in EXIF fields. We use:
 * - ImageDescription: Human-readable prompt text
 * - UserComment: Full prompt/workflow JSON (base64 encoded if needed)
 * - Software: "ComfyUI"
 *
 * Note: EXIF has field size limits (~64KB per field), so very large
 * workflows may be truncated. For critical data, PNG format is recommended.
 */
function buildExifMetadata(pngTextChunks: Map<string, string>): sharp.Exif {
  const promptJson = pngTextChunks.get('prompt') || '';
  const workflowJson = pngTextChunks.get('workflow') || '';

  // Extract human-readable prompt for ImageDescription
  const description = promptJson ? extractPromptDescription(promptJson) : 'ComfyUI Generated Image';

  // Build combined metadata string for UserComment
  // Format: "ComfyUI\nprompt:<json>\nworkflow:<json>"
  // This format is compatible with tools that parse generation metadata
  const metadataParts: string[] = ['ComfyUI'];

  if (promptJson) {
    // Truncate if too long (EXIF UserComment has ~64KB limit)
    const truncatedPrompt = promptJson.length > 60000 ? promptJson.slice(0, 60000) + '...[truncated]' : promptJson;
    metadataParts.push(`prompt:${truncatedPrompt}`);
  }

  if (workflowJson) {
    // Workflow is typically larger, truncate more aggressively
    const truncatedWorkflow = workflowJson.length > 50000 ? workflowJson.slice(0, 50000) + '...[truncated]' : workflowJson;
    metadataParts.push(`workflow:${truncatedWorkflow}`);
  }

  const userComment = metadataParts.join('\n');

  return {
    IFD0: {
      ImageDescription: description,
      Software: 'ComfyUI',
      // Store full metadata in Make field (often displayed by image viewers)
      // Many AI art tools look here for generation info
      Make: 'ComfyUI',
    },
    IFD2: {
      // EXIF IFD - UserComment supports UTF-8 with proper encoding prefix
      UserComment: userComment,
    },
  };
}

/**
 * Convert a PNG buffer to high-quality JPEG with metadata preservation.
 * Extracts PNG text chunks (prompt, workflow) and embeds them in EXIF fields.
 *
 * @param pngBuffer - The PNG image buffer
 * @param isPreview - If true, uses high compression for preview thumbnails
 * @returns JPEG buffer with embedded metadata, or null if conversion fails
 */
export async function convertPngToJpeg(
  pngBuffer: Buffer,
  isPreview = false,
  embedPromptMetadata = true,
): Promise<Buffer | null> {
  try {
    // Extract PNG text chunks for metadata preservation (skip for previews)
    const textChunks = isPreview || !embedPromptMetadata ? new Map<string, string>() : extractPngTextChunks(pngBuffer);
    const hasMetadata = textChunks.size > 0;

    // Build EXIF metadata if we have PNG text chunks (not for previews)
    const exifData = hasMetadata ? buildExifMetadata(textChunks) : undefined;

    // Configure sharp with metadata options
    let sharpInstance = sharp(pngBuffer).toColourspace('srgb');

    if (exifData) {
      // Use withExif to write EXIF data
      sharpInstance = sharpInstance.withExif(exifData);
    }

    // Use high compression for previews, high quality for final images
    const jpegOptions = isPreview ? PREVIEW_JPEG_OPTIONS : JPEG_OPTIONS;
    const jpegBuffer = await sharpInstance.jpeg(jpegOptions).toBuffer();

    const originalSize = pngBuffer.length;
    const jpegSize = jpegBuffer.length;
    const reduction = ((1 - jpegSize / originalSize) * 100).toFixed(1);

    logger.debug(
      `PNG→JPEG conversion${isPreview ? ' (preview)' : ''}: ${(originalSize / 1024).toFixed(1)}KB → ${(jpegSize / 1024).toFixed(1)}KB (${reduction}% smaller)` +
        (hasMetadata ? ' [metadata preserved]' : ''),
    );

    return jpegBuffer;
  } catch (error) {
    logger.warn('Failed to convert PNG to JPEG', { error: (error as Error).message });
    return null;
  }
}

/**
 * Convert an image buffer to the specified format.
 * Supports PNG, JPEG, and WebP with optional prompt/workflow metadata.
 *
 * When converting PNG to JPEG:
 * - Prompt/workflow metadata is preserved in EXIF fields
 * - ImageDescription contains human-readable prompt
 * - UserComment contains full prompt/workflow JSON
 *
 * @param buffer - The original image buffer
 * @param targetFormat - Target format ('png', 'jpg', or 'webp')
 * @param sourceFormat - Source format hint (optional, defaults to 'png')
 * @param embedPromptMetadata - Preserve prompt/workflow metadata (defaults true)
 * @returns Object with converted buffer and content type
 */
export async function convertImageFormat(
  buffer: Buffer,
  targetFormat: 'png' | 'jpg' | 'webp',
  sourceFormat: string = 'png',
  embedPromptMetadata = true,
): Promise<{ buffer: Buffer; contentType: string }> {
  const normalizedSourceFormat = sourceFormat.toLowerCase() === 'jpeg' ? 'jpg' : sourceFormat.toLowerCase();
  const contentTypes = {
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
  } as const;

  // Preserve original bytes when no conversion or metadata stripping is needed.
  if (normalizedSourceFormat === targetFormat && embedPromptMetadata) {
    return {
      buffer,
      contentType: contentTypes[targetFormat],
    };
  }

  try {
    if (targetFormat === 'jpg' && normalizedSourceFormat === 'png') {
      const jpegBuffer = await convertPngToJpeg(buffer, false, embedPromptMetadata);
      if (jpegBuffer) {
        return {
          buffer: jpegBuffer,
          contentType: contentTypes.jpg,
        };
      }
      throw new Error('PNG to JPEG conversion failed');
    }

    const textChunks =
      embedPromptMetadata && normalizedSourceFormat === 'png' ? extractPngTextChunks(buffer) : new Map<string, string>();
    const exifData = textChunks.size > 0 ? buildExifMetadata(textChunks) : undefined;
    let sharpInstance = sharp(buffer).toColourspace('srgb');
    if (exifData && targetFormat !== 'png') {
      sharpInstance = sharpInstance.withExif(exifData);
    }

    let converted: Buffer;
    if (targetFormat === 'png') {
      converted = await sharpInstance.png().toBuffer();
    } else if (targetFormat === 'webp') {
      converted = await sharpInstance.webp(WEBP_OPTIONS).toBuffer();
    } else {
      converted = await sharpInstance.jpeg(JPEG_OPTIONS).toBuffer();
    }

    return {
      buffer: converted,
      contentType: contentTypes[targetFormat],
    };
  } catch (error) {
    logger.warn(`Image conversion to ${targetFormat.toUpperCase()} failed, using original`, {
      error: (error as Error).message,
    });
  }

  return {
    buffer,
    contentType:
      contentTypes[normalizedSourceFormat as keyof typeof contentTypes] || 'application/octet-stream',
  };
}
