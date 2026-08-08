import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const HASH_BUFFER_BYTES = 4 * 1024 * 1024;
const INTEGRITY_MARKER_VERSION = 1;
const MAX_MARKER_BYTES = 4096;

export interface FileIntegrityExpectation {
  expectedSize?: number;
  expectedSizeExact?: boolean;
  expectedSha256?: string;
}

export interface FileIntegrityResult {
  valid: boolean;
  reason?: string;
  size?: number;
  sha256?: string;
  /**
   * Stat identity of the exact open file descriptor whose bytes were hashed.
   * Callers must pass this back when writing a marker so a path replacement
   * between verification and marker creation cannot be accidentally trusted.
   */
  verifiedFile?: VerifiedFileIdentity;
}

export interface VerifiedFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface IntegrityMarker {
  version: typeof INTEGRITY_MARKER_VERSION;
  expectedSha256: string;
  // Optional for compatibility with markers created before device identity was
  // recorded. All new markers include it.
  dev?: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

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

function inspectStats(stats: fs.Stats, expectedSize: number | undefined): FileIntegrityResult {
  if (!stats.isFile()) {
    return { valid: false, reason: 'path is not a regular file' };
  }
  if (expectedSize !== undefined && stats.size !== expectedSize) {
    return {
      valid: false,
      size: stats.size,
      reason: `size mismatch (expected ${expectedSize} bytes, found ${stats.size})`,
    };
  }
  return { valid: true, size: stats.size };
}

export function integrityMarkerPath(filePath: string): string {
  return `${filePath}.sogni-integrity.json`;
}

function normalizeExpectedSize(expectedSize: number | undefined): number | undefined {
  if (expectedSize === undefined || expectedSize === 0) {
    return undefined;
  }
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
    throw new Error(`Invalid expected file size: ${expectedSize}`);
  }
  return expectedSize;
}

export function normalizeExpectedSha256(expectedSha256: string | undefined): string | undefined {
  if (expectedSha256 === undefined || expectedSha256 === '') {
    return undefined;
  }
  const normalized = expectedSha256.toLowerCase();
  if (!SHA256_PATTERN.test(normalized)) {
    throw new Error('Invalid expected SHA-256 digest');
  }
  return normalized;
}

function inspectFile(filePath: string, expectedSize: number | undefined): FileIntegrityResult {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch (error: any) {
    return {
      valid: false,
      reason: error?.code === 'ENOENT'
        ? 'file does not exist'
        : `could not stat file: ${error?.message || String(error)}`,
    };
  }

  return inspectStats(stats, expectedSize);
}

/**
 * Fast availability check for a file whose bytes were already verified by the
 * downloader. A digest-bearing descriptor is trusted only when its sidecar
 * names that digest and still matches the file's current stat fingerprint.
 * This avoids re-reading 20GB checkpoints on every worker restart while a
 * replaced or edited file immediately loses verified status.
 */
export function verifyFileIntegrityMarkerSync(
  filePath: string,
  expectation: FileIntegrityExpectation,
): FileIntegrityResult {
  let expectedSize: number | undefined;
  let expectedSha256: string | undefined;
  try {
    expectedSize = expectation.expectedSizeExact
      ? normalizeExpectedSize(expectation.expectedSize)
      : undefined;
    expectedSha256 = normalizeExpectedSha256(expectation.expectedSha256);
  } catch (error: any) {
    return { valid: false, reason: error?.message || String(error) };
  }

  const inspection = inspectFile(filePath, expectedSize);
  if (!inspection.valid || !expectedSha256) {
    return inspection;
  }

  const markerPath = integrityMarkerPath(filePath);
  try {
    const markerStats = fs.statSync(markerPath);
    if (!markerStats.isFile() || markerStats.size <= 0 || markerStats.size > MAX_MARKER_BYTES) {
      return { valid: false, size: inspection.size, reason: 'integrity marker is invalid' };
    }
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<IntegrityMarker>;
    const fileStats = fs.statSync(filePath);
    if (
      marker.version !== INTEGRITY_MARKER_VERSION ||
      marker.expectedSha256 !== expectedSha256 ||
      (marker.dev !== undefined && marker.dev !== fileStats.dev) ||
      marker.size !== fileStats.size ||
      marker.mtimeMs !== fileStats.mtimeMs ||
      marker.ctimeMs !== fileStats.ctimeMs ||
      marker.ino !== fileStats.ino
    ) {
      return {
        valid: false,
        size: fileStats.size,
        reason: 'file has no current integrity verification',
      };
    }
    return { valid: true, size: fileStats.size, sha256: expectedSha256 };
  } catch (error: any) {
    return {
      valid: false,
      size: inspection.size,
      reason: error?.code === 'ENOENT'
        ? 'file has not been SHA-256 verified'
        : `could not read integrity marker: ${error?.message || String(error)}`,
    };
  }
}

