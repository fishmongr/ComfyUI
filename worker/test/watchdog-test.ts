/**
 * Unit tests for the render watchdog decision logic (watchdog.ts).
 *
 * Scenarios are modeled on real timings observed on the RTX 5090 Windows rig:
 * healthy LTX steps run 2-18s; the WDDM VRAM-spill cliff produced 728s and
 * 1404s steps and a 12-minute stage-2 model init.
 */
import { evaluateWatchdog, DEFAULT_WATCHDOG_CONFIG, WatchdogSnapshot } from '../src/watchdog.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const T0 = 1_000_000_000_000; // fixed epoch base; no wall-clock dependence

function snap(overrides: Partial<WatchdogSnapshot>): WatchdogSnapshot {
  return {
    nowMs: T0,
    inferenceStartMs: T0 - 60_000,
    lastActivityMs: T0 - 2_000,
    ewmaStepDurationMs: 2_500,
    sampleCount: 8,
    initialETASeconds: 300,
    ...overrides,
  };
}

// --- healthy render: no trigger ---
assert(evaluateWatchdog(snap({})) === null, 'healthy mid-render does not trigger');

// --- disabled config never triggers ---
assert(
  evaluateWatchdog(
    snap({ lastActivityMs: T0 - 3_600_000, inferenceStartMs: T0 - 7_200_000 }),
    { ...DEFAULT_WATCHDOG_CONFIG, enabled: false },
  ) === null,
  'disabled watchdog never triggers',
);

// --- not yet in inference phase: no trigger ---
assert(
  evaluateWatchdog(snap({ inferenceStartMs: 0, lastActivityMs: T0 - 3_600_000 })) === null,
  'no trigger before inference starts',
);

// --- WDDM cliff: healthy 2.5s EWMA, then a step silently runs 11+ minutes ---
{
  const v = evaluateWatchdog(
    snap({ lastActivityMs: T0 - 680_000, inferenceStartMs: T0 - 800_000 }),
  );
  assert(v?.rule === 'stall', `cliff stall triggers (got ${JSON.stringify(v)})`);
}

// --- legitimate long decode: 8 min of silence stays under the 10 min floor ---
assert(
  evaluateWatchdog(snap({ lastActivityMs: T0 - 480_000, inferenceStartMs: T0 - 900_000 })) === null,
  '8-minute tiled decode silence does not trigger',
);

// --- slow-but-steady big job: 60s EWMA steps get an adaptive 40x allowance ---
{
  // 35 min gap with 60s steps: threshold = max(600, 40*60=2400s) → no trigger at 2100s
  const cfgSnap = snap({
    ewmaStepDurationMs: 60_000,
    lastActivityMs: T0 - 2_100_000,
    inferenceStartMs: T0 - 3_000_000,
    initialETASeconds: 1_800,
  });
  assert(evaluateWatchdog(cfgSnap) === null, 'slow-step job gets adaptive allowance');
  // but 41 min gap crosses the 40x line
  const v = evaluateWatchdog(snap({ ...cfgSnap, lastActivityMs: T0 - 2_460_000 }));
  assert(v?.rule === 'stall', 'slow-step job still stalls past 40x EWMA');
}

// --- cold start: silence before first progress gets the 25 min floor ---
assert(
  evaluateWatchdog(
    snap({ sampleCount: 0, ewmaStepDurationMs: 0, lastActivityMs: T0 - 1_200_000, inferenceStartMs: T0 - 1_200_000 }),
  ) === null,
  '20-minute cold load does not trigger',
);
{
  const v = evaluateWatchdog(
    snap({ sampleCount: 0, ewmaStepDurationMs: 0, lastActivityMs: T0 - 1_560_000, inferenceStartMs: T0 - 1_560_000 }),
  );
  assert(v?.rule === 'stall', '26-minute dead cold load triggers');
}

// --- overrun: steps keep completing but everything is ~8x slower than ETA ---
{
  // ETA 300s job at 45 min elapsed, with recent activity (no stall)
  const v = evaluateWatchdog(
    snap({ inferenceStartMs: T0 - 2_700_000, lastActivityMs: T0 - 30_000 }),
  );
  assert(v?.rule === 'overrun', `overrun triggers at 45min vs 300s ETA (got ${JSON.stringify(v)})`);
}
// ETA 300s at 35 min: under the 40-min floor → no trigger
assert(
  evaluateWatchdog(snap({ inferenceStartMs: T0 - 2_100_000, lastActivityMs: T0 - 30_000 })) === null,
  'overrun floor protects sub-40min renders',
);
// Long job (ETA 1500s): 6x = 9000s → 2h elapsed does not trigger below that
assert(
  evaluateWatchdog(
    snap({ initialETASeconds: 1_500, inferenceStartMs: T0 - 7_200_000, lastActivityMs: T0 - 30_000 }),
  ) === null,
  'long-ETA job gets proportional overrun allowance',
);
// Missing ETA (0): overrun rule disabled entirely, only stall applies
assert(
  evaluateWatchdog(
    snap({ initialETASeconds: 0, inferenceStartMs: T0 - 10_800_000, lastActivityMs: T0 - 30_000 }),
  ) === null,
  'no overrun without an ETA estimate',
);

console.log('=== watchdog tests: ALL PASSED ===');
