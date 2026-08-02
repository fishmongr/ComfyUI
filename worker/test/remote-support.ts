import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getRemoteSupportCapabilities,
  queryRuntimeLogs,
  redactSupportLogLine,
} from '../src/support/remoteSupport.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-remote-support-'));
const oldLog = path.join(tempDir, 'runtime.log.1');
const currentLog = path.join(tempDir, 'runtime.log');

try {
  assert.deepEqual(getRemoteSupportCapabilities(), {
    enabled: true,
    protocolVersion: 1,
    operations: ['snapshot', 'logs.query'],
    maxLogLines: 200,
    maxLogResponseBytes: 192 * 1024,
    onDemandOnly: true,
    redactedAtSource: true,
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

  console.log('remote support tests passed');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
