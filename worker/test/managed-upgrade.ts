import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkerActivityGate } from '../src/support/activityGate.js';
import { ManagedUpgradeCoordinator } from '../src/support/managedUpgrade.js';

const waitFor = async (predicate: () => boolean, message: string): Promise<void> => {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const writeJson = (filePath: string, value: object): void => {
  fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
};

const readJson = (filePath: string): Record<string, unknown> => (
  JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-managed-upgrade-'));
const hostPath = path.join(tempDir, 'host.json');
const requestPath = path.join(tempDir, 'request.json');
const commandPath = path.join(tempDir, 'command.json');
const ackPath = path.join(tempDir, 'ack.json');
const containerId = 'a'.repeat(64);
const checkerId = 'b'.repeat(64);
const targetDigest = `sha256:${'c'.repeat(64)}`;
const desiredImageId = `sha256:${'d'.repeat(64)}`;

try {
  const gate = new WorkerActivityGate();
  const startupActivity = gate.tryAcquireStartup('pre-admission-setup');
  const setupJob = gate.tryAcquireJob('job-in-setup');
  const renderJob = gate.tryAcquireJob('job-rendering');
  const backgroundDownload = gate.tryAcquireBackgroundDownload('background-model-download');
  const cachedVerification = gate.tryAcquireBackgroundDownload('startup-model-integrity-verification');
  assert(startupActivity && setupJob && renderJob && backgroundDownload && cachedVerification);
  assert.deepEqual(gate.snapshot().activeJobIds, ['job-in-setup', 'job-rendering']);
  assert.equal(gate.snapshot().activeActivityCount, 5);
  assert.equal(gate.snapshot().backgroundDownloadCount, 2);

  const readinessEvents: string[] = [];
  const availabilityEvents: boolean[] = [];
  const coordinator = new ManagedUpgradeCoordinator({
    activityGate: gate,
    controlDir: tempDir,
    pollIntervalMs: 5,
    nonce: () => 'e'.repeat(64),
    holdReadiness: () => {
      readinessEvents.push('held');
      return () => readinessEvents.push('released');
    },
    onAvailabilityChange: (available) => availabilityEvents.push(available),
  });
  assert.deepEqual(availabilityEvents, [false]);

  const now = Date.now();
  writeJson(hostPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    publishedAt: now,
    expiresAt: now + 60_000,
  });
  await waitFor(
    () => availabilityEvents.at(-1) === true,
    'immediate managed-upgrade availability notification',
  );

  assert.equal(coordinator.request({
    requestId: 'upgrade-request-1234',
    targetVersion: '1.0.163',
    targetDigest,
  }), true);
  assert.equal(availabilityEvents.at(-1), false, 'an active request immediately withdraws availability');
  const request = readJson(requestPath);
  assert.equal(request.targetVersion, '1.0.163');
  assert.equal(request.targetDigest, targetDigest);
  assert.equal(gate.snapshot().draining, false, 'request alone does not stop job admission');

  const betweenRequestAndDrain = gate.tryAcquireJob('job-between-request-and-drain');
  assert(betweenRequestAndDrain, 'jobs remain admissible until the updater proves the image is ready');

  writeJson(commandPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    nonce: request.nonce,
    targetVersion: request.targetVersion,
    targetDigest: request.targetDigest,
    action: 'drain',
    reason: 'unrecognized-reason',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    desiredImageId,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gate.snapshot().draining, false, 'an invalid upgrade command cannot close admission');

  writeJson(commandPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    nonce: request.nonce,
    targetVersion: request.targetVersion,
    targetDigest: request.targetDigest,
    action: 'drain',
    reason: 'image-changed',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    desiredImageId,
  });

  await waitFor(() => gate.snapshot().draining, 'atomic worker drain');
  assert.deepEqual(readinessEvents, ['held']);
  assert.equal(gate.tryAcquireJob('job-after-drain'), null, 'no job can enter after drain begins');
  assert.equal(fs.existsSync(ackPath), false, 'busy setup/render/download work prevents a drained ack');

  const cancellationActivity = gate.extendJobCleanup('job-in-setup');
  assert(cancellationActivity, 'an admitted job can extend its lease through cancellation verification');
  assert.equal(gate.cancelJob('job-in-setup'), true);
  assert.equal(setupJob.signal.aborted, true);
  setupJob.settle();
  assert.deepEqual(
    gate.snapshot().activeJobIds,
    ['job-rendering', 'job-between-request-and-drain', 'job-in-setup'],
    'the active job set retains cancelled setup work through cancellation verification',
  );
  assert.equal(fs.existsSync(ackPath), false, 'cancellation does not settle another job or background download');

  renderJob.settle();
  betweenRequestAndDrain.settle();
  assert.equal(fs.existsSync(ackPath), false, 'background downloads participate in the same drain');
  backgroundDownload.settle();
  assert.equal(
    fs.existsSync(ackPath),
    false,
    'post-health cached integrity verification remains lifecycle-visible until it settles',
  );
  cachedVerification.settle();
  assert.equal(fs.existsSync(ackPath), false, 'startup setup and warmup participate in the same drain');
  startupActivity.settle();
  assert.equal(fs.existsSync(ackPath), false, 'post-run cancellation verification retains job activity');
  fs.mkdirSync(ackPath);
  cancellationActivity.settle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert(fs.lstatSync(ackPath).isDirectory(), 'the first drained acknowledgement write was forced to fail');
  fs.rmSync(ackPath, { recursive: true });
  await waitFor(() => fs.existsSync(ackPath), 'drained acknowledgement');
  assert.equal(readJson(ackPath).state, 'drained');
  assert.deepEqual(readinessEvents, ['held']);

  writeJson(commandPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    nonce: '0'.repeat(64),
    targetVersion: request.targetVersion,
    targetDigest: request.targetDigest,
    action: 'cancel',
    reason: 'recreate-failed',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gate.snapshot().draining, false, 'a replaced command is treated as unavailable');
  assert.equal(readJson(ackPath).state, 'cancelled');
  assert.deepEqual(readinessEvents, ['held', 'released']);
  assert.equal(availabilityEvents.at(-1), true, 'request cleanup immediately restores availability');

  // Start a fresh owner request to exercise an explicitly authenticated
  // cancellation after a command-loss recovery.
  writeJson(hostPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    publishedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  assert.equal(coordinator.request({
    requestId: 'upgrade-request-5678',
    targetVersion: '1.0.163',
    targetDigest,
  }), true);
  assert.equal(availabilityEvents.at(-1), false);
  const secondRequest = readJson(requestPath);
  writeJson(commandPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    nonce: secondRequest.nonce,
    targetVersion: secondRequest.targetVersion,
    targetDigest: secondRequest.targetDigest,
    action: 'cancel',
    reason: 'recreate-failed',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  await waitFor(
    () => !fs.existsSync(requestPath)
      && fs.existsSync(ackPath)
      && readJson(ackPath).nonce === secondRequest.nonce,
    'authenticated cancellation acknowledgement',
  );
  assert.equal(gate.snapshot().draining, false);
  assert.equal(readJson(ackPath).state, 'cancelled');
  assert.equal(fs.existsSync(requestPath), false, 'only the matching cancelled request is cleared');
  assert.deepEqual(readinessEvents, ['held', 'released']);
  assert.equal(availabilityEvents.at(-1), true);
  const resumedJob = gate.tryAcquireJob('job-after-cancel');
  assert(resumedJob, 'service resumes after an authenticated cancellation');
  resumedJob.settle();
  coordinator.stop();
  assert.equal(availabilityEvents.at(-1), false, 'stopping the coordinator withdraws availability');

  // Periodic updater adoption uses a host-generated command without an owner
  // request. It follows the same drain protocol and never exits the worker.
  fs.rmSync(commandPath, { force: true });
  fs.rmSync(ackPath, { force: true });
  const periodicGate = new WorkerActivityGate();
  const periodicActivity = periodicGate.tryAcquireBackgroundDownload('periodic-download-race');
  assert(periodicActivity);
  const periodicEvents: string[] = [];
  const periodicCoordinator = new ManagedUpgradeCoordinator({
    activityGate: periodicGate,
    controlDir: tempDir,
    pollIntervalMs: 5,
    holdReadiness: () => {
      periodicEvents.push('held');
      return () => periodicEvents.push('released');
    },
  });
  writeJson(commandPath, {
    protocol: 2,
    containerId,
    service: 'comfy-worker-0',
    checkerId,
    nonce: 'f'.repeat(64),
    targetVersion: 'managed',
    targetDigest,
    action: 'drain',
    reason: 'image-changed',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    desiredImageId,
  });
  await waitFor(() => periodicGate.snapshot().draining, 'periodic managed drain');
  assert.equal(fs.existsSync(ackPath), false);
  periodicActivity.settle();
  await waitFor(
    () => fs.existsSync(ackPath) && readJson(ackPath).state === 'drained',
    'periodic drained acknowledgement',
  );

  fs.rmSync(commandPath);
  await waitFor(() => !periodicGate.snapshot().draining, 'expired/disappeared command release');
  assert.deepEqual(periodicEvents, ['held', 'released']);
  assert.equal(readJson(ackPath).state, 'cancelled');
  periodicCoordinator.stop();

  console.log('managed upgrade activity/drain tests passed');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
