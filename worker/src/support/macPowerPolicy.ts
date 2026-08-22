import { execFile } from 'node:child_process';

import { logger } from '../logger.js';

/**
 * macOS power / idle / thermal policy for the native (MPS) worker.
 *
 * A Mac worker lives on somebody's desk, so "set it up once and leave it
 * alone" means it must get out of the way on its own: no rendering on
 * battery, optionally only when the user has walked away, and not while the
 * machine is thermally throttled. Each condition is expressed as a plain
 * SogniClient readiness hold - the same primitive the control-API pause and
 * the managed-upgrade path use - so the worker keeps its socket, finishes the
 * job it already admitted and simply takes no new ones until the hold is
 * released. Holds are keyed by reason: one hold per condition, never stacked,
 * and a transition is logged once, not once per poll.
 *
 * Readiness messages reach sogni-socket only on transitions (hold/release);
 * the socket rate-limits readyToAcceptJobs traffic and treats a reason change
 * as a new event, so the policy never re-sends on a steady state.
 *
 * Signals (all read-only, all tolerate failure as "unknown", and unknown never
 * pauses):
 *   - power source   `pmset -g batt`        'Battery Power' | 'AC Power'
 *   - thermal        `sysctl -n machdep.xcpm.cpu_thermal_level` (> 0 = throttled)
 *                    falling back to `pmset -g therm` CPU_Speed_Limit (< 100)
 *   - user idle      `ioreg -c IOHIDSystem -d 4` HIDIdleTime (nanoseconds)
 */

export const MAC_POLICY_POLL_INTERVAL_MS = 20_000;
/**
 * A hold is kept at least this long so a flapping signal (thermal limit
 * hovering around 100, a battery that briefly reports AC while charging
 * negotiates) cannot yo-yo the worker in and out of the Supernet queue.
 */
export const MAC_POLICY_MIN_HOLD_MS = 60_000;
const EXEC_TIMEOUT_MS = 5_000;

export const MAC_POLICY_HOLD_REASONS = {
  battery: 'mac-policy:battery',
  userActive: 'mac-policy:user-active',
  thermal: 'mac-policy:thermal',
} as const;

export type MacPolicyHoldReason = (typeof MAC_POLICY_HOLD_REASONS)[keyof typeof MAC_POLICY_HOLD_REASONS];

const HOLD_ORDER: readonly MacPolicyHoldReason[] = [
  MAC_POLICY_HOLD_REASONS.battery,
  MAC_POLICY_HOLD_REASONS.userActive,
  MAC_POLICY_HOLD_REASONS.thermal,
];

export interface MacPolicySettings {
  /** SOGNI_MAC_RUN_ON_BATTERY (default 0): keep taking jobs on battery power. */
  runOnBattery: boolean;
  /**
   * SOGNI_MAC_IDLE_ONLY_MINUTES (default 0 = always): when > 0, take jobs only
   * after the user has been idle this long, and pause when they come back.
   */
  idleOnlyMinutes: number;
  /** SOGNI_MAC_PAUSE_WHEN_THROTTLED (default 1): pause while thermally throttled. */
  pauseWhenThrottled: boolean;
}

export const DEFAULT_MAC_POLICY_SETTINGS: Readonly<MacPolicySettings> = Object.freeze({
  runOnBattery: false,
  idleOnlyMinutes: 0,
  pauseWhenThrottled: true,
});

export const MAC_POLICY_ENV = {
  runOnBattery: 'SOGNI_MAC_RUN_ON_BATTERY',
  idleOnlyMinutes: 'SOGNI_MAC_IDLE_ONLY_MINUTES',
  pauseWhenThrottled: 'SOGNI_MAC_PAUSE_WHEN_THROTTLED',
} as const;

type PolicyEnv = Readonly<Record<string, string | undefined>>;

function parseBooleanSetting(raw: string | undefined, fallback: boolean, name: string, warn: (message: string) => void): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  warn(`${name}="${raw}" is not a boolean (1/0, on/off, true/false, yes/no); using ${fallback ? '1' : '0'}`);
  return fallback;
}

