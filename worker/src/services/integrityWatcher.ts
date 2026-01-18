/**
 * Integrity Watcher Service
 *
 * Performs periodic integrity checks on both Node.js and Python code.
 * Reports any failures to the Sogni server immediately.
 *
 * Two modes of operation:
 * 1. Active polling: Checks all files at regular intervals
 * 2. IPC watching: Watches for Python's integrity status file (fallback)
 *
 * The Python integrity monitor also writes failures to /tmp/comfy-integrity-status.json
 * which this service watches as a backup notification mechanism.
 */

import { existsSync, readFileSync, unlinkSync, watch, FSWatcher } from 'node:fs';
import { logger } from '../logger.js';
import { checkPythonIntegrity, hasManifest } from './integrityChecker.js';
import type { SogniClient } from '../sogni/client.js';

// Path where Python writes integrity status (must match Python's INTEGRITY_STATUS_FILE)
const INTEGRITY_STATUS_FILE = '/tmp/comfy-integrity-status.json';

// How often to run integrity checks (ms)
const CHECK_INTERVAL_MS = 30000; // 30 seconds

// How often to poll for Python IPC file changes (ms) - fallback if fs.watch doesn't work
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

  /**
   * Set the Sogni client to report failures to.
   */
  setSogniClient(client: SogniClient): void {
    this.sogniClient = client;
  }

  /**
   * Start watching for integrity failures.
   */
  start(): void {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;

    // Check if manifest exists - if not, skip integrity checks
    if (!hasManifest(this.comfyRoot)) {
      logger.info('Integrity watcher: No manifest found, skipping integrity checks (development mode)');
      return;
    }

    logger.info(`Integrity watcher started (interval: ${CHECK_INTERVAL_MS / 1000}s)`);

    // Run initial check
    this.runIntegrityCheck();

    // Start periodic checks
    this.checkInterval = setInterval(() => {
      this.runIntegrityCheck();
    }, CHECK_INTERVAL_MS);

    // Also watch for Python's IPC file as backup
    this.startIPCWatcher();
  }

  /**
   * Start watching for Python's IPC file.
   */
  private startIPCWatcher(): void {
    // Check for any existing failure file at startup
    this.checkIPCFile();

    // Try to use fs.watch for real-time notifications
    try {
      this.watcher = watch('/tmp', (eventType, filename) => {
        if (filename === 'comfy-integrity-status.json') {
          this.checkIPCFile();
        }
      });

      this.watcher.on('error', (error) => {
        logger.debug(`IPC watcher fs.watch error: ${error.message}, falling back to polling`);
        this.watcher?.close();
        this.watcher = null;
        this.startIPCPolling();
      });
    } catch (error) {
      logger.debug(`Failed to start IPC fs.watch, using polling: ${(error as Error).message}`);
      this.startIPCPolling();
    }
  }

  /**
   * Start polling for IPC file changes (fallback).
   */
  private startIPCPolling(): void {
    if (this.ipcPollInterval) {
      return;
    }

    this.ipcPollInterval = setInterval(() => {
      this.checkIPCFile();
    }, IPC_POLL_INTERVAL_MS);
  }

  /**
   * Stop watching for integrity failures.
   */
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

    logger.info('Integrity watcher stopped');
  }

  /**
   * Run an integrity check and report failures.
   */
  private runIntegrityCheck(): void {
    try {
      const result = checkPythonIntegrity(this.comfyRoot);

      if (!result.manifestFound) {
        // No manifest - skip check (already logged at startup)
        return;
      }

      if (result.success) {
        // Check passed
        if (this.hasReportedFailure) {
          // Was failing, now passing - log recovery
          logger.info(`Integrity check recovered (${result.failedFiles.length} files now OK)`);
          this.hasReportedFailure = false;
        } else {
          logger.debug(`Integrity check passed (${result.durationMs}ms)`);
        }
        return;
      }

      // Check failed - report to Sogni
      this.reportFailure(result.failedFiles, result.missingFiles, null);

    } catch (error) {
      logger.warn(`Integrity check error: ${(error as Error).message}`);
    }
  }

  /**
   * Check for integrity failures from Python's IPC file.
   */
  private checkIPCFile(): void {
    if (!existsSync(INTEGRITY_STATUS_FILE)) {
      return;
    }

    try {
      const content = readFileSync(INTEGRITY_STATUS_FILE, 'utf-8');
      const status: IntegrityStatus = JSON.parse(content);

      // Only report failures (not successful checks)
      if (status.success) {
        this.cleanupIPCFile();
        return;
      }

      // Check if we've already reported this failure
      if (status.timestamp === this.lastReportedTimestamp) {
        return;
      }

      // Report the failure
      this.reportFailure(status.failedFiles, status.missingFiles, status.error);

      // Remember that we've reported this one
      this.lastReportedTimestamp = status.timestamp;

      // Clean up the file after reporting
      this.cleanupIPCFile();

    } catch (error) {
      logger.debug(`Failed to read IPC status file: ${(error as Error).message}`);
    }
  }

  /**
   * Report an integrity failure to Sogni.
   */
  private reportFailure(
    failedFiles: string[],
    missingFiles: string[],
    error: string | null,
  ): void {
    // Throttle reports - don't spam if continuously failing
    const now = Date.now();
    if (now - this.lastCheckFailureTime < 60000 && this.hasReportedFailure) {
      logger.debug('Integrity failure already reported within last minute, skipping duplicate');
      return;
    }

    this.lastCheckFailureTime = now;
    this.hasReportedFailure = true;

    logger.error('INTEGRITY CHECK FAILED', {
      failedFiles,
      missingFiles,
      error,
    });

    if (!this.sogniClient) {
      logger.warn('Cannot report integrity failure - no Sogni client configured');
      return;
    }

    // Report to Sogni
    this.sogniClient.reportPythonIntegrityFailure(
      failedFiles,
      missingFiles,
      error || undefined,
    );

    logger.info('Reported integrity failure to Sogni');
  }

  /**
   * Clean up the IPC status file after processing.
   */
  private cleanupIPCFile(): void {
    try {
      if (existsSync(INTEGRITY_STATUS_FILE)) {
        unlinkSync(INTEGRITY_STATUS_FILE);
      }
    } catch (error) {
      logger.debug(`Failed to clean up IPC status file: ${(error as Error).message}`);
    }
  }

  /**
   * Force an immediate integrity check (for testing or diagnostics)
   */
  forceCheck(): { success: boolean; failedFiles: string[]; missingFiles: string[] } {
    const result = checkPythonIntegrity(this.comfyRoot);
    return {
      success: result.success,
      failedFiles: result.failedFiles,
      missingFiles: result.missingFiles,
    };
  }
}

// Singleton instance
let _watcher: IntegrityWatcher | null = null;

/**
 * Get the global integrity watcher instance.
 */
export function getIntegrityWatcher(comfyRoot?: string): IntegrityWatcher | null {
  if (!_watcher && comfyRoot) {
    _watcher = new IntegrityWatcher(comfyRoot);
  }
  return _watcher;
}

/**
 * Start the integrity watcher with the given Sogni client.
 */
export function startIntegrityWatcher(sogniClient: SogniClient, comfyRoot: string): IntegrityWatcher {
  if (_watcher) {
    _watcher.stop();
  }

  _watcher = new IntegrityWatcher(comfyRoot);
  _watcher.setSogniClient(sogniClient);
  _watcher.start();
  return _watcher;
}

/**
 * Stop the integrity watcher.
 */
export function stopIntegrityWatcher(): void {
  if (_watcher) {
    _watcher.stop();
    _watcher = null;
  }
}