export function writeIntegrityMarkerSync(
  filePath: string,
  expectedSha256: string,
  verifiedFile: VerifiedFileIdentity,
): void {
  const normalizedSha256 = normalizeExpectedSha256(expectedSha256);
  if (!normalizedSha256) {
    return;
  }
  const stats = fs.statSync(filePath);
  if (!stats.isFile()) {
    throw new Error(`Cannot mark a non-file as verified: ${filePath}`);
  }
  if (!sameFileIdentity(fileIdentity(stats), verifiedFile)) {
    throw new Error(`Cannot mark a file that changed after verification: ${filePath}`);
  }
  const marker: IntegrityMarker = {
    version: INTEGRITY_MARKER_VERSION,
    expectedSha256: normalizedSha256,
    dev: verifiedFile.dev,
    size: verifiedFile.size,
    mtimeMs: verifiedFile.mtimeMs,
    ctimeMs: verifiedFile.ctimeMs,
    ino: verifiedFile.ino,
  };
  const markerPath = integrityMarkerPath(filePath);
  const tempPath = `${markerPath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(marker)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tempPath, markerPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of a marker that was never authoritative.
    }
    throw error;
  }
}

export function verifyFileIntegritySync(
  filePath: string,
  expectation: FileIntegrityExpectation,
): FileIntegrityResult {
  let expectedSize: number | undefined;
  let expectedSha256: string | undefined;
  try {
    expectedSize = expectation.expectedSizeExact
      ? normalizeExpectedSize(expectation.expectedSize)
      : undefined;
    expectedSha256 = normalizeExpectedSha256(expectation.expectedSha256);
  } catch (error: any) {
    return { valid: false, reason: error?.message || String(error) };
  }

  if (!expectedSha256) {
    return inspectFile(filePath, expectedSize);
  }

  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  let descriptor: number | undefined;
  let hashedIdentity: VerifiedFileIdentity | undefined;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const beforeStats = fs.fstatSync(descriptor);
    const beforeInspection = inspectStats(beforeStats, expectedSize);
    if (!beforeInspection.valid) {
      return beforeInspection;
    }
    const beforeIdentity = fileIdentity(beforeStats);
    let bytesRead: number;
    do {
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) {
        digest.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
    const afterStats = fs.fstatSync(descriptor);
    hashedIdentity = fileIdentity(afterStats);
    if (!sameFileIdentity(beforeIdentity, hashedIdentity)) {
      return {
        valid: false,
        size: afterStats.size,
        reason: 'file changed while it was being hashed',
      };
    }
    const pathIdentity = fileIdentity(fs.statSync(filePath));
    if (!sameFileIdentity(hashedIdentity, pathIdentity)) {
      return {
        valid: false,
        size: pathIdentity.size,
        reason: 'file path was replaced while it was being hashed',
      };
    }
  } catch (error: any) {
    return {
      valid: false,
      reason: `could not hash file: ${error?.message || String(error)}`,
    };
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
  }

  const actualSha256 = digest.digest('hex');
  if (actualSha256 !== expectedSha256) {
    return {
      valid: false,
      size: hashedIdentity?.size,
      sha256: actualSha256,
      reason: `SHA-256 mismatch (expected ${expectedSha256}, found ${actualSha256})`,
    };
  }
  return {
    valid: true,
    size: hashedIdentity?.size,
    sha256: actualSha256,
    verifiedFile: hashedIdentity,
  };
}

export async function verifyFileIntegrity(
  filePath: string,
  expectation: FileIntegrityExpectation,
): Promise<FileIntegrityResult> {
  let expectedSize: number | undefined;
  let expectedSha256: string | undefined;
  try {
    expectedSize = expectation.expectedSizeExact
      ? normalizeExpectedSize(expectation.expectedSize)
      : undefined;
    expectedSha256 = normalizeExpectedSha256(expectation.expectedSha256);
  } catch (error: any) {
    return { valid: false, reason: error?.message || String(error) };
  }

  if (!expectedSha256) {
    return inspectFile(filePath, expectedSize);
  }

  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  let handle: FileHandle | undefined;
  let hashedIdentity: VerifiedFileIdentity | undefined;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const beforeStats = await handle.stat();
    const beforeInspection = inspectStats(beforeStats, expectedSize);
    if (!beforeInspection.valid) {
      return beforeInspection;
    }
    const beforeIdentity = fileIdentity(beforeStats);
    let bytesRead: number;
    do {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, null));
      if (bytesRead > 0) {
        digest.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
    const afterStats = await handle.stat();
    hashedIdentity = fileIdentity(afterStats);
    if (!sameFileIdentity(beforeIdentity, hashedIdentity)) {
      return {
        valid: false,
        size: afterStats.size,
        reason: 'file changed while it was being hashed',
      };
    }
    const pathIdentity = fileIdentity(await fs.promises.stat(filePath));
    if (!sameFileIdentity(hashedIdentity, pathIdentity)) {
      return {
        valid: false,
        size: pathIdentity.size,
        reason: 'file path was replaced while it was being hashed',
      };
    }
  } catch (error: any) {
    return {
      valid: false,
      reason: `could not hash file: ${error?.message || String(error)}`,
    };
  } finally {
    await handle?.close();
  }

  const actualSha256 = digest.digest('hex');
  if (actualSha256 !== expectedSha256) {
    return {
      valid: false,
      size: hashedIdentity?.size,
      sha256: actualSha256,
      reason: `SHA-256 mismatch (expected ${expectedSha256}, found ${actualSha256})`,
    };
  }
  return {
    valid: true,
    size: hashedIdentity?.size,
    sha256: actualSha256,
    verifiedFile: hashedIdentity,
  };
}
