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
  export function encode(keyword: string, text: string): Buffer;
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

