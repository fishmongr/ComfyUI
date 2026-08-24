import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import axios from 'axios';
import { logger, logErrorAndExit } from '../logger.js';
import { ModelFileDescriptor } from '../workflows/configLoader.js';
import { getHttpsAgent } from '../utils/httpClient.js';
import {
  bytesToGB,
  checkDownloadAllowed,
  checkFreeSpaceFor,
  gbToBytes,
  getDirectorySize,
  MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
} from '../utils/disk.js';
import type {
  DownloadSpaceCheck,
  ModelDownloadCapacityErrorCode,
} from '../utils/disk.js';
import { purgeLegacyWorkerModelDirs } from '../utils/legacyModelCleanup.js';
import {
  BYTES_PER_GIB,
  getVramDownloadFileLimitBytes,
  getVramDownloadFileLimitGB,
} from '../utils/vramDownloadLimit.js';
import {
  integrityMarkerPath,
  normalizeExpectedSha256,
  verifyFileIntegrity,
  verifyFileIntegrityMarkerSync,
  writeIntegrityMarkerSync,
} from '../utils/fileIntegrity.js';
import type { VerifiedFileIdentity } from '../utils/fileIntegrity.js';

const MAX_SAFETENSORS_HEADER_BYTES = 64 * 1024 * 1024;

function fileIdentity(stats: fs.Stats): VerifiedFileIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  };
}

