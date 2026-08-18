import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { logger } from '../logger.js';
import type { WorkerActivityGate, WorkerDrainLease } from './activityGate.js';

const PROTOCOL_VERSION = 2;
const DEFAULT_CONTROL_DIR = '/run/sogni-managed-upgrade';
const HOST_FILE = 'host.json';
const REQUEST_FILE = 'request.json';
const COMMAND_FILE = 'command.json';
const ACK_FILE = 'ack.json';
const MAX_CONTROL_FILE_BYTES = 16 * 1024;
const REQUEST_TTL_MS = 60 * 60_000;
const HOST_TTL_MAX_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 500;

const HEX_64 = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9-]{16,80}$/;
const SAFE_SERVICE = /^[A-Za-z0-9_.-]{1,128}$/;
const SAFE_VERSION = /^\d+\.\d+\.\d+$/;
const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const DRAIN_REASONS = new Set(['image-changed']);
const CANCEL_REASONS = new Set([
  'updater-stopping',
  'pull-failed',
  'target-unavailable',
  'digest-mismatch',
  'no-change',
  'container-changed',
  'drain-timeout',
  'recreate-failed',
]);

interface HostDescriptor {
  protocol: 2;
  containerId: string;
  service: string;
  checkerId: string;
  publishedAt: number;
  expiresAt: number;
}

interface UpgradeIdentity {
  protocol: 2;
  containerId: string;
  service: string;
  checkerId: string;
  nonce: string;
  targetVersion: string;
  targetDigest: string;
}

interface UpgradeRequestFile extends UpgradeIdentity {
  requestedAt: number;
  expiresAt: number;
}

interface UpgradeCommandFile extends UpgradeIdentity {
  action: 'drain' | 'cancel';
  reason: string;
  issuedAt: number;
  expiresAt: number;
  desiredImageId?: string;
}

interface UpgradeAckFile extends UpgradeIdentity {
  state: 'drained' | 'cancelled';
  acknowledgedAt: number;
  expiresAt: number;
}

export interface ManagedUpgradeTarget {
  requestId: string;
  targetVersion: string;
  targetDigest: string;
}

export interface ManagedUpgradeCoordinatorOptions {
  activityGate: WorkerActivityGate;
  holdReadiness: () => (releaseReason?: string) => void;
  controlDir?: string;
  pollIntervalMs?: number;
  now?: () => number;
  nonce?: () => string;
  onAvailabilityChange?: (available: boolean) => void;
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function readJsonFile(filePath: string): unknown {
  let descriptor: number | undefined;
  try {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_CONTROL_FILE_BYTES) return null;
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const text = fs.readFileSync(descriptor, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function writeJsonAtomic(filePath: string, value: object): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    fs.renameSync(temporary, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // A successful rename removes the temporary path. Cleanup failure on an
      // unsuccessful write is surfaced by the original write/rename error.
    }
  }
}

function parseHost(value: unknown, now: number): HostDescriptor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const host = value as Partial<HostDescriptor>;
  if (host.protocol !== PROTOCOL_VERSION
    || typeof host.containerId !== 'string' || !HEX_64.test(host.containerId)
    || typeof host.service !== 'string' || !SAFE_SERVICE.test(host.service)
    || typeof host.checkerId !== 'string' || !HEX_64.test(host.checkerId)
    || !isSafeInteger(host.publishedAt)
    || !isSafeInteger(host.expiresAt)
    || host.publishedAt > now + 5_000
    || host.expiresAt <= now
    || host.expiresAt <= host.publishedAt
    || host.expiresAt - host.publishedAt > HOST_TTL_MAX_MS) {
    return null;
  }
  return host as HostDescriptor;
}

function sameIdentity(command: Partial<UpgradeCommandFile>, request: UpgradeRequestFile): boolean {
  return command.protocol === request.protocol
    && command.containerId === request.containerId
    && command.service === request.service
    && command.checkerId === request.checkerId
    && command.nonce === request.nonce
    && command.targetVersion === request.targetVersion
    && command.targetDigest === request.targetDigest;
}

function parseCommandEnvelope(value: unknown, now: number): UpgradeCommandFile | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const command = value as Partial<UpgradeCommandFile>;
  const validTargetVersion = typeof command.targetVersion === 'string'
    && command.targetVersion.length <= 64
    && (SAFE_VERSION.test(command.targetVersion) || command.targetVersion === 'managed');
  const validReason = typeof command.reason === 'string'
    && (command.action === 'drain'
      ? DRAIN_REASONS.has(command.reason)
      : command.action === 'cancel' && CANCEL_REASONS.has(command.reason));
  if (command.protocol !== PROTOCOL_VERSION
    || typeof command.containerId !== 'string' || !HEX_64.test(command.containerId)
    || typeof command.service !== 'string' || !SAFE_SERVICE.test(command.service)
    || typeof command.checkerId !== 'string' || !HEX_64.test(command.checkerId)
    || typeof command.nonce !== 'string' || !HEX_64.test(command.nonce)
    || !validTargetVersion
    || typeof command.targetDigest !== 'string' || !IMAGE_DIGEST.test(command.targetDigest)
    || (command.action !== 'drain' && command.action !== 'cancel')
    || !validReason
    || !isSafeInteger(command.issuedAt)
    || !isSafeInteger(command.expiresAt)
    || command.issuedAt > now + 5_000
    || command.expiresAt <= now
    || command.expiresAt <= command.issuedAt
    || command.expiresAt - command.issuedAt > REQUEST_TTL_MS
    || (command.desiredImageId !== undefined
      && (typeof command.desiredImageId !== 'string' || !IMAGE_DIGEST.test(command.desiredImageId)))) {
    return null;
  }
  return command as UpgradeCommandFile;
}