/**
 * Resolve the three policy settings from the environment. Every value is
 * optional and an unparseable value falls back to the default with a warning
 * rather than refusing to boot: a typo in a power setting must not take a
 * worker offline.
 */
export function parseMacPolicySettings(
  env: PolicyEnv = process.env,
  warn: (message: string) => void = (message) => logger.warn(message),
): MacPolicySettings {
  const runOnBattery = parseBooleanSetting(
    env[MAC_POLICY_ENV.runOnBattery],
    DEFAULT_MAC_POLICY_SETTINGS.runOnBattery,
    MAC_POLICY_ENV.runOnBattery,
    warn,
  );
  let idleOnlyMinutes = DEFAULT_MAC_POLICY_SETTINGS.idleOnlyMinutes;
  const rawIdle = (env[MAC_POLICY_ENV.idleOnlyMinutes] ?? '').trim();
  if (rawIdle !== '') {
    const parsed = Number(rawIdle);
    if (Number.isFinite(parsed) && parsed >= 0) {
      idleOnlyMinutes = parsed;
    } else {
      warn(`${MAC_POLICY_ENV.idleOnlyMinutes}="${rawIdle}" is not a non-negative number of minutes; using 0 (always)`);
    }
  }

  const pauseWhenThrottled = parseBooleanSetting(
    env[MAC_POLICY_ENV.pauseWhenThrottled],
    DEFAULT_MAC_POLICY_SETTINGS.pauseWhenThrottled,
    MAC_POLICY_ENV.pauseWhenThrottled,
    warn,
  );

  return { runOnBattery, idleOnlyMinutes, pauseWhenThrottled };
}

export function describeMacPolicySettings(settings: MacPolicySettings): string {
  return (
    `run on battery: ${settings.runOnBattery ? 'yes' : 'no'}; ` +
    `idle-only: ${settings.idleOnlyMinutes > 0 ? `${settings.idleOnlyMinutes} min` : 'off (always)'}; ` +
    `pause when throttled: ${settings.pauseWhenThrottled ? 'yes' : 'no'}`
  );
}

export type PowerSource = 'ac' | 'battery' | 'unknown';
export type ThermalState = 'nominal' | 'throttled' | 'unknown';

export interface MacPolicySignals {
  powerSource: PowerSource;
  thermal: ThermalState;
  /** machdep.xcpm.cpu_thermal_level when that sysctl exists (0 = nominal). */
  cpuThermalLevel: number | null;
  /** `pmset -g therm` CPU_Speed_Limit when reported (100 = unthrottled). */
  cpuSpeedLimit: number | null;
  /** Seconds since the last keyboard/mouse/trackpad event, from HIDIdleTime. */
  userIdleSeconds: number | null;
}

export const UNKNOWN_MAC_POLICY_SIGNALS: Readonly<MacPolicySignals> = Object.freeze({
  powerSource: 'unknown',
  thermal: 'unknown',
  cpuThermalLevel: null,
  cpuSpeedLimit: null,
  userIdleSeconds: null,
});

export interface MacPolicyStatus {
  settings: MacPolicySettings;
  signals: MacPolicySignals;
  /** Readiness holds this policy currently has in force, in evaluation order. */
  holds: MacPolicyHoldReason[];
  polling: boolean;
  pollIntervalMs: number;
  /** ISO timestamp of the last completed poll, null before the first one. */
  lastPollAt: string | null;
}

// ---------------------------------------------------------------------------
// Parsers (pure; exported for tests)
// ---------------------------------------------------------------------------

/** `pmset -g batt` first line: "Now drawing from 'Battery Power'" / "'AC Power'". */
export function parsePowerSource(output: string): PowerSource {
  if (output.includes("'Battery Power'")) return 'battery';
  if (output.includes("'AC Power'")) return 'ac';
  return 'unknown';
}

/** `sysctl -n machdep.xcpm.cpu_thermal_level`: a bare integer, 0 when nominal. */
export function parseCpuThermalLevel(output: string): number | null {
  const match = /^\s*(-?\d+)\s*$/.exec(output);
  if (!match) return null;
  const level = Number(match[1]);
  return Number.isFinite(level) ? level : null;
}

