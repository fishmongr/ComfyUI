/**
 * Offline regression coverage for the macOS power / idle / thermal policy
 * (worker/src/support/macPowerPolicy.ts): signal parsing, hold transitions,
 * "unknown never pauses", and composition with the control-API pause.
 *
 * Run: npm run test:mac-power-policy
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { WorkerConfig } from '../src/config.js';
import { SogniClient } from '../src/sogni/client.js';
import { WorkerControl } from '../src/support/workerControl.js';
import {
  DEFAULT_MAC_POLICY_SETTINGS,
  MAC_POLICY_HOLD_REASONS,
  MAC_POLICY_MEMORY_RELEASE_HYSTERESIS_GB,
  MAC_POLICY_MIN_HOLD_MS,
  MAC_POLICY_POLL_INTERVAL_MS,
  MacPowerPolicy,
  UNKNOWN_MAC_POLICY_SIGNALS,
  evaluateMacPolicy,
  memoryReleaseGb,
  parseCpuSpeedLimit,
  parseCpuThermalLevel,
  parseHidIdleSeconds,
  parseMacPolicySettings,
  parsePowerSource,
  parseVmStatFreeGb,
  thermalStateFrom,
  type MacPolicySettings,
  type PolicyExec,
} from '../src/support/macPowerPolicy.js';

const PAUSE_REASON = 'paused by local control API';

// ---------------------------------------------------------------------------
// Settings parsing
// ---------------------------------------------------------------------------
{
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.deepEqual(parseMacPolicySettings({}, warn), { runOnBattery: false, idleOnlyMinutes: 0, pauseWhenThrottled: true, minFreeGb: 0 });
  assert.deepEqual(parseMacPolicySettings({}, warn), DEFAULT_MAC_POLICY_SETTINGS, 'defaults: pause on battery, always, pause when throttled, memory rule off');
  assert.deepEqual(
    parseMacPolicySettings({ SOGNI_MAC_RUN_ON_BATTERY: '1', SOGNI_MAC_IDLE_ONLY_MINUTES: '15', SOGNI_MAC_PAUSE_WHEN_THROTTLED: '0', SOGNI_MAC_MIN_FREE_GB: '24' }, warn),
    { runOnBattery: true, idleOnlyMinutes: 15, pauseWhenThrottled: false, minFreeGb: 24 },
  );
  assert.deepEqual(
    parseMacPolicySettings({ SOGNI_MAC_RUN_ON_BATTERY: ' On ', SOGNI_MAC_IDLE_ONLY_MINUTES: ' 2.5 ', SOGNI_MAC_PAUSE_WHEN_THROTTLED: 'no', SOGNI_MAC_MIN_FREE_GB: ' 12.5 ' }, warn),
    { runOnBattery: true, idleOnlyMinutes: 2.5, pauseWhenThrottled: false, minFreeGb: 12.5 },
    'on/off/yes/no are accepted and values are trimmed',
  );
  assert.deepEqual(
    parseMacPolicySettings({ SOGNI_MAC_RUN_ON_BATTERY: '', SOGNI_MAC_IDLE_ONLY_MINUTES: '', SOGNI_MAC_PAUSE_WHEN_THROTTLED: '', SOGNI_MAC_MIN_FREE_GB: '' }, warn),
    DEFAULT_MAC_POLICY_SETTINGS,
    'empty strings take the defaults',
  );
  assert.equal(warnings.length, 0, 'valid input produces no warnings');

  assert.deepEqual(
    parseMacPolicySettings({ SOGNI_MAC_RUN_ON_BATTERY: 'maybe', SOGNI_MAC_IDLE_ONLY_MINUTES: 'ten', SOGNI_MAC_PAUSE_WHEN_THROTTLED: '2', SOGNI_MAC_MIN_FREE_GB: 'lots' }, warn),
    DEFAULT_MAC_POLICY_SETTINGS,
    'unparseable values fall back to the defaults instead of refusing to boot',
  );
  assert.equal(warnings.length, 4, 'each unparseable value is warned about once');
  assert.match(warnings[0], /SOGNI_MAC_RUN_ON_BATTERY="maybe"/);
  assert.match(warnings[1], /SOGNI_MAC_IDLE_ONLY_MINUTES="ten"/);
  assert.match(warnings[2], /SOGNI_MAC_PAUSE_WHEN_THROTTLED="2"/);
  assert.match(warnings[3], /SOGNI_MAC_MIN_FREE_GB="lots".*using 0 \(off\)/);
  assert.equal(parseMacPolicySettings({ SOGNI_MAC_IDLE_ONLY_MINUTES: '-5' }, warn).idleOnlyMinutes, 0, 'negative minutes fall back to always');
  assert.equal(parseMacPolicySettings({ SOGNI_MAC_MIN_FREE_GB: '-1' }, warn).minFreeGb, 0, 'negative GB fall back to off');
  assert.equal(parseMacPolicySettings({ SOGNI_MAC_MIN_FREE_GB: '0' }, warn).minFreeGb, 0, '0 is off');
}

// ---------------------------------------------------------------------------
// Parsers against real command output
// ---------------------------------------------------------------------------
const BATT_AC = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=38994019)\t80%; AC attached; not charging present: true\n";
const BATT_BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=38994019)\t79%; discharging; 5:12 remaining present: true\n";
const BATT_DESKTOP = "Now drawing from 'AC Power'\n";
const THERM_APPLE_SILICON = 'Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nNote: No CPU power status has been recorded\n';
const THERM_INTEL_NOMINAL = 'Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nCPU Power notify\n\tCPU_Scheduler_Limit \t= 100\n\tCPU_Available_CPUs \t= 8\n\tCPU_Speed_Limit \t= 100\n';
const THERM_INTEL_THROTTLED = THERM_INTEL_NOMINAL.replace('CPU_Speed_Limit \t= 100', 'CPU_Speed_Limit \t= 60');
const ioregIdle = (seconds: number) =>
  `+-o Root  <class IORegistryEntry, id 0x100000100, retain 37>\n  +-o IOHIDSystem  <class IOHIDSystem, id 0x1000003e9, registered, matched, active, busy 0 (0 ms), retain 20>\n    | |     "HIDIdleTime" = ${Math.round(seconds * 1e9)}\n`;
const SYSCTL_MISSING = new Error("Command failed: sysctl -n machdep.xcpm.cpu_thermal_level: sysctl: unknown oid 'machdep.xcpm.cpu_thermal_level'");

assert.equal(parsePowerSource(BATT_AC), 'ac');
assert.equal(parsePowerSource(BATT_BATTERY), 'battery');
assert.equal(parsePowerSource(BATT_DESKTOP), 'ac', 'a desktop reports AC with no battery line');
assert.equal(parsePowerSource(''), 'unknown');
assert.equal(parsePowerSource('Battery Warning Level: none'), 'unknown', 'only the quoted source markers count');

assert.equal(parseCpuThermalLevel('0\n'), 0);
assert.equal(parseCpuThermalLevel('3\n'), 3);
assert.equal(parseCpuThermalLevel(''), null);
assert.equal(parseCpuThermalLevel("sysctl: unknown oid 'machdep.xcpm.cpu_thermal_level'\n"), null);

assert.equal(parseCpuSpeedLimit(THERM_INTEL_NOMINAL), 100);
assert.equal(parseCpuSpeedLimit(THERM_INTEL_THROTTLED), 60);
assert.equal(parseCpuSpeedLimit(THERM_APPLE_SILICON), null, 'Apple Silicon pmset -g therm carries no CPU_Speed_Limit');
assert.equal(parseCpuSpeedLimit(''), null);

assert.equal(parseHidIdleSeconds('    | |     "HIDIdleTime" = 138115260541\n'), 138.115260541, 'HIDIdleTime is nanoseconds');
assert.equal(parseHidIdleSeconds(`${ioregIdle(900)}${ioregIdle(12)}`), 12, 'several entries: the smallest (most recent input) wins');
assert.equal(parseHidIdleSeconds('+-o Root  <class IORegistryEntry>\n'), null);
assert.equal(parseHidIdleSeconds(''), null);

assert.equal(thermalStateFrom(0, null), 'nominal');
assert.equal(thermalStateFrom(1, null), 'throttled');
assert.equal(thermalStateFrom(null, 100), 'nominal');
assert.equal(thermalStateFrom(null, 99), 'throttled');
assert.equal(thermalStateFrom(null, null), 'unknown');
assert.equal(thermalStateFrom(2, 100), 'throttled', 'the sysctl level takes precedence over the pmset limit');

// vm_stat: page size from the header; free = free + inactive + speculative pages.
const VM_STAT_M1 =
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' +
  'Pages free:                                   509298.\n' +
  'Pages active:                                1335253.\n' +
  'Pages inactive:                              1212693.\n' +
  'Pages speculative:                            353340.\n' +
  'Pages throttled:                                   0.\n' +
  'Pages wired down:                             666270.\n' +
  'Pages purgeable:                               45864.\n' +
  '"Translation faults":                      3318876187.\n' +
  'Pages copy-on-write:                        120419556.\n' +
  'Pages zero filled:                         1669208095.\n' +
  'Pages reactivated:                          192563178.\n' +
  'Pages purged:                                65120700.\n' +
  'File-backed pages:                            1087452.\n' +
  'Anonymous pages:                              1813834.\n' +
  'Pages stored in compressor:                    755302.\n' +
  'Pages occupied by compressor:                  327153.\n' +
  'Decompressions:                              42279206.\n' +
  'Compressions:                                64012185.\n' +
  'Pageins:                                     33554210.\n' +
  'Pageouts:                                      186766.\n' +
  'Swapins:                                       557120.\n' +
  'Swapouts:                                      845571.\n';
// (509298 + 1212693 + 353340) pages x 16384 B = 34,002,223,104 B = 31.67 GiB
assert.equal(parseVmStatFreeGb(VM_STAT_M1), 31.67, 'free + inactive + speculative pages times the header page size, in GiB to 2 decimals');
assert.equal(parseVmStatFreeGb(VM_STAT_M1.replace('16384 bytes', '4096 bytes')), 7.92, 'the page size comes from the header (Intel 4 KiB pages)');
assert.equal(parseVmStatFreeGb(VM_STAT_M1.replace('Mach Virtual Memory Statistics: (page size of 16384 bytes)\n', '')), null, 'no page size header: unknown');
assert.equal(parseVmStatFreeGb(VM_STAT_M1.replace(/^Pages speculative:.*\n/m, '')), null, 'a missing counter is unknown rather than counted as zero');
assert.equal(parseVmStatFreeGb(VM_STAT_M1.replace(/^Pages inactive:.*\n/m, '')), null);
assert.equal(parseVmStatFreeGb(VM_STAT_M1.replace(/^Pages free:.*\n/m, '')), null);
assert.equal(parseVmStatFreeGb(''), null);
assert.equal(parseVmStatFreeGb('vm_stat: command not found\n'), null);

const strict: MacPolicySettings = { runOnBattery: false, idleOnlyMinutes: 10, pauseWhenThrottled: true, minFreeGb: 0 };
assert.deepEqual(evaluateMacPolicy(strict, UNKNOWN_MAC_POLICY_SIGNALS), [], 'all-unknown signals demand no hold even under the strictest settings');
assert.deepEqual(
  evaluateMacPolicy(strict, { powerSource: 'battery', thermal: 'throttled', cpuThermalLevel: 2, cpuSpeedLimit: null, userIdleSeconds: 5, freeMemoryGb: null }),
  [MAC_POLICY_HOLD_REASONS.battery, MAC_POLICY_HOLD_REASONS.userActive, MAC_POLICY_HOLD_REASONS.thermal],
  'every condition is reported in a stable order',
);
assert.deepEqual(
  evaluateMacPolicy(
    { runOnBattery: true, idleOnlyMinutes: 0, pauseWhenThrottled: false, minFreeGb: 0 },
    { powerSource: 'battery', thermal: 'throttled', cpuThermalLevel: 2, cpuSpeedLimit: null, userIdleSeconds: 0, freeMemoryGb: 0 },
  ),
  [],
  'every condition can be switched off',
);
assert.deepEqual(evaluateMacPolicy(strict, { ...UNKNOWN_MAC_POLICY_SIGNALS, userIdleSeconds: 600 }), [], 'idle exactly at the threshold is idle enough');
assert.deepEqual(evaluateMacPolicy(strict, { ...UNKNOWN_MAC_POLICY_SIGNALS, userIdleSeconds: 599 }), [MAC_POLICY_HOLD_REASONS.userActive]);

// Memory rule (pure): threshold, idle-only, hysteresis on release, unknown never holds.
{
  const memory = { ...DEFAULT_MAC_POLICY_SETTINGS, minFreeGb: 24 };
  const free = (freeMemoryGb: number | null) => ({ ...UNKNOWN_MAC_POLICY_SIGNALS, freeMemoryGb });
  assert.equal(MAC_POLICY_MEMORY_RELEASE_HYSTERESIS_GB, 2);
  assert.equal(memoryReleaseGb(memory), 26, 'release at threshold + 2 GB');
  assert.deepEqual(evaluateMacPolicy(DEFAULT_MAC_POLICY_SETTINGS, free(0)), [], 'off by default: no free memory at all demands nothing');
  assert.deepEqual(evaluateMacPolicy(memory, free(23.99)), [MAC_POLICY_HOLD_REASONS.memory], 'idle and below the threshold: hold');
  assert.deepEqual(evaluateMacPolicy(memory, free(24)), [], 'exactly the threshold is enough to keep taking jobs');
  assert.deepEqual(evaluateMacPolicy(memory, free(23.99), { busy: true, memoryHeld: false }), [], 'a busy worker never takes the memory hold');
  assert.deepEqual(evaluateMacPolicy(memory, free(24), { busy: false, memoryHeld: true }), [MAC_POLICY_HOLD_REASONS.memory], 'held: the threshold alone does not release');
  assert.deepEqual(evaluateMacPolicy(memory, free(25.99), { busy: false, memoryHeld: true }), [MAC_POLICY_HOLD_REASONS.memory], 'held: just under threshold + 2 GB keeps the hold');
  assert.deepEqual(evaluateMacPolicy(memory, free(26), { busy: false, memoryHeld: true }), [], 'held: threshold + 2 GB releases');
  assert.deepEqual(evaluateMacPolicy(memory, free(26), { busy: true, memoryHeld: true }), [], 'release does not wait for the worker to go idle');
  assert.deepEqual(evaluateMacPolicy(memory, free(null)), [], 'unknown free memory never holds');
  assert.deepEqual(evaluateMacPolicy(memory, free(null), { busy: false, memoryHeld: true }), [], 'unknown free memory releases an existing hold');
  assert.deepEqual(
    evaluateMacPolicy({ ...strict, minFreeGb: 24 }, { powerSource: 'battery', thermal: 'throttled', cpuThermalLevel: 2, cpuSpeedLimit: null, userIdleSeconds: 5, freeMemoryGb: 1 }),
    [MAC_POLICY_HOLD_REASONS.battery, MAC_POLICY_HOLD_REASONS.userActive, MAC_POLICY_HOLD_REASONS.thermal, MAC_POLICY_HOLD_REASONS.memory],
    'memory is last in the stable order',
  );
}

// ---------------------------------------------------------------------------
// Harness: a real SogniClient (socket send captured), injected exec + clock
// ---------------------------------------------------------------------------
interface Readings {
  batt: string | Error;
  sysctl: string | Error;
  therm: string | Error;
  ioreg: string | Error;
  vmstat: string | Error;
}

/** vm_stat output with the given reclaimable GiB (16 KiB pages: 65536 pages per GiB), split across the three counters. */
const vmStat = (freeGb: number, pageSize = 16384): string => {
  const totalPages = Math.round((freeGb * 1024 ** 3) / pageSize);
  const speculative = Math.floor(totalPages / 4);
  const inactive = Math.floor(totalPages / 4);
  const free = totalPages - speculative - inactive;
  return (
    `Mach Virtual Memory Statistics: (page size of ${pageSize} bytes)\n` +
    `Pages free:                               ${free}.\n` +
    'Pages active:                                1335253.\n' +
    `Pages inactive:                           ${inactive}.\n` +
    `Pages speculative:                        ${speculative}.\n` +
    'Pages throttled:                                   0.\n' +
    'Pages wired down:                             666270.\n'
  );
};
assert.equal(parseVmStatFreeGb(vmStat(48)), 48, 'test fixture round-trips');
assert.equal(parseVmStatFreeGb(vmStat(23.5)), 23.5);