function parseCommand(
  value: unknown,
  request: UpgradeRequestFile,
  now: number,
): UpgradeCommandFile | null {
  const command = parseCommandEnvelope(value, now);
  if (!command || !sameIdentity(command, request) || command.issuedAt < request.requestedAt) return null;
  return command;
}

function commandMatchesHost(command: UpgradeCommandFile, host: HostDescriptor): boolean {
  return command.containerId === host.containerId
    && command.service === host.service
    && command.checkerId === host.checkerId;
}

function unlinkMatchingRequest(filePath: string, request: UpgradeRequestFile): void {
  const existing = readJsonFile(filePath);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return;
  if (!sameIdentity(existing as Partial<UpgradeCommandFile>, request)) return;
  try {
    const stats = fs.lstatSync(filePath);
    if (stats.isFile() && !stats.isSymbolicLink()) fs.unlinkSync(filePath);
  } catch {
    // A later updater cycle will ignore an expired request if cleanup loses a
    // race with container teardown.
  }
}

export function isManagedUpgradeTarget(value: unknown): value is ManagedUpgradeTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const target = value as Partial<ManagedUpgradeTarget>;
  return typeof target.requestId === 'string'
    && REQUEST_ID.test(target.requestId)
    && typeof target.targetVersion === 'string'
    && target.targetVersion.length <= 64
    && SAFE_VERSION.test(target.targetVersion)
    && typeof target.targetDigest === 'string'
    && IMAGE_DIGEST.test(target.targetDigest);
}

export function isManagedUpgradeAvailable(
  controlDir = DEFAULT_CONTROL_DIR,
  now = Date.now(),
): boolean {
  return parseHost(readJsonFile(path.join(controlDir, HOST_FILE)), now) !== null;
}

/**
 * Coordinates with the installer-owned updater through a private, ephemeral
 * per-container control directory. The worker never updates or exits itself.
 */
export class ManagedUpgradeCoordinator {
  private readonly activityGate: WorkerActivityGate;
  private readonly holdReadiness: () => (releaseReason?: string) => void;
  private readonly controlDir: string;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly nonce: () => string;
  private readonly onAvailabilityChange: ((available: boolean) => void) | null;
  private requestFile: UpgradeRequestFile | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private drainLease: WorkerDrainLease | null = null;
  private releaseReadiness: ((releaseReason?: string) => void) | null = null;
  private drainedAckWritten = false;
  private drainSettled = false;
  private ignoredCommandNonce: string | null = null;
  private lastReportedAvailability: boolean | null = null;
  private stopped = false;
  private upgradeRequested = false;

  constructor(options: ManagedUpgradeCoordinatorOptions) {
    this.activityGate = options.activityGate;
    this.holdReadiness = options.holdReadiness;
    this.controlDir = options.controlDir || DEFAULT_CONTROL_DIR;
    this.pollIntervalMs = options.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
    this.now = options.now || Date.now;
    this.nonce = options.nonce || (() => randomBytes(32).toString('hex'));
    this.onAvailabilityChange = options.onAvailabilityChange || null;
    this.pollTimer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.pollTimer.unref();
    this.poll();
  }

