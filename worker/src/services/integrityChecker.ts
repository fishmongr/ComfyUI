import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { logger } from '../logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const MANIFEST_FILENAME = '.integrity-manifest.json';

type HashAlgorithm = 'blake3' | 'sha256';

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

function hashFile(filePath: string, algorithm: HashAlgorithm = 'blake3'): string {
  const content = readFileSync(filePath);

  if (algorithm === 'blake3') {
    return bytesToHex(blake3(content));
  }

  return createHash('sha256').update(content).digest('hex');
}

function hashFileSha256(filePath: string): string {
  const content = readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

function loadPythonManifest(comfyRoot: string): PythonManifest | null {
  const manifestPath = join(comfyRoot, MANIFEST_FILENAME);

  if (!existsSync(manifestPath)) {
    return null;
  }

  try {
    const content = readFileSync(manifestPath, 'utf-8');
    return JSON.parse(content) as PythonManifest;
  } catch (error) {
    logger.debug(`Manifest load issue: ${(error as Error).message}`);
    return null;
  }
}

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

  const algorithm: HashAlgorithm = manifest.algorithm === 'sha256' ? 'sha256' : 'blake3';

  const failed: FileCheckResult[] = [];
  const missing: string[] = [];
  let checked = 0;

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

function checkNodeFiles(): IntegrityCheckResult['nodeFiles'] {
  try {
    const workerPath = join(__dirname, '..', 'worker.js');

    if (!existsSync(workerPath)) {
      const altPath = join(__dirname, 'worker.js');
      if (existsSync(altPath)) {
        const hash = hashFileSha256(altPath);
        return { workerJsHash: hash };
      }
      return { workerJsHash: null, error: 'not found' };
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

export function getWorkerJsHash(): string | null {
  const result = checkNodeFiles();
  return result.workerJsHash;
}

export function hasManifest(comfyRoot: string): boolean {
  return existsSync(join(comfyRoot, MANIFEST_FILENAME));
}