const AC_IDLE_QUIET: Readings = { batt: BATT_AC, sysctl: SYSCTL_MISSING, therm: THERM_APPLE_SILICON, ioreg: ioregIdle(3600), vmstat: vmStat(48) };

function harness(settings: Partial<MacPolicySettings> = {}, options: { minHoldMs?: number } = {}) {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const client = new SogniClient({} as WorkerConfig, 'mac-policy-test-worker');
  (client as any).send = (type: string, payload: Record<string, unknown>) => sent.push({ type, payload });

  const logs: string[] = [];
  const calls: Array<{ file: string; args: string[] }> = [];
  let readings: Readings = { ...AC_IDLE_QUIET };
  let busy = false;
  let now = 1_700_000_000_000;
  const scheduled: Array<{ intervalMs: number }> = [];
  const cancelled: unknown[] = [];

  const exec: PolicyExec = async (file, args) => {
    calls.push({ file, args: [...args] });
    const key = [file, ...args].join(' ');
    const pick = (): string | Error => {
      if (key === 'pmset -g batt') return readings.batt;
      if (key === 'sysctl -n machdep.xcpm.cpu_thermal_level') return readings.sysctl;
      if (key === 'pmset -g therm') return readings.therm;
      if (key === 'ioreg -c IOHIDSystem -d 4') return readings.ioreg;
      if (key === 'vm_stat') return readings.vmstat;
      return new Error(`unexpected command: ${key}`);
    };
    const result = pick();
    if (result instanceof Error) throw result;
    return result;
  };

  const policy = new MacPowerPolicy({
    settings: { ...DEFAULT_MAC_POLICY_SETTINGS, ...settings },
    holdReadiness: (reason) => client.holdJobReadiness(reason),
    isWorkerBusy: () => busy,
    exec,
    minHoldMs: options.minHoldMs ?? 0,
    now: () => now,
    schedule: (callback, intervalMs) => {
      scheduled.push({ intervalMs });
      return { callback, intervalMs };
    },
    cancel: (handle) => cancelled.push(handle),
    log: {
      info: (message: string) => logs.push(message),
      warn: (message: string) => logs.push(message),
      debug: () => {},
    },
  });

  return {
    client,
    sent,
    logs,
    calls,
    policy,
    scheduled,
    cancelled,
    set(next: Partial<Readings>) {
      readings = { ...readings, ...next };
    },
    setBusy(value: boolean) {
      busy = value;
    },
    advance(ms: number) {
      now += ms;
    },
    transitions: () => logs.filter((line) => /mac-policy: (pausing|resuming) job intake/.test(line)),
    lastMessage: () => sent.at(-1)?.payload,
  };
}

