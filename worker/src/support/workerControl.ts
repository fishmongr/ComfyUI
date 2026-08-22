import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { logger } from '../logger.js';
import type { WorkerNetwork } from '../config.js';
import type { ComfyPlatform } from '../workflows/platformOverrides.js';
import type { MacPolicyStatus } from './macPowerPolicy.js';

/**
 * Local control surface for host-side coordinators (Sogni Studio Pro on macOS).
 *
 * Pause is implemented purely as a SogniClient readiness hold: the worker tells
 * the socket it is not ready, so no new job is assigned, while any job already
 * admitted runs to completion exactly as it would during a managed-upgrade or
 * post-disconnect hold. No activity-gate drain is taken, because a drain also
 * refuses background model downloads and startup admissions, which would turn
 * a pause during boot into a crash.
 */

export const CONTROL_TOKEN_FILE = 'control.token';
export const CONTROL_TOKEN_HEADER = 'x-sogni-control-token';
const CONTROL_TOKEN_BYTES = 32;
const CONTROL_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const PAUSE_REASON = 'paused by local control API';

export interface WorkerControlStatus {
  version: string;
  network: WorkerNetwork;
  /** Host OS (`darwin`, `linux`, `win32`). */
  platform: NodeJS.Platform;
  /** Compute backend ComfyUI runs on (`cuda` | `mps`). */
  comfyPlatform: ComfyPlatform;
  paused: boolean;
  /** A job has been admitted and has not finished its cleanup. */
  busy: boolean;
  currentJobId: string | null;
  /** What the worker last advertised to the Supernet on its open socket. */
  readyToAcceptJobs: boolean;
  /**
   * Every readiness hold currently in force (control-API pause, macOS power
   * policy, managed upgrade, post-disconnect cleanup). Readiness returns only
   * once this list is empty.
   */
  readinessHolds: string[];
  /** macOS power/idle/thermal policy state; null on other platforms. */
  macPolicy: MacPolicyStatus | null;
  workflows: string[];
}

export interface WorkerControlSnapshot {
  busy: boolean;
  currentJobId: string | null;
  readyToAcceptJobs: boolean;
  readinessHolds: string[];
  workflows: string[];
}

export interface WorkerControlOptions {
  version: string;
  network: WorkerNetwork;
  comfyPlatform: ComfyPlatform;
  platform?: NodeJS.Platform;
  /** Null when the token file could not be created: POSTs answer 503. */
  token: string | null;
  holdReadiness: (reason: string) => (releaseReason?: string) => void;
  snapshot: () => WorkerControlSnapshot;
  /** Current macOS policy state; omit (or return null) where no policy runs. */
  macPolicy?: () => MacPolicyStatus | null;
}

export type ControlAuthorization = 'ok' | 'unauthorized' | 'unavailable';

/**
 * Load the control token, or mint one when the file is missing or unusable.
 *
 * The token lives in the worker data directory with mode 0600 so only the
 * user running the worker (and therefore the coordinator running as that
 * user) can read it. An existing well-formed token is reused across restarts
 * so a coordinator never has to re-read the file mid-session.
 */
export function loadOrCreateControlToken(filePath: string): string {
  try {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (CONTROL_TOKEN_PATTERN.test(existing)) {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Permissions cannot be tightened on this filesystem; the token is still usable.
      }
      return existing;
    }
  } catch {
    // Missing or unreadable: fall through and mint a fresh token.
  }

  const token = randomBytes(CONTROL_TOKEN_BYTES).toString('hex');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, `${token}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return token;
}

export class WorkerControl {
  private readonly version: string;
  private readonly network: WorkerNetwork;
  private readonly comfyPlatform: ComfyPlatform;
  private readonly platform: NodeJS.Platform;
  private readonly token: string | null;
  private readonly holdReadiness: WorkerControlOptions['holdReadiness'];
  private readonly snapshot: () => WorkerControlSnapshot;
  private readonly macPolicy: () => MacPolicyStatus | null;
  private releasePause: ((releaseReason?: string) => void) | null = null;

  constructor(options: WorkerControlOptions) {
    this.version = options.version;
    this.network = options.network;
    this.comfyPlatform = options.comfyPlatform;
    this.platform = options.platform ?? process.platform;
    this.token = options.token;
    this.holdReadiness = options.holdReadiness;
    this.snapshot = options.snapshot;
    this.macPolicy = options.macPolicy ?? (() => null);
  }

  isPaused(): boolean {
    return this.releasePause !== null;
  }

  status(): WorkerControlStatus {
    const snapshot = this.snapshot();
    return {
      version: this.version,
      network: this.network,
      platform: this.platform,
      comfyPlatform: this.comfyPlatform,
      paused: this.isPaused(),
      busy: snapshot.busy,
      currentJobId: snapshot.currentJobId,
      readyToAcceptJobs: snapshot.readyToAcceptJobs,
      readinessHolds: [...snapshot.readinessHolds],
      macPolicy: this.macPolicy(),
      workflows: [...snapshot.workflows],
    };
  }

  /** Idempotent: a second pause neither stacks a hold nor re-sends readiness. */
  pause(): WorkerControlStatus {
    if (!this.releasePause) {
      this.releasePause = this.holdReadiness(PAUSE_REASON);
      const { busy, currentJobId } = this.snapshot();
      logger.info(
        'Worker paused by local control API; accepting no new jobs' +
        (busy ? ` (finishing job ${currentJobId})` : ''),
      );
    }
    return this.status();
  }

  /** Idempotent: resuming an unpaused worker is a no-op. */
  resume(): WorkerControlStatus {
    const release = this.releasePause;
    if (release) {
      this.releasePause = null;
      release('resumed by local control API');
      logger.info('Worker resumed by local control API');
    }
    return this.status();
  }

  /**
   * Constant-time token check for the mutating endpoints. A missing token file
   * at boot leaves the worker controllable read-only rather than unprotected.
   */
  authorize(headerValue: string | string[] | undefined): ControlAuthorization {
    if (this.token === null) return 'unavailable';
    const presented = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (typeof presented !== 'string') return 'unauthorized';
    const expected = Buffer.from(this.token, 'utf8');
    const actual = Buffer.from(presented.trim(), 'utf8');
    if (actual.length !== expected.length) return 'unauthorized';
    return timingSafeEqual(actual, expected) ? 'ok' : 'unauthorized';
  }
}
