import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getRemoteSupportCapabilities,
  handleRemoteSupportRequest,
  queryRuntimeLogs,
  redactSupportLogLine,
  type RemoteSupportContext,
} from '../src/support/remoteSupport.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-remote-support-'));
const oldLog = path.join(tempDir, 'runtime.log.1');
const currentLog = path.join(tempDir, 'runtime.log');

const context = (requestManagedUpgrade?: RemoteSupportContext['requestManagedUpgrade']): RemoteSupportContext => ({
  workerId: 'worker-1',
  workerVersion: '1.0.162',
  hardwareInfo: null,
  health: {},
  activeJobIds: ['job-in-setup', 'job-rendering'],
  activeActivityCount: 3,
  backgroundDownloadCount: 1,
  workflowCount: 1,
  loraCount: 0,
  requestManagedUpgrade,
});

try {
  assert.deepEqual(getRemoteSupportCapabilities(), {
    enabled: true,
    protocolVersion: 2,
    operations: ['snapshot', 'logs.query', 'upgrade'],
    maxLogLines: 200,
    maxLogResponseBytes: 192 * 1024,
    onDemandOnly: true,
    logResponsesRedacted: true,
    managedUpgrade: true,
  });

  fs.writeFileSync(oldLog, [
    '[INFO] worker booted',
    '[WARN] authorization=Bearer abc.def.ghi',
  ].join('\n'));
  fs.writeFileSync(currentLog, [
    '[INFO] render started prompt="private user text"',
    '[ERROR] CUDA out of memory api_key=super-secret',
    '[INFO] worker recovered',
  ].join('\n'));

  const redacted = redactSupportLogLine(
    'authorization=Bearer abc.def.ghi api_key=secret X-Amz-Signature=signature "prompt":"private user text"',
  );
  assert(!redacted.includes('abc.def.ghi'));
  assert(!redacted.includes('secret'));
  assert(!redacted.includes('private user text'));
  assert(!redacted.includes('=signature'));

  const redactedUrl = redactSupportLogLine(
    'https://alice:password@example.com/model?X-Amz-Credential=credential&X-Amz-Signature=signature&safe=value',
  );
  assert(!redactedUrl.includes('alice'));
  assert(!redactedUrl.includes('password'));
  assert(!redactedUrl.includes('credential'));
  assert(!redactedUrl.includes('signature'));
  assert(redactedUrl.includes('safe=value'));

  const redactedHeaders = redactSupportLogLine(
    'Authorization: Basic dXNlcjpwYXNzd29yZA== Cookie: session=secret; preference=safe-looking',
  );
  assert(!redactedHeaders.includes('dXNlcjpwYXNzd29yZA'));
  assert(!redactedHeaders.includes('session'));
  assert(!redactedHeaders.includes('preference'));

  const redactedAccessKey = redactSupportLogLine('AWS_ACCESS_KEY_ID=AKIAEXAMPLE');
  assert(!redactedAccessKey.includes('AKIAEXAMPLE'));

  const page = queryRuntimeLogs({ query: 'worker', limit: 1 }, [oldLog, currentLog]);
  assert.deepEqual(page.lines, ['[INFO] worker recovered']);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 1);

  const olderPage = queryRuntimeLogs({ query: 'worker', limit: 1, offset: 1 }, [oldLog, currentLog]);
  assert.deepEqual(olderPage.lines, ['[INFO] worker booted']);
  assert.equal(olderPage.hasMore, false);

  const errors = queryRuntimeLogs({ level: 'error' }, [oldLog, currentLog]);
  assert.equal((errors.lines as string[]).length, 1);
  assert(!(errors.lines as string[])[0].includes('super-secret'));
  // The bounded boot sink is the sole writer. Its raw input remains raw on
  // disk, while every owner-visible query is redacted in the worker.
  assert(fs.readFileSync(currentLog, 'utf8').includes('super-secret'));

  const now = Date.now();
  const malformedUpgrade = await handleRemoteSupportRequest({
    requestId: 'upgrade-invalid-0001',
    operation: 'upgrade',
    issuedAt: now,
    expiresAt: now + 10_000,
    params: {
      targetVersion: 'latest',
      targetDigest: 'not-a-digest',
    },
  }, context());
  assert.equal(malformedUpgrade.operation, 'upgrade');
  assert.equal(malformedUpgrade.ok, false);
  assert.equal(malformedUpgrade.error, 'Invalid support request');

  const staleUpgrade = await handleRemoteSupportRequest({
    requestId: 'upgrade-invalid-0002',
    operation: 'upgrade',
    issuedAt: now - 60_000,
    expiresAt: now + 10_000,
  }, context());
  assert.equal(staleUpgrade.operation, 'upgrade');
  assert.equal(staleUpgrade.ok, false);
  assert.equal(staleUpgrade.error, 'Invalid support request');

  let acceptedCalls = 0;
  const validUpgrade = {
    requestId: 'upgrade-request-1234',
    operation: 'upgrade' as const,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 10_000,
    params: {
      targetVersion: '1.0.163',
      targetDigest: `sha256:${'a'.repeat(64)}`,
    },
  };
  const accepted = await handleRemoteSupportRequest(
    validUpgrade,
    context(() => {
      acceptedCalls++;
      return true;
    }),
  );
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.result, { accepted: true, state: 'requested' });

  const replay = await handleRemoteSupportRequest(
    validUpgrade,
    context(() => {
      acceptedCalls++;
      return true;
    }),
  );
  assert.deepEqual(replay, accepted);
  assert.equal(acceptedCalls, 1, 'completed request IDs are replayed without repeating side effects');

  const unavailable = await handleRemoteSupportRequest({
    ...validUpgrade,
    requestId: 'upgrade-request-5678',
  }, context(() => false));
  assert.equal(unavailable.operation, 'upgrade');
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error, 'Support operation temporarily unavailable');

  console.log('remote support tests passed');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