/** `pmset -g therm`: "CPU_Speed_Limit = 100" when the machine reports one. */
export function parseCpuSpeedLimit(output: string): number | null {
  const match = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(output);
  if (!match) return null;
  const limit = Number(match[1]);
  return Number.isFinite(limit) ? limit : null;
}

/**
 * `ioreg -c IOHIDSystem -d 4`: `"HIDIdleTime" = <nanoseconds>`. Several
 * matching entries can appear; the smallest is the most recent input event.
 */
export function parseHidIdleSeconds(output: string): number | null {
  const pattern = /"HIDIdleTime"\s*=\s*(\d+)/g;
  let best: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(output)) !== null) {
    const nanoseconds = Number(match[1]);
    if (!Number.isFinite(nanoseconds)) continue;
    const seconds = nanoseconds / 1e9;
    if (best === null || seconds < best) best = seconds;
  }
  return best;
}

export function thermalStateFrom(cpuThermalLevel: number | null, cpuSpeedLimit: number | null): ThermalState {
  if (cpuThermalLevel !== null) return cpuThermalLevel > 0 ? 'throttled' : 'nominal';
  if (cpuSpeedLimit !== null) return cpuSpeedLimit < 100 ? 'throttled' : 'nominal';
  return 'unknown';
}

/**
 * Which holds the settings demand for a set of signals. Unknown readings never
 * contribute a hold: a missing sysctl or an unreadable pmset must leave the
 * worker working.
 */
export function evaluateMacPolicy(settings: MacPolicySettings, signals: MacPolicySignals): MacPolicyHoldReason[] {
  const holds: MacPolicyHoldReason[] = [];
  if (!settings.runOnBattery && signals.powerSource === 'battery') {
    holds.push(MAC_POLICY_HOLD_REASONS.battery);
  }
  if (
    settings.idleOnlyMinutes > 0 &&
    signals.userIdleSeconds !== null &&
    signals.userIdleSeconds < settings.idleOnlyMinutes * 60
  ) {
    holds.push(MAC_POLICY_HOLD_REASONS.userActive);
  }
  if (settings.pauseWhenThrottled && signals.thermal === 'throttled') {
    holds.push(MAC_POLICY_HOLD_REASONS.thermal);
  }
  return holds;
}

// ---------------------------------------------------------------------------
// Poller
// ---------------------------------------------------------------------------

/** Runs a command and resolves its stdout; rejects on non-zero exit / timeout. */
export type PolicyExec = (file: string, args: readonly string[]) => Promise<string>;

export const defaultPolicyExec: PolicyExec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr ?? '').toString().trim();
          reject(new Error(detail !== '' ? `${error.message}: ${detail}` : error.message));
          return;
        }
        resolve(stdout.toString());
      },
    );
  });

export interface MacPowerPolicyOptions {
  holdReadiness: (reason: string) => (releaseReason?: string) => void;
  settings?: MacPolicySettings;
  exec?: PolicyExec;
  pollIntervalMs?: number;
  minHoldMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, intervalMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  log?: Pick<typeof logger, 'info' | 'warn' | 'debug'>;
}

interface ActiveHold {
  release: (releaseReason?: string) => void;
  heldAt: number;
}

export class MacPowerPolicy {
  private readonly settings: MacPolicySettings;
  private readonly holdReadiness: MacPowerPolicyOptions['holdReadiness'];
  private readonly exec: PolicyExec;
  private readonly pollIntervalMs: number;
  private readonly minHoldMs: number;
  private readonly now: () => number;
  private readonly schedule: NonNullable<MacPowerPolicyOptions['schedule']>;
  private readonly cancel: NonNullable<MacPowerPolicyOptions['cancel']>;
  private readonly log: NonNullable<MacPowerPolicyOptions['log']>;

  private readonly holds = new Map<MacPolicyHoldReason, ActiveHold>();
  private signals: MacPolicySignals = { ...UNKNOWN_MAC_POLICY_SIGNALS };
  private timer: unknown = null;
  private pollInFlight: Promise<MacPolicyStatus> | null = null;
  private lastPollAt: number | null = null;
  /** null = untried; false = the sysctl does not exist on this machine. */
  private sysctlThermalAvailable: boolean | null = null;

