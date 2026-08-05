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

await testReadinessHoldFencesAuthentication();
await testConnectionGenerationInvalidatesPreRunWork();
await testDisconnectCancellationCoalescesAndUsesShortTimeout();

console.log('=== socket disconnect readiness tests: ALL PASSED ===');