// ---------------------------------------------------------------------------
// Battery: pause on battery, resume on AC, logged once per transition
// ---------------------------------------------------------------------------
{
  const h = harness();
  let status = await h.policy.poll();
  assert.deepEqual(status.holds, [], 'AC power holds nothing');
  assert.equal(status.signals.powerSource, 'ac');
  assert.equal(status.signals.thermal, 'unknown', 'Apple Silicon reports no thermal level: unknown');
  assert.equal(status.signals.cpuThermalLevel, null);
  assert.equal(status.signals.cpuSpeedLimit, null);
  assert.equal(status.signals.userIdleSeconds, 3600);
  assert.equal(status.lastPollAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(h.sent.length, 0, 'the policy never advertises readiness by itself; it only holds and releases');
  assert.deepEqual(h.transitions(), []);

  h.set({ batt: BATT_BATTERY });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.battery], 'battery power takes the battery hold');
  assert.deepEqual(h.client.getReadinessHoldReasons(), ['mac-policy:battery']);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, 'readyToAcceptJobs');
  assert.equal(h.sent[0].payload.ready, false, 'the socket is told the worker is not ready');
  assert.equal(h.sent[0].payload.reason, 'mac-policy:battery', 'the hold reason names the policy condition');
  assert.equal(h.transitions().length, 1);
  assert.match(h.transitions()[0], /pausing job intake \(mac-policy:battery: on battery power; set SOGNI_MAC_RUN_ON_BATTERY=1/);

  // Steady state: nothing is re-sent and nothing is re-logged per poll.
  await h.policy.poll();
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.battery], 'still exactly one battery hold after repeated polls');
  assert.deepEqual(h.client.getReadinessHoldReasons(), ['mac-policy:battery'], 'holds never stack');
  assert.equal(h.sent.length, 1, 'a steady condition sends nothing further to the socket');
  assert.equal(h.transitions().length, 1, 'a steady condition is logged once, not per poll');

  // The job-finally path cannot re-advertise readiness while the policy holds.
  h.client.readyToAcceptJobs(true, 'job complete');
  assert.equal(h.lastMessage()?.ready, false, 'a finished job does not reopen the worker on battery');
  assert.equal(h.lastMessage()?.reason, 'mac-policy:battery');

  h.set({ batt: BATT_AC });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], 'AC restored releases the hold');
  assert.deepEqual(h.client.getReadinessHoldReasons(), []);
  assert.equal(h.lastMessage()?.ready, true, 'the release re-advertises readiness');
  assert.equal(h.lastMessage()?.reason, 'mac-policy:battery cleared');
  assert.equal(h.transitions().length, 2);
  assert.match(h.transitions()[1], /resuming job intake \(mac-policy:battery cleared: AC power restored\)/);

  await h.policy.poll();
  assert.equal(h.transitions().length, 2, 'no release is logged when nothing was held');
}