  constructor(options: MacPowerPolicyOptions) {
    this.settings = { ...(options.settings ?? DEFAULT_MAC_POLICY_SETTINGS) };
    this.holdReadiness = options.holdReadiness;
    this.exec = options.exec ?? defaultPolicyExec;
    this.pollIntervalMs = options.pollIntervalMs ?? MAC_POLICY_POLL_INTERVAL_MS;
    this.minHoldMs = options.minHoldMs ?? MAC_POLICY_MIN_HOLD_MS;
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? ((callback, intervalMs) => setInterval(callback, intervalMs));
    this.cancel = options.cancel ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
    this.log = options.log ?? logger;
  }

  getSettings(): MacPolicySettings {
    return { ...this.settings };
  }

  status(): MacPolicyStatus {
    return {
      settings: { ...this.settings },
      signals: { ...this.signals },
      holds: HOLD_ORDER.filter((reason) => this.holds.has(reason)),
      polling: this.timer !== null,
      pollIntervalMs: this.pollIntervalMs,
      lastPollAt: this.lastPollAt === null ? null : new Date(this.lastPollAt).toISOString(),
    };
  }

  /** Begin polling: one poll right away, then every pollIntervalMs. Idempotent. */
  start(): void {
    if (this.timer !== null) return;
    this.log.info(`mac-policy: enabled (${describeMacPolicySettings(this.settings)}; polling every ${Math.round(this.pollIntervalMs / 1000)}s)`);
    this.timer = this.schedule(() => {
      void this.poll();
    }, this.pollIntervalMs);
    void this.poll();
  }

  /**
   * Stop polling. Holds are deliberately left in place: stop() runs from the
   * shutdown path, where releasing the last hold would re-advertise readiness
   * to a socket that is about to close.
   */
  stop(): void {
    if (this.timer === null) return;
    this.cancel(this.timer);
    this.timer = null;
  }

  /** Read every signal once and reconcile holds. Overlapping calls share one poll. */
  poll(): Promise<MacPolicyStatus> {
    if (this.pollInFlight) return this.pollInFlight;
    this.pollInFlight = this.readSignals()
      .then((signals) => {
        this.signals = signals;
        this.lastPollAt = this.now();
        this.reconcile(signals);
        return this.status();
      })
      .finally(() => {
        this.pollInFlight = null;
      });
    return this.pollInFlight;
  }

  private async readSignals(): Promise<MacPolicySignals> {
    const [powerSource, thermal, userIdleSeconds] = await Promise.all([
      this.readPowerSource(),
      this.readThermal(),
      this.readUserIdleSeconds(),
    ]);
    return {
      powerSource,
      thermal: thermalStateFrom(thermal.cpuThermalLevel, thermal.cpuSpeedLimit),
      cpuThermalLevel: thermal.cpuThermalLevel,
      cpuSpeedLimit: thermal.cpuSpeedLimit,
      userIdleSeconds,
    };
  }

  private async readPowerSource(): Promise<PowerSource> {
    try {
      return parsePowerSource(await this.exec('pmset', ['-g', 'batt']));
    } catch (error) {
      this.log.debug(`mac-policy: pmset -g batt unavailable: ${(error as Error).message}`);
      return 'unknown';
    }
  }

