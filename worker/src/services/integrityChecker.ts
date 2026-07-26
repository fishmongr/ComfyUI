import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { logger } from '../logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const _MF = '.integrity-manifest.json';

// Load integrity credentials from environment or files (created at Docker build time)
function _loadCredential(envVar: string, filePath: string): string {
  const fromEnv = process.env[envVar] || '';
  if (fromEnv) return fromEnv;
  try {
    if (existsSync(filePath)) {
      return readFileSync(filePath, 'utf-8').trim();
    }
  } catch { /* ignore read errors */ }
  return '';
}

const _EH = _loadCredential('COMFY_INTEGRITY_SELF_HASH', '/etc/comfy-integrity-hash');
const _ES = _loadCredential('COMFY_INTEGRITY_SECRET', '/etc/comfy-integrity-secret');
const _IP = existsSync('/.dockerenv') ||
  process.env.COMFY_ROOT === '/opt/comfy' ||
  ['production', 'staging'].includes(process.env.SOGNI_ENV || '');

type HA = 'blake3' | 'sha256';

const _CF = [
  'nodes.py',
  'comfy/sample.py',
  'comfy/samplers.py',
  'latent_preview.py',
  'execution.py',
  'comfy/model_management.py',
  'comfy/utils.py',
  'hook_breaker_ac10a0.py',
  'app/security/integrity.py',
  'app/assets/services/hashing.py',
];

export interface FileCheckResult {
  file: string;
  expected: string;
  actual: string;
  match: boolean;
  error?: string;
}

export interface PythonFilesResult {
  checked: number;
  failed: FileCheckResult[];
  missing: string[];
  manifestFound: boolean;
  securityError?: string;
}

export interface IntegrityCheckResult {
  success: boolean;
  pythonFiles: PythonFilesResult;
  nodeFiles: {
    workerJsHash: string | null;
    error?: string;
  };
  timestamp: string;
  durationMs: number;
}

interface PM {
  version: number;
  algorithm: string;
  generated_at: string;
  files: Record<string, { hash: string; size: number }>;
  signature?: string;
}

