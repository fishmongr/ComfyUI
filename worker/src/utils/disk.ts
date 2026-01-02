import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execAsync = promisify(exec);

/**
 * Get the size of a directory in bytes using du command.
 * Similar to automatic-query's implementation using the 'du' package.
 *
 * @param dirPath - Path to directory
 * @returns Size in bytes
 */
export async function getDirectorySize(dirPath: string): Promise<number> {
  try {
    // Use du command with -sb flag (sum, bytes)
    // -s: display only total for each argument
    // -b: apparent size in bytes
    const { stdout } = await execAsync(`du -sb "${dirPath}"`);
    const sizeStr = stdout.trim().split(/\s+/)[0];
    return parseInt(sizeStr, 10);
  } catch (error) {
    throw new Error(`Failed to get directory size for ${dirPath}: ${error}`);
  }
}

/**
 * Get available disk space in bytes for a given path.
 * Uses df command to check filesystem stats.
 *
 * @param dirPath - Path to check
 * @returns Available space in bytes
 */
export async function getAvailableDiskSpace(dirPath: string): Promise<number> {
  try {
    // Use df command with -B1 flag (block size = 1 byte)
    // This gives us output in bytes
    const { stdout } = await execAsync(`df -B1 "${dirPath}"`);
    const lines = stdout.trim().split('\n');
    if (lines.length < 2) {
      throw new Error('Unexpected df output format');
    }
    // Parse the output - fourth column is available space
    const parts = lines[1].split(/\s+/);
    const availableBytes = parseInt(parts[3], 10);
    return availableBytes;
  } catch (error) {
    throw new Error(`Failed to get available disk space for ${dirPath}: ${error}`);
  }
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
 * Check if a directory exists and has sufficient space for downloads.
 * Returns whether download should be allowed based on:
 * 1. Directory size vs MAX_MODEL_FOLDER_SIZE_GB (if set)
 * 2. Available disk space (minimum 30GB required)
 *
 * @param dirPath - Path to models directory
 * @param maxSizeGB - Maximum allowed size in GB (0 = disable downloads, undefined = unlimited)
 * @returns Object with { allowed: boolean, reason: string, currentSizeGB?: number }
 */
export async function checkDownloadAllowed(
  dirPath: string,
  maxSizeGB: number | undefined
): Promise<{ allowed: boolean; reason: string; currentSizeGB?: number }> {
  // Check if directory exists
  if (!fs.existsSync(dirPath)) {
    return {
      allowed: false,
      reason: 'Models directory does not exist',
    };
  }

  // If maxSizeGB is explicitly 0, downloads are disabled
  if (maxSizeGB === 0) {
    return {
      allowed: false,
      reason: 'MAX_MODEL_FOLDER_SIZE_GB is 0, downloads disabled',
    };
  }

  try {
    // Check current directory size
    const sizeBytes = await getDirectorySize(dirPath);
    const currentSizeGB = bytesToGB(sizeBytes);

    // If maxSizeGB is set (not undefined) and we've exceeded it, block downloads
    if (maxSizeGB !== undefined && currentSizeGB >= maxSizeGB) {
      return {
        allowed: false,
        reason: `Model folder size ${currentSizeGB.toFixed(2)}GB exceeds limit of ${maxSizeGB}GB`,
        currentSizeGB,
      };
    }

    // Check available disk space (minimum 30GB required)
    const availableBytes = await getAvailableDiskSpace(dirPath);
    const availableGB = bytesToGB(availableBytes);

    if (availableGB < 30) {
      return {
        allowed: false,
        reason: `Insufficient disk space: ${availableGB.toFixed(2)}GB available, 30GB minimum required`,
        currentSizeGB,
      };
    }

    // All checks passed
    const limitInfo = maxSizeGB !== undefined ? ` (${maxSizeGB}GB limit)` : ' (unlimited)';
    return {
      allowed: true,
      reason: `Download allowed: ${currentSizeGB.toFixed(2)}GB used${limitInfo}, ${availableGB.toFixed(2)}GB available`,
      currentSizeGB,
    };
  } catch (error) {
    return {
      allowed: false,
      reason: `Error checking disk space: ${error}`,
    };
  }
}