  private async readThermal(): Promise<{ cpuThermalLevel: number | null; cpuSpeedLimit: number | null }> {
    let cpuThermalLevel: number | null = null;
    if (this.sysctlThermalAvailable !== false) {
      try {
        cpuThermalLevel = parseCpuThermalLevel(await this.exec('sysctl', ['-n', 'machdep.xcpm.cpu_thermal_level']));
        this.sysctlThermalAvailable = cpuThermalLevel !== null;
      } catch (error) {
        const message = (error as Error).message;
        // Apple Silicon has no xcpm sysctl at all; remember that instead of
        // spawning a failing process every poll.
        if (/unknown oid/i.test(message)) {
          this.sysctlThermalAvailable = false;
          this.log.debug('mac-policy: machdep.xcpm.cpu_thermal_level not present; using pmset -g therm');
        } else {
          this.log.debug(`mac-policy: sysctl thermal read failed: ${message}`);
        }
      }
    }
    if (cpuThermalLevel !== null) {
      return { cpuThermalLevel, cpuSpeedLimit: null };
    }
    try {
      return { cpuThermalLevel: null, cpuSpeedLimit: parseCpuSpeedLimit(await this.exec('pmset', ['-g', 'therm'])) };
    } catch (error) {
      this.log.debug(`mac-policy: pmset -g therm unavailable: ${(error as Error).message}`);
      return { cpuThermalLevel: null, cpuSpeedLimit: null };
    }
  }

  private async readUserIdleSeconds(): Promise<number | null> {
    try {
      return parseHidIdleSeconds(await this.exec('ioreg', ['-c', 'IOHIDSystem', '-d', '4']));
    } catch (error) {
      this.log.debug(`mac-policy: ioreg idle read unavailable: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Bring the set of active holds in line with what the signals demand. Each
   * reason is held at most once; a hold younger than minHoldMs is kept even if
   * its condition already cleared so a flapping signal cannot churn readiness.
   */
  private reconcile(signals: MacPolicySignals): void {
    const wanted = new Set(evaluateMacPolicy(this.settings, signals));
    const now = this.now();
    for (const reason of HOLD_ORDER) {
      const active = this.holds.get(reason);
      if (wanted.has(reason)) {
        if (!active) {
          const release = this.holdReadiness(reason);
          this.holds.set(reason, { release, heldAt: now });
          this.log.info(`mac-policy: pausing job intake (${this.describeHold(reason, signals)}); the current job, if any, finishes first`);
        }
      } else if (active) {
        if (now - active.heldAt < this.minHoldMs) {
          continue;
        }
        this.holds.delete(reason);
        active.release(`${reason} cleared`);
        this.log.info(`mac-policy: resuming job intake (${this.describeRelease(reason, signals)})`);
      }
    }
  }

  private describeHold(reason: MacPolicyHoldReason, signals: MacPolicySignals): string {
    switch (reason) {
      case MAC_POLICY_HOLD_REASONS.battery:
        return `${reason}: on battery power; set ${MAC_POLICY_ENV.runOnBattery}=1 to keep working unplugged`;
      case MAC_POLICY_HOLD_REASONS.userActive:
        return `${reason}: user active ${Math.round(signals.userIdleSeconds ?? 0)}s ago, waiting for ${this.settings.idleOnlyMinutes} min idle`;
      case MAC_POLICY_HOLD_REASONS.thermal:
        return `${reason}: thermally throttled (${describeThermal(signals)}); set ${MAC_POLICY_ENV.pauseWhenThrottled}=0 to ignore`;
      default:
        return reason;
    }
  }

  private describeRelease(reason: MacPolicyHoldReason, signals: MacPolicySignals): string {
    switch (reason) {
      case MAC_POLICY_HOLD_REASONS.battery:
        return `${reason} cleared: ${signals.powerSource === 'ac' ? 'AC power restored' : 'power source unknown'}`;
      case MAC_POLICY_HOLD_REASONS.userActive:
        return `${reason} cleared: ${
          signals.userIdleSeconds === null
            ? 'idle time unknown'
            : `user idle for ${Math.round(signals.userIdleSeconds)}s (>= ${this.settings.idleOnlyMinutes} min)`
        }`;
      case MAC_POLICY_HOLD_REASONS.thermal:
        return `${reason} cleared: ${signals.thermal === 'nominal' ? `thermal state nominal (${describeThermal(signals)})` : 'thermal state unknown'}`;
      default:
        return reason;
    }
  }
}

function describeThermal(signals: MacPolicySignals): string {
  if (signals.cpuThermalLevel !== null) return `cpu_thermal_level ${signals.cpuThermalLevel}`;
  if (signals.cpuSpeedLimit !== null) return `CPU_Speed_Limit ${signals.cpuSpeedLimit}`;
  return 'no reading';
}
