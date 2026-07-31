import assert from 'node:assert/strict';
import sharp from 'sharp';
import extractChunks from 'png-chunks-extract';
import { decode as decodeText, encode as encodeText } from 'png-chunk-text';
import { convertImageFormat } from '../src/services/imageConvert.js';

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(name: string, data: Uint8Array): Buffer {
  const nameBuffer = Buffer.from(name, 'ascii');
  const dataBuffer = Buffer.from(data);
  const body = Buffer.concat([nameBuffer, dataBuffer]);
  const encoded = Buffer.alloc(12 + dataBuffer.length);
  encoded.writeUInt32BE(dataBuffer.length, 0);
  body.copy(encoded, 4);
  encoded.writeUInt32BE(crc32(body), encoded.length - 4);
  return encoded;
}

function addPngTextChunks(png: Buffer, entries: Record<string, string>): Buffer {
  const iendOffset = png.length - 12;
  assert.equal(png.subarray(iendOffset + 4, iendOffset + 8).toString('ascii'), 'IEND');
  const textChunks = Object.entries(entries).map(([key, value]) => {
    const encoded = encodeText(key, value);
    return pngChunk(encoded.name, encoded.data);
  });
  return Buffer.concat([png.subarray(0, iendOffset), ...textChunks, png.subarray(iendOffset)]);
}

function pngTextEntries(png: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  for (const chunk of extractChunks(png)) {
    if (chunk.name !== 'tEXt') continue;
    const decoded = decodeText(chunk.data);
    entries.set(decoded.keyword, decoded.text);
  }
  return entries;
}

async function main(): Promise<void> {
  const prompt = JSON.stringify({
    1: { class_type: 'CLIPTextEncode', inputs: { text: 'A copper robot in a wildflower meadow' } },
  });
  const workflow = JSON.stringify({ nodes: [{ id: 1, type: 'CLIPTextEncode' }] });
  const basePng = await sharp({
    create: {
      width: 32,
      height: 24,
      channels: 3,
      background: { r: 28, g: 110, b: 170 },
    },
  })
    .png()
    .toBuffer();
  const source = addPngTextChunks(basePng, { prompt, workflow });

  const pngWithMetadata = await convertImageFormat(source, 'png', 'png', true);
  assert.equal(pngWithMetadata.contentType, 'image/png');
  assert.equal(pngWithMetadata.buffer.equals(source), true);
  assert.equal(pngTextEntries(pngWithMetadata.buffer).get('prompt'), prompt);

  const pngWithoutMetadata = await convertImageFormat(source, 'png', 'png', false);
  assert.equal((await sharp(pngWithoutMetadata.buffer).metadata()).format, 'png');
  assert.equal(pngTextEntries(pngWithoutMetadata.buffer).has('prompt'), false);
  assert.equal(pngTextEntries(pngWithoutMetadata.buffer).has('workflow'), false);

  for (const format of ['jpg', 'webp'] as const) {
    const withMetadata = await convertImageFormat(source, format, 'png', true);
    const withMetadataInfo = await sharp(withMetadata.buffer).metadata();
    assert.equal(withMetadataInfo.format, format === 'jpg' ? 'jpeg' : 'webp');
    assert.ok(withMetadataInfo.exif, `${format} should contain EXIF prompt metadata`);
    assert.match(withMetadataInfo.exif.toString(), /ComfyUI/);
    assert.match(withMetadataInfo.exif.toString(), /copper robot/);

    const withoutMetadata = await convertImageFormat(source, format, 'png', false);
    const withoutMetadataInfo = await sharp(withoutMetadata.buffer).metadata();
    assert.equal(withoutMetadataInfo.format, format === 'jpg' ? 'jpeg' : 'webp');
    assert.equal(withoutMetadataInfo.exif, undefined);
  }

  console.log('Image export format and prompt-metadata checks passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
