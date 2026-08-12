import { JobRunner } from '../src/jobRunner.js';
import { JobQueue } from '../src/jobQueue.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function withTimeout(promise: Promise<void>, message: string): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`ASSERT FAILED: ${message}`)), 1000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function testAwaitCompletionHasDeterministicCancellationSignal(): Promise<void> {
  let promptHandlers: Record<string, () => void> | undefined;
  const runner = Object.create(JobRunner.prototype) as {
    awaitCompletion: (activeJob: Record<string, unknown>) => Promise<void>;
  };
  const completionAbort = new AbortController();
  const activeJob = {
    session: {
      watchPrompt: (_promptId: string, handlers: Record<string, () => void>) => {
        promptHandlers = handlers;
      },
    },
    promptId: 'prompt-1',
    job: {
      jobID: 'job-1',
      imageId: 'image-1',
      workflowId: 'z_image_turbo_bf16',
    },
    previewsEnabled: false,
    lastStep: 0,
    steps: 1,
    etaState: null,
    completionAbort,
    cancelled: true,
  };

  let completed = false;
  let nextJobStarted = false;
  const queue = new JobQueue(1);
  let resolveNextJob!: () => void;
  const nextJob = new Promise<void>((resolve) => {
    resolveNextJob = resolve;
  });
  queue.enqueue(async () => {
    await runner.awaitCompletion(activeJob);
    completed = true;
  });
  queue.enqueue(async () => {
    nextJobStarted = true;
    resolveNextJob();
  });
  await nextTurn();

  assert(promptHandlers !== undefined, 'prompt listeners were registered');
  assert(!completed, 'missing ComfyUI terminal event leaves completion pending before cancellation settles');
  assert(!nextJobStarted, 'the next queued job remains blocked before cancellation settles');

  completionAbort.abort();
  await withTimeout(nextJob, 'the next queued job did not start after cancellation settled');
  assert(completed, 'cancellation signal releases the waiting job queue task');
  assert(nextJobStarted, 'the next queued job starts after cancellation settles');
}

async function testCancellationDuringPromptSubmissionStopsLatePrompt(): Promise<void> {
  const completionAbort = new AbortController();
  completionAbort.abort();
  let interruptCalls = 0;
  let watchCalls = 0;
  const runner = Object.create(JobRunner.prototype) as {
    awaitCompletion: (activeJob: Record<string, unknown>) => Promise<void>;
  };
  const activeJob = {
    session: {
      interruptAndWaitForReady: async () => {
        interruptCalls++;
        return true;
      },
      watchPrompt: () => {
        watchCalls++;
      },
    },
    promptId: 'prompt-late',
    job: {
      jobID: 'job-late',
      imageId: 'image-late',
      workflowId: 'z_image_turbo_bf16',
    },
    completionAbort,
  };

  await runner.awaitCompletion(activeJob);
  assert(interruptCalls === 1, 'a prompt submitted after the first cancellation interrupt is stopped');
  assert(watchCalls === 0, 'an already-cancelled prompt does not install terminal-event listeners');
}

async function testUnexpectedExecutionInterruptIsNotSuccessfulCompletion(): Promise<void> {
  let promptHandlers: Record<string, () => void> | undefined;
  const runner = Object.create(JobRunner.prototype) as {
    awaitCompletion: (activeJob: Record<string, unknown>) => Promise<void>;
  };
  const activeJob = {
    session: {
      watchPrompt: (_promptId: string, handlers: Record<string, () => void>) => {
        promptHandlers = handlers;
      },
    },
    promptId: 'prompt-interrupted',
    job: {
      jobID: 'job-interrupted',
      imageId: 'image-interrupted',
      workflowId: 'minimax-h3-fl2va-fp8_flf2v_turbo',
    },
    previewsEnabled: false,
    lastStep: 1,
    steps: 4,
    etaState: null,
    completionAbort: new AbortController(),
    cancelled: false,
  };

  const completion = runner.awaitCompletion(activeJob);
  await nextTurn();
  assert(promptHandlers !== undefined, 'prompt listeners were registered for the interrupted job');

  promptHandlers.onInterrupted();

  let rejection: Error | undefined;
  try {
    await completion;
  } catch (error) {
    rejection = error as Error;
  }

  assert(rejection !== undefined, 'an unexpected execution_interrupted event rejects completion');
  assert(
    rejection.message === 'ComfyUI execution interrupted for job job-interrupted',
    'the interrupt rejection identifies the affected job',
  );
}

