import {
  DEFAULT_PRE_QUEUE_STALL_CONFIG,
  stallWarningDue,
  watchPreQueuePhases,
  PreQueueStallState,
} from '../src/support/preQueueStall.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const config = DEFAULT_PRE_QUEUE_STALL_CONFIG;

// --- policy ---------------------------------------------------------------

const fresh: PreQueueStallState = { phase: 'asset-download', phaseSince: 0, lastWarnedAt: null };
assert(!stallWarningDue(fresh, config.firstWarningMs - 1, config), 'a healthy phase stays silent');
assert(stallWarningDue(fresh, config.firstWarningMs, config), 'an overrunning phase warns');

const warned: PreQueueStallState = { phase: 'asset-download', phaseSince: 0, lastWarnedAt: config.firstWarningMs };
assert(
  !stallWarningDue(warned, config.firstWarningMs + config.repeatWarningMs - 1, config),
  'a stall does not warn again before the repeat gap',
);
assert(
  stallWarningDue(warned, config.firstWarningMs + config.repeatWarningMs, config),
  'a stall keeps leaving evidence after the repeat gap',
);

// The retry budget on an asset download is ~2.5 minutes of legitimate work, so the
// first warning must sit beyond it or every slow link would look like a fault.
assert(config.firstWarningMs > 150_000, 'the warning threshold clears a full asset-download retry budget');

// --- wiring ---------------------------------------------------------------

type Tick = () => void;

function harness() {
  let clock = 0;
  let handler: Tick | null = null;
  let cleared = false;
  const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];

  const watch = watchPreQueuePhases('JOB-1', config, {
    now: () => clock,
    setTimer: (fn) => {
      handler = fn;
      return { unref() {} } as unknown as NodeJS.Timeout;
    },
    clearTimer: () => {
      cleared = true;
    },
    warn: (message, meta) => warnings.push({ message, meta }),
  });

  return {
    watch,
    warnings,
    // Read through a call, not a property: the `asserts` helper narrows a property
    // read to the literal it was checked against, which makes every later count
    // comparison look impossible to the compiler even though the array grows.
    count: () => warnings.length,
    advance(ms: number) {
      clock += ms;
      handler?.();
    },
    get cleared() {
      return cleared;
    },
  };
}

const healthy = harness();
healthy.watch.enter('asset-download');
healthy.advance(30_000);
healthy.advance(30_000);
assert(healthy.count() === 0, 'a job moving through phases normally logs nothing');
healthy.watch.enter('workflow-build');
healthy.advance(60_000);
assert(healthy.count() === 0, 'entering a new phase resets the clock');
healthy.watch.stop();
assert(healthy.cleared, 'stopping clears the timer');

const stalled = harness();
stalled.watch.enter('gpu-memory-probe');
stalled.advance(config.firstWarningMs);
assert(stalled.count() === 1, 'an overrunning phase produces exactly one warning');
assert(
  stalled.warnings[0].meta.phase === 'gpu-memory-probe',
  'the warning names the phase the job is stuck in',
);
assert(stalled.warnings[0].meta.jobID === 'JOB-1', 'the warning carries the job id');
assert(
  typeof stalled.warnings[0].meta.stalledForMs === 'number'
    && (stalled.warnings[0].meta.stalledForMs as number) >= config.firstWarningMs,
  'the warning reports how long the phase has run',
);

stalled.advance(config.repeatWarningMs);
assert(stalled.count() === 2, 'a continuing stall warns again');
assert(stalled.watch.current() === 'gpu-memory-probe', 'the current phase is readable for error reporting');

stalled.watch.stop();
stalled.advance(config.repeatWarningMs * 10);
assert(stalled.count() === 2, 'a stopped watch never warns again');

// Recovery: a phase that clears stops being reported.
const recovered = harness();
recovered.watch.enter('asset-download');
recovered.advance(config.firstWarningMs);
assert(recovered.count() === 1, 'the stall is reported');
recovered.watch.enter('queue-prompt');
recovered.advance(config.repeatWarningMs);
assert(recovered.count() === 1, 'moving on clears the warning state');
recovered.watch.stop();

console.log('pre-queue stall watch: all assertions passed');