// Recursively sort all object keys to match Python's json.dumps(sort_keys=True)
function _sortKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(_sortKeys);
  }
  if (obj !== null && typeof obj === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      sorted[k] = _sortKeys((obj as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return obj;
}

function _cs(m: PM, s: string): string {
  const mc: Partial<PM> = { ...m };
  delete mc.signature;
  const sorted = _sortKeys(mc);
  // JSON.stringify without spacer matches Python's separators=(",", ":")
  const cj = JSON.stringify(sorted);
  return createHmac('sha256', s).update(cj).digest('hex');
}

function _vs(m: PM): { valid: boolean; error?: string } {
  if (!_ES) {
    if (_IP) {
      return { valid: false, error: 'E020' };
    }
    return { valid: true };
  }

  const ss = m.signature;
  if (!ss) {
    if (_IP) {
      return { valid: false, error: 'E021' };
    }
    return { valid: true };
  }

  const es = _cs(m, _ES);

  try {
    const sb = Buffer.from(ss, 'hex');
    const eb = Buffer.from(es, 'hex');

    if (sb.length !== eb.length) {
      return { valid: false, error: 'E022' };
    }

    if (!timingSafeEqual(sb, eb)) {
      return { valid: false, error: 'E022' };
    }

    return { valid: true };
  } catch {
    return { valid: false, error: 'E023' };
  }
}

function _vh(cr: string, a: HA): { valid: boolean; error?: string } {
  if (!_EH) {
    if (_IP) {
      return { valid: false, error: 'E010' };
    }
    return { valid: true };
  }

  const ip = join(cr, 'app/security/integrity.py');

  if (!existsSync(ip)) {
    return { valid: false, error: 'E011' };
  }

  try {
    const ah = _hf(ip, a);

    const eb = Buffer.from(_EH, 'hex');
    const ab = Buffer.from(ah, 'hex');

    if (eb.length !== ab.length) {
      return { valid: false, error: 'E012' };
    }

    if (!timingSafeEqual(eb, ab)) {
      return { valid: false, error: 'E012' };
    }

    return { valid: true };
  } catch {
    return { valid: false, error: 'E013' };
  }
}

function _hf(fp: string, a: HA = 'blake3'): string {
  const c = readFileSync(fp);
  if (a === 'blake3') {
    return bytesToHex(blake3(c));
  }
  return createHash('sha256').update(c).digest('hex');
}

function _hs(fp: string): string {
  const c = readFileSync(fp);
  return createHash('sha256').update(c).digest('hex');
}

function _lm(cr: string): PM | null {
  const mp = join(cr, _MF);
  if (!existsSync(mp)) {
    return null;
  }
  try {
    const c = readFileSync(mp, 'utf-8');
    return JSON.parse(c) as PM;
  } catch {
    return null;
  }
}

function _cpf(cr: string): PythonFilesResult {
  const m = _lm(cr);

  if (!m) {
    return {
      checked: 0,
      failed: [],
      missing: [],
      manifestFound: false,
    };
  }

  const a: HA = m.algorithm === 'sha256' ? 'sha256' : 'blake3';

  const ic = _vh(cr, a);
  if (!ic.valid) {
    logger.error(`Verification failed: ${ic.error}`);
    return {
      checked: 0,
      failed: [{
        file: 'app/security/integrity.py',
        expected: '',
        actual: '',
        match: false,
        error: ic.error,
      }],
      missing: [],
      manifestFound: true,
      securityError: ic.error,
    };
  }

  const sc = _vs(m);
  if (!sc.valid) {
    logger.error(`Verification failed: ${sc.error}`);
    return {
      checked: 0,
      failed: [{
        file: _MF,
        expected: '',
        actual: '',
        match: false,
        error: sc.error,
      }],
      missing: [],
      manifestFound: true,
      securityError: sc.error,
    };
  }

  const failed: FileCheckResult[] = [];
  const missing: string[] = [];
  let checked = 0;

  // A valid signature only proves that the manifest itself was not modified.
  // Ensure the signed manifest contains every required file as well.
  for (const rp of _CF) {
    if (!m.files[rp]) {
      missing.push(rp);
    }
  }

  for (const [rp, exp] of Object.entries(m.files)) {
    const fp = join(cr, rp);

    if (!existsSync(fp)) {
      missing.push(rp);
      continue;
    }

    try {
      const ah = _hf(fp, a);
      checked++;

      if (ah !== exp.hash) {
        failed.push({
          file: rp,
          expected: '',
          actual: '',
          match: false,
        });
      }
    } catch (e) {
      failed.push({
        file: rp,
        expected: '',
        actual: '',
        match: false,
        error: 'E040',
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

function _cnf(): IntegrityCheckResult['nodeFiles'] {
  try {
    const wp = join(__dirname, '..', 'worker.js');

    if (!existsSync(wp)) {
      const ap = join(__dirname, 'worker.js');
      if (existsSync(ap)) {
        const h = _hs(ap);
        return { workerJsHash: h };
      }
      return { workerJsHash: null, error: 'E050' };
    }

    const h = _hs(wp);
    return { workerJsHash: h };
  } catch {
    return { workerJsHash: null, error: 'E051' };
  }
}

export function checkIntegrity(comfyRoot: string): IntegrityCheckResult {
  const st = Date.now();

  const pf = _cpf(comfyRoot);
  const nf = _cnf();

  const success =
    pf.manifestFound &&
    pf.failed.length === 0 &&
    pf.missing.length === 0;

  return {
    success,
    pythonFiles: pf,
    nodeFiles: nf,
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - st,
  };
}

export function checkPythonIntegrity(comfyRoot: string): {
  success: boolean;
  failedFiles: string[];
  missingFiles: string[];
  manifestFound: boolean;
  durationMs: number;
} {
  const st = Date.now();
  const r = _cpf(comfyRoot);

  return {
    success: r.manifestFound && r.failed.length === 0 && r.missing.length === 0,
    failedFiles: r.failed.map(f => f.file),
    missingFiles: r.missing,
    manifestFound: r.manifestFound,
    durationMs: Date.now() - st,
  };
}

export function getWorkerJsHash(): string | null {
  const r = _cnf();
  return r.workerJsHash;
}

export function hasManifest(comfyRoot: string): boolean {
  return existsSync(join(comfyRoot, _MF));
}
