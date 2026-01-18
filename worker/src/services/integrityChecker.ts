/**
 * Unified Integrity Checker
 *
 * Checks both Node.js worker code and Python ComfyUI code for tampering.
 * Used by:
 * 1. Server-initiated diagnostics (via Sogni socket)
 * 2. Worker-initiated periodic checks
 *
 * Python files are verified against the manifest generated at build time.
 * Node.js worker.js is verified against expected signature from server.
 *
 * IMPORTANT: This module supports both BLAKE3 and SHA256 hashing algorithms.
 * The manifest specifies which algorithm was used at build time, and this
 * module will use the same algorithm for verification.
 */

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { logger } from '../logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Python integrity manifest location (relative to COMFY_ROOT)
const MANIFEST_FILENAME = '.integrity-manifest.json';

// Supported hash algorithms
type HashAlgorithm = 'blake3' | 'sha256';

// Critical Python files to check (must match Python's CRITICAL_FILES)
// Note: This list is for reference only - actual files checked come from manifest
const CRITICAL_PYTHON_FILES = [
  'nodes.py',
  'comfy/sample.py',
  'comfy/samplers.py',
  'latent_preview.py',
  'execution.py',
  'comfy/model_management.py',
  'comfy/utils.py',
  'hook_breaker_ac10a0.py',
];

export interface FileCheckResult {
  file: string;
  expected: string;
  actual: string;
  match: boolean;
  error?: string;
}

export interface IntegrityCheckResult {
  success: boolean;
  pythonFiles: {
    checked: number;
    failed: FileCheckResult[];
    missing: string[];
    manifestFound: boolean;
  };
  nodeFiles: {
    workerJsHash: string | null;
    error?: string;
  };
  timestamp: string;
  durationMs: number;
}

interface PythonManifest {
  version: number;
  algorithm: string;
  generated_at: string;
  files: Record<string, { hash: string; size: number }>;
}

/**
 * Hash a file using the specified algorithm.
 * Supports BLAKE3 (primary) and SHA256 (fallback).
 */
function hashFile(filePath: string, algorithm: HashAlgorithm = 'blake3'): string {
  const content = readFileSync(filePath);

  if (algorithm === 'blake3') {
    // Use @noble/hashes BLAKE3 implementation
    return bytesToHex(blake3(content));
  }

  // Fallback to SHA256
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Hash a file using SHA256 (for Node.js worker verification - always SHA256)
 */
function hashFileSha256(filePath: string): string {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Load the Python integrity manifest
 */
function loadPythonManifest(comfyRoot: string): PythonManifest | null {
  const manifestPath = join(comfyRoot, MANIFEST_FILENAME);

  if (!existsSync(manifestPath)) {
    return null;
  }

  try {
    const content = readFileSync(manifestPath, 'utf-8');
    return JSON.parse(content) as PythonManifest;
  } catch (error) {
    logger.warn(`Failed to load Python manifest: ${(error as Error).message}`);
    return null;
  }
}

/**
 * Check Python file integrity against manifest
 */
function checkPythonFiles(comfyRoot: string): IntegrityCheckResult['pythonFiles'] {
  const manifest = loadPythonManifest(comfyRoot);

  if (!manifest) {
    return {
      checked: 0,
      failed: [],
      missing: [],
      manifestFound: false,
    };
  }

  // Determine which hash algorithm to use from manifest
  const algorithm: HashAlgorithm = manifest.algorithm === 'sha256' ? 'sha256' : 'blake3';
  logger.debug(`Integrity check using ${algorithm} algorithm (from manifest)`);

  const failed: FileCheckResult[] = [];
  const missing: string[] = [];
  let checked = 0;

  // Check all files in manifest
  for (const [relPath, expected] of Object.entries(manifest.files)) {
    const filePath = join(comfyRoot, relPath);

    if (!existsSync(filePath)) {
      missing.push(relPath);
      continue;
    }

    try {
      const actualHash = hashFile(filePath, algorithm);
      checked++;

      if (actualHash !== expected.hash) {
        failed.push({
          file: relPath,
          expected: expected.hash.substring(0, 16) + '...',
          actual: actualHash.substring(0, 16) + '...',
          match: false,
        });
      }
    } catch (error) {
      failed.push({
        file: relPath,
        expected: expected.hash.substring(0, 16) + '...',
        actual: '',
        match: false,
        error: (error as Error).message,
      });
    }
  }

  return {
    checked,
    failed,
    missing,
    manifestFound: true,
  };
}

/**
 * Check Node.js worker.js integrity
 * Note: Always uses SHA256 for worker.js verification (server uses SHA256)
 */
function checkNodeFiles(): IntegrityCheckResult['nodeFiles'] {
  try {
    // In bundled mode, worker.js is in dist/
    // In dev mode, we're in dist/ after compilation
    const workerPath = join(__dirname, '..', 'worker.js');

    if (!existsSync(workerPath)) {
      // Try alternate path for bundled mode
      const altPath = join(__dirname, 'worker.js');
      if (existsSync(altPath)) {
        const hash = hashFileSha256(altPath);
        return { workerJsHash: hash };
      }
      return { workerJsHash: null, error: 'worker.js not found' };
    }

    const hash = hashFileSha256(workerPath);
    return { workerJsHash: hash };
  } catch (error) {
    return {
      workerJsHash: null,
      error: (error as Error).message,
    };
  }
}

/**
 * Perform a full integrity check of both Python and Node.js files
 */
export function checkIntegrity(comfyRoot: string): IntegrityCheckResult {
  const startTime = Date.now();

  const pythonFiles = checkPythonFiles(comfyRoot);
  const nodeFiles = checkNodeFiles();

  const success =
    pythonFiles.manifestFound &&
    pythonFiles.failed.length === 0 &&
    pythonFiles.missing.length === 0;

  return {
    success,
    pythonFiles,
    nodeFiles,
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - startTime,
  };
}

/**
 * Check only Python files (for periodic checks)
 */
export function checkPythonIntegrity(comfyRoot: string): {
  success: boolean;
  failedFiles: string[];
  missingFiles: string[];
  manifestFound: boolean;
  durationMs: number;
} {
  const startTime = Date.now();
  const result = checkPythonFiles(comfyRoot);

  return {
    success: result.manifestFound && result.failed.length === 0 && result.missing.length === 0,
    failedFiles: result.failed.map(f => f.file),
    missingFiles: result.missing,
    manifestFound: result.manifestFound,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Get hash of worker.js for diagnostics reporting
 */
export function getWorkerJsHash(): string | null {
  const result = checkNodeFiles();
  return result.workerJsHash;
}

/**
 * Check if the manifest exists (useful for determining if checks should run)
 */
export function hasManifest(comfyRoot: string): boolean {
  return existsSync(join(comfyRoot, MANIFEST_FILENAME));
}
