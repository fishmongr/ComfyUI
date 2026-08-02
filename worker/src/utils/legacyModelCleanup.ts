import fs from 'node:fs';
import path from 'node:path';

export interface LegacyModelCleanupResult {
  removedPaths: string[];
  skippedAliasedPaths: string[];
  failedPaths: Array<{ path: string; error: string }>;
  reclaimedBytes: number;
}

/**
 * Model directories owned by the retired Automatic1111 and Stable Forge
 * workers. ComfyUI does not use these names.
 *
 * ControlNet and VAE need an extra guard: on case-insensitive Windows bind
 * mounts they are the same directories as ComfyUI's controlnet and vae paths.
 */
const LEGACY_MODEL_DIRS: ReadonlyArray<{
  name: string;
  comfyAlias?: string;
}> = [
  { name: 'Stable-diffusion' },
  { name: 'ControlNet', comfyAlias: 'controlnet' },
  { name: 'VAE', comfyAlias: 'vae' },
  { name: 'VAE-approx' },
  { name: 'karlo' },
];

function sameFilesystemEntry(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left);
    const rightStat = fs.statSync(right);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function availableBytes(root: string): number | null {
  try {
    const stats = fs.statfsSync(root);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/**
 * Remove retired-worker model directories from a ComfyUI models volume.
 *
 * This deliberately does no directory-size walk. It is called only after the
 * filesystem has refused a model download for lack of space, and rm already
 * has to visit every removed entry. Reclaimed space is measured with two
 * constant-cost statfs calls.
 */
export function purgeLegacyWorkerModelDirs(modelsRoot: string): LegacyModelCleanupResult {
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync(modelsRoot);
  } catch {
    return {
      removedPaths: [],
      skippedAliasedPaths: [],
      failedPaths: [],
      reclaimedBytes: 0,
    };
  }

  const beforeBytes = availableBytes(resolvedRoot);
  const removedPaths: string[] = [];
  const skippedAliasedPaths: string[] = [];
  const failedPaths: Array<{ path: string; error: string }> = [];

  for (const legacyDir of LEGACY_MODEL_DIRS) {
    const legacyPath = path.join(resolvedRoot, legacyDir.name);
    if (!fs.existsSync(legacyPath)) continue;

    if (legacyDir.comfyAlias) {
      const comfyPath = path.join(resolvedRoot, legacyDir.comfyAlias);
      if (sameFilesystemEntry(legacyPath, comfyPath)) {
        skippedAliasedPaths.push(legacyPath);
        continue;
      }
    }

    try {
      fs.rmSync(legacyPath, { recursive: true, force: true });
      removedPaths.push(legacyPath);
    } catch (error: any) {
      failedPaths.push({
        path: legacyPath,
        error: String(error?.message ?? error),
      });
    }
  }

  const afterBytes = availableBytes(resolvedRoot);
  return {
    removedPaths,
    skippedAliasedPaths,
    failedPaths,
    reclaimedBytes: beforeBytes !== null && afterBytes !== null
      ? Math.max(0, afterBytes - beforeBytes)
      : 0,
  };
}
