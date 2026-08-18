import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { logger } from '../logger.js';

/**
 * Where the boot ledger lives. `/data` is the worker's persistent volume (the
 * same one that carries the Sogni app identity), so restart counts survive
 * container recreation and image upgrades. Multi-GPU installs bind a separate
 * `./comfy-data<N>` per container, so each worker keeps its own ledger.
 */
export const DEFAULT_BOOT_METRICS_PATH = '/data/bootMetrics.json';

const LEDGER_VERSION = 1;
const MAX_RECENT_RESTARTS = 24;

/**
 * How the previous run ended. `unclean` is never written by the worker - it is
 * inferred on the next boot from a run that left no exit record at all, which
 * is what an OOM kill, `docker kill -9`, host power loss, or a kernel panic
 * looks like from here.
 */
export type BootEndReason = 'clean' | 'comfyCrash' | 'managedUpgrade' | 'error' | 'unclean';

const BOOT_END_REASONS: readonly BootEndReason[] = [
  'clean',
  'comfyCrash',
  'managedUpgrade',
  'error',
  'unclean',
] as const;

interface BootRecord {
  bootId: string;
  workerVersion: string;
  /** Container entrypoint start, or supervisor start when running outside Docker. */
  startedAt: number;
  /** When this Node process started (always present). */
  supervisorStartedAt: number;
  /** When the entrypoint observed ComfyUI answering /system_stats. */
  comfyReadyAt: number | null;
  /** When the worker first advertised readiness to accept jobs. */
  readyAt: number | null;
  bootDurationMs: number | null;
  endedAt: number | null;
  endReason: BootEndReason | null;
  exitCode: number | null;
}

export interface RestartEvent {
  at: number;
  reason: BootEndReason;
  exitCode: number | null;
  /** How long the run that just ended took to boot, when it got that far. */
  previousBootDurationMs: number | null;
  previousWorkerVersion: string;
  /** How long the run that just ended stayed up, from its start to its end. */
  previousUptimeMs: number | null;
}

export type RestartCounts = Record<BootEndReason, number>;

interface DayCounters {
  utcDate: string;
  starts: number;
  restarts: number;
  byReason: RestartCounts;
}

interface BootLedgerFile {
  version: number;
  current: BootRecord | null;
  previous: BootRecord | null;
  day: DayCounters;
  lifetimeStarts: number;
  recentRestarts: RestartEvent[];
}

/** The shape broadcast to the Sogni socket. */
export interface BootMetricsPayload {
  bootId: string;
  workerVersion: string;
  startedAt: number;
  readyAt: number | null;
  bootDurationMs: number | null;
  bootStartSource: 'container' | 'supervisor';
  phases: {
    containerToComfyReadyMs: number | null;
    comfyReadyToSupervisorMs: number | null;
    supervisorToReadyMs: number | null;
  };
  previousBoot: {
    workerVersion: string;
    bootDurationMs: number | null;
    endedAt: number | null;
    endReason: BootEndReason | null;
    exitCode: number | null;
    uptimeMs: number | null;
  } | null;
  restartsToday: {
    utcDate: string;
    starts: number;
    restarts: number;
    byReason: RestartCounts;
  };
  lifetimeStarts: number;
  recentRestarts: RestartEvent[];
}

function zeroCounts(): RestartCounts {
  return { clean: 0, comfyCrash: 0, managedUpgrade: 0, error: 0, unclean: 0 };
}

export function utcDateKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function emptyDay(now: number): DayCounters {
  return { utcDate: utcDateKey(now), starts: 0, restarts: 0, byReason: zeroCounts() };
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function isEndReason(value: unknown): value is BootEndReason {
  return typeof value === 'string' && (BOOT_END_REASONS as readonly string[]).includes(value);
}

function parseBootRecord(value: unknown): BootRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const startedAt = positiveNumber(raw.startedAt);
  if (!startedAt) return null;
  return {
    bootId: typeof raw.bootId === 'string' ? raw.bootId.slice(0, 64) : 'unknown',
    workerVersion: typeof raw.workerVersion === 'string' ? raw.workerVersion.slice(0, 32) : 'unknown',
    startedAt,
    supervisorStartedAt: positiveNumber(raw.supervisorStartedAt) ?? startedAt,
    comfyReadyAt: positiveNumber(raw.comfyReadyAt),
    readyAt: positiveNumber(raw.readyAt),
    bootDurationMs: positiveNumber(raw.bootDurationMs),
    endedAt: positiveNumber(raw.endedAt),
    endReason: isEndReason(raw.endReason) ? raw.endReason : null,
    exitCode: typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? raw.exitCode : null,
  };
}

