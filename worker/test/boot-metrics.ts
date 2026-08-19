/**
 * Offline regression tests for the persistent boot/restart ledger.
 *
 * Run: npm run test:boot-metrics
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BootMetricsTracker, utcDateKey, type BootEndReason } from '../src/support/bootMetrics.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

/**
 * One worker lifetime: boot, become ready, then exit for a stated reason.
 *
 * `supervisorStartedAt` is pinned to the fake clock so durations are exact.
 * Production derives it from process.uptime(), which would otherwise leak real
 * elapsed time into every assertion here.
 */
function runBoot(options: {
  ledgerPath: string;
  now: number;
  env?: NodeJS.ProcessEnv;
  readyAfterMs?: number;
  exit?: { reason?: BootEndReason; code: number; afterMs: number };
}): BootMetricsTracker {
  let clock = options.now;
  const tracker = new BootMetricsTracker({
    workerVersion: '1.0.174',
    ledgerPath: options.ledgerPath,
    env: options.env ?? {},
    now: () => clock,
    supervisorStartedAt: options.now,
  });
  if (options.readyAfterMs !== undefined) {
    clock = options.now + options.readyAfterMs;
    tracker.markReady();
  }
  if (options.exit) {
    clock = options.now + options.exit.afterMs;
    if (options.exit.reason) tracker.noteExitIntent(options.exit.reason);
    tracker.finalize(options.exit.code);
  }
  return tracker;
}

