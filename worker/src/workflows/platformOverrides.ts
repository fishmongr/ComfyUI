import type { ModelFileDescriptor, WorkflowConfig } from './configLoader.js';

/**
 * Compute backend ComfyUI runs on.
 *
 * `cuda` is every existing NVIDIA worker and is a no-op throughout this module.
 * `mps` is PyTorch Metal on Apple Silicon. MPS cannot hold fp8 or nvfp4 tensors
 * at all, so the fp8/nvfp4 weights our templates and the API model catalog
 * name must be swapped for GGUF or bf16 equivalents. Both the template graph
 * and the download catalog are rewritten from the same table below so the
 * worker downloads exactly the file the graph will load.
 */
export type ComfyPlatform = 'cuda' | 'mps';

export const COMFY_PLATFORMS: readonly ComfyPlatform[] = ['cuda', 'mps'];

export function defaultComfyPlatform(platform: NodeJS.Platform = process.platform): ComfyPlatform {
  return platform === 'darwin' ? 'mps' : 'cuda';
}

/**
 * Resolve COMFY_PLATFORM. Empty/unset falls back to the host default; anything
 * other than a known platform is a configuration error, not a silent cuda.
 */
export function parseComfyPlatform(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform,
): ComfyPlatform {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') {
    return defaultComfyPlatform(platform);
  }
  if ((COMFY_PLATFORMS as readonly string[]).includes(value)) {
    return value as ComfyPlatform;
  }
  throw new Error(
    `Unsupported COMFY_PLATFORM: "${raw}" (expected one of: ${COMFY_PLATFORMS.join(', ')})`,
  );
}

/** One loader node as a template names it: class, file input, and file. */
export interface LoaderNodeSignature {
  classType: string;
  /** The input that carries the weight file name (unet_name, clip_name, ...). */
  inputKey: string;
  /** Exact file name in that input; also the `tensorFile` in the API catalog. */
  file: string;
}

export interface PlatformLoaderOverride {
  /** Template node to rewrite, matched on class_type + file input. */
  from: LoaderNodeSignature;
  /**
   * Replacement. The node id and every other input (including link arrays)
   * are preserved; only class_type and the file input change, minus any
   * `dropInputs` the replacement node class does not accept. ComfyUI forwards
   * every prompt input as a kwarg, so an unknown key is a TypeError at load.
   */
  to: LoaderNodeSignature & { dropInputs?: readonly string[] };
  /**
   * Catalog descriptor for the replacement weights. `bytes` is the exact file
   * size, so the download manager verifies by size. sha256 is recorded once
   * known; until then the file is size-verified only (the existing no-digest
   * catalog convention).
   */
  download: {
    tensorDownload: string;
    bytes: number;
    destinationFolder: string;
    sha256?: string;
  };
}

// TODO: record sha256 digests for every replacement file below once they have
// been hashed on a worker; the catalog then gains marker-based verification.
const MPS_LOADER_OVERRIDES: readonly PlatformLoaderOverride[] = [
  {
    // Official Comfy-Org int8 (convrot) weights on core loaders: every H3 mode
    // works, including the vision-tower reference paths (I2V validated on MPS
    // 2026-08-24, 156 s/step at 512x124f on an M1 Max). The community GGUF
    // pair (Q8_0 DiT + Q4_K_M encoder, unsloth) remains the smaller-memory
    // fallback for t2v-only hosts and needs the vendored ComfyUI-GGUF patches.
    from: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors' },
    to: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'minimax_h3_fl2va_pruned_int8_convrot.safetensors' },
    download: {
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors',
      bytes: 20970379616,
      sha256: 'e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a',
      destinationFolder: 'models/diffusion_models',
    },
  },
  {
    from: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'minimax_h3_ref2va_pruned_fp8_scaled.safetensors' },
    to: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'minimax_h3_ref2va_pruned_int8_convrot.safetensors' },
    download: {
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors',
      bytes: 20970379616,
      sha256: '9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779',
      destinationFolder: 'models/diffusion_models',
    },
  },
  {
    // The int8 encoder keeps the Qwen3-VL vision tower, which the reference
    // modes feed images through; the Q4 GGUF encoder is text-only.
    from: { classType: 'CLIPLoader', inputKey: 'clip_name', file: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors' },
    to: { classType: 'CLIPLoader', inputKey: 'clip_name', file: 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors' },
    download: {
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors',
      bytes: 27141342152,
      sha256: 'bc2ced0fbea64757fa9acddccfc0b3f4819d1dcf1da6c124d690d368be283923',
      destinationFolder: 'models/text_encoders',
    },
  },
  {
    // Same core loader, bf16 weights instead of fp8-scaled.
    from: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'krea2_turbo_fp8_scaled.safetensors' },
    to: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'krea2_turbo_fp16.safetensors' },
    download: {
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/diffusion_models/krea2_turbo_fp16.safetensors',
      bytes: 25640190760,
      sha256: 'f1ad51f04bdd8e41dc486363ff9be9cbfb6cd2fc9cdb008f4a9638f76341bc85',
      destinationFolder: 'models/diffusion_models',
    },
  },
  {
    // The Civitai release the Fast network serves (version 3078453) only ships
    // fp8, so the bf16 copy is produced from our own fp8 file with
    // scripts/cast_safetensors_streaming.py --dtype fp16 (a lossless expansion of the same
    // values) and hosted on R2 next to the original.
    from: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'dark_beast_krea2_fp8.safetensors' },
    to: { classType: 'UNETLoader', inputKey: 'unet_name', file: 'dark_beast_krea2_fp16.safetensors' },
    download: {
      tensorDownload: 'https://cdn.sogni.ai/ComfyUI/models/diffusion_models/dark_beast_krea2_fp16.safetensors',
      bytes: 25640235224,
      destinationFolder: 'models/diffusion_models',
      sha256: 'e0d98e304eeab7eb237259b75b9e118a63e1e6e9798a156d1efccba4455bd21c',
    },
  },
  {
    from: { classType: 'CLIPLoader', inputKey: 'clip_name', file: 'qwen3vl_4b_fp8_scaled.safetensors' },
    to: { classType: 'CLIPLoader', inputKey: 'clip_name', file: 'qwen3vl_4b_bf16.safetensors' },
    download: {
      tensorDownload: 'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/text_encoders/qwen3vl_4b_bf16.safetensors',
      bytes: 8875719384,
      destinationFolder: 'models/text_encoders',
    },
  },
];

