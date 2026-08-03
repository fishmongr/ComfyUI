/**
 * Offline regression tests for stable worker identity persistence.
 *
 * Run: npm run test:worker-identity
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadOrCreateWorkerId } from '../src/sogni/workerIdentity.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function captureError(operation: () => unknown): Error | undefined {
  try {
    operation();
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

function main(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sogni-worker-identity-'));

  try {
    const identityPath = path.join(root, 'serverConfig.json');
    const firstId = loadOrCreateWorkerId(identityPath);
    const persisted = JSON.parse(fs.readFileSync(identityPath, 'utf8')) as { uuid?: string };

    assert(firstId === persisted.uuid, 'the returned app ID is the value persisted to disk');
    assert(/^[0-9A-F-]{36}$/.test(firstId), 'a fresh app ID is an uppercase UUID');
    assert(loadOrCreateWorkerId(identityPath) === firstId, 'container restarts reuse the persisted app ID');
    console.log('✓ a fresh worker identity is persisted and reused');

    const invalidJsonPath = path.join(root, 'invalid-json.json');
    fs.writeFileSync(invalidJsonPath, '{not-json');
    const invalidJsonError = captureError(() => loadOrCreateWorkerId(invalidJsonPath));
    assert(invalidJsonError?.message.includes('not valid JSON'), 'invalid JSON fails startup loudly');
    assert(fs.readFileSync(invalidJsonPath, 'utf8') === '{not-json', 'invalid identity state is not replaced');

    const invalidUuidPath = path.join(root, 'invalid-uuid.json');
    fs.writeFileSync(invalidUuidPath, JSON.stringify({ uuid: 'ephemeral-worker' }));
    const invalidUuidError = captureError(() => loadOrCreateWorkerId(invalidUuidPath));
    assert(invalidUuidError?.message.includes('does not contain a valid UUID'), 'invalid UUIDs fail startup loudly');

    const missingVolumePath = path.join(root, 'missing-volume', 'serverConfig.json');
    const missingVolumeError = captureError(() => loadOrCreateWorkerId(missingVolumePath));
    assert(missingVolumeError?.message.includes('Failed to create'), 'a missing persistent volume fails startup');
    assert(!fs.existsSync(path.dirname(missingVolumePath)), 'identity loading does not create an ephemeral fallback directory');
    console.log('✓ corrupt or unavailable persistence fails without replacing worker identity');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
