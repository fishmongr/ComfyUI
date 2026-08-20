import {
  DEFAULT_RESTART_BACKOFF_CONFIG,
  countCrashLoopStreak,
  restartBackoffDelayMs,
  waitOutRestartBackoff,
} from '../src/support/restartBackoff.js';
import type { BootEndReason, BootMetricsPayload, RestartEvent } from '../src/support/bootMetrics.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const NOW = 1_787_151_733_000;
const CYCLE_MS = 30_000;

/**
 * Build a run of restarts ending `count` cycles before NOW, newest last, the
 * order the ledger stores them in.
 */
function loop(count: number, overrides: Partial<RestartEvent> = {}): RestartEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    at: NOW - (count - index) * CYCLE_MS,
    reason: 'error' as BootEndReason,
    exitCode: 1,
    previousBootDurationMs: 17_000,
    previousWorkerVersion: '1.0.175',
    previousUptimeMs: 29_500,
    ...overrides,
  }));
}

// --- streak counting ---------------------------------------------------------

assert(countCrashLoopStreak([], NOW) === 0, 'an empty ledger is not a crash loop');
assert(countCrashLoopStreak(loop(1), NOW) === 1, 'one short-lived failure counts');
assert(countCrashLoopStreak(loop(9), NOW) === 9, 'a full run of failures counts');

{
  // The observed worker 349 shape: 24 retained restarts, all error, ~29s up.
  const streak = countCrashLoopStreak(loop(24), NOW);
  assert(streak === 24, `a saturated ledger counts every entry (got ${streak})`);
}

{
  const events = loop(5);
  events[3].reason = 'clean';
  assert(countCrashLoopStreak(events, NOW) === 1, 'an operator stop breaks the streak');
}

{
  const events = loop(5);
  events[3].reason = 'managedUpgrade';
  assert(countCrashLoopStreak(events, NOW) === 1, 'a managed upgrade breaks the streak');
}

{
  const events = loop(5);
  events[3].previousUptimeMs = 6 * 60_000;
  assert(
    countCrashLoopStreak(events, NOW) === 1,
    'a run that stayed up past the short-lived threshold breaks the streak',
  );
}

{
  const stale = loop(5).map(event => ({ ...event, at: event.at - 3 * 60 * 60_000 }));
  assert(countCrashLoopStreak(stale, NOW) === 0, 'yesterday-scale failures do not damp today');
}

{
  // `unclean` (OOM-killed, power loss) leaves no uptime; the gap to the
  // previous restart is the fallback measure of the cycle.
  const events = loop(4, { reason: 'unclean' as BootEndReason, previousUptimeMs: null, exitCode: null });
  assert(countCrashLoopStreak(events, NOW) === 3, 'unclean loops count via the inter-restart gap');
}

{
  const events = loop(4, { reason: 'unclean' as BootEndReason, previousUptimeMs: null, exitCode: null })
    .map((event, index) => ({ ...event, at: NOW - (4 - index) * 20 * 60_000 }));
  assert(
    countCrashLoopStreak(events, NOW) === 0,
    'unclean restarts 20 minutes apart are not a loop',
  );
}

{
  const single = loop(1, { previousUptimeMs: null });
  assert(
    countCrashLoopStreak(single, NOW) === 0,
    'an unmeasurable lone restart fails open rather than damping a healthy worker',
  );
}

{
  const backwards = loop(3, { previousUptimeMs: null }).map((event, index) => ({
    ...event,
    at: NOW - index * CYCLE_MS,
  }));
  assert(
    countCrashLoopStreak(backwards, NOW) === 0,
    'a clock that stepped backwards is treated as unmeasurable',
  );
}

// --- delay schedule ----------------------------------------------------------

const SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [1, 0],
  [2, 0],
  [3, 15_000],
  [4, 30_000],
  [5, 60_000],
  [6, 120_000],
  [7, 240_000],
  [8, 480_000],
  [9, 600_000],
  [24, 600_000],
];

SCHEDULE.forEach(([streak, expected]) => {
  const actual = restartBackoffDelayMs(streak);
  assert(actual === expected, `streak ${streak} holds ${expected}ms (got ${actual})`);
});

assert(
  restartBackoffDelayMs(1_000) === DEFAULT_RESTART_BACKOFF_CONFIG.maxDelayMs,
  'an absurd streak stays clamped to the cap rather than overflowing',
);

// --- end to end --------------------------------------------------------------

function snapshotWith(recentRestarts: RestartEvent[]): BootMetricsPayload {
  return {
    bootId: 'test-boot',
    workerVersion: '1.0.175',
    startedAt: NOW,
    readyAt: NOW,
    bootDurationMs: 17_000,
    bootStartSource: 'container',
    phases: { containerToComfyReadyMs: 14_000, comfyReadyToSupervisorMs: 500, supervisorToReadyMs: 2_500 },
    previousBoot: {
      workerVersion: '1.0.175',
      bootDurationMs: 17_000,
      endedAt: NOW - CYCLE_MS,
      endReason: 'error',
      exitCode: 1,
      uptimeMs: 29_500,
    },
    restartsToday: {
      utcDate: '2026-08-19',
      starts: recentRestarts.length + 1,
      restarts: recentRestarts.length,
      byReason: { clean: 0, comfyCrash: 0, managedUpgrade: 0, error: recentRestarts.length, unclean: 0 },
    },
    lifetimeStarts: recentRestarts.length + 1,
    recentRestarts,
  };
}

{
  const slept: number[] = [];
  const decision = await waitOutRestartBackoff(null, {
    now: () => NOW,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert(decision.delayMs === 0 && slept.length === 0, 'a worker with no ledger never waits');
}

{
  const slept: number[] = [];
  const decision = await waitOutRestartBackoff(snapshotWith(loop(2)), {
    now: () => NOW,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert(decision.streak === 2, 'the streak is reported even below the threshold');
  assert(decision.delayMs === 0 && slept.length === 0, 'the first restarts stay instant');
}

{
  const slept: number[] = [];
  const decision = await waitOutRestartBackoff(snapshotWith(loop(4)), {
    now: () => NOW,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert(decision.delayMs === 30_000, 'a four-deep loop holds 30s');
  assert(slept.length === 1 && slept[0] === 30_000, 'the hold is actually served');
}

{
  const slept: number[] = [];
  await waitOutRestartBackoff(snapshotWith(loop(24)), {
    now: () => NOW,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert(slept[0] === 600_000, 'a saturated loop holds at the 10 minute cap');
}

{
  // Recovery: the host was fixed, so the newest boot stayed up. The worker must
  // rejoin immediately even though the ledger still remembers the loop.
  const events = loop(24);
  events[events.length - 1].previousUptimeMs = 45 * 60_000;
  const slept: number[] = [];
  const decision = await waitOutRestartBackoff(snapshotWith(events), {
    now: () => NOW,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert(decision.delayMs === 0 && slept.length === 0, 'one healthy run clears the whole streak');
}

console.log('=== Restart backoff tests: ALL PASSED ===');