  request(target: ManagedUpgradeTarget): boolean {
    if (this.requestFile || !isManagedUpgradeTarget(target)) return false;
    const now = this.now();
    const host = parseHost(readJsonFile(path.join(this.controlDir, HOST_FILE)), now);
    if (!host) return false;

    const request: UpgradeRequestFile = {
      protocol: PROTOCOL_VERSION,
      containerId: host.containerId,
      service: host.service,
      checkerId: host.checkerId,
      nonce: this.nonce(),
      targetVersion: target.targetVersion,
      targetDigest: target.targetDigest,
      requestedAt: now,
      expiresAt: now + REQUEST_TTL_MS,
    };
    if (!HEX_64.test(request.nonce)) return false;

    try {
      writeJsonAtomic(path.join(this.controlDir, REQUEST_FILE), request);
    } catch (error) {
      logger.warn('Managed upgrade request could not be recorded', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    this.requestFile = request;
    this.upgradeRequested = true;
    this.ignoredCommandNonce = null;
    this.poll();
    return true;
  }

  /**
   * True once an upgrade has been requested and not cancelled. Survives stop()
   * on purpose so the shutdown path can tell an installer-driven upgrade restart
   * apart from an operator stopping the worker.
   */
  upgradeInProgress(): boolean {
    return this.upgradeRequested;
  }

  isAvailable(): boolean {
    return !this.stopped
      && !this.requestFile
      && !this.drainLease
      && isManagedUpgradeAvailable(this.controlDir, this.now());
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.stopped = true;
    this.releaseDrain('managed upgrade coordinator stopped');
    this.requestFile = null;
    this.reportAvailabilityTransition();
  }

  private poll(): void {
    try {
      this.pollControlState();
    } finally {
      this.reportAvailabilityTransition();
    }
  }

  private pollControlState(): void {
    const now = this.now();
    const host = parseHost(readJsonFile(path.join(this.controlDir, HOST_FILE)), now);
    let request = this.requestFile;

    if (request && (!host
      || host.containerId !== request.containerId
      || host.service !== request.service
      || host.checkerId !== request.checkerId
      || request.expiresAt <= now)) {
      this.cancel('managed upgrade coordinator unavailable');
      return;
    }

    const rawCommand = readJsonFile(path.join(this.controlDir, COMMAND_FILE));
    if (!request) {
      if (!host) return;
      const standalone = parseCommandEnvelope(rawCommand, now);
      if (!standalone
        || !commandMatchesHost(standalone, host)
        || standalone.nonce === this.ignoredCommandNonce) return;
      if (standalone.action === 'cancel') {
        this.ignoredCommandNonce = standalone.nonce;
        return;
      }
      request = {
        protocol: standalone.protocol,
        containerId: standalone.containerId,
        service: standalone.service,
        checkerId: standalone.checkerId,
        nonce: standalone.nonce,
        targetVersion: standalone.targetVersion,
        targetDigest: standalone.targetDigest,
        requestedAt: standalone.issuedAt,
        expiresAt: standalone.expiresAt,
      };
      this.requestFile = request;
      this.upgradeRequested = true;
    }

    const command = parseCommand(
      rawCommand,
      request,
      now,
    );
    if (!command) {
      if (this.drainLease) this.cancel('managed upgrade command became unavailable');
      return;
    }

    if (command.action === 'cancel') {
      this.cancel('managed upgrade cancelled');
      return;
    }

    if (!this.drainLease) {
      const drainLease = this.activityGate.tryBeginDrain();
      if (!drainLease) {
        this.cancel('managed upgrade drain unavailable');
        return;
      }
      this.drainLease = drainLease;
      this.drainSettled = false;
      try {
        this.releaseReadiness = this.holdReadiness();
      } catch {
        this.cancel('managed upgrade readiness hold failed');
        return;
      }
      logger.info('Managed upgrade drain started');
      void drainLease.settled.then(() => {
        if (this.drainLease !== drainLease) return;
        this.drainSettled = true;
        this.acknowledgeDrained();
      });
    } else if (this.drainSettled && !this.drainedAckWritten) {
      this.acknowledgeDrained();
    }
  }

  private acknowledgeDrained(): void {
    const request = this.requestFile;
    if (!request || !this.drainLease || this.drainedAckWritten) return;
    const now = this.now();
    const command = parseCommand(
      readJsonFile(path.join(this.controlDir, COMMAND_FILE)),
      request,
      now,
    );
    if (!command || command.action !== 'drain') {
      this.cancel('managed upgrade command became unavailable');
      return;
    }

    try {
      this.writeAck('drained', command.expiresAt);
      this.drainedAckWritten = true;
      logger.info('Managed upgrade drain completed; awaiting host lifecycle action');
    } catch (error) {
      logger.warn('Managed upgrade drain acknowledgement failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private cancel(logMessage: string): void {
    const request = this.requestFile;
    if (!request) return;
    try {
      this.writeAck('cancelled', this.now() + REQUEST_TTL_MS);
    } catch (error) {
      logger.warn('Managed upgrade cancellation acknowledgement failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    logger.info(logMessage);
    this.ignoredCommandNonce = request.nonce;
    this.releaseDrain('managed upgrade cancelled');
    unlinkMatchingRequest(path.join(this.controlDir, REQUEST_FILE), request);
    this.requestFile = null;
    this.upgradeRequested = false;
    this.drainedAckWritten = false;
    this.drainSettled = false;
    this.reportAvailabilityTransition();
  }

  private writeAck(state: UpgradeAckFile['state'], expiresAt: number): void {
    const request = this.requestFile;
    if (!request) return;
    writeJsonAtomic(path.join(this.controlDir, ACK_FILE), {
      protocol: request.protocol,
      containerId: request.containerId,
      service: request.service,
      checkerId: request.checkerId,
      nonce: request.nonce,
      targetVersion: request.targetVersion,
      targetDigest: request.targetDigest,
      state,
      acknowledgedAt: this.now(),
      expiresAt,
    } satisfies UpgradeAckFile);
  }

  private releaseDrain(reason: string): void {
    this.drainLease?.cancel();
    this.drainLease = null;
    this.drainSettled = false;
    this.releaseReadiness?.(reason);
    this.releaseReadiness = null;
  }

  private reportAvailabilityTransition(): void {
    const available = this.isAvailable();
    if (available === this.lastReportedAvailability) return;
    this.lastReportedAvailability = available;
    try {
      this.onAvailabilityChange?.(available);
    } catch (error) {
      logger.warn('Managed upgrade availability notification failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
