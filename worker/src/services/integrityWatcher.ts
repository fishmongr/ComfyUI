import { existsSync, readFileSync, unlinkSync, watch, FSWatcher } from 'node:fs';
import { logger } from '../logger.js';
import { checkPythonIntegrity, hasManifest } from './integrityChecker.js';
import type { SogniClient } from '../sogni/client.js';

const INTEGRITY_STATUS_FILE = '/tmp/comfy-integrity-status.json';
const CHECK_INTERVAL_MS = 30000;
const IPC_POLL_INTERVAL_MS = 5000;

interface IntegrityStatus {
  success: boolean;
  failedFiles: string[];
  missingFiles: string[];
  error: string | null;
  timestamp: string;
  checkedFiles: number;
}

export class IntegrityWatcher {
  private sogniClient: SogniClient | null = null;
  private comfyRoot: string;
  private watcher: FSWatcher | null = null;
  private checkInterval: NodeJS.Timeout | null = null;
  private ipcPollInterval: NodeJS.Timeout | null = null;
  private lastReportedTimestamp: string | null = null;
  private lastCheckFailureTime: number = 0;
  private isRunning = false;
  private hasReportedFailure = false;

  constructor(comfyRoot: string) {
    this.comfyRoot = comfyRoot;
  }

  setSogniClient(client: SogniClient): void {
    this.sogniClient = client;
  }

  start(): void {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;

    if (!hasManifest(this.comfyRoot)) {
      return;
    }

    this.runIntegrityCheck();

    this.checkInterval = setInterval(() => {
      this.runIntegrityCheck();
    }, CHECK_INTERVAL_MS);

    this.startIPCWatcher();
  }

  private startIPCWatcher(): void {
    this.checkIPCFile();

    try {
      this.watcher = watch('/tmp', (eventType, filename) => {
        if (filename === 'comfy-integrity-status.json') {
          this.checkIPCFile();
        }
      });

      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
        this.startIPCPolling();
      });
    } catch {
      this.startIPCPolling();
    }
  }

  private startIPCPolling(): void {
    if (this.ipcPollInterval) {
      return;
    }

    this.ipcPollInterval = setInterval(() => {
      this.checkIPCFile();
    }, IPC_POLL_INTERVAL_MS);
  }

  stop(): void {
    this.isRunning = false;

    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    if (this.ipcPollInterval) {
      clearInterval(this.ipcPollInterval);
      this.ipcPollInterval = null;
    }

    logger.info('Watcher stopped');
  }

  private runIntegrityCheck(): void {
    try {
      const result = checkPythonIntegrity(this.comfyRoot);

      if (!result.manifestFound) {
        return;
      }

      if (result.success) {
        if (this.hasReportedFailure) {
          this.hasReportedFailure = false;
        }
        return;
      }

      this.reportFailure(result.failedFiles, result.missingFiles, null);

    } catch {
      // Silent
    }
  }

  private checkIPCFile(): void {
    if (!existsSync(INTEGRITY_STATUS_FILE)) {
      return;
    }

    try {
      const content = readFileSync(INTEGRITY_STATUS_FILE, 'utf-8');
      const status: IntegrityStatus = JSON.parse(content);

      if (status.success) {
        this.cleanupIPCFile();
        return;
      }

      if (status.timestamp === this.lastReportedTimestamp) {
        return;
      }

      this.reportFailure(status.failedFiles, status.missingFiles, status.error);

      this.lastReportedTimestamp = status.timestamp;

      this.cleanupIPCFile();

    } catch {
      // Silent
    }
  }

  private reportFailure(
    failedFiles: string[],
    missingFiles: string[],
    error: string | null,
  ): void {
    const now = Date.now();
    if (now - this.lastCheckFailureTime < 60000 && this.hasReportedFailure) {
      return;
    }

    this.lastCheckFailureTime = now;
    this.hasReportedFailure = true;

    if (!this.sogniClient) {
      return;
    }

    this.sogniClient.reportPythonIntegrityFailure(
      failedFiles,
      missingFiles,
      error || undefined,
    );
  }

  private cleanupIPCFile(): void {
    try {
      if (existsSync(INTEGRITY_STATUS_FILE)) {
        unlinkSync(INTEGRITY_STATUS_FILE);
      }
    } catch (error) {
      logger.debug(`Cleanup issue: ${(error as Error).message}`);
    }
  }

  forceCheck(): { success: boolean; failedFiles: string[]; missingFiles: string[] } {
    const result = checkPythonIntegrity(this.comfyRoot);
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