// SOGNI_MAC_RUN_ON_BATTERY=1 keeps working unplugged.
{
  const h = harness({ runOnBattery: true });
  h.set({ batt: BATT_BATTERY });
  const status = await h.policy.poll();
  assert.deepEqual(status.holds, []);
  assert.equal(status.signals.powerSource, 'battery', 'the signal is still reported');
  assert.equal(h.sent.length, 0);
}

// ---------------------------------------------------------------------------
// Idle gating: only take jobs after N idle minutes, pause when the user returns
// ---------------------------------------------------------------------------
{
  const h = harness({ idleOnlyMinutes: 10 });
  h.set({ ioreg: ioregIdle(30) });
  let status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.userActive], 'a user active 30s ago blocks intake');
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.lastMessage()?.reason, 'mac-policy:user-active');
  assert.match(h.transitions()[0], /user active 30s ago, waiting for 10 min idle/);

  h.set({ ioreg: ioregIdle(599) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.userActive], 'just under the threshold is still active');

  h.set({ ioreg: ioregIdle(600) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], 'ten idle minutes opens the worker');
  assert.equal(h.lastMessage()?.ready, true);
  assert.match(h.transitions()[1], /user idle for 600s \(>= 10 min\)/);

  h.set({ ioreg: ioregIdle(2) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.userActive], 'the user coming back pauses intake again');
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.transitions().length, 3);

  // An unreadable idle time is "unknown" and must not keep the worker parked.
  h.set({ ioreg: new Error('ioreg: command not found') });
  status = await h.policy.poll();
  assert.equal(status.signals.userIdleSeconds, null);
  assert.deepEqual(status.holds, [], 'unknown idle time releases the user-active hold');
  assert.equal(h.lastMessage()?.ready, true);
  assert.match(h.transitions()[3], /idle time unknown/);
}