function parseDay(value: unknown, now: number): DayCounters {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyDay(now);
  const raw = value as Record<string, unknown>;
  if (typeof raw.utcDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.utcDate)) return emptyDay(now);
  const rawCounts = (raw.byReason && typeof raw.byReason === 'object' ? raw.byReason : {}) as Record<string, unknown>;
  const byReason = zeroCounts();
  for (const reason of BOOT_END_REASONS) {
    const count = rawCounts[reason];
    byReason[reason] = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  }
  return {
    utcDate: raw.utcDate,
    starts: positiveNumber(raw.starts) ?? 0,
    restarts: positiveNumber(raw.restarts) ?? 0,
    byReason,
  };
}

function parseRestartEvents(value: unknown): RestartEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const raw = item as Record<string, unknown>;
    const at = positiveNumber(raw.at);
    if (!at || !isEndReason(raw.reason)) return [];
    return [{
      at,
      reason: raw.reason,
      exitCode: typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? raw.exitCode : null,
      previousBootDurationMs: positiveNumber(raw.previousBootDurationMs),
      previousWorkerVersion: typeof raw.previousWorkerVersion === 'string'
        ? raw.previousWorkerVersion.slice(0, 32)
        : 'unknown',
      previousUptimeMs: positiveNumber(raw.previousUptimeMs),
    }];
  }).slice(-MAX_RECENT_RESTARTS);
}

function parseLedger(raw: string, now: number): BootLedgerFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const file = parsed as Record<string, unknown>;
  if (Number(file.version) !== LEDGER_VERSION) return null;
  return {
    version: LEDGER_VERSION,
    current: parseBootRecord(file.current),
    previous: parseBootRecord(file.previous),
    day: parseDay(file.day, now),
    lifetimeStarts: positiveNumber(file.lifetimeStarts) ?? 0,
    recentRestarts: parseRestartEvents(file.recentRestarts),
  };
}

/**
 * Resolve when this container actually started booting. The entrypoint stamps
 * `COMFY_BOOT_STARTED_AT_MS` before it touches the GPU, so the reported boot
 * duration covers volume init, ComfyUI startup, and model checks - not just the
 * few seconds of supervisor startup that this process can see by itself.
 */
function resolveBootStart(env: NodeJS.ProcessEnv, supervisorStartedAt: number): {
  startedAt: number;
  source: 'container' | 'supervisor';
} {
  const stamped = Number(env.COMFY_BOOT_STARTED_AT_MS);
  // A stamp from the future, or one older than a day, means a stale or
  // mis-set environment rather than this boot.
  if (Number.isFinite(stamped)
    && stamped > 0
    && stamped <= supervisorStartedAt
    && supervisorStartedAt - stamped < 24 * 60 * 60_000) {
    return { startedAt: stamped, source: 'container' };
  }
  return { startedAt: supervisorStartedAt, source: 'supervisor' };
}

function resolveComfyReady(
  env: NodeJS.ProcessEnv,
  startedAt: number,
  supervisorStartedAt: number,
): number | null {
  const stamped = Number(env.COMFY_READY_AT_MS);
  if (Number.isFinite(stamped) && stamped >= startedAt && stamped <= supervisorStartedAt) {
    return stamped;
  }
  return null;
}

export interface BootMetricsOptions {
  workerVersion: string;
  ledgerPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Overrides the process-uptime derivation; tests pin it for a fixed clock. */
  supervisorStartedAt?: number;
}