async function testCoordinatedCancellationInterruptStillUnwindsCleanly(): Promise<void> {
  let promptHandlers: Record<string, () => void> | undefined;
  const runner = Object.create(JobRunner.prototype) as {
    awaitCompletion: (activeJob: Record<string, unknown>) => Promise<void>;
  };
  const activeJob = {
    session: {
      watchPrompt: (_promptId: string, handlers: Record<string, () => void>) => {
        promptHandlers = handlers;
      },
    },
    promptId: 'prompt-cancelled',
    job: {
      jobID: 'job-cancelled',
      imageId: 'image-cancelled',
      workflowId: 'minimax-h3-fl2va-fp8_flf2v_turbo',
    },
    previewsEnabled: false,
    lastStep: 1,
    steps: 4,
    etaState: null,
    completionAbort: new AbortController(),
    cancelled: true,
  };

  const completion = runner.awaitCompletion(activeJob);
  await nextTurn();
  assert(promptHandlers !== undefined, 'prompt listeners were registered for the cancelled job');

  promptHandlers.onInterrupted();
  await withTimeout(completion, 'coordinated cancellation did not release awaitCompletion');
}

async function testCancelReleasesOnlyAfterComfyStops(): Promise<void> {
  let finishInterrupt: ((value: boolean) => void) | undefined;
  const interruptFinished = new Promise<boolean>((resolve) => {
    finishInterrupt = resolve;
  });
  const completionAbort = new AbortController();
  const activeJob = {
    job: { jobID: 'job-2', imageId: 'image-2' },
    session: { interruptAndWaitForReady: () => interruptFinished },
    timings: {},
    lastStep: 3,
    steps: 10,
    cancelled: false,
    nsfwFailure: false,
    seed: 123,
    etaState: null,
    completionAbort,
    gpuBaseline: null,
  };
  const runner = Object.create(JobRunner.prototype) as Record<string, unknown>;
  runner.activeJobs = new Map([['job-2', activeJob]]);
  runner.sharedSession = {
    clearListeners: () => {},
    getQueueStatus: async () => ({ running: 0, pending: 0 }),
    unloadModels: async () => {},
  };
  runner.config = { isRemoteComfy: true };
  runner.sogniSocket = {
    readyToAcceptJobs: () => {},
    jobResult: () => {},
    jobError: () => {},
    jobCompleted: () => {},
  };
  runner.ensureJobStartedSent = () => {};

  const cancellation = (runner.cancel as (
    jobId: string,
    userCanceled: boolean,
    skipNotifications: boolean,
    reason: string,
  ) => Promise<void>)('job-2', true, false, 'artist cancelled');
  await nextTurn();

  assert(!completionAbort.signal.aborted, 'queue remains blocked while ComfyUI is still stopping');
  assert(finishInterrupt !== undefined, 'interrupt completion control was initialized');
  finishInterrupt(true);
  await cancellation;
  assert(completionAbort.signal.aborted, 'queue is released once ComfyUI confirms it stopped');
}

await testAwaitCompletionHasDeterministicCancellationSignal();
await testCancellationDuringPromptSubmissionStopsLatePrompt();
await testUnexpectedExecutionInterruptIsNotSuccessfulCompletion();
await testCoordinatedCancellationInterruptStillUnwindsCleanly();
await testCancelReleasesOnlyAfterComfyStops();

console.log('=== job cancellation queue tests: ALL PASSED ===');