// idleOnlyMinutes=0 (default) ignores the idle signal entirely.
{
  const h = harness();
  h.set({ ioreg: ioregIdle(0) });
  const status = await h.policy.poll();
  assert.deepEqual(status.holds, []);
  assert.equal(status.signals.userIdleSeconds, 0, 'the signal is still reported for status');
}

// ---------------------------------------------------------------------------
// Thermal: sysctl level when present, pmset CPU_Speed_Limit otherwise
// ---------------------------------------------------------------------------
{
  const h = harness();
  h.set({ sysctl: '0\n' });
  let status = await h.policy.poll();
  assert.equal(status.signals.thermal, 'nominal');
  assert.equal(status.signals.cpuThermalLevel, 0);
  assert.equal(status.signals.cpuSpeedLimit, null, 'pmset -g therm is not consulted when the sysctl answers');
  assert.deepEqual(status.holds, []);
  assert.equal(h.calls.filter((call) => call.file === 'pmset' && call.args[1] === 'therm').length, 0);

  h.set({ sysctl: '3\n' });
  status = await h.policy.poll();
  assert.equal(status.signals.thermal, 'throttled');
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.thermal], 'a positive thermal level pauses intake');
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.lastMessage()?.reason, 'mac-policy:thermal');
  assert.match(h.transitions()[0], /thermally throttled \(cpu_thermal_level 3\); set SOGNI_MAC_PAUSE_WHEN_THROTTLED=0/);

  h.set({ sysctl: '0\n' });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], 'back to level 0 resumes');
  assert.equal(h.lastMessage()?.ready, true);
  assert.match(h.transitions()[1], /thermal state nominal \(cpu_thermal_level 0\)/);
}

// Apple Silicon: the sysctl does not exist -> remembered, pmset -g therm used.
{
  const h = harness();
  h.set({ sysctl: SYSCTL_MISSING, therm: THERM_INTEL_THROTTLED });
  let status = await h.policy.poll();
  assert.equal(status.signals.cpuThermalLevel, null);
  assert.equal(status.signals.cpuSpeedLimit, 60);
  assert.equal(status.signals.thermal, 'throttled');
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.thermal], 'CPU_Speed_Limit < 100 pauses intake');
  assert.match(h.transitions()[0], /CPU_Speed_Limit 60/);

  h.set({ therm: THERM_INTEL_NOMINAL });
  status = await h.policy.poll();
  assert.equal(status.signals.cpuSpeedLimit, 100);
  assert.deepEqual(status.holds, [], 'CPU_Speed_Limit back at 100 resumes');
  await h.policy.poll();
  assert.equal(h.calls.filter((call) => call.file === 'sysctl').length, 1, 'an unknown-oid sysctl is tried once, then skipped');
  assert.equal(h.calls.filter((call) => call.file === 'pmset' && call.args[1] === 'therm').length, 3, 'pmset -g therm serves every later poll');
}

// Throttling is ignored when the operator turned the rule off.
{
  const h = harness({ pauseWhenThrottled: false });
  h.set({ sysctl: '3\n' });
  const status = await h.policy.poll();
  assert.equal(status.signals.thermal, 'throttled', 'the signal is still reported');
  assert.deepEqual(status.holds, []);
  assert.equal(h.sent.length, 0);
}

