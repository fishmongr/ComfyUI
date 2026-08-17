/**
 * Render watchdog: detects renders that are pathologically slow and triggers a
 * container self-restart so the node comes back with a clean GPU state.
 *
 * Motivation: on Windows/WDDM hosts, VRAM exhaustion does not fail fast — the
 * OS silently pages GPU memory to system RAM and a 10s sampling step becomes a
 * 12-24 MINUTE step (observed on the RTX 5090 test rig: stage-2 steps of 728s
 * and 1404s vs a healthy 8-18s). Fragmented allocator state after large jobs
 * can push an otherwise-fitting job over the same cliff. The render "succeeds"
 * eventually, but the node is effectively dead for an hour and every queued
 * job behind it suffers. Restarting the container fully resets ComfyUI, the
 * CUDA context, and the allocator, which reliably clears the state.
 *
 * Detection is deliberately conservative — false-positive aborts kill healthy
 * long renders, so every rule has a large absolute floor:
 *
 * 1. STALL: no ComfyUI activity (progress step or preview frame) for longer
 *    than max(stallFloorSec, stepCliffRatio x EWMA step duration). The ratio
 *    makes the rule adaptive: jobs with 30s steps get a proportionally longer
 *    allowance than jobs with 2s steps. Before the first progress event the
 *    floor is raised to coldStartFloorSec to allow slow cold model loads.
 *    Long tiled VAE decodes emit no websocket events, so the floor must stay
 *    comfortably above the slowest legitimate decode (~5-8 min on 24GB cards
 *    for 505-frame clips). The same raised floor applies in the gap between
 *    phases of a multi-phase workflow — see `betweenPhases` below.
 *
 * 2. OVERRUN: total inference wall time exceeds
 *    max(overrunFloorSec, overrunMultiplier x initial ETA estimate). Catches
 *    "slow death by a thousand cuts" where steps complete but each is several
 *    times too slow, so no single gap trips the stall rule.
 *
 * The verdict carries a machine-readable reason for the jobError message so
 * socket-side records show why the worker restarted.
 */

export interface WatchdogConfig {
  /** Stall rule: multiple of the EWMA step duration treated as a stall. */
  stepCliffRatio: number;
  /** Stall rule: absolute floor (seconds) — a gap is never a stall below this. */
  stallFloorSec: number;
  /** Stall rule floor before the first progress event (cold model load allowance). */
  coldStartFloorSec: number;
  /** Overrun rule: multiple of the initial ETA treated as pathological. */
  overrunMultiplier: number;
  /** Overrun rule: absolute floor (seconds) — never overrun below this. */
  overrunFloorSec: number;
}

export const DEFAULT_WATCHDOG_CONFIG: Readonly<WatchdogConfig> = Object.freeze({
  stepCliffRatio: 40,
  stallFloorSec: 600, // 10 min with zero websocket activity mid-render
  coldStartFloorSec: 1500, // 25 min before the first progress event (cold load)
  overrunMultiplier: 6,
  overrunFloorSec: 2400, // 40 min minimum before the overrun rule can fire
});

export interface WatchdogProfile {
  name: 'video-default' | 'krea2-fast' | 'krea2-community' | 'krea2-identity';
  config: Readonly<WatchdogConfig>;
}

// Production jobCompleted distribution, 2026-07-28 through 2026-08-12:
// p50 9s, p95 20s, p99 34s, max 75s (1,000 most recent jobs).
const KREA2_FAST_WATCHDOG_CONFIG: Readonly<WatchdogConfig> = Object.freeze({
  stepCliffRatio: 15,
  stallFloorSec: 60,
  coldStartFloorSec: 150,
  overrunMultiplier: 6,
  overrunFloorSec: 180,
});

// Dark Beast Krea2 production distribution, sampled 2026-08-12:
// p50 20s, p95 83s, p99 87s, max 156s (400 completed jobs).
const KREA2_COMMUNITY_WATCHDOG_CONFIG: Readonly<WatchdogConfig> = Object.freeze({
  stepCliffRatio: 15,
  stallFloorSec: 90,
  coldStartFloorSec: 240,
  overrunMultiplier: 6,
  overrunFloorSec: 240,
});

// The slower Krea2 identity variants observed p99 110-151s and max 196s.
const KREA2_IDENTITY_WATCHDOG_CONFIG: Readonly<WatchdogConfig> = Object.freeze({
  stepCliffRatio: 15,
  stallFloorSec: 120,
  coldStartFloorSec: 300,
  overrunMultiplier: 6,
  overrunFloorSec: 360,
});

const KREA2_IDENTITY_WORKFLOWS = new Set([
  'krea2_identity_edit_v1_2',
  'krea2_identity_edit_sogni_v0_3_alpha',
  'dark_beast_krea2_identity_edit_v1_2',
]);

const KREA2_FAST_WORKFLOWS = new Set([
  'krea2_turbo_fp8_scaled',
]);

/** Keep unaudited and long-form workflows unchanged; tighten only profiled models. */
export function getWatchdogProfile(
  workflowId: string,
  defaultConfig: Readonly<WatchdogConfig> = DEFAULT_WATCHDOG_CONFIG,
): WatchdogProfile {
  if (KREA2_IDENTITY_WORKFLOWS.has(workflowId)) {
    return { name: 'krea2-identity', config: KREA2_IDENTITY_WATCHDOG_CONFIG };
  }
  if (KREA2_FAST_WORKFLOWS.has(workflowId)) {
    return { name: 'krea2-fast', config: KREA2_FAST_WATCHDOG_CONFIG };
  }
  if (workflowId === 'dark_beast_krea2_fp8') {
    return { name: 'krea2-community', config: KREA2_COMMUNITY_WATCHDOG_CONFIG };
  }
  return { name: 'video-default', config: defaultConfig };
}