export const PLATFORM_LOADER_OVERRIDES: Readonly<Record<ComfyPlatform, readonly PlatformLoaderOverride[]>> = {
  cuda: [],
  mps: MPS_LOADER_OVERRIDES,
};

export function getPlatformLoaderOverrides(platform: ComfyPlatform): readonly PlatformLoaderOverride[] {
  return PLATFORM_LOADER_OVERRIDES[platform] ?? [];
}

export interface AppliedLoaderOverride {
  nodeId: string;
  override: PlatformLoaderOverride;
}

/**
 * Rewrite loader nodes in a parsed API-format prompt graph in place.
 *
 * The node id is never changed, so manifest parameter paths and every link
 * array pointing at the node keep resolving. Only the matched node's
 * class_type, its file input, and any `dropInputs` change; all other inputs
 * keep their values and relative order.
 */
export function applyPlatformLoaderOverrides(
  graph: Record<string, unknown>,
  platform: ComfyPlatform,
): AppliedLoaderOverride[] {
  const overrides = getPlatformLoaderOverrides(platform);
  const applied: AppliedLoaderOverride[] = [];
  if (overrides.length === 0) {
    return applied;
  }

  for (const [nodeId, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    const inputs = nodeObj.inputs;
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) continue;
    const inputRecord = inputs as Record<string, unknown>;

    const override = overrides.find(
      (candidate) =>
        candidate.from.classType === nodeObj.class_type &&
        inputRecord[candidate.from.inputKey] === candidate.from.file,
    );
    if (!override) continue;

    const dropInputs = override.to.dropInputs ?? [];
    const nextInputs: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(inputRecord)) {
      if (key === override.from.inputKey) {
        nextInputs[override.to.inputKey] = override.to.file;
        continue;
      }
      if (dropInputs.includes(key)) continue;
      nextInputs[key] = value;
    }
    if (!(override.to.inputKey in nextInputs)) {
      nextInputs[override.to.inputKey] = override.to.file;
    }

    nodeObj.class_type = override.to.classType;
    nodeObj.inputs = nextInputs;
    applied.push({ nodeId, override });
  }

  return applied;
}

export interface AppliedCatalogOverride {
  groupKey: string;
  from: ModelFileDescriptor;
  to: ModelFileDescriptor;
}

/**
 * Build the catalog descriptor the download manager should use in place of
 * an fp8/nvfp4 file the platform cannot load.
 */
export function buildOverrideFileDescriptor(
  original: ModelFileDescriptor,
  override: PlatformLoaderOverride,
  platform: ComfyPlatform,
): ModelFileDescriptor {
  const descriptor: ModelFileDescriptor = {
    tensorFile: override.to.file,
    destinationFolder: override.download.destinationFolder,
    tensorDownload: override.download.tensorDownload,
    bytes: override.download.bytes,
    bytesExact: true,
    description: `${original.description ?? original.tensorFile} (${platform} replacement for ${original.tensorFile})`,
  };
  if (override.download.sha256) {
    descriptor.sha256 = override.download.sha256;
  }
  return descriptor;
}

/**
 * Rewrite the API model catalog in place so every consumer of
 * `config.downloads` (missing-file planning, availability scans, VRAM file
 * gating, integrity verification) sees the replacement file and never the
 * original. Runs once, right after the catalog is fetched, beside the retired
 * file filter.
 */
export function applyPlatformCatalogOverrides(
  config: Pick<WorkflowConfig, 'downloads'>,
  platform: ComfyPlatform,
): AppliedCatalogOverride[] {
  const overrides = getPlatformLoaderOverrides(platform);
  const applied: AppliedCatalogOverride[] = [];
  if (overrides.length === 0) {
    return applied;
  }

  for (const [groupKey, group] of Object.entries(config.downloads)) {
    if (!group?.files) continue;
    group.files = group.files.map((file) => {
      const override = overrides.find((candidate) => candidate.from.file === file.tensorFile);
      if (!override) {
        return file;
      }
      const replacement = buildOverrideFileDescriptor(file, override, platform);
      applied.push({ groupKey, from: file, to: replacement });
      return replacement;
    });
  }

  return applied;
}