// ---------------------------------------------------------------------------
// Unknown readings never pause, under the strictest settings
// ---------------------------------------------------------------------------
{
  const h = harness({ runOnBattery: false, idleOnlyMinutes: 10, pauseWhenThrottled: true, minFreeGb: 24 });
  h.set({
    batt: new Error('pmset: command not found'),
    sysctl: new Error('sysctl: timed out'),
    therm: new Error('pmset: timed out'),
    ioreg: new Error('ioreg: permission denied'),
    vmstat: new Error('vm_stat: command not found'),
  });
  let status = await h.policy.poll();
  assert.deepEqual(status.signals, UNKNOWN_MAC_POLICY_SIGNALS, 'every failed read is reported as unknown');
  assert.deepEqual(status.memory, { freeGb: null, thresholdGb: 24 });
  assert.deepEqual(status.holds, [], 'nothing is held on unknown readings');
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.transitions(), []);

  // Output that exists but carries no recognisable marker is unknown too.
  h.set({
    batt: 'Battery Warning Level: none\n',
    sysctl: SYSCTL_MISSING,
    therm: THERM_APPLE_SILICON,
    ioreg: '+-o Root  <class IORegistryEntry>\n',
    vmstat: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:   12.\n',
  });
  status = await h.policy.poll();
  assert.deepEqual(status.signals, UNKNOWN_MAC_POLICY_SIGNALS);
  assert.deepEqual(status.holds, []);
  assert.equal(h.sent.length, 0);

  // A transient sysctl failure that is not "unknown oid" is retried next poll.
  assert.equal(h.calls.filter((call) => call.file === 'sysctl').length, 2, 'a timeout does not permanently disable the sysctl; unknown oid does');
}

// ---------------------------------------------------------------------------
// Free memory: pause between jobs while free < SOGNI_MAC_MIN_FREE_GB, release
// at threshold + 2 GB, never while busy, off by default.
// ---------------------------------------------------------------------------

// Off by default: the reading is reported, nothing is held however low it is.
{
  const h = harness();
  h.set({ vmstat: vmStat(1) });
  const status = await h.policy.poll();
  assert.equal(status.signals.freeMemoryGb, 1, 'free memory is still read and reported with the rule off');
  assert.deepEqual(status.memory, { freeGb: 1, thresholdGb: 0 });
  assert.deepEqual(status.holds, []);
  assert.equal(h.sent.length, 0);
  assert.equal(h.calls.filter((call) => call.file === 'vm_stat').length, 1, 'vm_stat is read every poll');
}

// Pause when idle and below the threshold; hysteresis on the way back up.
{
  const h = harness({ minFreeGb: 24 });
  h.set({ vmstat: vmStat(30) });
  let status = await h.policy.poll();
  assert.deepEqual(status.holds, [], '30 GB free with a 24 GB minimum holds nothing');
  assert.deepEqual(status.memory, { freeGb: 30, thresholdGb: 24 });

  h.set({ vmstat: vmStat(23.5) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory], 'below the minimum while idle takes the memory hold');
  assert.deepEqual(h.client.getReadinessHoldReasons(), ['mac-policy:memory']);
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.lastMessage()?.reason, 'mac-policy:memory');
  assert.equal(h.transitions().length, 1);
  assert.match(h.transitions()[0], /pausing job intake \(mac-policy:memory: 23\.5 GB free < 24 GB minimum while idle; resumes at 26 GB \(set SOGNI_MAC_MIN_FREE_GB=0 to ignore\)\)/);

  // Hysteresis: back at or above the threshold but under threshold + 2 GB keeps the hold.
  h.set({ vmstat: vmStat(24) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory], 'exactly the threshold does not release');
  h.set({ vmstat: vmStat(25.9) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory], '25.9 GB (< 26) keeps the hold');
  assert.equal(h.sent.length, 1, 'no readiness traffic while hovering inside the hysteresis band');
  assert.equal(h.transitions().length, 1);

  h.set({ vmstat: vmStat(26) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], 'threshold + 2 GB releases');
  assert.deepEqual(h.client.getReadinessHoldReasons(), []);
  assert.equal(h.lastMessage()?.ready, true);
  assert.equal(h.lastMessage()?.reason, 'mac-policy:memory cleared');
  assert.match(h.transitions()[1], /resuming job intake \(mac-policy:memory cleared: 26 GB free \(>= 26 GB\)\)/);

  // Once released, only dropping below the threshold itself pauses again.
  h.set({ vmstat: vmStat(24.5) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], '24.5 GB after a release is above the 24 GB minimum: no new hold');
  assert.equal(h.transitions().length, 2);
  h.set({ vmstat: vmStat(23.99) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory]);
  assert.equal(h.transitions().length, 3);
}

// A busy worker is never paused for memory: its own weights are not pressure.
{
  const h = harness({ minFreeGb: 24 });
  h.setBusy(true);
  h.set({ vmstat: vmStat(2) });
  let status = await h.policy.poll();
  assert.equal(status.signals.freeMemoryGb, 2, 'the reading is still reported');
  assert.deepEqual(status.holds, [], '2 GB free during a job holds nothing');
  assert.equal(h.sent.length, 0);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, []);

  // The job finishes with memory still short (somebody else is using it): the next idle poll pauses.
  h.setBusy(false);
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory], 'the first idle poll below the minimum pauses');
  assert.equal(h.lastMessage()?.ready, false);

  // A job admitted in the race before the hold landed keeps running; the hold
  // is released by memory coming back, not by the job finishing.
  h.setBusy(true);
  h.set({ vmstat: vmStat(25) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory], 'still short of 26 GB: held');
  h.set({ vmstat: vmStat(40) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [], '40 GB free releases even while busy');
  assert.equal(h.lastMessage()?.ready, true);

  // Other rules are unaffected by busy.
  h.set({ batt: BATT_BATTERY });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.battery], 'battery pauses intake whether or not a job runs');
}

