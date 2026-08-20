import { encode as encodeText } from 'png-chunk-text';
import {
  extractMetadataFromPng,
  validateMetadata,
  MIN_VALID_IMAGE_SIZE,
} from '../src/services/metadata.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

/**
 * CRC-32 (IEEE), computed here rather than imported: `crc-32` reaches this package
 * only by hoisting from png-chunks-extract, so importing it directly would make the
 * test depend on a module the worker never declares.
 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = -1;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) | 0;
}

/** Build one PNG chunk: length, type, data, CRC over type+data. */
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/**
 * A PNG carrying a ComfyUI `prompt` chunk, the way SaveImage writes it
 * (nodes.py: metadata.add_text("prompt", json.dumps(prompt))). Pixel data is
 * filler — nothing here decodes the image, but it has to clear the size gate that
 * runs before metadata is read.
 */
function buildComfyPng(workflow: Record<string, unknown>): string {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(64, 0); // width
  ihdrData.writeUInt32BE(64, 4); // height
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // colour type (RGBA)

  const textChunk = encodeText('prompt', JSON.stringify(workflow));
  const filler = Buffer.alloc(MIN_VALID_IMAGE_SIZE * 2, 0x7a);

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdrData),
    chunk(textChunk.name, Buffer.from(textChunk.data)),
    chunk('IDAT', filler),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

/** A minimal but realistic image graph: one sampler, one text encode, one loader. */
function workflowWithPrompt(promptText: string): Record<string, unknown> {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'krea2_turbo_fp8_scaled.safetensors' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: promptText }, _meta: { title: 'Positive Prompt' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: '' }, _meta: { title: 'Negative Prompt' } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024 } },
    '5': { class_type: 'KSampler', inputs: { steps: 8, seed: 987654321 } },
    '6': { class_type: 'SaveImage', inputs: {} },
  };
}

// --- an empty prompt is not a missing metadata block -----------------------

const emptyPromptPng = buildComfyPng(workflowWithPrompt(''));
const emptyExtract = extractMetadataFromPng(emptyPromptPng);

assert(emptyExtract !== null, 'an empty positive prompt still yields metadata');
assert(emptyExtract.Steps === 8, 'steps survive an empty prompt');
assert(emptyExtract.Seed === 987654321, 'the seed survives an empty prompt');
assert(emptyExtract.Size === '1024x1024', 'dimensions survive an empty prompt');
assert(emptyExtract.ModelHash === 'krea2_turbo_fp8_scaled.safetensors', 'the model survives an empty prompt');
assert(emptyExtract.Prompt === '', 'the empty prompt is reported as empty, not invented');

// The whole point: this render used to be thrown away after being paid for.
const emptyPromptValidation = validateMetadata(
  emptyPromptPng,
  { Steps: 8, Size: '1024x1024', Seed: 987654321, Prompt: '', NegativePrompt: '' },
  'krea2_turbo_fp8_scaled',
);
assert(emptyPromptValidation.valid, 'a render made with no prompt is accepted');

// A whitespace-only prompt is the same case.
const blankPng = buildComfyPng(workflowWithPrompt('   '));
const blankValidation = validateMetadata(
  blankPng,
  { Steps: 8, Size: '1024x1024', Seed: 987654321, Prompt: '   ', NegativePrompt: '' },
  'krea2_turbo_fp8_scaled',
);
assert(blankValidation.valid, 'a whitespace-only prompt is accepted');

// --- the guard still catches what it was built for -------------------------

const realPromptPng = buildComfyPng(workflowWithPrompt('a red fox in snow'));
const realValidation = validateMetadata(
  realPromptPng,
  { Steps: 8, Size: '1024x1024', Seed: 987654321, Prompt: 'a red fox in snow', NegativePrompt: '' },
  'krea2_turbo_fp8_scaled',
);
assert(realValidation.valid, 'a normal render still validates');

// A prompt that was requested but did not reach the PNG is still a failure — that
// is a genuinely malformed image, and relaxing the empty-prompt case must not
// weaken it.
const mismatch = validateMetadata(
  buildComfyPng(workflowWithPrompt('')),
  { Steps: 8, Size: '1024x1024', Seed: 987654321, Prompt: 'a red fox in snow', NegativePrompt: '' },
  'krea2_turbo_fp8_scaled',
);
assert(!mismatch.valid, 'a missing prompt that was requested is still rejected');
assert(mismatch.results.Prompt?.valid === false, 'the rejection points at the prompt field');

// Sampler values are what prove the block was actually read, so they stay required.
const noSampler = { ...workflowWithPrompt('a red fox in snow') };
delete (noSampler as Record<string, unknown>)['5'];
assert(extractMetadataFromPng(buildComfyPng(noSampler)) === null, 'a graph with no steps/seed yields no metadata');

// And a corrupt file is still a corrupt file.
assert(extractMetadataFromPng(Buffer.alloc(40_000, 0x11).toString('base64')) === null, 'a non-PNG yields no metadata');

console.log('metadata empty-prompt handling: all assertions passed');
