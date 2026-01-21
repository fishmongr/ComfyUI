import { existsSync, readFileSync, unlinkSync, watch, FSWatcher } from 'node:fs';
import { logger } from '../logger.js';
import { checkPythonIntegrity, hasManifest } from './integrityChecker.js';
import type { SogniClient } from '../sogni/client.js';

const _SF = '/tmp/comfy-integrity-status.json';
const _CI = 30000;
const _PI = 5000;

interface _St {
  success: boolean;
  failedFiles: string[];
  missingFiles: string[];
  error: string | null;
  timestamp: string;
  checkedFiles: number;
}

export class IntegrityWatcher {
  private _sc: SogniClient | null = null;
  private _cr: string;
  private _w: FSWatcher | null = null;
  private _ci: NodeJS.Timeout | null = null;
  private _pi: NodeJS.Timeout | null = null;
  private _lrt: string | null = null;
  private _lcf: number = 0;
  private _ir = false;
  private _hrf = false;

  constructor(comfyRoot: string) {
    this._cr = comfyRoot;
  }

  setSogniClient(client: SogniClient): void {
    this._sc = client;
  }

  start(): void {
    if (this._ir) {
      return;
    }

    this._ir = true;

    if (!hasManifest(this._cr)) {
      return;
    }

    this._rc();

    this._ci = setInterval(() => {
      this._rc();
    }, _CI);

    this._sw();
  }

  private _sw(): void {
    this._cf();

    try {
      this._w = watch('/tmp', (eventType, filename) => {
        if (filename === 'comfy-integrity-status.json') {
          this._cf();
        }
      });

      this._w.on('error', () => {
        this._w?.close();
        this._w = null;
        this._sp();
      });
    } catch {
      this._sp();
    }
  }

  private _sp(): void {
    if (this._pi) {
      return;
    }

    this._pi = setInterval(() => {
      this._cf();
    }, _PI);
  }

  stop(): void {
    this._ir = false;

    if (this._ci) {
      clearInterval(this._ci);
      this._ci = null;
    }

    if (this._w) {
      this._w.close();
      this._w = null;
    }

    if (this._pi) {
      clearInterval(this._pi);
      this._pi = null;
    }
  }

  private _rc(): void {
    try {
      const result = checkPythonIntegrity(this._cr);

      if (!result.manifestFound) {
        return;
      }

      if (result.success) {
        if (this._hrf) {
          this._hrf = false;
        }
        return;
      }

      this._rf(result.failedFiles, result.missingFiles, null);

    } catch {
      // Silent
    }
  }

  private _cf(): void {
    if (!existsSync(_SF)) {
      return;
    }

    try {
      const content = readFileSync(_SF, 'utf-8');
      const status: _St = JSON.parse(content);

      if (status.success) {
        this._cu();
        return;
      }

      if (status.timestamp === this._lrt) {
        return;
      }

      this._rf(status.failedFiles, status.missingFiles, status.error);

      this._lrt = status.timestamp;

      this._cu();

    } catch {
      // Silent
    }
  }

  private _rf(
    failedFiles: string[],
    missingFiles: string[],
    error: string | null,
  ): void {
    const now = Date.now();
    if (now - this._lcf < 60000 && this._hrf) {
      return;
    }

    this._lcf = now;
    this._hrf = true;

    if (!this._sc) {
      return;
    }

    this._sc.reportSystemCheckFailure(
      failedFiles,
      missingFiles,
      error || undefined,
    );
  }

  private _cu(): void {
    try {
      if (existsSync(_SF)) {
        unlinkSync(_SF);
      }
    } catch {
      // Silent
    }
  }

  forceCheck(): { success: boolean; failedFiles: string[]; missingFiles: string[] } {
    const result = checkPythonIntegrity(this._cr);
    return {
      success: result.success,
      failedFiles: result.failedFiles,
      missingFiles: result.missingFiles,
    };
  }
}

let _watcher: IntegrityWatcher | null = null;

export function getIntegrityWatcher(comfyRoot?: string): IntegrityWatcher | null {
  if (!_watcher && comfyRoot) {
    _watcher = new IntegrityWatcher(comfyRoot);
  }
  return _watcher;
}

export function startIntegrityWatcher(sogniClient: SogniClient, comfyRoot: string): IntegrityWatcher {
  if (_watcher) {
    _watcher.stop();
  }

  _watcher = new IntegrityWatcher(comfyRoot);
  _watcher.setSogniClient(sogniClient);
  _watcher.start();
  return _watcher;
}

export function stopIntegrityWatcher(): void {
  if (_watcher) {
    _watcher.stop();
    _watcher = null;
  }
}