// Unknown vm_stat output never pauses and releases an existing hold.
{
  const h = harness({ minFreeGb: 24 });
  h.set({ vmstat: new Error('vm_stat: command not found') });
  let status = await h.policy.poll();
  assert.deepEqual(status.memory, { freeGb: null, thresholdGb: 24 });
  assert.deepEqual(status.holds, []);
  assert.equal(h.sent.length, 0);

  h.set({ vmstat: vmStat(1) });
  status = await h.policy.poll();
  assert.deepEqual(status.holds, [MAC_POLICY_HOLD_REASONS.memory]);

  h.set({ vmstat: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  1.\n' });
  status = await h.policy.poll();
  assert.equal(status.signals.freeMemoryGb, null);
  assert.deepEqual(status.holds, [], 'an unparseable reading releases the memory hold');
  assert.equal(h.lastMessage()?.ready, true);
  assert.match(h.transitions()[1], /mac-policy:memory cleared: free memory unknown/);
}

// The 60 s minimum hold applies to the memory hold as well.
{
  const h = harness({ minFreeGb: 24 }, { minHoldMs: MAC_POLICY_MIN_HOLD_MS });
  h.set({ vmstat: vmStat(10) });
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.memory]);
  h.set({ vmstat: vmStat(60) });
  h.advance(20_000);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.memory], 'a 20s-old hold is kept although memory is back');
  h.advance(40_000);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [], 'released once the minimum hold has elapsed');
  assert.equal(h.lastMessage()?.ready, true);
}

// The enabled banner names the rule and its release point.
{
  const h = harness({ minFreeGb: 24 });
  h.policy.start();
  assert.match(h.logs[0], /min free memory: 24 GB when idle \(resume at 26 GB\); polling every 20s/);
  h.policy.stop();
}

// ---------------------------------------------------------------------------
// Composition with the control-API pause: readiness returns only when every
// hold is gone, whichever order they were taken and released in.
// ---------------------------------------------------------------------------
{
  const h = harness();
  const control = new WorkerControl({
    version: '1.2.3',
    network: 'relaxed',
    comfyPlatform: 'mps',
    platform: 'darwin',
    token: 'a'.repeat(64),
    holdReadiness: (reason) => h.client.holdJobReadiness(reason),
    macPolicy: () => h.policy.status(),
    snapshot: () => ({
      busy: false,
      currentJobId: null,
      readyToAcceptJobs: h.client.isReadyToAcceptJobs(),
      readinessHolds: h.client.getReadinessHoldReasons(),
      workflows: [],
    }),
  });

  // Policy first, then pause.
  h.set({ batt: BATT_BATTERY });
  await h.policy.poll();
  control.pause();
  let status = control.status();
  assert.equal(status.paused, true);
  assert.deepEqual(status.readinessHolds, ['mac-policy:battery', PAUSE_REASON], 'both holds are listed, oldest first');
  assert.deepEqual(status.macPolicy?.holds, [MAC_POLICY_HOLD_REASONS.battery]);
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.lastMessage()?.reason, `mac-policy:battery, ${PAUSE_REASON}`, 'the socket is told every reason the worker is parked');

  h.set({ batt: BATT_AC });
  await h.policy.poll();
  status = control.status();
  assert.deepEqual(status.macPolicy?.holds, [], 'the policy released its hold');
  assert.deepEqual(status.readinessHolds, [PAUSE_REASON], 'the pause still holds');
  assert.equal(h.lastMessage()?.ready, false, 'AC restored does not reopen a paused worker');
  assert.equal(status.paused, true);

  control.resume();
  status = control.status();
  assert.deepEqual(status.readinessHolds, []);
  assert.equal(h.lastMessage()?.ready, true, 'resume, the last release, re-advertises readiness');
  assert.equal(h.lastMessage()?.reason, 'resumed by local control API');

  // Pause first, then policy.
  control.pause();
  const sentAfterPause = h.sent.length;
  h.set({ batt: BATT_BATTERY });
  await h.policy.poll();
  status = control.status();
  assert.deepEqual(status.readinessHolds, [PAUSE_REASON, 'mac-policy:battery']);
  assert.equal(h.sent.length, sentAfterPause + 1, 'taking the policy hold restates ready=false with both reasons');
  assert.equal(h.lastMessage()?.reason, `${PAUSE_REASON}, mac-policy:battery`);

  control.resume();
  status = control.status();
  assert.equal(status.paused, false);
  assert.deepEqual(status.readinessHolds, ['mac-policy:battery'], 'resume leaves the policy hold in force');
  assert.equal(h.lastMessage()?.ready, false, 'resuming a worker still on battery does not reopen it');

  h.set({ batt: BATT_AC });
  await h.policy.poll();
  status = control.status();
  assert.deepEqual(status.readinessHolds, []);
  assert.equal(h.lastMessage()?.ready, true, 'AC restored, the last release, re-advertises readiness');
  assert.equal(h.lastMessage()?.reason, 'mac-policy:battery cleared');

  // Cleanup evidence suppressed while a policy hold was in force rides on the
  // release that finally publishes readiness (same contract as the pause).
  h.set({ batt: BATT_BATTERY });
  await h.policy.poll();
  h.client.readyToAcceptJobs(true, 'authenticated', { postDisconnectCleanupComplete: true });
  assert.equal(h.lastMessage()?.ready, false);
  assert.equal(h.lastMessage()?.postDisconnectCleanupComplete, undefined);
  h.set({ batt: BATT_AC });
  await h.policy.poll();
  assert.equal(h.lastMessage()?.ready, true);
  assert.equal(h.lastMessage()?.postDisconnectCleanupComplete, true, 'the policy release carries the suppressed cleanup proof');

  // The status surface carries the full policy object.
  status = control.status();
  assert.deepEqual(status.macPolicy, h.policy.status());
  assert.deepEqual(status.macPolicy?.settings, DEFAULT_MAC_POLICY_SETTINGS);
  assert.equal(status.macPolicy?.signals.powerSource, 'ac');
  assert.equal(status.macPolicy?.polling, false);
  assert.equal(status.macPolicy?.pollIntervalMs, MAC_POLICY_POLL_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Minimum hold time: a flapping signal cannot yo-yo readiness
// ---------------------------------------------------------------------------
{
  assert.equal(MAC_POLICY_MIN_HOLD_MS, 60_000);
  const h = harness({}, { minHoldMs: MAC_POLICY_MIN_HOLD_MS });
  h.set({ sysctl: '2\n' });
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.thermal]);

  h.set({ sysctl: '0\n' });
  h.advance(20_000);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.thermal], 'a 20s-old hold is kept although the level dropped');
  h.advance(20_000);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.thermal], 'still kept at 40s');
  assert.equal(h.sent.length, 1, 'no readiness traffic while the minimum hold runs');
  h.advance(20_000);
  await h.policy.poll();
  assert.deepEqual(h.policy.status().holds, [], 'released once the minimum hold has elapsed');
  assert.equal(h.lastMessage()?.ready, true);
}

