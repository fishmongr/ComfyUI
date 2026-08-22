import { JobRunner } from '../src/jobRunner.js';
import { ConnectionWorkFence } from '../src/sogni/connectionWorkFence.js';
import { SogniClient } from '../src/sogni/client.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function testReadinessHoldFencesAuthentication(): Promise<void> {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const client = Object.create(SogniClient.prototype) as any;
  client.readinessSessionId = '123e4567-e89b-42d3-a456-426614174000';
  client.readinessHolds = new Map<number, string>();
  client.nextReadinessHoldId = 1;
  client.send = (type: string, payload: Record<string, unknown>) => sent.push({ type, payload });

  const release = client.holdJobReadiness('old connection cleanup');
  client.readyToAcceptJobs(true, 'authenticated', {
    postDisconnectCleanupComplete: true,
  });

  assert(sent.at(-1)?.payload.ready === false, 'authentication cannot override a disconnect hold');
  assert(sent.at(-1)?.payload.postDisconnectCleanupComplete === undefined, 'held readiness carries no cleanup proof');

  release('old connection cleanup complete', {
    postDisconnectCleanupComplete: true,
  });
  assert(sent.at(-1)?.payload.ready === true, 'the final hold release restores readiness');
  assert(sent.at(-1)?.payload.postDisconnectCleanupComplete === true, 'the release carries typed cleanup proof');
  assert(sent.at(-1)?.payload.readinessSessionId === client.readinessSessionId, 'cleanup proof is bound to this worker process session');

  const messageCount = sent.length;
  release('duplicate release', { postDisconnectCleanupComplete: true });
  assert(sent.length === messageCount, 'readiness hold release is idempotent');
}

async function testHeldCleanupEvidenceIsCarriedToTheFinalRelease(): Promise<void> {
  // A local control-API pause is a readiness hold that can outlive a socket
  // (re)connect. The socket parks a worker until it sees cleanup evidence once
  // per connection, so evidence suppressed by the pause must ride on whichever
  // release finally publishes ready=true.
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const client = Object.create(SogniClient.prototype) as any;
  client.readinessSessionId = '123e4567-e89b-42d3-a456-426614174000';
  client.readinessHolds = new Map<number, string>();
  client.nextReadinessHoldId = 1;
  client.send = (type: string, payload: Record<string, unknown>) => sent.push({ type, payload });

  const resume = client.holdJobReadiness('paused by local control API');
  assert(sent.at(-1)?.payload.ready === false, 'pausing parks the worker');
  assert(sent.at(-1)?.payload.reason === 'paused by local control API', 'the socket sees the pause reason');

  client.readyToAcceptJobs(true, 'authenticated', { postDisconnectCleanupComplete: true });
  assert(sent.at(-1)?.payload.ready === false, 'authentication cannot override a pause');
  assert(sent.at(-1)?.payload.postDisconnectCleanupComplete === undefined, 'held readiness carries no cleanup proof');

  const releaseCleanup = client.holdJobReadiness('post-disconnect cleanup in progress');
  const beforeCleanupRelease = sent.length;
  releaseCleanup('post-disconnect cleanup complete', { postDisconnectCleanupComplete: true });
  assert(sent.length === beforeCleanupRelease, 'releasing the cleanup hold while paused publishes nothing');

  resume('resumed by local control API');
  assert(sent.at(-1)?.payload.ready === true, 'resume restores readiness');
  assert(sent.at(-1)?.payload.postDisconnectCleanupComplete === true, 'resume carries the suppressed cleanup proof');
  assert(sent.at(-1)?.payload.readinessSessionId === client.readinessSessionId, 'carried proof is bound to this session');

  client.readyToAcceptJobs(true, 'abort complete');
  assert(sent.at(-1)?.payload.ready === true);
  assert(sent.at(-1)?.payload.postDisconnectCleanupComplete === undefined, 'carried proof is consumed by the first publish');
}

async function testConnectionGenerationInvalidatesPreRunWork(): Promise<void> {
  const fence = new ConnectionWorkFence();
  const oldWork = fence.accept();
  const closed = fence.closeCurrentGeneration();
  const newWork = fence.accept();
  let closedSettled = false;
  void closed.settled.then(() => {
    closedSettled = true;
  });

  await nextTurn();
  assert(!oldWork.isCurrent(), 'work accepted by the closed connection is stale');
  assert(newWork.isCurrent(), 'work accepted after close belongs to the replacement generation');
  assert(!closedSettled, 'disconnect cleanup waits for every old accepted pipeline');

  oldWork.settle();
  await closed.settled;
  assert(closedSettled, 'closed generation settles after its old pipeline exits');
  assert(newWork.isCurrent(), 'settling old work cannot invalidate replacement work');
  newWork.settle();
}