function main(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-boot-metrics-'));
  const ledgerPath = path.join(root, 'bootMetrics.json');

  try {
    // A day's worth of restarts, one of each class, all on the same UTC date.
    const day1 = Date.parse('2026-08-18T02:00:00Z');
    const hour = 60 * 60_000;

    const first = runBoot({
      ledgerPath,
      now: day1,
      readyAfterMs: 90_000,
      exit: { reason: 'clean', code: 0, afterMs: hour },
    });
    const firstSnapshot = first.snapshot();
    assert(firstSnapshot.bootDurationMs === 90_000, 'boot duration is ready time minus start time');
    assert(firstSnapshot.restartsToday.starts === 1, 'the very first start counts as a start');
    assert(firstSnapshot.restartsToday.restarts === 0, 'the very first start is not a restart');
    assert(firstSnapshot.previousBoot === null, 'a first-ever boot has no previous run');
    console.log('✓ a first boot records its duration and no restart');

    const second = runBoot({
      ledgerPath,
      now: day1 + hour,
      readyAfterMs: 45_000,
      exit: { reason: 'comfyCrash', code: 5, afterMs: hour },
    }).snapshot();
    assert(second.restartsToday.restarts === 1, 'the second start is the first restart of the day');
    assert(second.restartsToday.byReason.clean === 1, 'a SIGTERM stop is attributed as clean');
    assert(second.previousBoot?.bootDurationMs === 90_000, 'the previous run\'s boot duration is carried forward');
    assert(second.previousBoot?.uptimeMs === hour, 'the previous run\'s uptime is derived from its exit stamp');

    const third = runBoot({
      ledgerPath,
      now: day1 + 2 * hour,
      readyAfterMs: 30_000,
      exit: { reason: 'managedUpgrade', code: 0, afterMs: hour },
    }).snapshot();
    assert(third.restartsToday.byReason.comfyCrash === 1, 'an exit code 5 run is attributed as a ComfyUI crash');

    // A run that never reaches finalize() - OOM kill, `docker kill -9`, power loss.
    runBoot({ ledgerPath, now: day1 + 3 * hour, readyAfterMs: 30_000 });
    const fifth = runBoot({ ledgerPath, now: day1 + 4 * hour, readyAfterMs: 30_000 }).snapshot();
    assert(fifth.restartsToday.byReason.managedUpgrade === 1, 'an upgrade restart is attributed to the upgrade');
    assert(fifth.restartsToday.byReason.unclean === 1, 'a run with no exit record is inferred as unclean');
    assert(fifth.restartsToday.restarts === 4, 'every restart of the day is counted');
    assert(fifth.restartsToday.starts === 5, 'starts stay one ahead of restarts within a day');
    assert(fifth.lifetimeStarts === 5, 'lifetime starts accumulate independently of the day counter');
    assert(fifth.recentRestarts.length === 4, 'each restart is retained for the dashboard timeline');
    assert(
      fifth.recentRestarts.map((event) => event.reason).join(',') === 'clean,comfyCrash,managedUpgrade,unclean',
      'restart history preserves order and cause',
    );
    console.log('✓ restarts are counted and attributed per cause across container restarts');

    // Day rollover: the previous day's counters must not leak into the new day.
    const day2 = Date.parse('2026-08-19T00:30:00Z');
    const rolled = runBoot({ ledgerPath, now: day2, readyAfterMs: 20_000 }).snapshot();
    assert(rolled.restartsToday.utcDate === utcDateKey(day2), 'the counter reports the current UTC date');
    assert(rolled.restartsToday.starts === 1, 'a new UTC day resets the start counter');
    assert(rolled.restartsToday.restarts === 1, 'a restart that lands after midnight counts on the new day');
    assert(rolled.restartsToday.byReason.unclean === 1, 'the rolled day still attributes the restart cause');
    assert(rolled.lifetimeStarts === 6, 'the day rollover does not reset lifetime starts');
    console.log('✓ counters roll at UTC midnight without losing lifetime totals');

    // Container-stamped boot start: duration covers the entrypoint, not just Node.
    const supervisorStart = Date.parse('2026-08-21T12:00:00Z');
    const stamped = runBoot({
      ledgerPath: path.join(root, 'stamped.json'),
      now: supervisorStart,
      readyAfterMs: 30_000,
      env: { COMFY_BOOT_STARTED_AT_MS: String(supervisorStart - 120_000) },
    }).snapshot();
    assert(stamped.bootStartSource === 'container', 'a valid entrypoint stamp is used as the boot start');
    assert(stamped.startedAt === supervisorStart - 120_000, 'the entrypoint stamp is the reported start time');
    assert(stamped.bootDurationMs === 150_000, 'boot duration spans the entrypoint, not just supervisor startup');
    assert(stamped.phases.supervisorToReadyMs === 30_000, 'the supervisor phase excludes the entrypoint time');

    const withComfy = runBoot({
      ledgerPath: path.join(root, 'comfy.json'),
      now: supervisorStart,
      readyAfterMs: 30_000,
      env: {
        COMFY_BOOT_STARTED_AT_MS: String(supervisorStart - 120_000),
        COMFY_READY_AT_MS: String(supervisorStart - 5_000),
      },
    }).snapshot();
    assert(withComfy.phases.containerToComfyReadyMs === 115_000, 'the ComfyUI startup phase is measured from the entrypoint stamp');
    assert(withComfy.phases.comfyReadyToSupervisorMs === 5_000, 'the handoff to the supervisor is measured separately');

    const unstamped = runBoot({ ledgerPath: path.join(root, 'unstamped.json'), now: supervisorStart }).snapshot();
    assert(unstamped.bootStartSource === 'supervisor', 'a bare-metal run falls back to supervisor start');
    assert(unstamped.startedAt === supervisorStart, 'the fallback start is the supervisor start');

    const future = runBoot({
      ledgerPath: path.join(root, 'future.json'),
      now: supervisorStart,
      env: { COMFY_BOOT_STARTED_AT_MS: String(supervisorStart + 60_000) },
    }).snapshot();
    assert(future.bootStartSource === 'supervisor', 'a stamp from the future is rejected');

    const stale = runBoot({
      ledgerPath: path.join(root, 'stale.json'),
      now: supervisorStart,
      env: { COMFY_BOOT_STARTED_AT_MS: String(supervisorStart - 48 * 60 * 60_000) },
    }).snapshot();
    assert(stale.bootStartSource === 'supervisor', 'a stamp older than a day is rejected as stale');
    console.log('✓ boot start resolves to the container stamp only when it is plausible');

    // Corrupt or unwritable persistence must never stop a worker from booting.
    const corruptPath = path.join(root, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{truncated');
    const corrupt = runBoot({ ledgerPath: corruptPath, now: supervisorStart, readyAfterMs: 10_000 }).snapshot();
    assert(corrupt.restartsToday.starts === 1, 'a corrupt ledger is discarded and restarted, not fatal');
    assert(JSON.parse(fs.readFileSync(corruptPath, 'utf8')).version === 1, 'the corrupt ledger is replaced with a valid one');

    const unwritable = runBoot({
      ledgerPath: path.join(root, 'no-such-dir', 'nested', 'boot.json'),
      now: supervisorStart,
      readyAfterMs: 10_000,
    }).snapshot();
    assert(unwritable.bootDurationMs === 10_000, 'metrics still report when the ledger cannot be persisted');

    const readOnlyDir = path.join(root, 'readonly');
    fs.mkdirSync(readOnlyDir);
    fs.chmodSync(readOnlyDir, 0o500);
    const readOnly = runBoot({
      ledgerPath: path.join(readOnlyDir, 'boot.json'),
      now: supervisorStart,
      readyAfterMs: 5_000,
    }).snapshot();
    assert(readOnly.restartsToday.starts === 1, 'a read-only volume degrades to in-memory metrics');
    assert(fs.readdirSync(readOnlyDir).length === 0, 'a failed write leaves no temp file behind');
    fs.chmodSync(readOnlyDir, 0o700);
    console.log('✓ unreadable or unwritable persistence degrades instead of failing startup');

    // markReady() is the end of boot exactly once; reconnects must not restate it.
    const stablePath = path.join(root, 'stable.json');
    let clock = Date.parse('2026-08-20T10:00:00Z');
    const tracker = new BootMetricsTracker({
      workerVersion: '1.0.174',
      ledgerPath: stablePath,
      env: {},
      now: () => clock,
      supervisorStartedAt: clock,
    });
    clock += 60_000;
    tracker.markReady();
    clock += 900_000;
    tracker.markReady();
    assert(tracker.snapshot().bootDurationMs === 60_000, 'a later readiness signal does not restate boot duration');

    tracker.noteExitIntent('clean');
    tracker.finalize(0);
    tracker.noteExitIntent('error');
    tracker.finalize(1);
    const persisted = JSON.parse(fs.readFileSync(stablePath, 'utf8')) as { current: { endReason: string; exitCode: number } };
    assert(persisted.current.endReason === 'clean', 'the first finalize wins; later calls cannot rewrite the exit');
    assert(persisted.current.exitCode === 0, 'the recorded exit code matches the winning finalize');
    console.log('✓ boot completion and exit records are written exactly once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
