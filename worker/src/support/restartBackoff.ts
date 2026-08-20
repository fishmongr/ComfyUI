import { logger } from '../logger.js';
import type { BootEndReason, BootMetricsPayload, RestartEvent } from './bootMetrics.js';

/**
 * Damping for a worker that cannot stay up.
 *
 * The failure this exists for: a GPU whose VRAM is held by a process outside
 * this container (a wedged ComfyUI left in D-state by an earlier boot, or
 * anything else the operator runs on the card). Every allocation path in the
 * worker is healthy, so the worker boots, reports a 24GB GPU, takes the
 * socket's test job, OOMs on the first 95MiB request, and exits so the
 * container restarts with a clean CUDA context. That restart cannot fix a
 * holder it does not own, so the cycle repeats forever. Measured on worker
 * 349 (2026-08-19): 145 container restarts in one UTC day, ~29s of uptime
 * each, one failed test job per cycle.
 *
 * Restarting IS the right first response - it fixes the in-process allocator
 * corruption and CUDA-context cases it was written for. What was missing is a
 * bound on how often it may be tried. This backs the retry rate off from
 * ~120/hour to 6/hour while leaving the worker free to recover on its own the
 * moment the host is fixed: the streak is derived from the persisted boot
 * ledger, so one boot that stays up past `shortLivedBootMs` clears it.
 *
 * Deliberately NOT a permanent stop. These run on artists' machines with no
 * operator watching a console, and a transient fault must never be able to
 * park a GPU offline until a human notices.
 */
export interface RestartBackoffConfig {
  /** A run that stayed up at least this long was not a boot-time crash loop. */
  shortLivedBootMs: number;
  /** Restarts older than this describe a problem that has already passed. */
  maxRestartAgeMs: number;
  /** Consecutive short-lived failures tolerated at full speed before damping. */
  streakThreshold: number;
  /** Delay applied at the threshold; doubles per additional failure. */
  baseDelayMs: number;
  /** Ceiling, so a wedged host still retries regularly enough to self-heal. */
  maxDelayMs: number;
}

export const DEFAULT_RESTART_BACKOFF_CONFIG: Readonly<RestartBackoffConfig> = Object.freeze({
  shortLivedBootMs: 5 * 60_000,
  maxRestartAgeMs: 2 * 60 * 60_000,
  streakThreshold: 3,
  baseDelayMs: 15_000,
  maxDelayMs: 10 * 60_000,
});

/**
 * Ends that mean "this run died". `clean` is an operator stop and
 * `managedUpgrade` is an intentional image swap; neither is evidence of a
 * loop, and both reset the streak. `unclean` is inferred by the next boot from
 * a run that left no exit record, which is what an OOM kill or a host power
 * loss looks like from here - a real loop when it repeats.
 */
const LOOP_END_REASONS: ReadonlySet<BootEndReason> = new Set<BootEndReason>([
  'error',
  'comfyCrash',
  'unclean',
]);

/**
 * How long the run that ended in `event` lasted, from its start to its end.
 *
 * `previousUptimeMs` is null exactly when that run never reached its exit
 * handler, which is the `unclean` case. The gap to the restart before it is
 * then the best available proxy: `at` is when a run ended, so the distance
 * between consecutive events spans one whole boot-plus-uptime cycle. With no
 * neighbour to measure against the duration is unknowable, and unknown must
 * not count toward a streak - under-damping a real loop costs a few extra
 * restarts, while over-damping sidelines a healthy GPU.
 */
function cycleDurationMs(events: readonly RestartEvent[], index: number): number | null {
  const event = events[index];
  if (event.previousUptimeMs !== null) return event.previousUptimeMs;
  if (index === 0) return null;
  const gap = event.at - events[index - 1].at;
  // A clock that stepped backwards between boots cannot be reasoned about.
  return gap >= 0 ? gap : null;
}

/**
 * Consecutive short-lived failures ending at the most recent restart.
 *
 * Walks newest to oldest and stops at the first restart that breaks the
 * pattern, so a single bad boot inside an otherwise healthy history scores 1,
 * not the count of every failure in the ledger.
 */
export function countCrashLoopStreak(
  recentRestarts: readonly RestartEvent[],
  now: number,
  config: Readonly<RestartBackoffConfig> = DEFAULT_RESTART_BACKOFF_CONFIG,
): number {
  let streak = 0;
  for (let index = recentRestarts.length - 1; index >= 0; index--) {
    const event = recentRestarts[index];
    if (!LOOP_END_REASONS.has(event.reason)) break;
    if (now - event.at > config.maxRestartAgeMs) break;
    const cycleMs = cycleDurationMs(recentRestarts, index);
    if (cycleMs === null || cycleMs >= config.shortLivedBootMs) break;
    streak += 1;
  }
  return streak;
}

/**
 * How long to hold before rejoining the network, given the streak.
 *
 * streak < 3 -> 0 (a normal restart must stay instant)
 * 3 -> 15s, 4 -> 30s, 5 -> 60s, 6 -> 2m, 7 -> 4m, 8 -> 8m, 9+ -> 10m
 */
export function restartBackoffDelayMs(
  streak: number,
  config: Readonly<RestartBackoffConfig> = DEFAULT_RESTART_BACKOFF_CONFIG,
): number {
  if (streak < config.streakThreshold) return 0;
  // The ledger keeps 24 restarts so the exponent is bounded in practice; clamp
  // anyway so a corrupted count cannot produce Infinity and defeat the cap.
  const steps = Math.min(streak - config.streakThreshold, 30);
  return Math.min(config.baseDelayMs * 2 ** steps, config.maxDelayMs);
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export interface RestartBackoffDecision {
  streak: number;
  delayMs: number;
}

/**
 * Decide and serve the delay. Returns what it did so callers can log or test
 * without reaching back into the ledger.
 *
 * Call this after the health server is listening and before joining the Sogni
 * socket: the container must keep answering `/startup` while it waits, and the
 * only thing worth postponing is rejoining the network to collect another
 * failed job.
 */
export async function waitOutRestartBackoff(
  snapshot: BootMetricsPayload | null,
  options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    config?: Readonly<RestartBackoffConfig>;
  } = {},
): Promise<RestartBackoffDecision> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const config = options.config ?? DEFAULT_RESTART_BACKOFF_CONFIG;

  if (!snapshot) return { streak: 0, delayMs: 0 };

  const streak = countCrashLoopStreak(snapshot.recentRestarts, now(), config);
  const delayMs = restartBackoffDelayMs(streak, config);
  if (delayMs <= 0) return { streak, delayMs: 0 };

  const previous = snapshot.previousBoot;
  logger.error(
    `Crash loop detected: ${streak} consecutive short-lived failures. `
    + `Holding ${Math.round(delayMs / 1000)}s before rejoining Sogni so this worker stops `
    + 'taking jobs it cannot finish. This clears itself once a boot stays up '
    + `${Math.round(config.shortLivedBootMs / 60_000)} minutes.`,
    {
      streak,
      delayMs,
      previousEndReason: previous?.endReason ?? null,
      previousExitCode: previous?.exitCode ?? null,
      previousUptimeMs: previous?.uptimeMs ?? null,
      restartsToday: snapshot.restartsToday.restarts,
      utcDate: snapshot.restartsToday.utcDate,
    },
  );

  await sleep(delayMs);
  logger.info('Restart backoff elapsed; rejoining Sogni', { streak, delayMs });
  return { streak, delayMs };
}
