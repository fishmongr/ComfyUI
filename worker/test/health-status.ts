/**
 * Offline regression coverage for ComfyUI connection health telemetry and the
 * health server's local control API (Sogni Studio Pro coordination).
 *
 * Run: npm run test:health-status
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { WorkerConfig } from '../src/config.js';
import { SogniClient } from '../src/sogni/client.js';
import { resolveHealthBindHost, startHealthServer, type HealthStatus } from '../src/health.js';
import {
  CONTROL_TOKEN_HEADER,
  WorkerControl,
  loadOrCreateControlToken,
  type WorkerControlStatus,
} from '../src/support/workerControl.js';

const client = new SogniClient({} as WorkerConfig, 'health-test-worker');

assert.equal(
  client.getHealthStatus().comfyConnected,
  false,
  'health remains disconnected until the authoritative Comfy provider is registered',
);

let comfyConnected = false;
client.setComfyConnectedProvider(() => comfyConnected);

assert.equal(client.getHealthStatus().comfyConnected, false);
comfyConnected = true;
assert.equal(
  client.getHealthStatus().comfyConnected,
  true,
  'health samples the current ComfySession state instead of a stale copied flag',
);
comfyConnected = false;
assert.equal(
  client.getHealthStatus().comfyConnected,
  false,
  'health reflects a later ComfySession disconnect',
);

const mainSource = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
assert.match(
  mainSource,
  /setComfyConnectedProvider\(\s*\(\) => runner\.getComfyHealthStatus\(\)\.connected,?\s*\)/,
  'main must wire Sogni health telemetry to the shared ComfySession state',
);
assert.match(
  mainSource,
  /holdReadiness: \(reason\) => sogniSocket\.holdJobReadiness\(reason\)/,
  'main must implement control-API pause as a SogniClient readiness hold',
);
assert.doesNotMatch(
  mainSource,
  /workerControl[\s\S]{0,400}tryBeginDrain/,
  'control-API pause must not take an activity-gate drain (it would refuse startup downloads)',
);

const clientSource = readFileSync(new URL('../src/sogni/client.ts', import.meta.url), 'utf8');
assert.doesNotMatch(
  clientSource,
  /_comfyConnected/,
  'the removed duplicate Comfy connection boolean must not return',
);

// ---------------------------------------------------------------------------
// Bind address: loopback on macOS, historical all-interfaces elsewhere
// ---------------------------------------------------------------------------
assert.equal(resolveHealthBindHost(undefined, 'darwin'), '127.0.0.1', 'macOS binds loopback by default');
assert.equal(resolveHealthBindHost('', 'darwin'), '127.0.0.1');
assert.equal(resolveHealthBindHost(undefined, 'linux'), undefined, 'Linux keeps binding every interface for orchestrator probes');
assert.equal(resolveHealthBindHost(undefined, 'win32'), undefined);
assert.equal(resolveHealthBindHost('0.0.0.0', 'darwin'), '0.0.0.0', 'HEALTH_BIND overrides the macOS loopback default');
assert.equal(resolveHealthBindHost(' 10.0.0.5 ', 'linux'), '10.0.0.5', 'HEALTH_BIND is trimmed and honoured on Linux');

// ---------------------------------------------------------------------------
// Control token file: 32 random bytes as hex, 0600, created once and reused
// ---------------------------------------------------------------------------
const tokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-control-token-'));
const tokenPath = path.join(tokenRoot, 'nested', 'control.token');
const token = loadOrCreateControlToken(tokenPath);
assert.match(token, /^[a-f0-9]{64}$/, 'token is 32 random bytes as hex');
assert.equal(fs.readFileSync(tokenPath, 'utf8'), `${token}\n`);
if (process.platform !== 'win32') {
  assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600, 'token file is owner read/write only');
}
assert.equal(loadOrCreateControlToken(tokenPath), token, 'an existing token is reused across restarts');
fs.writeFileSync(tokenPath, 'not-a-token\n');
const regenerated = loadOrCreateControlToken(tokenPath);
assert.match(regenerated, /^[a-f0-9]{64}$/);
assert.notEqual(regenerated, token, 'a corrupt token file is replaced');
assert.equal(fs.readdirSync(path.dirname(tokenPath)).length, 1, 'no temp files are left behind');

// ---------------------------------------------------------------------------
// Control API over HTTP, driven by real SogniClient readiness holds
// ---------------------------------------------------------------------------
const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
const controlClient = new SogniClient({} as WorkerConfig, 'control-test-worker');
(controlClient as any).send = (type: string, payload: Record<string, unknown>) => sent.push({ type, payload });

let activeJobId: string | null = null;
const workflows = ['z_image_turbo_bf16', 'minimax_h3_turbo_gguf'];
const control = new WorkerControl({
  version: '1.2.3',
  network: 'relaxed',
  comfyPlatform: 'mps',
  platform: 'darwin',
  token: regenerated,
  holdReadiness: (reason) => controlClient.holdJobReadiness(reason),
  snapshot: () => ({
    busy: activeJobId !== null,
    currentJobId: activeJobId,
    readyToAcceptJobs: controlClient.isReadyToAcceptJobs(),
    readinessHolds: controlClient.getReadinessHoldReasons(),
    workflows,
  }),
});

const health: HealthStatus = {
  sogniSocketConnected: true,
  isDownloadingModel: false,
  comfyConnected: true,
  comfyHealthy: true,
  comfyCrashed: false,
  activeJob: false,
  startupComplete: true,
};
const server = startHealthServer(() => health, { port: 0, host: '127.0.0.1', control, enabled: true });
assert.ok(server, 'health server starts when explicitly enabled');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
assert.equal(address.address, '127.0.0.1', 'test server is bound to loopback');
const base = `http://127.0.0.1:${address.port}`;

const getStatus = async (): Promise<WorkerControlStatus> => {
  const response = await fetch(`${base}/control/status`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  return (await response.json()) as WorkerControlStatus;
};
const post = (route: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${route}`, { method: 'POST', headers });

try {
  // Existing probes still answer on the same server.
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/readiness`)).status, 200);
  assert.equal((await fetch(`${base}/nope`)).status, 404);

  assert.deepEqual(await getStatus(), {
    version: '1.2.3',
    network: 'relaxed',
    platform: 'darwin',
    comfyPlatform: 'mps',
    paused: false,
    busy: false,
    currentJobId: null,
    readyToAcceptJobs: false,
    readinessHolds: [],
    macPolicy: null,
    workflows,
  }, 'status is the documented shape and is unauthenticated');
  assert.equal((await fetch(`${base}/control/status?x=1`)).status, 200, 'query strings are ignored');

  // Mutations are token-gated.
  assert.equal((await post('/control/pause')).status, 401, 'pause without a token is rejected');
  assert.equal((await post('/control/pause', { [CONTROL_TOKEN_HEADER]: 'f'.repeat(64) })).status, 401, 'wrong token is rejected');
  assert.equal((await post('/control/pause', { [CONTROL_TOKEN_HEADER]: token })).status, 401, 'the replaced token no longer works');
  assert.equal((await post('/control/resume')).status, 401, 'resume without a token is rejected');
  assert.equal((await fetch(`${base}/control/pause`)).status, 405, 'pause is POST-only');
  assert.equal((await fetch(`${base}/control/status`, { method: 'POST' })).status, 405, 'status is GET-only');
  assert.equal((await getStatus()).paused, false, 'rejected requests change nothing');
  assert.equal(sent.length, 0, 'rejected requests send nothing to the socket');

  // Pause = readiness hold: the socket sees ready=false with the pause reason.
  const paused = await post('/control/pause', { 'X-Sogni-Control-Token': regenerated });
  assert.equal(paused.status, 200, 'mixed-case header name is accepted');
  const pausedStatus = (await paused.json()) as WorkerControlStatus;
  assert.equal(pausedStatus.paused, true, 'pause response carries the new status');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'readyToAcceptJobs');
  assert.equal(sent[0].payload.ready, false);
  assert.equal(sent[0].payload.reason, 'paused by local control API');
  assert.equal(controlClient.getReadinessHoldReason(), 'paused by local control API');
  assert.equal((await getStatus()).paused, true, 'GET status reflects the pause');
  assert.deepEqual((await getStatus()).readinessHolds, ['paused by local control API'], 'the pause is listed as a readiness hold');

  // A job that was already admitted keeps running and is reported.
  activeJobId = 'job-1';
  const busyStatus = await getStatus();
  assert.equal(busyStatus.busy, true);
  assert.equal(busyStatus.currentJobId, 'job-1');
  assert.equal(busyStatus.paused, true);

  // The job-finally path cannot re-advertise readiness while paused.
  controlClient.readyToAcceptJobs(true, 'job complete');
  assert.equal(sent.at(-1)?.payload.ready, false, 'readiness stays held for the duration of the pause');
  activeJobId = null;

  // Pause is idempotent: no stacked hold, no extra socket traffic.
  const sentBeforeRepeat = sent.length;
  assert.equal((await post('/control/pause', { [CONTROL_TOKEN_HEADER]: regenerated })).status, 200);
  assert.equal(sent.length, sentBeforeRepeat, 'a repeated pause sends nothing');

  // Resume releases the hold and readiness is re-advertised.
  const resumed = await post('/control/resume', { [CONTROL_TOKEN_HEADER]: regenerated });
  assert.equal(resumed.status, 200);
  assert.equal(((await resumed.json()) as WorkerControlStatus).paused, false);
  assert.equal(sent.at(-1)?.payload.ready, true, 'resume re-advertises readiness');
  assert.equal(sent.at(-1)?.payload.reason, 'resumed by local control API');
  assert.equal(controlClient.getReadinessHoldReason(), null, 'no hold remains after resume');
  assert.equal((await getStatus()).paused, false);

  const sentBeforeRepeatResume = sent.length;
  assert.equal((await post('/control/resume', { [CONTROL_TOKEN_HEADER]: regenerated })).status, 200);
  assert.equal(sent.length, sentBeforeRepeatResume, 'a repeated resume sends nothing');

  // Evidence suppressed by a pause is carried to the resume that publishes readiness.
  assert.equal((await post('/control/pause', { [CONTROL_TOKEN_HEADER]: regenerated })).status, 200);
  controlClient.readyToAcceptJobs(true, 'authenticated', { postDisconnectCleanupComplete: true });
  assert.equal(sent.at(-1)?.payload.ready, false);
  assert.equal((await post('/control/resume', { [CONTROL_TOKEN_HEADER]: regenerated })).status, 200);
  assert.equal(sent.at(-1)?.payload.ready, true);
  assert.equal(sent.at(-1)?.payload.postDisconnectCleanupComplete, true, 'resume carries the cleanup proof the pause suppressed');
} finally {
  server.close();
}

// A worker whose token file could not be created stays read-only controllable.
const tokenless = new WorkerControl({
  version: '1.2.3',
  network: 'fast',
  comfyPlatform: 'cuda',
  platform: 'linux',
  token: null,
  holdReadiness: () => () => {},
  snapshot: () => ({ busy: false, currentJobId: null, readyToAcceptJobs: false, readinessHolds: [], workflows: [] }),
});
assert.equal(tokenless.authorize('anything'), 'unavailable');
assert.equal(tokenless.status().macPolicy, null, 'no policy provider reports macPolicy null');
const tokenlessServer = startHealthServer(() => health, { port: 0, host: '127.0.0.1', control: tokenless, enabled: true });
assert.ok(tokenlessServer);
await once(tokenlessServer, 'listening');
const tokenlessAddress = tokenlessServer.address();
assert.ok(tokenlessAddress && typeof tokenlessAddress === 'object');
try {
  const tokenlessBase = `http://127.0.0.1:${tokenlessAddress.port}`;
  assert.equal((await fetch(`${tokenlessBase}/control/status`)).status, 200, 'status still works without a token');
  assert.equal((await fetch(`${tokenlessBase}/control/pause`, { method: 'POST', headers: { [CONTROL_TOKEN_HEADER]: 'x' } })).status, 503, 'mutations answer 503 without a token');
} finally {
  tokenlessServer.close();
}

// Without a control object the routes do not exist.
const plainServer = startHealthServer(() => health, { port: 0, host: '127.0.0.1', enabled: true });
assert.ok(plainServer);
await once(plainServer, 'listening');
const plainAddress = plainServer.address();
assert.ok(plainAddress && typeof plainAddress === 'object');
try {
  assert.equal((await fetch(`http://127.0.0.1:${plainAddress.port}/control/status`)).status, 404);
} finally {
  plainServer.close();
}

fs.rmSync(tokenRoot, { recursive: true, force: true });
console.log('health status and control API tests passed');
