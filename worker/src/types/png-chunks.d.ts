declare module 'png-chunks-extract' {
  interface PngChunk {
    name: string;
    data: Buffer;
  }
  function extractChunks(buffer: Buffer): PngChunk[];
  export = extractChunks;
}

declare module 'png-chunk-text' {
  interface TextChunk {
    keyword: string;
    text: string;
  }
  /** What encode() actually returns: a named chunk, not a bare buffer. */
  interface EncodedTextChunk {
    name: string;
    data: Uint8Array;
  }
  export function encode(keyword: string, text: string): EncodedTextChunk;
  export function decode(data: Buffer): TextChunk;
}

declare module 'nsfwjs' {
  interface NSFWPrediction {
    className: 'Porn' | 'Sexy' | 'Hentai' | 'Neutral' | 'Drawing';
    probability: number;
  }

  interface NSFWModel {
    classify(input: unknown, topK?: number): Promise<NSFWPrediction[]>;
  }

  interface LoadOptions {
    type?: 'graph' | 'layers';
    size?: number;
  }

  export function load(modelType?: string, options?: LoadOptions): Promise<NSFWModel>;
}
