import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BYTES_PER_GIB } from './vramDownloadLimit.js';

/**
 * Free space the worker refuses to consume, so filling the model directory can
 * never starve job temp files, ComfyUI's output directory, or the container
 * runtime itself.
 *
 * This replaces a flat "30GB must be free" rule that ignored how much was about
 * to be written: it passed with 31GB free and then pulled an 80GB model set.
 * The pending byte count is now required *on top of* this reserve, which makes
 * the check stricter for large downloads and more permissive for small ones.
 */
export const DEFAULT_MIN_FREE_DISK_GB = 20;

export type MinFreeDiskReserveSource = 'env' | 'default' | 'unified-memory';

export interface MinFreeDiskReserve {
  gb: number;
  source: MinFreeDiskReserveSource;
  /** Host RAM the unified-memory default was derived from; null otherwise. */
  totalRamGB: number | null;
}

/**
 * Platform default for the reserve.
 *
 * Apple Silicon has no discrete VRAM: model weights that do not fit in unified
 * memory are paged to swap files on the boot volume, the same volume the
 * models live on. A full disk therefore takes swap down with it — a kernel
 * panic with "LOW swap space" after model files filled the laptop (2026-08-20).
 * Keeping a full RAM's worth of headroom on top of the flat reserve means the
 * machine can always swap out everything it has resident.
 */
export function defaultMinFreeDiskGB(
  platform: NodeJS.Platform = process.platform,
  totalRamBytes: number = os.totalmem(),
): number {
  if (platform !== 'darwin') return DEFAULT_MIN_FREE_DISK_GB;
  const totalRamGB = Number.isFinite(totalRamBytes) && totalRamBytes > 0
    ? Math.ceil(totalRamBytes / BYTES_PER_GIB)
    : 0;
  return Math.max(DEFAULT_MIN_FREE_DISK_GB, totalRamGB + DEFAULT_MIN_FREE_DISK_GB);
}

/**
 * Effective reserve and where it came from. MIN_FREE_DISK_GB (any finite
 * non-negative number) overrides the platform default everywhere; a blank or
 * junk value is treated as unset rather than as a zero reserve.
 */
export function resolveMinFreeDiskReserve(
  raw: string | undefined = process.env.MIN_FREE_DISK_GB,
  platform: NodeJS.Platform = process.platform,
  totalRamBytes: number = os.totalmem(),
): MinFreeDiskReserve {
  const text = (raw ?? '').trim();
  if (text !== '') {
    const parsed = Number(text);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return { gb: parsed, source: 'env', totalRamGB: null };
    }
  }
  if (platform === 'darwin') {
    return {
      gb: defaultMinFreeDiskGB(platform, totalRamBytes),
      source: 'unified-memory',
      totalRamGB: Math.ceil(totalRamBytes / BYTES_PER_GIB),
    };
  }
  return { gb: DEFAULT_MIN_FREE_DISK_GB, source: 'default', totalRamGB: null };
}

/** One-line boot log for the reserve, e.g. "84GB (macOS unified-memory default: 64GB RAM + 20GB)". */
export function describeMinFreeDiskReserve(reserve: MinFreeDiskReserve = resolveMinFreeDiskReserve()): string {
  switch (reserve.source) {
    case 'env':
      return `${reserve.gb}GB (MIN_FREE_DISK_GB)`;
    case 'unified-memory':
      return `${reserve.gb}GB (macOS unified-memory default: ${reserve.totalRamGB}GB RAM + ${DEFAULT_MIN_FREE_DISK_GB}GB)`;
    default:
      return `${reserve.gb}GB (default)`;
  }
}

/**
 * Stable machine-readable reason used when local storage policy or capacity
 * prevents a model/LoRA download. This is propagated to sogni-socket so it
 * does not have to infer worker eligibility from human-readable error text.
 */
export const MODEL_DOWNLOAD_CAPACITY_ERROR_CODE = 'modelDownloadCapacityExceeded' as const;
export type ModelDownloadCapacityErrorCode = typeof MODEL_DOWNLOAD_CAPACITY_ERROR_CODE;

/**
 * Reserve in bytes, overridable with MIN_FREE_DISK_GB for hosts that keep the
 * model volume on a dedicated disk and want to run it closer to full.
 */
export function getMinFreeDiskBytes(): number {
  return resolveMinFreeDiskReserve().gb * BYTES_PER_GIB;
}

/**
 * Convert bytes to gigabytes.
 */
export function bytesToGB(bytes: number): number {
  return bytes / 1024 / 1024 / 1024;
}

/**
 * Convert gigabytes to bytes.
 */