/**
 * Tracks how long this worker took to boot and how often it has restarted
 * today, persisting across container restarts.
 *
 * Every filesystem interaction is best-effort: a worker that cannot read or
 * write its ledger still boots and still serves jobs, it just reports the
 * metrics it can derive in memory. Losing debug telemetry must never be able to
 * take a GPU offline.
 */
export class BootMetricsTracker {
  private readonly ledgerPath: string;
  private readonly now: () => number;
  private readonly current: BootRecord;
  private readonly bootStartSource: 'container' | 'supervisor';
  private previous: BootRecord | null = null;
  private day: DayCounters;
  private lifetimeStarts = 0;
  private recentRestarts: RestartEvent[] = [];
  private exitIntent: BootEndReason | null = null;
  private finalized = false;
  private persistFailureLogged = false;

  constructor(options: BootMetricsOptions) {
    this.ledgerPath = options.ledgerPath
      ?? options.env?.WORKER_BOOT_METRICS_PATH
      ?? process.env.WORKER_BOOT_METRICS_PATH
      ?? DEFAULT_BOOT_METRICS_PATH;
    this.now = options.now ?? Date.now;
    const env = options.env ?? process.env;

    const bootedAt = this.now();
    const supervisorStartedAt = options.supervisorStartedAt
      ?? Math.round(bootedAt - process.uptime() * 1000);
    const { startedAt, source } = resolveBootStart(env, supervisorStartedAt);
    this.bootStartSource = source;
    this.current = {
      bootId: randomUUID(),
      workerVersion: options.workerVersion,
      startedAt,
      supervisorStartedAt,
      comfyReadyAt: resolveComfyReady(env, startedAt, supervisorStartedAt),
      readyAt: null,
      bootDurationMs: null,
      endedAt: null,
      endReason: null,
      exitCode: null,
    };
    this.day = emptyDay(bootedAt);

    this.load(bootedAt);
    this.persist();
  }

