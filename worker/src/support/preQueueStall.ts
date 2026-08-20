import { logger } from '../logger.js';

/**
 * Evidence for the window between "Starting job" and ComfyUI's "got prompt".
 *
 * Everything the render watchdog protects starts only once the prompt has been
 * queued. Before that the worker downloads assets, builds the graph and probes the
 * GPU, and on the happy path it logs none of it — so a job that stalls in there
 * produces no line at all. An operator counting "Starting job" against "got prompt"
 * sees a gap and has nothing to attribute it to; a provider watching for error
 * strings scores the lane as perfectly healthy. That was the substance of the
 * operator report this exists to answer.
 *
 * The cheap fix would be to log every phase, but that adds a line per phase to
 * every healthy job on an artist's machine to catch something rare. Instead the
 * phase is recorded silently and only announced once it has taken longer than any
 * healthy job plausibly would — so a normal render stays as quiet as it is now, and
 * a stall names itself, repeatedly, until it clears.
 *
 * Not a kill switch. It reports; the timeouts on the individual calls are what
 * bound them.
 */
export interface PreQueueStallConfig {
  /** Time in one phase before it is worth mentioning. */
  firstWarningMs: number;
  /** Gap between repeats, so a long stall keeps leaving evidence. */
  repeatWarningMs: number;
  /** How often the clock is examined. */
  checkIntervalMs: number;
}

export const DEFAULT_PRE_QUEUE_STALL_CONFIG: Readonly<PreQueueStallConfig> = Object.freeze({
  // Asset downloads own the long tail here: a 60s-per-attempt HTTP budget with
  // three backoff retries can legitimately reach ~2.5 minutes on a slow link, and
  // that is a working job, not a stalled one. Warn later than that so the line
  // means something when it appears.
  firstWarningMs: 180_000,
  repeatWarningMs: 60_000,
  checkIntervalMs: 15_000,
});

export interface PreQueueStallState {
  phase: string;
  phaseSince: number;
  lastWarnedAt: number | null;
}

/**
 * Whether the current phase has earned a warning. Pure, so the policy can be
 * tested without timers.
 */
export function stallWarningDue(
  state: PreQueueStallState,
  now: number,
  config: Readonly<PreQueueStallConfig> = DEFAULT_PRE_QUEUE_STALL_CONFIG,
): boolean {
  if (now - state.phaseSince < config.firstWarningMs) return false;
  if (state.lastWarnedAt === null) return true;
  return now - state.lastWarnedAt >= config.repeatWarningMs;
}

export interface PreQueuePhaseWatch {
  /** Record entry into a phase. Resets the stall clock and clears any warning. */
  enter(phase: string): void;
  /** The phase the job is in now, so failures can say where they happened. */
  current(): string;
  /** Stop watching. Safe to call more than once. */
  stop(): void;
}

/**
 * Watch a job's pre-queue phases and warn when one overruns.
 *
 * Timers and the clock are injectable so the behaviour can be tested directly;
 * production callers pass nothing.
 */
export function watchPreQueuePhases(
  jobId: string,
  config: Readonly<PreQueueStallConfig> = DEFAULT_PRE_QUEUE_STALL_CONFIG,
  deps: {
    now?: () => number;
    setTimer?: (handler: () => void, ms: number) => NodeJS.Timeout;
    clearTimer?: (handle: NodeJS.Timeout) => void;
    warn?: (message: string, meta: Record<string, unknown>) => void;
  } = {},
): PreQueuePhaseWatch {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((handler, ms) => setInterval(handler, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearInterval(handle));
  const warn = deps.warn ?? ((message, meta) => logger.warn(message, meta));

  const state: PreQueueStallState = { phase: 'starting', phaseSince: now(), lastWarnedAt: null };
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    const at = now();
    if (!stallWarningDue(state, at, config)) return;
    state.lastWarnedAt = at;
    const stalledForMs = at - state.phaseSince;
    warn(
      `Job ${jobId}: still in pre-queue phase '${state.phase}' after ${Math.round(stalledForMs / 1000)}s `
      + '(the render watchdog does not cover this window)',
      { jobID: jobId, phase: state.phase, stalledForMs },
    );
  };

  const handle = setTimer(tick, config.checkIntervalMs);
  // A stall check must never be the reason a finished process stays alive.
  handle.unref?.();

  return {
    enter(phase: string) {
      if (stopped) return;
      state.phase = phase;
      state.phaseSince = now();
      state.lastWarnedAt = null;
    },
    current() {
      return state.phase;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer(handle);
    },
  };
}