export function gbToBytes(gb: number): number {
  return gb * 1024 * 1024 * 1024;
}

/**
 * Nearest ancestor of `p` that exists on disk.
 *
 * statfs(2) needs a path that resolves, and a model's destination directory is
 * routinely created only moments before the file lands in it.
 */
export function nearestExistingDir(p: string): string {
  let dir = path.resolve(p);
  // Bounded by path depth: dirname() of the root returns the root itself.
  for (;;) {
    if (fs.existsSync(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
}

/**
 * Bytes free on the filesystem backing `dirPath`, for an unprivileged writer.
 *
 * Uses statfs(2) directly instead of parsing `df` output: no subprocess, no
 * column/locale assumptions, and the kernel resolves symlinks for us. The old
 * implementation shelled out to `df -B1` and read the fourth whitespace field.
 *
 * CAVEAT: this is only as truthful as the filesystem underneath. Verified
 * byte-exact against the host on bare-metal Linux and on Windows bind mounts
 * (every installer deployment). Where the model directory lives on a
 * container-managed volume inside a virtual disk it reports the *virtual*
 * disk's headroom, which can be many times the host's real free space —
 * measured at 870GiB reported against 129GiB actually free on a Windows/WSL2
 * host with no bind mount, which is the SaladCloud deployment shape.
 * MAX_MODEL_FOLDER_SIZE_GB is the gate that still holds there.
 */
export function getAvailableDiskSpace(dirPath: string): number {
  const stats = fs.statfsSync(dirPath);
  return stats.bavail * stats.bsize;
}

export interface ModelDownloadCapacity {
  /** Bytes writable by the worker before the filesystem reserve is reached. */
  downloadHeadroomBytes: number;
  /** Raw bytes available to the unprivileged worker process. */
  availableBytes: number;
  /** Bytes intentionally kept free for renders, outputs, and the runtime. */
  reserveBytes: number;
}

/**
 * Snapshot the storage budget that may be consumed by future model downloads.
 *
 * The result mirrors the same two gates enforced by ModelDownloadManager:
 * filesystem free space above MIN_FREE_DISK_GB, and the optional
 * MAX_MODEL_FOLDER_SIZE_GB allowance. A null result means the filesystem could
 * not be inspected, so callers can omit the capability instead of advertising
 * a misleading zero-byte budget.
 */
export function getModelDownloadCapacity(
  modelsDir: string,
  maxModelFolderSizeGB?: number
): ModelDownloadCapacity | null {
  try {
    const probeDir = nearestExistingDir(modelsDir);
    const availableBytes = getAvailableDiskSpace(probeDir);
    const reserveBytes = getMinFreeDiskBytes();
    let downloadHeadroomBytes = Math.max(0, availableBytes - reserveBytes);

    if (maxModelFolderSizeGB !== undefined) {
      const folderAllowanceBytes = maxModelFolderSizeGB <= 0
        ? 0
        : Math.max(0, gbToBytes(maxModelFolderSizeGB) - getDirectorySize(modelsDir));
      downloadHeadroomBytes = Math.min(downloadHeadroomBytes, folderAllowanceBytes);
    }

    return {
      downloadHeadroomBytes: Math.floor(downloadHeadroomBytes),
      availableBytes: Math.floor(availableBytes),
      reserveBytes: Math.floor(reserveBytes),
    };
  } catch {
    return null;
  }
}

/**
 * Recursive size of a directory tree, in bytes.
 *
 * Replaces `du -sb`, which returned 12 bytes for the model directory in every
 * containerised deployment: /opt/comfy/models is a symlink to /data-models and
 * `du -s` measures the link itself rather than its target. That silently made
 * MAX_MODEL_FOLDER_SIZE_GB unenforceable inside Docker.
 *
 * The root path is resolved through symlinks; links found inside the tree are
 * never followed, so a stray self-reference cannot loop. Files hardlinked to
 * several paths are counted once per path, making the result an upper bound —
 * the safe direction for a cap.
 */
export function getDirectorySize(dirPath: string): number {
  let root: string;
  try {
    root = fs.realpathSync(dirPath);
  } catch {
    return 0;
  }

  let total = 0;
  const stack: string[] = [root];

  while (stack.length > 0) {
    const dir = stack.pop() as string;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // An unreadable subtree must not fail the whole check.
      continue;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Vanished mid-walk (a download finishing, a prune running).
        }
      }
    }
  }

  return total;
}

export interface DownloadSpaceCheck {
  allowed: boolean;
  reason: string;
  errorCode?: ModelDownloadCapacityErrorCode;
  currentSizeGB?: number;
  availableGB?: number;
}