/** Snapshot of an active job's timing state, taken at evaluation time. */
export interface WatchdogSnapshot {
  nowMs: number;
  /** When inference began (etaState.inferenceStartTimestamp); 0 if not yet. */
  inferenceStartMs: number;
  /** Last ComfyUI liveness signal: progress step or preview frame received. */
  lastActivityMs: number;
  /** EWMA of step duration in ms (etaState.ewmaStepDurationMs). */
  ewmaStepDurationMs: number;
  /** Number of progress samples observed (etaState.sampleCount). */
  sampleCount: number;
  /** Initial full-job ETA estimate in seconds (etaState.initialETASeconds). */
  initialETASeconds: number;
  /** Phase currently being rendered, 1-based (etaState.currentPhase). */
  currentPhase?: number;
  /** Phases expected for this workflow (etaState.totalPhases). */
  totalPhases?: number;
  /** Progress steps completed within the current phase (etaState.stepsInPhase). */
  stepsInPhase?: number;
  /** Steps the current phase reports in total (etaState.maxStepsInPhase). */
  maxStepsInPhase?: number;
}

export interface WatchdogVerdict {
  rule: 'stall' | 'overrun';
  reason: string;
}

/**
 * Evaluate the watchdog rules against a snapshot. Returns null when healthy.
 * Pure function — all state comes in through the snapshot for testability.
 */
export function evaluateWatchdog(
  snapshot: WatchdogSnapshot,
  config: Readonly<WatchdogConfig> = DEFAULT_WATCHDOG_CONFIG,
): WatchdogVerdict | null {
  // Not in the inference phase yet (model download / asset prep) — the
  // download pipeline has its own timeouts; the watchdog only owns rendering.
  if (!snapshot.inferenceStartMs || snapshot.inferenceStartMs > snapshot.nowMs) {
    return null;
  }

  const elapsedSec = (snapshot.nowMs - snapshot.inferenceStartMs) / 1000;
  const gapStartMs = Math.max(snapshot.lastActivityMs, snapshot.inferenceStartMs);
  const gapSec = (snapshot.nowMs - gapStartMs) / 1000;

  // Rule 1: stall — no liveness signal for far longer than a step should take.
  const beforeFirstProgress = snapshot.sampleCount === 0;

  // A multi-phase workflow goes quiet in the gap between phases. LTX-2 renders a
  // half-resolution sampler pass (phase 1) and then a full-resolution upsampler
  // pass (phase 2); phase 2's first iteration is already running but emits no
  // websocket event until it completes, and the phase transition itself is only
  // observed when that event finally arrives. For the whole gap the ETA state
  // still reads "phase 1, all its steps done", so the stall rule saw a normal
  // mid-render silence and charged it against stallFloorSec.
  //
  // That killed healthy renders: at 1088x1920 a first stage-2 iteration
  // legitimately runs past 10 minutes, and in production every high-resolution
  // LTX-2 abort on nftTokenId 19 had this exact shape (8/8 phase-1 steps, then
  // ~620s of silence against a 600s floor) while the job was still progressing.
  //
  // Treat the gap like a cold start. The previous phase's EWMA is measured at a
  // different resolution and says nothing about the new phase's step cost, so
  // the adaptive term is not meaningful here either — the raised floor governs.
  const betweenPhases =
    snapshot.totalPhases !== undefined &&
    snapshot.currentPhase !== undefined &&
    snapshot.maxStepsInPhase !== undefined &&
    snapshot.stepsInPhase !== undefined &&
    snapshot.totalPhases > snapshot.currentPhase &&
    snapshot.maxStepsInPhase > 0 &&
    snapshot.stepsInPhase >= snapshot.maxStepsInPhase;

  const floorSec =
    beforeFirstProgress || betweenPhases
      ? Math.max(config.stallFloorSec, config.coldStartFloorSec)
      : config.stallFloorSec;
  const adaptiveSec = (config.stepCliffRatio * snapshot.ewmaStepDurationMs) / 1000;
  const stallThresholdSec = Math.max(floorSec, adaptiveSec);
  if (gapSec > stallThresholdSec) {
    const progressNote = beforeFirstProgress
      ? 'no progress received yet'
      : betweenPhases
        ? `phase ${snapshot.currentPhase}/${snapshot.totalPhases} complete, awaiting first step of next phase`
        : `${snapshot.sampleCount} steps completed`;
    return {
      rule: 'stall',
      reason:
        `no render activity for ${Math.round(gapSec)}s ` +
        `(threshold ${Math.round(stallThresholdSec)}s = max(floor ${floorSec}s, ` +
        `${config.stepCliffRatio}x EWMA step ${Math.round(snapshot.ewmaStepDurationMs)}ms); ` +
        `${progressNote})`,
    };
  }

  // Rule 2: overrun — the whole render is several times slower than predicted.
  if (snapshot.initialETASeconds > 0) {
    const overrunThresholdSec = Math.max(
      config.overrunFloorSec,
      config.overrunMultiplier * snapshot.initialETASeconds,
    );
    if (elapsedSec > overrunThresholdSec) {
      return {
        rule: 'overrun',
        reason:
          `render running ${Math.round(elapsedSec)}s vs initial ETA ${Math.round(snapshot.initialETASeconds)}s ` +
          `(threshold ${Math.round(overrunThresholdSec)}s = max(floor ${config.overrunFloorSec}s, ` +
          `${config.overrunMultiplier}x ETA))`,
      };
    }
  }

  return null;
}

/** Distinctive exit code so host logs can distinguish watchdog restarts. */
export const WATCHDOG_EXIT_CODE = 86;

/** How often the job runner samples the watchdog rules. */
export const WATCHDOG_CHECK_INTERVAL_MS = 30_000;