async function testDisconnectCancellationCoalescesAndUsesShortTimeout(): Promise<void> {
  let finishCancellation!: () => void;
  const cancellation = new Promise<void>((resolve) => {
    finishCancellation = resolve;
  });
  const calls: unknown[][] = [];
  const runner = Object.create(JobRunner.prototype) as any;
  runner.activeJobs = new Map([['job-1', {}]]);
  runner.disconnectCancellation = null;
  runner.cancel = (...args: unknown[]) => {
    calls.push(args);
    return cancellation;
  };

  const first = runner.cancelAllDueToDisconnect();
  const second = runner.cancelAllDueToDisconnect();
  await nextTurn();

  assert(calls.length === 1, 'overlapping disconnects share one cancellation');
  assert((calls[0][4] as { interruptTimeoutMs?: number }).interruptTimeoutMs === 15000, 'disconnect interrupt is capped at 15 seconds');

  finishCancellation();
  await Promise.all([first, second]);
  assert(runner.disconnectCancellation === null, 'coalesced cancellation state clears after settlement');
}

async function testSocketCloseDispositionMatrix(): Promise<void> {
  const runClose = async (code: number): Promise<string[]> => {
    const actions: string[] = [];
    const client = Object.create(SogniClient.prototype) as any;
    client.pingTimer = null;
    client.supportHealthTimer = null;
    client.shutdownHandler = async (reason: string, exitCode: number) => {
      actions.push(`shutdown:${exitCode}:${reason}`);
    };
    client.emit = (event: string) => {
      actions.push(`emit:${event}`);
      return true;
    };
    client.scheduleReconnect = () => actions.push('reconnect');

    client.handleSocketClose(code, 'test close');
    await nextTurn();
    return actions;
  };

  assert(
    (await runClose(4009)).join('|') === 'shutdown:0:socket requested version upgrade',
    '4009 has one coordinated shutdown owner and preserves the clean upgrade exit code',
  );
  assert(
    (await runClose(4021)).join('|') === 'shutdown:102:socket authentication failed',
    '4021 has one coordinated shutdown owner and preserves the authentication exit code',
  );
  assert(
    (await runClose(4059)).join('|') === 'shutdown:2:fatal socket close code 4059',
    'other fatal application closes have one coordinated shutdown owner and preserve exit code 2',
  );
  assert(
    (await runClose(1006)).join('|') === 'emit:close|reconnect',
    'transport close 1006 uses generic disconnect cleanup followed by reconnect',
  );
  assert(
    (await runClose(4019)).join('|') === 'emit:close|reconnect',
    'application close 4019 remains explicitly recoverable',
  );
}

async function testFatalCloseRunsExactlyOneRunnerCancellationPath(): Promise<void> {
  let shutdownCancellations = 0;
  let disconnectCancellations = 0;
  const exits: number[] = [];
  const runner = Object.create(JobRunner.prototype) as any;
  runner.cancelAllForShutdown = async () => {
    shutdownCancellations++;
  };
  runner.cancelAllDueToDisconnect = async () => {
    disconnectCancellations++;
  };
  const client = Object.create(SogniClient.prototype) as any;
  client.pingTimer = null;
  client.supportHealthTimer = null;
  client.scheduleReconnect = () => {
    throw new Error('fatal close attempted to reconnect');
  };
  client.on('close', () => {
    void runner.cancelAllDueToDisconnect();
  });
  client.setShutdownHandler(async (_reason: string, exitCode: number) => {
    await runner.cancelAllForShutdown();
    exits.push(exitCode);
  });

  client.handleSocketClose(4021, 'invalid credentials');
  await nextTurn();

  assert(shutdownCancellations === 1, 'fatal close invokes main-style runner shutdown cancellation once');
  assert(disconnectCancellations === 0, 'fatal close never invokes generic disconnect cancellation');
  assert(exits.length === 1 && exits[0] === 102, 'fatal close reaches exactly one intended process exit');
}

async function testAvailabilityTransitionReusesHeavyHealthSnapshot(): Promise<void> {
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const client = Object.create(SogniClient.prototype) as any;
  client.lastSupportHealth = {
    protocolVersion: 2,
    managedUpgradeAvailable: false,
    gpu: { sentinel: 'heavy-snapshot-preserved' },
  };
  client.send = (type: string, payload: Record<string, unknown>) => sent.push({ type, payload });

  client.notifyManagedUpgradeAvailability(true);
  assert(sent.length === 1, 'availability transition is sent immediately');
  assert(sent[0].type === 'workerModelsChange', 'availability uses the backward-compatible model-change envelope');
  const supportHealth = sent[0].payload.supportHealth as Record<string, unknown>;
  assert(supportHealth.managedUpgradeAvailable === true, 'availability transition carries the new state');
  assert(
    (supportHealth.gpu as Record<string, unknown>).sentinel === 'heavy-snapshot-preserved',
    'availability transition reuses rather than recollects the heavy health snapshot',
  );

  client.notifyManagedUpgradeAvailability(true);
  assert(sent.length === 1, 'duplicate availability state is not re-sent');
}

await testReadinessHoldFencesAuthentication();
await testHeldCleanupEvidenceIsCarriedToTheFinalRelease();
await testConnectionGenerationInvalidatesPreRunWork();
await testDisconnectCancellationCoalescesAndUsesShortTimeout();
await testSocketCloseDispositionMatrix();
await testFatalCloseRunsExactlyOneRunnerCancellationPath();
await testAvailabilityTransitionReusesHeavyHealthSnapshot();

console.log('=== socket disconnect readiness tests: ALL PASSED ===');
