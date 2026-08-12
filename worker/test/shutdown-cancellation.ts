import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JobRunner } from '../src/jobRunner.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function testSignalOwnership(): Promise<void> {
  const downloadManagerPath = fileURLToPath(new URL('../src/models/downloadManager.ts', import.meta.url));
  const mainPath = fileURLToPath(new URL('../src/main/index.ts', import.meta.url));
  const downloadManagerSource = fs.readFileSync(downloadManagerPath, 'utf8');
  const mainSource = fs.readFileSync(mainPath, 'utf8');

  assert(!/process\.on\(['"]SIG(?:INT|TERM)['"]/.test(downloadManagerSource), 'download manager does not own termination signals');
  assert((mainSource.match(/process\.on\(['"]SIGINT['"]/g) || []).length === 1, 'main owns exactly one SIGINT handler');
  assert((mainSource.match(/process\.on\(['"]SIGTERM['"]/g) || []).length === 1, 'main owns exactly one SIGTERM handler');
}

async function testCancellationReadinessBarrier(): Promise<void> {
  const events: string[] = [];
  let settleRun!: () => void;
  const runSettled = new Promise<void>((resolve) => {
    settleRun = resolve;
  });

  const activeJob = {
    job: {
      jobID: 'job-cancel-race',
      imageId: 'image-cancel-race',
      workflowId: 'krea2_identity_edit_sogni_v0_3_alpha',
      clientParams: {},
      sentInitiatingModel: false,
    },
    session: {
      interruptAndWaitForReady: async () => true,
    },
    timings: {},
    startTime: Date.now(),
    lastStep: 0,
    sentJobStart: true,
    cancelled: false,
    nsfwFailure: false,
    seed: 0,
    steps: 10,
    previewsEnabled: false,
    lastPreviewUploadTime: 0,
    nsfwPreviewsDetected: false,
    previewUploadedPendingNotification: false,
    etaState: null,
    lastComfyActivityMs: Date.now(),
    gpuBaseline: null,
    completionAbort: new AbortController(),
    runSettled,
    resolveRunSettled: settleRun,
  };

  const runner = Object.create(JobRunner.prototype) as JobRunner & Record<string, unknown>;
  Object.assign(runner, {
    activeJobs: new Map([[activeJob.job.jobID, activeJob]]),
    sharedSession: {
      clearListeners: () => undefined,
      getQueueStatus: async () => ({ running: 0, pending: 0 }),
      unloadModels: async () => undefined,
    },
    config: { isRemoteComfy: true },
    sogniSocket: {
      readyToAcceptJobs: (ready: boolean) => events.push(`ready:${ready}`),
      jobResult: () => events.push('jobResult'),
      jobError: () => events.push('jobError'),
      jobCompleted: () => events.push('jobCompleted'),
    },
    stopRenderWatchdog: () => undefined,
  });

  let cancelResolved = false;
  const cancelPromise = runner.cancel(activeJob.job.jobID, true, false, 'test cancellation')
    .then(() => { cancelResolved = true; });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert(events.includes('ready:false'), 'cancellation immediately disables assignment');
  assert(!events.includes('ready:true'), 'readiness stays false while run() is still unwinding');
  assert(!cancelResolved, 'cancel() waits for the run() finally boundary');

  settleRun();
  await cancelPromise;
  assert(events.at(-1) === 'ready:true', 'readiness resumes only after run() settles');
}

await testSignalOwnership();
await testCancellationReadinessBarrier();
console.log('=== shutdown and cancellation coordination test: PASSED ===');