// ---------------------------------------------------------------------------
// start()/stop(): one immediate poll, a 20s interval, holds survive stop()
// ---------------------------------------------------------------------------
{
  const h = harness();
  assert.equal(MAC_POLICY_POLL_INTERVAL_MS, 20_000);
  h.set({ batt: BATT_BATTERY });
  h.policy.start();
  h.policy.start();
  assert.equal(h.scheduled.length, 1, 'start is idempotent');
  assert.equal(h.scheduled[0].intervalMs, 20_000, 'polls every 20s');
  assert.equal(h.policy.status().polling, true);
  assert.match(h.logs[0], /mac-policy: enabled \(run on battery: no; idle-only: off \(always\); pause when throttled: yes; min free memory: off; polling every 20s\)/);
  await h.policy.poll();
  assert.notEqual(h.policy.status().lastPollAt, null, 'start polls immediately');
  assert.deepEqual(h.policy.status().holds, [MAC_POLICY_HOLD_REASONS.battery]);

  h.policy.stop();
  h.policy.stop();
  assert.equal(h.cancelled.length, 1, 'stop cancels the interval once');
  assert.equal(h.policy.status().polling, false);
  assert.deepEqual(h.client.getReadinessHoldReasons(), ['mac-policy:battery'], 'stop leaves holds in place (shutdown must not re-advertise readiness)');
  assert.equal(h.lastMessage()?.ready, false);

  const settings = h.policy.getSettings();
  settings.runOnBattery = true;
  assert.equal(h.policy.getSettings().runOnBattery, false, 'getSettings returns a copy');
}

// Overlapping polls share one in-flight read.
{
  const h = harness();
  h.set({ batt: BATT_BATTERY });
  const [a, b] = await Promise.all([h.policy.poll(), h.policy.poll()]);
  assert.deepEqual(a, b);
  assert.equal(h.calls.filter((call) => call.file === 'pmset' && call.args[1] === 'batt').length, 1, 'concurrent polls do not double-spawn');
  assert.equal(h.sent.length, 1);
}

// ---------------------------------------------------------------------------
// Wiring: darwin-only construction, started after the control server, stopped
// (not released) on shutdown.
// ---------------------------------------------------------------------------
const mainSource = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
assert.match(
  mainSource,
  /if \(process\.platform === 'darwin'\) \{\s*macPowerPolicy = new MacPowerPolicy\(\{\s*settings: config\.macPolicy,\s*holdReadiness: \(reason\) => sogniSocket\.holdJobReadiness\(reason\),/,
  'main constructs the policy on darwin only, as a SogniClient readiness hold',
);
assert.match(mainSource, /isWorkerBusy: \(\) => sogniSocket\.hasActiveJob\(\),/, 'the memory rule reads "busy" from the same activity-gate job lease the control status reports');
assert.match(mainSource, /busy: sogniSocket\.hasActiveJob\(\),/, 'control status busy is that same answer');
assert.match(mainSource, /macPolicy: \(\) => macPowerPolicy\?\.status\(\) \?\? null,/, 'control status exposes the policy (null elsewhere)');
assert.match(mainSource, /readinessHolds: sogniSocket\.getReadinessHoldReasons\(\),/, 'control status lists every readiness hold');
assert.match(mainSource, /startHealthServer\(getHealthStatus, \{ control: workerControl \}\);\s*macPowerPolicy\?\.start\(\);/, 'polling starts once the control server is up');
assert.match(mainSource, /gpuTelemetry\?\.stop\(\);[\s\S]{0,200}macPowerPolicy\?\.stop\(\);/, 'shutdown stops polling');

console.log('mac power policy tests passed');