/**
 * Whether there is room to write `requiredBytes` next to `destinationPath`.
 *
 * Called for every individual file, so it is the one gate that covers *all*
 * download paths including runtime LoRA fetches, which previously reached the
 * network with no disk check at all.
 *
 * Fails OPEN on an unexpected statfs error: this check is additive, and a
 * platform where statfs misbehaves should keep behaving as it did before
 * rather than lose the ability to fetch models entirely. The batch-level
 * checkDownloadAllowed() still fails closed.
 */
export function checkFreeSpaceFor(
  destinationPath: string,
  requiredBytes: number
): DownloadSpaceCheck {
  const probeDir = nearestExistingDir(path.dirname(destinationPath));

  let availableBytes: number;
  try {
    availableBytes = getAvailableDiskSpace(probeDir);
  } catch (error) {
    return {
      allowed: true,
      reason: `Free-space check skipped, statfs failed for ${probeDir}: ${error}`,
    };
  }

  const reserveBytes = getMinFreeDiskBytes();
  const availableGB = bytesToGB(availableBytes);

  if (availableBytes - requiredBytes < reserveBytes) {
    return {
      allowed: false,
      errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
      availableGB,
      reason:
        `Insufficient disk space on ${probeDir}: ${availableGB.toFixed(2)}GB free, ` +
        `needs ${bytesToGB(requiredBytes).toFixed(2)}GB plus a ` +
        `${bytesToGB(reserveBytes).toFixed(2)}GB reserve`,
    };
  }

  return {
    allowed: true,
    availableGB,
    reason: `${availableGB.toFixed(2)}GB free for a ${bytesToGB(requiredBytes).toFixed(2)}GB file`,
  };
}

/**
 * Batch gate ahead of a set of model downloads.
 *
 * Checks the two things that are cheap and worth knowing up front: that the
 * model folder is not already at its configured cap, and that the volume has
 * any headroom at all. Per-file sizing is left to checkFreeSpaceFor() so a
 * batch that is collectively too large still downloads what it can fit instead
 * of refusing wholesale.
 *
 * @param dirPath   Models directory (may be a symlink; resolved internally)
 * @param maxSizeGB Cap in GB. 0 disables downloads, undefined means unlimited.
 * @param pendingBytes Total size of the batch. Reported only — enforcing it
 *                     here would refuse batches that could partly succeed.
 */
export async function checkDownloadAllowed(
  dirPath: string,
  maxSizeGB: number | undefined,
  pendingBytes = 0
): Promise<DownloadSpaceCheck> {
  if (!fs.existsSync(dirPath)) {
    return {
      allowed: false,
      reason: 'Models directory does not exist',
    };
  }

  if (maxSizeGB === 0) {
    return {
      allowed: false,
      errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
      reason: 'MAX_MODEL_FOLDER_SIZE_GB is 0, downloads disabled',
    };
  }

  try {
    // Only walk the tree when a cap is actually configured.
    const currentSizeBytes = maxSizeGB === undefined ? 0 : getDirectorySize(dirPath);
    const currentSizeGB = bytesToGB(currentSizeBytes);

    // Only "already at the cap" blocks the batch. A batch that would *finish*
    // over the cap is trimmed file by file by the caller instead, so a capped
    // worker still fills the space it has rather than refusing everything.
    if (maxSizeGB !== undefined && currentSizeGB >= maxSizeGB) {
      return {
        allowed: false,
        errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
        currentSizeGB,
        reason: `Model folder size ${currentSizeGB.toFixed(2)}GB exceeds limit of ${maxSizeGB}GB`,
      };
    }

    const availableBytes = getAvailableDiskSpace(dirPath);
    const availableGB = bytesToGB(availableBytes);
    const reserveBytes = getMinFreeDiskBytes();

    if (availableBytes <= reserveBytes) {
      return {
        allowed: false,
        errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
        currentSizeGB,
        availableGB,
        reason:
          `Insufficient disk space: ${availableGB.toFixed(2)}GB available, ` +
          `at or below the ${bytesToGB(reserveBytes).toFixed(2)}GB reserve`,
      };
    }

    const limitInfo = maxSizeGB !== undefined ? ` (${maxSizeGB}GB limit)` : ' (unlimited)';
    return {
      allowed: true,
      currentSizeGB,
      availableGB,
      reason:
        `Download allowed: ${currentSizeGB.toFixed(2)}GB used${limitInfo}, ` +
        `${availableGB.toFixed(2)}GB available, ` +
        `${bytesToGB(pendingBytes).toFixed(2)}GB pending`,
    };
  } catch (error) {
    return {
      allowed: false,
      reason: `Error checking disk space: ${error}`,
    };
  }
}
