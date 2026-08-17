/**
 * Unit tests for the render watchdog decision logic (watchdog.ts).
 *
 * Scenarios are modeled on real timings observed on the RTX 5090 Windows rig:
 * healthy LTX steps run 2-18s; the WDDM VRAM-spill cliff produced 728s and
 * 1404s steps and a 12-minute stage-2 model init.
 */
import { evaluateWatchdog, DEFAULT_WATCHDOG_CONFIG, getWatchdogProfile, WatchdogSnapshot } from '../src/watchdog.js';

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

// --- image profiles: tighter than video, with model-aware cold-load allowances ---
{
  const video = getWatchdogProfile('minimax-h3-fl2va-fp8_i2v_turbo');
  assert(video.name === 'video-default', 'video retains the existing conservative profile');
  assert(video.config === DEFAULT_WATCHDOG_CONFIG, 'video default config is unchanged');

  const krea = getWatchdogProfile('krea2_turbo_fp8_scaled');
  assert(krea.name === 'krea2-fast', 'Krea2 Turbo selects the fast-image profile');
  assert(
    evaluateWatchdog(snap({ lastActivityMs: T0 - 61_000, inferenceStartMs: T0 - 90_000 }), krea.config)?.rule === 'stall',
    'Krea2 Turbo catches a post-progress stall after one minute',
  );
  assert(
    evaluateWatchdog(
      snap({ sampleCount: 0, ewmaStepDurationMs: 0, lastActivityMs: T0 - 149_000, inferenceStartMs: T0 - 149_000 }),
      krea.config,
    ) === null,
    'Krea2 Turbo stays below its production-derived cold-load bound',
  );

  const darkBeast = getWatchdogProfile('dark_beast_krea2_fp8');
  assert(darkBeast.name === 'krea2-community', 'Dark Beast uses its slower production profile');
  assert(darkBeast.config.coldStartFloorSec === 240, 'Dark Beast cold bound covers its observed 156s maximum');

  const identity = getWatchdogProfile('krea2_identity_edit_sogni_v0_3_alpha');
  assert(identity.name === 'krea2-identity', 'identity editing gets its own slower profile');
  assert(
    evaluateWatchdog(
      snap({ sampleCount: 0, ewmaStepDurationMs: 0, lastActivityMs: T0 - 299_000, inferenceStartMs: T0 - 299_000 }),
      identity.config,
    ) === null,
    'Krea2 identity editing stays below its production-derived cold-load bound',
  );

}

// --- multi-phase gap: LTX-2 stage 1 -> stage 2 (regression, nftTokenId 19) ---
{
  // The exact production shape: an 8-step phase-1 pass at 544x960 averaging
  // ~2.8s/step completes, then phase 2 (the 1088x1920 upsampler) runs its first
  // iteration silently. Observed aborts fired at ~620s against the 600s floor.
  const phaseGap = {
    sampleCount: 8,
    ewmaStepDurationMs: 2_800,
    currentPhase: 1,
    totalPhases: 2,
    stepsInPhase: 8,
    maxStepsInPhase: 8,
  };

  assert(
    evaluateWatchdog(
      snap({ ...phaseGap, lastActivityMs: T0 - 628_000, inferenceStartMs: T0 - 700_000 }),
    ) === null,
    'a 628s gap awaiting the next phase is not a stall (was the false abort)',
  );

  // The cold-start floor still bounds it — a genuinely hung phase 2 is caught.
  {
    const v = evaluateWatchdog(
      snap({ ...phaseGap, lastActivityMs: T0 - 1_600_000, inferenceStartMs: T0 - 1_700_000 }),
    );
    assert(v?.rule === 'stall', 'a phase gap past the cold-start floor still trips');
    assert(
      v.reason.includes('phase 1/2 complete'),
      `phase-gap reason names the phase state, got: ${v?.reason}`,
    );
  }

  // Mid-phase silence is unaffected: same timings, but phase 1 still has steps
  // left, so this is an ordinary stall and must still fire at the 600s floor.
  assert(
    evaluateWatchdog(
      snap({
        ...phaseGap,
        stepsInPhase: 5,
        lastActivityMs: T0 - 628_000,
        inferenceStartMs: T0 - 700_000,
      }),
    )?.rule === 'stall',
    'silence mid-phase is still a stall',
  );

  // The final phase has no successor to wait for, so its silence is a stall.
  assert(
    evaluateWatchdog(
      snap({
        ...phaseGap,
        currentPhase: 2,
        lastActivityMs: T0 - 628_000,
        inferenceStartMs: T0 - 700_000,
      }),
    )?.rule === 'stall',
    'silence after the last phase is still a stall',
  );

  // Single-phase workflows keep the old behavior exactly.
  assert(
    evaluateWatchdog(
      snap({
        ...phaseGap,
        currentPhase: 1,
        totalPhases: 1,
        lastActivityMs: T0 - 628_000,
        inferenceStartMs: T0 - 700_000,
      }),
    )?.rule === 'stall',
    'single-phase workflows are unaffected by the phase-gap allowance',
  );

  // Snapshots without phase fields (any caller that omits them) behave as before.
  assert(
    evaluateWatchdog(
      snap({ lastActivityMs: T0 - 628_000, inferenceStartMs: T0 - 700_000 }),
    )?.rule === 'stall',
    'omitting phase fields preserves the previous stall behavior',
  );
}

console.log('=== watchdog tests: ALL PASSED ===');