  private load(bootedAt: number): void {
    let ledger: BootLedgerFile | null = null;
    try {
      ledger = parseLedger(fs.readFileSync(this.ledgerPath, 'utf8'), bootedAt);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        logger.warn('Unable to read persistent boot metrics', {
          path: this.ledgerPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (ledger) {
      this.day = ledger.day;
      this.lifetimeStarts = ledger.lifetimeStarts;
      this.recentRestarts = ledger.recentRestarts;
      // `current` from the previous process is this boot's `previous`. A record
      // with no endReason means that process never reached its exit handler.
      this.previous = ledger.current ?? ledger.previous;
    }

    this.rollDay(bootedAt);
    this.day.starts += 1;
    this.lifetimeStarts += 1;

    if (this.previous) {
      const reason = this.previous.endReason ?? 'unclean';
      this.previous.endReason = reason;
      this.day.restarts += 1;
      this.day.byReason[reason] += 1;
      this.recentRestarts = [...this.recentRestarts, {
        at: this.previous.endedAt ?? bootedAt,
        reason,
        exitCode: this.previous.exitCode,
        previousBootDurationMs: this.previous.bootDurationMs,
        previousWorkerVersion: this.previous.workerVersion,
        previousUptimeMs: this.previous.endedAt
          ? Math.max(0, this.previous.endedAt - this.previous.startedAt)
          : null,
      }].slice(-MAX_RECENT_RESTARTS);

      logger.info('Previous worker run ended', {
        reason,
        exitCode: this.previous.exitCode,
        previousWorkerVersion: this.previous.workerVersion,
        restartsToday: this.day.restarts,
        utcDate: this.day.utcDate,
      });
    }
  }

  private rollDay(now: number): void {
    const today = utcDateKey(now);
    if (this.day.utcDate !== today) {
      this.day = emptyDay(now);
    }
  }

  private serialize(): string {
    const file: BootLedgerFile = {
      version: LEDGER_VERSION,
      current: this.current,
      previous: this.previous,
      day: this.day,
      lifetimeStarts: this.lifetimeStarts,
      recentRestarts: this.recentRestarts,
    };
    return JSON.stringify(file);
  }

  /**
   * Write through a temp file in the same directory so a power loss mid-write
   * cannot leave a truncated ledger that the next boot would discard.
   */
  private persist(): void {
    const serialized = this.serialize();
    const tempPath = `${this.ledgerPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
      fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tempPath, this.ledgerPath);
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Nothing further to do; the temp file is bounded and self-overwriting.
      }
      if (!this.persistFailureLogged) {
        this.persistFailureLogged = true;
        logger.warn('Unable to persist boot metrics; reporting in-memory values only', {
          path: this.ledgerPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Record the moment the worker first advertised readiness for jobs. Repeat
   * calls are ignored so a reconnect cannot restate the boot duration.
   */
  markReady(): void {
    if (this.current.readyAt) return;
    const readyAt = this.now();
    this.current.readyAt = readyAt;
    this.current.bootDurationMs = Math.max(0, readyAt - this.current.startedAt);
    this.rollDay(readyAt);
    this.persist();
    logger.info('Worker boot complete', {
      bootDurationMs: this.current.bootDurationMs,
      bootStartSource: this.bootStartSource,
      phases: this.phases(),
      restartsToday: this.day.restarts,
    });
  }

  /**
   * Declare why this process is going away. Called from the shutdown paths; the
   * value is written by finalize() so that even an exit that skips the graceful
   * path still records the right reason.
   */
  noteExitIntent(reason: BootEndReason): void {
    if (this.finalized) return;
    this.exitIntent = reason;
  }

  /**
   * Stamp the exit record. Registered on `process.on('exit')`, so it must stay
   * synchronous. A kill that never runs this leaves no endReason at all, which
   * the next boot reads as `unclean` - exactly what we want.
   */
  finalize(exitCode: number | null): void {
    if (this.finalized) return;
    this.finalized = true;
    this.current.endedAt = this.now();
    this.current.exitCode = exitCode;
    this.current.endReason = this.exitIntent
      ?? (exitCode === 0 || exitCode === null ? 'clean' : 'error');
    this.persist();
  }

  private phases(): BootMetricsPayload['phases'] {
    const { startedAt, supervisorStartedAt, comfyReadyAt, readyAt } = this.current;
    return {
      containerToComfyReadyMs: comfyReadyAt !== null ? Math.max(0, comfyReadyAt - startedAt) : null,
      comfyReadyToSupervisorMs: comfyReadyAt !== null
        ? Math.max(0, supervisorStartedAt - comfyReadyAt)
        : null,
      supervisorToReadyMs: readyAt !== null ? Math.max(0, readyAt - supervisorStartedAt) : null,
    };
  }

  /** Current values for the socket payload. Safe to call at any time. */
  snapshot(): BootMetricsPayload {
    this.rollDay(this.now());
    return {
      bootId: this.current.bootId,
      workerVersion: this.current.workerVersion,
      startedAt: this.current.startedAt,
      readyAt: this.current.readyAt,
      bootDurationMs: this.current.bootDurationMs,
      bootStartSource: this.bootStartSource,
      phases: this.phases(),
      previousBoot: this.previous ? {
        workerVersion: this.previous.workerVersion,
        bootDurationMs: this.previous.bootDurationMs,
        endedAt: this.previous.endedAt,
        endReason: this.previous.endReason,
        exitCode: this.previous.exitCode,
        uptimeMs: this.previous.endedAt
          ? Math.max(0, this.previous.endedAt - this.previous.startedAt)
          : null,
      } : null,
      restartsToday: {
        utcDate: this.day.utcDate,
        starts: this.day.starts,
        restarts: this.day.restarts,
        byReason: { ...this.day.byReason },
      },
      lifetimeStarts: this.lifetimeStarts,
      recentRestarts: this.recentRestarts.map((event) => ({ ...event })),
    };
  }
}

let tracker: BootMetricsTracker | null = null;

/**
 * Create the process-wide tracker and register the exit hook that stamps the
 * shutdown reason. Called once, early in main().
 */
export function initBootMetrics(options: BootMetricsOptions): BootMetricsTracker {
  if (tracker) return tracker;
  tracker = new BootMetricsTracker(options);
  const active = tracker;
  process.on('exit', (code) => active.finalize(typeof code === 'number' ? code : null));
  return tracker;
}
