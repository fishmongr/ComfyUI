import sharp from 'sharp';
import { logger } from '../logger.js';

/**
 * High-quality JPEG conversion settings.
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

/**
 * Convert a PNG buffer to high-quality JPEG.
 * Uses sharp with optimized settings matching automatic-query.
 * 
 * @param pngBuffer - The PNG image buffer
 * @returns JPEG buffer, or null if conversion fails
 */
export async function convertPngToJpeg(pngBuffer: Buffer): Promise<Buffer | null> {
  try {
    const jpegBuffer = await sharp(pngBuffer)
      .toColourspace('srgb')
      .withMetadata()
      .jpeg(JPEG_OPTIONS)
      .toBuffer();

    const originalSize = pngBuffer.length;
    const jpegSize = jpegBuffer.length;
    const reduction = ((1 - jpegSize / originalSize) * 100).toFixed(1);

    logger.debug(`PNG→JPEG conversion: ${(originalSize / 1024).toFixed(1)}KB → ${(jpegSize / 1024).toFixed(1)}KB (${reduction}% smaller)`);

    return jpegBuffer;
  } catch (error) {
    logger.warn('Failed to convert PNG to JPEG', { error: (error as Error).message });
    return null;
  }
}

/**
 * Convert an image buffer to the specified format.
 * Currently supports PNG (passthrough) and JPEG conversion.
 * 
 * @param buffer - The original image buffer
 * @param targetFormat - Target format ('png' or 'jpg')
 * @param sourceFormat - Source format hint (optional, defaults to 'png')
 * @returns Object with converted buffer and content type
 */
export async function convertImageFormat(
  buffer: Buffer,
  targetFormat: 'png' | 'jpg',
  sourceFormat: string = 'png',
): Promise<{ buffer: Buffer; contentType: string }> {
  // If target is PNG or source matches target, pass through
  if (targetFormat === 'png' || sourceFormat === 'jpg' || sourceFormat === 'jpeg') {
    return {
      buffer,
      contentType: sourceFormat === 'jpg' || sourceFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
    };
  }

  // Convert to JPEG
  const jpegBuffer = await convertPngToJpeg(buffer);
  
  if (jpegBuffer) {
    return {
      buffer: jpegBuffer,
      contentType: 'image/jpeg',
    };
  }

  // Fallback to original if conversion fails
  logger.warn('JPEG conversion failed, using original PNG');
  return {
    buffer,
    contentType: 'image/png',
  };
}