function sameFileIdentity(left: VerifiedFileIdentity, right: VerifiedFileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

/**
 * Return an identity only when the file proves its own tensor payload was cut
 * short and its internally declared final length exactly matches the catalog.
 * A catalog size/hash mismatch alone is deliberately insufficient to authorize
 * deletion: stale metadata must fail closed and preserve the installed file.
 */
function inspectRepairableTruncatedSafetensors(
  filePath: string,
  expectedSize: number | undefined,
): VerifiedFileIdentity | undefined {
  if (
    path.extname(filePath).toLowerCase() !== '.safetensors' ||
    !Number.isSafeInteger(expectedSize) ||
    (expectedSize as number) <= 0
  ) {
    return undefined;
  }

  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    const beforeStats = fs.fstatSync(descriptor);
    if (!beforeStats.isFile() || beforeStats.size >= (expectedSize as number)) {
      return undefined;
    }

    const lengthBytes = Buffer.allocUnsafe(8);
    if (fs.readSync(descriptor, lengthBytes, 0, lengthBytes.length, 0) !== lengthBytes.length) {
      return undefined;
    }
    const headerLengthBigInt = lengthBytes.readBigUInt64LE(0);
    if (headerLengthBigInt > BigInt(MAX_SAFETENSORS_HEADER_BYTES)) {
      return undefined;
    }
    const headerLength = Number(headerLengthBigInt);
    if (
      !Number.isSafeInteger(headerLength) ||
      headerLength <= 0 ||
      8 + headerLength > beforeStats.size
    ) {
      return undefined;
    }

    const headerBytes = Buffer.allocUnsafe(headerLength);
    if (fs.readSync(descriptor, headerBytes, 0, headerLength, 8) !== headerLength) {
      return undefined;
    }
    const header = JSON.parse(headerBytes.toString('utf8')) as Record<string, unknown>;
    let maximumTensorEnd = -1;
    for (const [name, rawEntry] of Object.entries(header)) {
      if (name === '__metadata__') continue;
      if (!rawEntry || typeof rawEntry !== 'object') return undefined;
      const offsets = (rawEntry as { data_offsets?: unknown }).data_offsets;
      if (
        !Array.isArray(offsets) ||
        offsets.length !== 2 ||
        !offsets.every((offset) => Number.isSafeInteger(offset) && offset >= 0) ||
        offsets[1] < offsets[0]
      ) {
        return undefined;
      }
      maximumTensorEnd = Math.max(maximumTensorEnd, offsets[1]);
    }
    if (maximumTensorEnd < 0) return undefined;

    const internallyDeclaredSize = 8 + headerLength + maximumTensorEnd;
    if (
      internallyDeclaredSize !== expectedSize ||
      beforeStats.size >= internallyDeclaredSize
    ) {
      return undefined;
    }

    const afterIdentity = fileIdentity(fs.fstatSync(descriptor));
    const beforeIdentity = fileIdentity(beforeStats);
    const pathIdentity = fileIdentity(fs.statSync(filePath));
    if (
      !sameFileIdentity(beforeIdentity, afterIdentity) ||
      !sameFileIdentity(afterIdentity, pathIdentity)
    ) {
      return undefined;
    }
    return afterIdentity;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/**
 * Download result for a single file.
 */
export interface DownloadResult {
  success: boolean;
  skipped?: boolean;
  path?: string;
  error?: string;
  errorCode?: ModelDownloadCapacityErrorCode;
  /** Exact stable file proven structurally truncated and safe to repair. */
  repairableExistingFile?: VerifiedFileIdentity;
}

export interface RepairableModelFile {
  file: ModelFileDescriptor;
  identity: VerifiedFileIdentity;
}

export interface WorkflowDownloadResult {
  success: boolean;
  error?: string;
  errorCode?: ModelDownloadCapacityErrorCode;
}

/**
 * Download progress callback.
 */
export type ProgressCallback = (downloaded: number, total: number) => void;

/**
 * Normalize destination folder by stripping ComfyUI/ prefix if present.
 * The API returns paths like "ComfyUI/models/vae" but comfyRoot is already the ComfyUI directory.
 */
function normalizeDestinationFolder(destinationFolder: string): string {
  return destinationFolder.replace(/^ComfyUI[\\/]/, '');
}

/**
 * A live download's write stream keeps its .part file's mtime moving
 * continuously, so a part file this old belongs to no running process — on
 * any process sharing the volume, not just this one.
 */
const STALE_PART_MAX_AGE_MS = 60 * 60 * 1000;
const DOWNLOAD_LOCK_HEARTBEAT_MS = 15 * 1000;
const DOWNLOAD_LOCK_STALE_MS = 2 * 60 * 1000;
const DOWNLOAD_LOCK_POLL_MS = 250;

/**
 * Model Download Manager
 *
 * Handles real-time model downloads with:
 * - Same-process and cross-process race prevention via a shared lock
 * - Temp file management for atomic writes
 * - Cross-filesystem compatibility
 * - Concurrent download control
 * - Retry logic with exponential backoff
 * - Progress tracking
 *
 * Based on automatic-query's downloadManager.js pattern.
 */
export class ModelDownloadManager {
  private readonly tempDir: string;
  private readonly maxConcurrentDownloads: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly maxModelFolderSizeGB: number | undefined;
  private readonly maxDownloadFileSizeGB: number | null;
  private readonly modelsRoot: string | undefined;
  private readonly allowLegacyModelCleanup: boolean;
  private legacyModelCleanupAttempted = false;

  // Track active downloads to prevent duplicates
  private activeDownloads: Map<string, Promise<DownloadResult>> = new Map();
  // Planned final sizes for downloads writing into modelsRoot. The directory
  // walk sees bytes already written to .part files; reservations account for
  // only the remainder, preventing concurrent downloads from oversubscribing
  // MAX_MODEL_FOLDER_SIZE_GB.
  private modelReservations: Map<string, number> = new Map();

  constructor(options: {
    tempDir?: string;
    maxConcurrentDownloads?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    maxModelFolderSizeGB?: number;
    maxDownloadFileSizeGB?: number | null;
    modelsRoot?: string;
    allowLegacyModelCleanup?: boolean;
  } = {}) {
    this.tempDir = options.tempDir || path.join(process.cwd(), '.tmp-downloads');
    this.maxConcurrentDownloads = options.maxConcurrentDownloads || 3;
    // ?? rather than ||: zero retries / zero delay are valid configurations
    // (and the only way tests can exercise the failure paths quickly).
    this.maxRetries = options.maxRetries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.maxModelFolderSizeGB = options.maxModelFolderSizeGB;
    this.modelsRoot = options.modelsRoot
      ? path.resolve(options.modelsRoot)
      : undefined;
    this.allowLegacyModelCleanup = options.allowLegacyModelCleanup ?? false;
    this.maxDownloadFileSizeGB =
      typeof options.maxDownloadFileSizeGB === 'number' &&
      Number.isFinite(options.maxDownloadFileSizeGB) &&
      options.maxDownloadFileSizeGB > 0
        ? options.maxDownloadFileSizeGB
        : null;

    this.ensureTempDir();

    // Downloads now stage beside their destination, so anything still sitting
    // in the old temp directory is a leftover from an interrupted download by a
    // previous worker version. Reclaim it at startup rather than waiting for a
    // graceful shutdown — on an upgraded worker this can be tens of GB.
    this.cleanup();

    if (this.maxDownloadFileSizeGB !== null) {
      const limitGB = getVramDownloadFileLimitGB(this.maxDownloadFileSizeGB);
      const limitDescription = limitGB === this.maxDownloadFileSizeGB
        ? `${this.maxDownloadFileSizeGB}GB VRAM`
        : `${limitGB}GB-class file limit for detected ${this.maxDownloadFileSizeGB}GB VRAM`;
      logger.info(
        `Model download file size limit: skipping files larger than ${limitDescription}`
      );
    }
  }

  /**
   * Ensure temp directory exists.
   */
  private ensureTempDir(): void {
    try {
      if (!fs.existsSync(this.tempDir)) {
        fs.mkdirSync(this.tempDir, { recursive: true });
      }
    } catch (error: any) {
      logger.error(`Failed to create temp directory ${this.tempDir}: ${error?.message}`);
      throw error;
    }
  }

  /**
   * Staging path for an in-flight download.
   *
   * Deliberately sits *next to* the destination rather than in this.tempDir.
   * The temp directory resolves to /data/.tmp-downloads, a different mount from
   * the /data-models volume that receives the file, so staging there forced a
   * cross-filesystem copy: every model needed twice its own size free at once,
   * and the volume actually taking the first write was never the one the disk
   * check measured. Same-directory staging makes the final move a rename(2) —
   * atomic, instant, and 1x the space.
   *
   * The name is deterministic so a crashed download leaves at most one stale
   * file per model, which the next attempt reclaims. A `.part` suffix is also
   * invisible to ComfyUI, whose loaders filter on the final path extension.
   */
  private static partPathFor(destinationPath: string): string {
    return `${destinationPath}.part`;
  }

  /**
   * Lock path shared by every worker process that can see the destination.
   * Multi-GPU hosts run independent workers against the same models volume.
   */
  private static downloadLockPathFor(destinationPath: string): string {
    return `${destinationPath}.sogni-download.lock`;
  }

  /**
   * Sleep utility.
   */
  private static sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Acquire an inter-process lock for one destination using exclusive file
   * creation. The owner heartbeats the lock so another worker can distinguish
   * a live large download from a lock orphaned by a crashed container.
   *
   * Existing destinations still take the lock: verification markers and
   * checksum reads must be serialized with a concurrent writer.
   */
  private async acquireDownloadLock(
    destinationPath: string,
  ): Promise<{ release: () => void }> {
    const lockPath = ModelDownloadManager.downloadLockPathFor(destinationPath);
    const token = randomUUID();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    while (true) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeFileSync(fd, token, 'utf8');
        } finally {
          fs.closeSync(fd);
        }

        const heartbeat = setInterval(() => {
          try {
            if (fs.readFileSync(lockPath, 'utf8') !== token) {
              clearInterval(heartbeat);
              return;
            }
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          } catch {
            clearInterval(heartbeat);
          }
        }, DOWNLOAD_LOCK_HEARTBEAT_MS);
        heartbeat.unref();

        return {
          release: () => {
            clearInterval(heartbeat);
            try {
              // Never remove a replacement lock acquired after ours became
              // stale or was otherwise reclaimed.
              if (fs.readFileSync(lockPath, 'utf8') === token) {
                fs.unlinkSync(lockPath);
              }
            } catch {
              // Already removed or replaced; there is nothing left to release.
            }
          },
        };
      } catch (error: any) {
        if (error?.code !== 'EEXIST') throw error;
      }

      try {
        const lockAgeMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (lockAgeMs > DOWNLOAD_LOCK_STALE_MS) {
          // A fresh staging file is a second liveness signal in case another
          // process delays its lock heartbeat while its stream still advances.
          try {
            const partAgeMs = Date.now() - fs.statSync(
              ModelDownloadManager.partPathFor(destinationPath),
            ).mtimeMs;
            if (partAgeMs <= DOWNLOAD_LOCK_STALE_MS) {
              await ModelDownloadManager.sleep(DOWNLOAD_LOCK_POLL_MS);
              continue;
            }
          } catch {
            // No staging file: the stale lock alone is safe to reclaim.
          }

          // Rename is the atomic claim: only one waiter can win it. The token
          // in release() prevents the former owner from deleting a new lock.
          const stalePath = `${lockPath}.stale-${token}`;
          fs.renameSync(lockPath, stalePath);
          ModelDownloadManager.cleanupTempFile(stalePath);
          logger.warn(`Reclaimed stale model download lock: ${lockPath}`);
          continue;
        }
      } catch (error: any) {
        if (!['ENOENT', 'EEXIST'].includes(error?.code)) {
          logger.debug(`Waiting on model download lock ${lockPath}: ${error?.message}`);
        }
      }

      await ModelDownloadManager.sleep(DOWNLOAD_LOCK_POLL_MS);
    }
  }

  /**
   * Clean up temp file safely.
   */
  private static cleanupTempFile(tempPath: string): void {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch (error: any) {
      logger.warn(`Failed to cleanup temp file ${tempPath}: ${error?.message}`);
    }
  }

  /**
   * Whether a failure was the filesystem refusing to accept more bytes.
   *
   * ENOSPC is the usual code; EDQUOT is the same situation under a quota. The
   * message fallback catches wrappers that lose the original code property.
   */
  private static isOutOfSpaceError(error: any): boolean {
    const code = error?.code ?? error?.cause?.code;
    if (code === 'ENOSPC' || code === 'EDQUOT') {
      return true;
    }
    return /\bENOSPC\b|no space left on device|disk quota exceeded/i.test(
      String(error?.message ?? '')
    );
  }

  /**
   * A capacity result caused by the filesystem reserve, rather than the
   * configured model-folder cap.
   */
  private static isFreeSpaceRefusal(check: DownloadSpaceCheck): boolean {
    return !check.allowed && check.availableGB !== undefined &&
      /^Insufficient disk space\b/.test(check.reason);
  }

  /**
   * Reclaim model files owned only by the retired A1111/Stable Forge workers.
   * The primary local worker gets one attempt per process. Setting the legacy
   * cleanup switch exactly to 0 is the operator escape hatch for an
   * intentionally shared volume.
   */
  private attemptLegacyModelCleanup(): boolean {
    if (
      !this.allowLegacyModelCleanup ||
      !this.modelsRoot ||
      this.legacyModelCleanupAttempted ||
      process.env.PURGE_LEGACY_A1111_MODELS === '0'
    ) {
      return false;
    }

    this.legacyModelCleanupAttempted = true;
    const result = purgeLegacyWorkerModelDirs(this.modelsRoot);

    if (result.skippedAliasedPaths.length > 0) {
      logger.warn(
        `Preserved legacy-named paths that alias active ComfyUI directories: ` +
        result.skippedAliasedPaths.join(', ')
      );
    }
    for (const failure of result.failedPaths) {
      logger.warn(`Failed to remove retired-worker model path ${failure.path}: ${failure.error}`);
    }

    if (result.removedPaths.length === 0) {
      logger.info('Disk space is low, but no retired-worker model directories were available to remove');
      return false;
    }

    logger.info(
      `Removed retired-worker model data after disk-space refusal: ` +
      `${result.removedPaths.join(', ')} ` +
      `(approximately ${bytesToGB(result.reclaimedBytes).toFixed(2)}GB reclaimed)`
    );
    return true;
  }

  /** Re-run a free-space check once after any retired-worker cleanup. */
  private recheckSpaceAfterLegacyCleanup(
    destinationPath: string,
    requiredBytes: number,
    initialCheck: DownloadSpaceCheck
  ): DownloadSpaceCheck {
    if (
      !ModelDownloadManager.isFreeSpaceRefusal(initialCheck) ||
      !this.attemptLegacyModelCleanup()
    ) {
      return initialCheck;
    }
    return checkFreeSpaceFor(destinationPath, requiredBytes);
  }

  /**
   * Return an error message when a model file is larger than the detected GPU VRAM.
   */
  private getVramSizeLimitError(filename: string, sizeBytes?: number): string | null {
    if (this.maxDownloadFileSizeGB === null || !sizeBytes || sizeBytes <= 0) {
      return null;
    }

    const maxBytes = getVramDownloadFileLimitBytes(this.maxDownloadFileSizeGB);
    if (sizeBytes <= maxBytes) {
      return null;
    }

    const sizeGB = sizeBytes / BYTES_PER_GIB;
    const limitGB = getVramDownloadFileLimitGB(this.maxDownloadFileSizeGB);
    const limitDescription = limitGB === this.maxDownloadFileSizeGB
      ? `${this.maxDownloadFileSizeGB}GB`
      : `${limitGB}GB-class limit for detected ${this.maxDownloadFileSizeGB}GB VRAM`;
    return `${filename} is ${sizeGB.toFixed(2)}GB, larger than ${limitDescription}`;
  }

  /**
   * Whether a destination belongs to the configured ComfyUI models tree.
   */
  private isManagedModelPath(destinationPath: string): boolean {
    if (!this.modelsRoot) return false;
    const relative = path.relative(this.modelsRoot, path.resolve(destinationPath));
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative);
  }

  /**
   * Size already written to the in-flight file for a destination.
   */
  private static getPartFileSize(destinationPath: string): number {
    try {
      return fs.statSync(ModelDownloadManager.partPathFor(destinationPath)).size;
    } catch {
      return 0;
    }
  }

  /**
   * Reserve model-folder capacity for an in-flight download.
   *
   * getDirectorySize() includes bytes already present in .part files. For each
   * reservation we therefore add only the bytes that remain to be written.
   * JavaScript updates this map synchronously, so concurrent download promises
   * cannot all observe the same allowance.
   */
  private reserveModelCapacity(
    destinationPath: string,
    sizeBytes: number
  ): { allowed: boolean; reason?: string; errorCode?: ModelDownloadCapacityErrorCode } {
    if (
      this.maxModelFolderSizeGB === undefined ||
      !this.isManagedModelPath(destinationPath)
    ) {
      return { allowed: true };
    }

    if (this.maxModelFolderSizeGB <= 0) {
      return {
        allowed: false,
        errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
        reason: 'MAX_MODEL_FOLDER_SIZE_GB is 0, downloads disabled',
      };
    }

    const requestedBytes = Math.max(0, sizeBytes);
    const currentSizeBytes = getDirectorySize(this.modelsRoot as string);
    let remainingReservedBytes = 0;
    let destinationWasReserved = false;

    for (const [reservedPath, reservedBytes] of this.modelReservations) {
      if (reservedPath === destinationPath) {
        destinationWasReserved = true;
        remainingReservedBytes += Math.max(
          0,
          requestedBytes - ModelDownloadManager.getPartFileSize(reservedPath)
        );
      } else if (!fs.existsSync(reservedPath)) {
        remainingReservedBytes += Math.max(
          0,
          reservedBytes - ModelDownloadManager.getPartFileSize(reservedPath)
        );
      }
    }

    if (!destinationWasReserved) {
      remainingReservedBytes += Math.max(
        0,
        requestedBytes - ModelDownloadManager.getPartFileSize(destinationPath)
      );
    }

    const limitBytes = gbToBytes(this.maxModelFolderSizeGB);
    const projectedSizeBytes = currentSizeBytes + remainingReservedBytes;
    if (projectedSizeBytes > limitBytes) {
      return {
        allowed: false,
        errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
        reason:
          `${path.basename(destinationPath)} would grow the model folder to ` +
          `${bytesToGB(projectedSizeBytes).toFixed(2)}GB, above its ` +
          `${this.maxModelFolderSizeGB}GB allowance`,
      };
    }

    this.modelReservations.set(destinationPath, requestedBytes);
    return { allowed: true };
  }

  /**
   * Safely move file from temp to destination with cross-filesystem support.
   */
  private async moveFileToDestination(
    tempPath: string,
    destinationPath: string,
    maxAttempts = 3
  ): Promise<void> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // Ensure temp file exists and has content
        if (!fs.existsSync(tempPath)) {
          throw new Error(`Temp file does not exist: ${tempPath}`);
        }

        const tempStats = fs.statSync(tempPath);
        if (tempStats.size === 0) {
          throw new Error(`Temp file is empty: ${tempPath}`);
        }

        // Ensure destination directory exists
        const destDir = path.dirname(destinationPath);
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }
        if (fs.existsSync(destinationPath)) {
          throw new Error(`Refusing to overwrite existing model file: ${destinationPath}`);
        }

        // Same-directory staging makes this a true atomic rename that needs no
        // extra space. Fall back to copy + verify + delete only when the two
        // paths really are on different filesystems (EXDEV), which staging next
        // to the destination should prevent.
        try {
          fs.renameSync(tempPath, destinationPath);
          return;
        } catch (renameError: any) {
          if (renameError?.code !== 'EXDEV') {
            throw renameError;
          }
          logger.warn(
            `Rename crossed a filesystem boundary for ${destinationPath}, ` +
            `falling back to copy (needs ${tempStats.size} spare bytes)`
          );
        }

        fs.copyFileSync(tempPath, destinationPath);

        // Verify the copy was successful
        if (!fs.existsSync(destinationPath)) {
          throw new Error(`Copy failed - destination file does not exist: ${destinationPath}`);
        }

        const destStats = fs.statSync(destinationPath);
        if (destStats.size !== tempStats.size) {
          throw new Error(`Copy failed - size mismatch. Temp: ${tempStats.size}, Dest: ${destStats.size}`);
        }

        // Delete temp file only after successful verification
        fs.unlinkSync(tempPath);
        return;
      } catch (error: any) {
        if (attempt >= maxAttempts) {
          logger.error(`Failed to move temp file to ${destinationPath} after ${maxAttempts} attempts: ${error?.message}`);
          throw error;
        }

        const delayMs = attempt * 100;
        logger.warn(`Move attempt ${attempt} failed, retrying in ${delayMs}ms: ${error?.message}`);
        await ModelDownloadManager.sleep(delayMs);
      }
    }
  }

  /**
   * Download a single model file.
   */
  async downloadFile(
    url: string,
    destinationPath: string,
    options: {
      filename?: string;
      expectedSize?: number;
      expectedSizeExact?: boolean;
      expectedSha256?: string;
      required?: boolean;
      onProgress?: ProgressCallback;
      /** Verify/reuse an existing file, but never issue a network request. */
      allowNetwork?: boolean;
    } = {}
  ): Promise<DownloadResult> {
    const {
      filename = path.basename(destinationPath),
      expectedSize,
      expectedSizeExact = false,
      expectedSha256: declaredSha256,
      required = false,
      onProgress,
      allowNetwork = true,
    } = options;

    let expectedSha256: string | undefined;
    try {
      expectedSha256 = normalizeExpectedSha256(declaredSha256);
    } catch (error: any) {
      const message = `${filename} has an invalid configured SHA-256 digest: ${error?.message || String(error)}`;
      logger.error(message);
      return { success: false, error: message };
    }

    const fileKey = destinationPath;

    // One shared-volume lock covers callers in this process as well as the
    // independent processes used by multi-GPU workers. Existing files take
    // this same lock so a waiter cannot trust a first writer before its size,
    // digest, and verification marker are complete.
    const downloadLock = await this.acquireDownloadLock(destinationPath);
    try {
      if (fs.existsSync(destinationPath)) {
        const markerIntegrity = verifyFileIntegrityMarkerSync(destinationPath, {
          expectedSize,
          expectedSizeExact,
          expectedSha256,
        });
        if (markerIntegrity.valid) {
          logger.info(`Verified model marker is current, skipping download: ${filename}`);
          return { success: true, skipped: true, path: destinationPath };
        }
        const integrity = await verifyFileIntegrity(destinationPath, {
          expectedSize,
          expectedSizeExact,
          expectedSha256,
        });
        if (!integrity.valid) {
          const repairableExistingFile =
            expectedSizeExact && expectedSha256
              ? inspectRepairableTruncatedSafetensors(destinationPath, expectedSize)
              : undefined;
          const message =
            `Existing model ${filename} failed integrity verification: ${integrity.reason}. ` +
            'The worker will not overwrite persistent model data automatically.';
          logger.error(message);
          return {
            success: false,
            error: message,
            repairableExistingFile,
          };
        }
        if (expectedSha256) {
          if (!integrity.verifiedFile) {
            throw new Error(`Integrity verification did not identify the verified file: ${filename}`);
          }
          writeIntegrityMarkerSync(destinationPath, expectedSha256, integrity.verifiedFile);
        }
        logger.info(`Verified existing model, skipping download: ${filename}`);
        return { success: true, skipped: true, path: destinationPath };
      }

      if (!allowNetwork) {
        const message =
          `Existing-only verification could not find ${filename}; network acquisition is disabled`;
        logger.warn(message);
        return { success: false, skipped: true, error: message };
      }

      // The VRAM-based file-size policy controls network acquisition only. A
      // preinstalled file may be shared with a larger-GPU sibling or may use a
      // runtime representation whose on-disk size does not describe peak VRAM;
      // verify it above instead of hiding it solely because it already exists.
      const expectedSizeLimitError = this.getVramSizeLimitError(filename, expectedSize);
      if (expectedSizeLimitError) {
        logger.warn(`Skipping model download: ${expectedSizeLimitError}`);
        return { success: false, skipped: true, error: expectedSizeLimitError };
      }

      // Every actual download funnels through here, including runtime LoRAs.
      // Check disk only after an existing file had the chance to verify.
      // This runs under the shared-volume lock so concurrent worker processes
      // cannot all make the same stale free-space decision for this file.
      const lockedSpaceCheck = this.recheckSpaceAfterLegacyCleanup(
        destinationPath,
        expectedSize ?? 0,
        checkFreeSpaceFor(destinationPath, expectedSize ?? 0)
      );
      if (!lockedSpaceCheck.allowed) {
        logger.warn(`Skipping download of ${filename}: ${lockedSpaceCheck.reason}`);
        return {
          success: false,
          skipped: true,
          error: lockedSpaceCheck.reason,
          errorCode: lockedSpaceCheck.errorCode,
        };
      }

      // Only the lock owner may reclaim or write the deterministic part path.
      ModelDownloadManager.cleanupTempFile(ModelDownloadManager.partPathFor(destinationPath));
      const capacityReservation = this.reserveModelCapacity(destinationPath, expectedSize ?? 0);
      if (!capacityReservation.allowed) {
        logger.warn(`Skipping download of ${filename}: ${capacityReservation.reason}`);
        return {
          success: false,
          skipped: true,
          error: capacityReservation.reason,
          errorCode: capacityReservation.errorCode,
        };
      }

      // Create download promise and track it
      const downloadPromise = this.performDownload(url, destinationPath, {
        filename,
        expectedSize,
        expectedSizeExact,
        expectedSha256,
        required,
        onProgress,
        retryCount: 0,
      });

      this.activeDownloads.set(fileKey, downloadPromise);

      try {
        return await downloadPromise;
      } finally {
        this.activeDownloads.delete(fileKey);
        this.modelReservations.delete(destinationPath);
      }
    } finally {
      downloadLock.release();
    }
  }

  /**
   * Internal download implementation with retry logic.
   */
  private async performDownload(
    url: string,
    destinationPath: string,
    options: {
      filename: string;
      expectedSize?: number;
      expectedSizeExact: boolean;
      expectedSha256?: string;
      required: boolean;
      onProgress?: ProgressCallback;
      retryCount: number;
    }
  ): Promise<DownloadResult> {
    const {
      filename,
      expectedSize,
      expectedSizeExact,
      expectedSha256,
      required,
      onProgress,
      retryCount,
    } = options;

    const tempPath = ModelDownloadManager.partPathFor(destinationPath);
    let destinationInstalled = false;
    const sizeGB = (expectedSize || 0) / BYTES_PER_GIB;
    const attemptText = retryCount > 0 ? ` (attempt ${retryCount + 1}/${this.maxRetries + 1})` : '';

    logger.info(`Starting download: ${filename} (${sizeGB.toFixed(2)} GB)${attemptText}`);
    logger.info(`  URL: ${url}`);

    try {
      // The staging file lives beside the destination, so that directory has to
      // exist before the write stream opens.
      const destDir = path.dirname(destinationPath);
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }

      // Reclaim the space held by a stale part file from an interrupted attempt.
      ModelDownloadManager.cleanupTempFile(tempPath);

      // Make HTTP request
      const response = await axios({
        method: 'get',
        url,
        responseType: 'stream',
        timeout: 0, // No timeout for large downloads
        headers: {
          'User-Agent': 'SogniWorker/1.0',
        },
        httpsAgent: getHttpsAgent(),
      });

      const parsedContentLength = Number.parseInt(response.headers['content-length'], 10);
      const responseSize = Number.isSafeInteger(parsedContentLength) && parsedContentLength >= 0
        ? parsedContentLength
        : 0;
      if (expectedSizeExact && responseSize > 0 && expectedSize && responseSize !== expectedSize) {
        response.data.destroy();
        throw new Error(
          `Content-Length mismatch for ${filename}: expected ${expectedSize} bytes, server declared ${responseSize}`
        );
      }
      const totalSize = responseSize || expectedSize || 0;
      const contentLengthLimitError = this.getVramSizeLimitError(filename, totalSize);
      if (contentLengthLimitError) {
        response.data.destroy();
        logger.warn(`Skipping model download: ${contentLengthLimitError}`);
        return { success: false, skipped: true, error: contentLengthLimitError };
      }

      // The catalog size can be absent or stale. Expand (or shrink) the
      // reservation to the server-declared size before writing any bytes.
      const contentLengthCapacity = this.reserveModelCapacity(destinationPath, totalSize);
      if (!contentLengthCapacity.allowed) {
        response.data.destroy();
        logger.warn(`Skipping download of ${filename}: ${contentLengthCapacity.reason}`);
        return {
          success: false,
          skipped: true,
          error: contentLengthCapacity.reason,
          errorCode: contentLengthCapacity.errorCode,
        };
      }

      // Re-check against the real size now the server has declared it. The
      // pre-flight check only had the config's expected size, which is absent
      // for some files and stale for any that were re-published.
      if (totalSize > 0 && totalSize !== expectedSize) {
        const contentLengthSpaceCheck = this.recheckSpaceAfterLegacyCleanup(
          destinationPath,
          totalSize,
          checkFreeSpaceFor(destinationPath, totalSize)
        );
        if (!contentLengthSpaceCheck.allowed) {
          response.data.destroy();
          logger.warn(`Skipping download of ${filename}: ${contentLengthSpaceCheck.reason}`);
          return {
            success: false,
            skipped: true,
            error: contentLengthSpaceCheck.reason,
            errorCode: contentLengthSpaceCheck.errorCode,
          };
        }
      }

      let downloadedSize = 0;
      let lastLoggedPercent = 0;
      const digest = expectedSha256 ? createHash('sha256') : null;

      const writeStream = fs.createWriteStream(tempPath);

      // Handle progress tracking
      response.data.on('data', (chunk: Buffer) => {
        downloadedSize += chunk.length;
        digest?.update(chunk);

        if (onProgress) {
          onProgress(downloadedSize, totalSize);
        }

        // Log progress every 10%
        if (totalSize > 0) {
          const percent = Math.floor((downloadedSize / totalSize) * 100);
          if (percent >= lastLoggedPercent + 10) {
            logger.info(`  Download progress: ${filename} - ${percent}%`);
            lastLoggedPercent = percent;
          }
        }
      });

      response.data.pipe(writeStream);

      // Wait for download to complete
      await new Promise<void>((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
        response.data.on('error', reject);
      });

      if (responseSize > 0 && downloadedSize !== responseSize) {
        throw new Error(
          `Downloaded size mismatch for ${filename}: server declared ${responseSize} bytes, received ${downloadedSize}`
        );
      }
      if (expectedSizeExact && expectedSize && downloadedSize !== expectedSize) {
        throw new Error(
          `Downloaded size mismatch for ${filename}: expected ${expectedSize} bytes, received ${downloadedSize}`
        );
      }
      if (expectedSha256) {
        const actualSha256 = digest!.digest('hex');
        if (actualSha256 !== expectedSha256) {
          throw new Error(
            `SHA-256 mismatch for ${filename}: expected ${expectedSha256}, received ${actualSha256}`
          );
        }
      }

      if (fs.existsSync(destinationPath)) {
        throw new Error(
          `Refusing to overwrite model that appeared during download: ${destinationPath}`
        );
      }

      // Move temp file to final destination
      await this.moveFileToDestination(tempPath, destinationPath);
      destinationInstalled = true;

      // Verify final file exists
      if (!fs.existsSync(destinationPath)) {
        throw new Error(`File was not successfully moved to destination: ${destinationPath}`);
      }
      if (expectedSha256) {
        // The network-stream digest verifies the received bytes, while this
        // final-path pass binds the marker to the exact installed inode. A
        // replacement between installation and marker creation therefore
        // cannot inherit the trusted digest.
        const installedIntegrity = await verifyFileIntegrity(destinationPath, {
          expectedSize,
          expectedSizeExact,
          expectedSha256,
        });
        if (!installedIntegrity.valid || !installedIntegrity.verifiedFile) {
          throw new Error(
            `Installed file failed final integrity verification for ${filename}: ` +
            (installedIntegrity.reason ?? 'verified file identity was unavailable'),
          );
        }
        writeIntegrityMarkerSync(
          destinationPath,
          expectedSha256,
          installedIntegrity.verifiedFile,
        );
      }

      logger.info(`Successfully downloaded: ${filename}`);
      return { success: true, path: destinationPath };
    } catch (error: any) {
      // Clean up temp file on error
      ModelDownloadManager.cleanupTempFile(tempPath);

      logger.error(`Failed to download ${filename}${attemptText}: ${error?.message}`);

      // The verified final file is durable once installed. A sidecar write
      // failure can be retried on the next ensure pass without downloading or
      // overwriting the model again.
      if (destinationInstalled) {
        return {
          success: false,
          error: `Downloaded ${filename}, but could not record its integrity verification: ${error?.message}`,
        };
      }

      // A full disk is not a transient fault. Retrying rewrote gigabytes into a
      // filesystem that had already refused them, three more times. Report it
      // rather than throwing, so the caller records a failed file instead of
      // losing the result to a rejected promise.
      if (ModelDownloadManager.isOutOfSpaceError(error)) {
        if (this.attemptLegacyModelCleanup()) {
          logger.info(`Retrying ${filename} once after retired-worker model cleanup`);
          return this.performDownload(url, destinationPath, options);
        }
        const message = `Out of disk space while downloading ${filename}; not retrying`;
        logger.error(message);
        return {
          success: false,
          error: message,
          errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
        };
      }

      // Retry logic with exponential backoff
      if (retryCount < this.maxRetries) {
        const delay = this.retryDelayMs * Math.pow(2, retryCount);
        logger.info(`Retrying download of ${filename} in ${delay}ms...`);
        await ModelDownloadManager.sleep(delay);

        return this.performDownload(url, destinationPath, {
          ...options,
          retryCount: retryCount + 1,
        });
      }

      // Handle final failure
      if (required) {
        logger.error(`Required file ${filename} failed to download after ${this.maxRetries + 1} attempts.`);
        throw error;
      }

      logger.error(`Non-required file ${filename} failed to download after ${this.maxRetries + 1} attempts. Skipping.`);
      return { success: false, error: error?.message };
    }
  }

  /**
   * Download multiple model files from Sogni API config descriptors.
   */
  async downloadModels(
    comfyRoot: string,
    files: ModelFileDescriptor[],
    options: {
      onProgress?: (completed: number, total: number) => void;
      onFileComplete?: (
        result: DownloadResult,
        filename: string,
        file: ModelFileDescriptor,
      ) => void | Promise<void>;
      /** Verify files already on disk without downloading any missing path. */
      existingOnly?: boolean;
    } = {}
  ): Promise<DownloadResult[]> {
    const { onProgress, onFileComplete, existingOnly = false } = options;

    const results: DownloadResult[] = [];
    let completed = 0;

    // Remaining MAX_MODEL_FOLDER_SIZE_GB allowance, measured once and then
    // tracked as files land. Enforcing the cap per file lets a capped worker
    // fill the space it has instead of refusing a batch that only partly fits.
    // Infinity when no cap is configured, which skips the tree walk entirely.
    let capBudgetBytes = Infinity;
    if (!existingOnly && this.maxModelFolderSizeGB !== undefined && this.maxModelFolderSizeGB > 0) {
      const modelsPath = path.join(comfyRoot, 'models');
      capBudgetBytes = Math.max(
        0,
        gbToBytes(this.maxModelFolderSizeGB) - getDirectorySize(modelsPath)
      );
      logger.info(
        `Model folder allowance remaining: ${bytesToGB(capBudgetBytes).toFixed(2)}GB ` +
        `of ${this.maxModelFolderSizeGB}GB`
      );
    }

    // Download files with concurrency control
    const semaphore: (Promise<void> | null)[] = new Array(this.maxConcurrentDownloads).fill(null);

    const downloadWithSemaphore = async (file: ModelFileDescriptor): Promise<DownloadResult> => {
      // Wait for available slot
      while (semaphore.every(slot => slot !== null)) {
        await ModelDownloadManager.sleep(100);
      }

      // Find available slot
      const slotIndex = semaphore.findIndex(slot => slot === null);

      const destinationPath = path.join(comfyRoot, normalizeDestinationFolder(file.destinationFolder), file.tensorFile);

      const downloadTask = (async () => {
        try {
          let result: DownloadResult;
          const fileBytes = file.bytes || 0;
          const destinationExists = fs.existsSync(destinationPath);

          if (!destinationExists && existingOnly) {
            result = await this.downloadFile(file.tensorDownload, destinationPath, {
              filename: file.tensorFile,
              expectedSize: file.bytes,
              expectedSizeExact: file.bytesExact,
              expectedSha256: file.sha256,
              required: true,
              allowNetwork: false,
            });
          } else if (!destinationExists && fileBytes > capBudgetBytes) {
            const reason =
              `${file.tensorFile} is ${bytesToGB(fileBytes).toFixed(2)}GB but only ` +
              `${bytesToGB(capBudgetBytes).toFixed(2)}GB of the ` +
              `${this.maxModelFolderSizeGB}GB model folder allowance remains`;
            logger.warn(`Skipping model download: ${reason}`);
            result = {
              success: false,
              skipped: true,
              error: reason,
              errorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
            };
          } else {
            // Claim the allowance up front. Deducting only on success would let
            // concurrent downloads each see the full remaining budget and
            // collectively overshoot the cap; anything not written is refunded
            // below. (Production runs one at a time, but the class accepts more.)
            if (!destinationExists) {
              capBudgetBytes -= fileBytes;
            }

            try {
              // All files from the config are considered required
              result = await this.downloadFile(file.tensorDownload, destinationPath, {
                filename: file.tensorFile,
                expectedSize: file.bytes,
                expectedSizeExact: file.bytesExact,
                expectedSha256: file.sha256,
                required: true,
                allowNetwork: !existingOnly,
              });
            } catch (error: any) {
              // A required file that exhausts its retries rejects instead of
              // returning. Rethrowing fed that rejection to the
              // Promise.allSettled() below, which swallowed it — the file
              // never appeared in results, so the caller reported the whole
              // batch as downloaded with the file still missing. Record it as
              // a failed result; the shared refund below returns its budget.
              // (Today every coded failure resolves rather than rejects, so
              // errorCode is normally absent here — carried through in case a
              // coded rejection is ever introduced.)
              result = {
                success: false,
                error: error?.message || String(error),
                errorCode: error?.errorCode,
              };
            }

            // Refund anything that never landed: a failure, or a skip because
            // the file was already present or was refused on size.
            if (!destinationExists && (!result.success || result.skipped)) {
              capBudgetBytes += fileBytes;
            }
          }

          results.push(result);
          completed++;

          // Await callback to ensure workflow availability checks complete
          // before starting next download (critical for incremental registration)
          if (onFileComplete) {
            await onFileComplete(result, file.tensorFile, file);
          }

          if (onProgress) {
            onProgress(completed, files.length);
          }

          return result;
        } finally {
          semaphore[slotIndex] = null;
        }
      })();

      semaphore[slotIndex] = downloadTask as unknown as Promise<void>;
      return downloadTask;
    };

    // Start all downloads
    const promises = files.map(file => downloadWithSemaphore(file));

    // Wait for all to complete
    await Promise.allSettled(promises);

    return results;
  }

  /**
   * Verify and mark model files already present on disk without ever fetching a
   * missing path. Cached-only primaries use this during post-health startup;
   * secondary workers only observe the markers written into the shared volume.
   */
  async verifyExistingModelsDetailed(
    comfyRoot: string,
    files: ModelFileDescriptor[],
    options: {
      onFileComplete?: (
        result: DownloadResult,
        filename: string,
        file: ModelFileDescriptor,
      ) => void | Promise<void>;
    } = {},
  ): Promise<WorkflowDownloadResult> {
    if (files.length === 0) {
      logger.info('No existing model files require integrity verification');
      return { success: true };
    }

    logger.info(`Verifying ${files.length} existing model file(s) without network acquisition`);
    const results = await this.downloadModels(comfyRoot, files, {
      existingOnly: true,
      onFileComplete: options.onFileComplete,
      onProgress: (completed, total) => {
        logger.info(`Existing model verification progress: ${completed}/${total}`);
      },
    });
    const failed = results.filter((result) => !result.success);
    if (failed.length > 0) {
      const representativeFailure = failed[0];
      return {
        success: false,
        error: representativeFailure.error || 'One or more existing model files failed integrity verification',
        errorCode: representativeFailure.errorCode,
      };
    }
    return { success: true };
  }

  /**
   * Delete only stable files that have two matching proofs of structural
   * safetensors truncation: one from cached verification and a fresh one under
   * the shared per-destination lock. All ambiguity preserves the file.
   */
  async deleteCorruptModels(
    comfyRoot: string,
    candidates: RepairableModelFile[],
  ): Promise<{ deleted: number; preserved: number; alreadyMissing: number; freedBytes: number }> {
    let deleted = 0;
    let preserved = 0;
    let alreadyMissing = 0;
    let freedBytes = 0;
    const seenPaths = new Set<string>();
    const resolvedComfyRoot = path.resolve(comfyRoot);

    for (const candidate of candidates) {
      const { file } = candidate;
      const destinationPath = path.resolve(
        comfyRoot,
        normalizeDestinationFolder(file.destinationFolder),
        file.tensorFile,
      );
      if (seenPaths.has(destinationPath)) continue;
      seenPaths.add(destinationPath);
      if (
        destinationPath !== resolvedComfyRoot &&
        !destinationPath.startsWith(`${resolvedComfyRoot}${path.sep}`)
      ) {
        preserved++;
        logger.warn(`Refusing corrupt-model cleanup outside ComfyUI root: ${destinationPath}`);
        continue;
      }

      const downloadLock = await this.acquireDownloadLock(destinationPath);
      try {
        if (!fs.existsSync(destinationPath)) {
          alreadyMissing++;
          continue;
        }

        const currentIdentity =
          file.bytesExact && file.sha256
            ? inspectRepairableTruncatedSafetensors(destinationPath, file.bytes)
            : undefined;
        if (!currentIdentity || !sameFileIdentity(currentIdentity, candidate.identity)) {
          logger.warn(
            `Preserved model that changed or no longer proves it is truncated: ${destinationPath}`,
          );
          preserved++;
          continue;
        }

        const stat = fs.lstatSync(destinationPath);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          !sameFileIdentity(fileIdentity(stat), currentIdentity)
        ) {
          logger.warn(`Preserved non-regular or changed model path: ${destinationPath}`);
          preserved++;
          continue;
        }

        fs.unlinkSync(destinationPath);
        freedBytes += stat.size;
        deleted++;
        try {
          fs.unlinkSync(integrityMarkerPath(destinationPath));
        } catch (error: any) {
          if (error?.code !== 'ENOENT') {
            logger.warn(
              `Could not remove stale integrity marker for ${destinationPath}: ${error?.message}`,
            );
          }
        }
        logger.warn(`Deleted structurally truncated model before Nosana recovery: ${destinationPath}`);
      } catch (error: any) {
        if (error?.code === 'ENOENT') {
          alreadyMissing++;
        } else {
          preserved++;
          logger.warn(`Could not delete truncated model ${destinationPath}: ${error?.message}`);
        }
      } finally {
        downloadLock.release();
      }
    }

    return { deleted, preserved, alreadyMissing, freedBytes };
  }

  /**
   * Ensure all required models for a workflow are downloaded.
   * Returns details so job-time callers can distinguish a local capacity
   * refusal from a transient download failure.
   */
  async ensureModelsForWorkflowDetailed(
    comfyRoot: string,
    requiredFiles: ModelFileDescriptor[],
    options: {
      onFileComplete?: (
        result: DownloadResult,
        filename: string,
        file: ModelFileDescriptor,
      ) => void | Promise<void>;
    } = {}
  ): Promise<WorkflowDownloadResult> {
    if (requiredFiles.length === 0) {
      logger.info('No model files require download or integrity verification');
      return { success: true };
    }

    // Check if downloads are allowed based on folder size and disk space.
    // This is the batch gate: folder cap plus "is there any headroom at all".
    // Per-file sizing happens in downloadFile(), so a batch that is collectively
    // too large still fetches what fits instead of being refused wholesale.
    const modelsPath = path.join(comfyRoot, 'models');
    const pendingBytes = requiredFiles.reduce((sum, file) => {
      const localPath = path.join(
        comfyRoot,
        normalizeDestinationFolder(file.destinationFolder),
        file.tensorFile,
      );
      return sum + (fs.existsSync(localPath) ? 0 : (file.bytes || 0));
    }, 0);
    let downloadCheck: DownloadSpaceCheck = pendingBytes === 0
      ? { allowed: true, reason: 'All files already exist; integrity verification needs no additional disk space' }
      : await checkDownloadAllowed(
        modelsPath,
        this.maxModelFolderSizeGB,
        pendingBytes
      );

    if (
      ModelDownloadManager.isFreeSpaceRefusal(downloadCheck) &&
      this.attemptLegacyModelCleanup()
    ) {
      downloadCheck = await checkDownloadAllowed(
        modelsPath,
        this.maxModelFolderSizeGB,
        pendingBytes
      );
    }

    if (!downloadCheck.allowed) {
      logger.warn(`Model download blocked: ${downloadCheck.reason}`);
      return {
        success: false,
        error: downloadCheck.reason,
        errorCode: downloadCheck.errorCode,
      };
    }

    logger.info(`Download check passed: ${downloadCheck.reason}`);
    logger.info(
      `Ensuring ${requiredFiles.length} model(s); ` +
      `${bytesToGB(pendingBytes).toFixed(2)}GB is not present locally...`
    );

    const results = await this.downloadModels(comfyRoot, requiredFiles, {
      onProgress: (completed, total) => {
        logger.info(`Model download progress: ${completed}/${total}`);
      },
      onFileComplete: options.onFileComplete,
    });

    const failedRequired = results.filter(r => !r.success);
    if (failedRequired.length > 0) {
      logger.error(`Failed to download ${failedRequired.length} required model(s)`);
      const capacityFailure = failedRequired.find(
        result => result.errorCode === MODEL_DOWNLOAD_CAPACITY_ERROR_CODE
      );
      const representativeFailure = capacityFailure || failedRequired[0];
      return {
        success: false,
        error: representativeFailure.error || 'One or more required model downloads failed',
        errorCode: representativeFailure.errorCode,
      };
    }

    logger.info('All required models are present and integrity-verified');
    return { success: true };
  }

  /**
   * Compatibility wrapper for startup/background callers that only need the
   * aggregate success state.
   */
  async ensureModelsForWorkflow(
    comfyRoot: string,
    requiredFiles: ModelFileDescriptor[],
    options: {
      onFileComplete?: (
        result: DownloadResult,
        filename: string,
        file: ModelFileDescriptor,
      ) => void | Promise<void>;
    } = {}
  ): Promise<boolean> {
    const result = await this.ensureModelsForWorkflowDetailed(comfyRoot, requiredFiles, options);
    return result.success;
  }

  /**
   * Get download statistics.
   */
  getStats(): { activeDownloads: number; tempDir: string } {
    return {
      activeDownloads: this.activeDownloads.size,
      tempDir: this.tempDir,
    };
  }

  /**
   * Clean up all temp files (useful for shutdown).
   */
  cleanup(): void {
    try {
      if (fs.existsSync(this.tempDir)) {
        const files = fs.readdirSync(this.tempDir);
        for (const file of files) {
          if (file.endsWith('.tmp')) {
            const filePath = path.join(this.tempDir, file);
            ModelDownloadManager.cleanupTempFile(filePath);
          }
        }
      }
    } catch (error: any) {
      logger.warn(`Error during download manager cleanup: ${error?.message}`);
    }

    // A crash mid-download leaves a deterministic .part beside its
    // destination. Attempting that same model again reclaims it, but until
    // then it counts against MAX_MODEL_FOLDER_SIZE_GB — and nothing else ever
    // deletes it. Sweep the tree at construction, before this instance can
    // have started any download. Age decides liveness: on multi-GPU hosts,
    // another process's in-flight .part is visible only through the shared
    // filesystem, where its mtime stays fresh as bytes arrive.
    if (
      this.modelsRoot &&
      this.activeDownloads.size === 0 &&
      fs.existsSync(this.modelsRoot)
    ) {
      this.removeStalePartFiles(this.modelsRoot);
    }
  }

  /**
   * Recursively delete `.part` staging files that no process can still be
   * writing (untouched for STALE_PART_MAX_AGE_MS).
   *
   * Recurses only into real directories — a symlinked directory reports
   * isDirectory() === false on its Dirent — so the sweep can never follow a
   * link out of the models tree.
   */
  private removeStalePartFiles(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error: any) {
      logger.warn(`Could not scan ${dir} for stale part files: ${error?.message}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.removeStalePartFiles(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.part')) {
        try {
          if (Date.now() - fs.statSync(fullPath).mtimeMs < STALE_PART_MAX_AGE_MS) {
            continue; // young enough to be another process's live download
          }
        } catch {
          continue; // vanished mid-scan — its owner is handling it
        }
        logger.info(`Reclaiming stale partial download: ${fullPath}`);
        ModelDownloadManager.cleanupTempFile(fullPath);
      }
    }
  }
}

// Create singleton instance
export const modelDownloadManager = new ModelDownloadManager();

// Cleanup on process exit
process.on('exit', () => modelDownloadManager.cleanup());
