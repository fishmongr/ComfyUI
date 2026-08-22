/**
 * Offline tests for the macOS Keychain credential fallback.
 *
 * API_KEY / NFT_TOKEN_ID always win; on macOS an unset value falls back to the
 * `com.sogni.worker` generic password written by `sogni-worker login`. The
 * `security` lookup is injected so no test depends on the host's Keychain.
 *
 * Run: npm run test:keychain-credentials
 */
import assert from 'node:assert/strict';

import {
  KEYCHAIN_ACCOUNTS,
  KEYCHAIN_LOOKUP_TIMEOUT_MS,
  KEYCHAIN_SERVICE,
  createKeychainReader,
  readKeychainPassword,
  type KeychainAccount,
  type KeychainCommandRunner,
} from '../src/utils/keychain.js';
import { loadConfig, missingApiKeyMessage, resolveCredentials } from '../src/config.js';

// ---------------------------------------------------------------------------
// readKeychainPassword: exact `security` invocation and failure handling
// ---------------------------------------------------------------------------
assert.equal(KEYCHAIN_SERVICE, 'com.sogni.worker');
assert.deepEqual(KEYCHAIN_ACCOUNTS, { apiKey: 'api-key', nftTokenId: 'nft-token-id' });
assert.equal(KEYCHAIN_LOOKUP_TIMEOUT_MS, 5_000);

const calls: Array<{ file: string; args: string[]; options: { timeout: number } }> = [];
const recordingRunner: KeychainCommandRunner = (file, args, options) => {
  calls.push({ file, args, options });
  return 'secret-from-keychain\n';
};

assert.equal(
  readKeychainPassword('api-key', { platform: 'darwin', run: recordingRunner }),
  'secret-from-keychain',
  'the trailing newline security -w prints is stripped',
);
assert.deepEqual(calls, [{
  file: 'security',
  args: ['find-generic-password', '-s', 'com.sogni.worker', '-a', 'api-key', '-w'],
  options: { timeout: 5_000 },
}], 'lookup is a generic-password read by service + account with a 5s timeout');

calls.length = 0;
readKeychainPassword('nft-token-id', { platform: 'darwin', run: recordingRunner });
assert.equal(calls[0]?.args[4], 'nft-token-id', 'the account follows -a');

calls.length = 0;
assert.equal(readKeychainPassword('api-key', { platform: 'linux', run: recordingRunner }), undefined);
assert.equal(readKeychainPassword('api-key', { platform: 'win32', run: recordingRunner }), undefined);
assert.equal(calls.length, 0, 'security is never executed off macOS');

const failingRunner: KeychainCommandRunner = () => {
  const error = new Error('Command failed: security find-generic-password') as Error & { stdout?: string; status?: number };
  error.status = 44;
  error.stdout = 'partial-secret';
  throw error;
};
assert.equal(
  readKeychainPassword('api-key', { platform: 'darwin', run: failingRunner }),
  undefined,
  'a missing item (exit 44), locked keychain or timeout all read as absent',
);
assert.equal(readKeychainPassword('api-key', { platform: 'darwin', run: () => '' }), undefined, 'empty output is absent');
assert.equal(readKeychainPassword('api-key', { platform: 'darwin', run: () => '  \n' }), undefined, 'whitespace-only output is absent');

// Real `security` binary against a service that cannot exist: absent, never a throw.
assert.equal(
  readKeychainPassword('api-key', { service: 'com.sogni.worker.test-does-not-exist' }),
  undefined,
  'a real lookup of a nonexistent item is absent on every platform',
);

const reader = createKeychainReader('darwin', recordingRunner);
calls.length = 0;
assert.equal(reader('api-key'), 'secret-from-keychain');
assert.equal(calls.length, 1);

// ---------------------------------------------------------------------------
// resolveCredentials: env wins, Keychain fallback only on darwin
// ---------------------------------------------------------------------------
const keychain = (account: KeychainAccount): string | undefined => {
  if (account === 'api-key') return 'kc-api';
  if (account === 'nft-token-id') return 'kc-nft';
  return undefined;
};
const keychainWithoutNft = (account: KeychainAccount): string | undefined =>
  (account === 'api-key' ? 'kc-api' : undefined);
const untouchableKeychain = (): string | undefined => {
  throw new Error('Keychain must not be consulted');
};

assert.deepEqual(
  resolveCredentials({ API_KEY: 'env-api', NFT_TOKEN_ID: 'env-nft' }, 'darwin', keychain),
  { apiKey: 'env-api', apiKeySource: 'env', nftTokenId: 'env-nft', nftTokenIdSource: 'env' },
  'environment always wins over the Keychain',
);
assert.deepEqual(
  resolveCredentials({ API_KEY: 'env-api', NFT_TOKEN_ID: 'env-nft' }, 'darwin', untouchableKeychain),
  { apiKey: 'env-api', apiKeySource: 'env', nftTokenId: 'env-nft', nftTokenIdSource: 'env' },
  'a fully configured environment never touches the Keychain',
);
assert.deepEqual(
  resolveCredentials({}, 'darwin', keychain),
  { apiKey: 'kc-api', apiKeySource: 'keychain', nftTokenId: 'kc-nft', nftTokenIdSource: 'keychain' },
  'unset env falls back to the Keychain on macOS',
);
assert.deepEqual(
  resolveCredentials({ API_KEY: '   ', NFT_TOKEN_ID: '' }, 'darwin', keychain),
  { apiKey: 'kc-api', apiKeySource: 'keychain', nftTokenId: 'kc-nft', nftTokenIdSource: 'keychain' },
  'blank env values count as unset',
);
assert.deepEqual(
  resolveCredentials({ API_KEY: ' env-api ' }, 'darwin', keychain),
  { apiKey: 'env-api', apiKeySource: 'env', nftTokenId: 'kc-nft', nftTokenIdSource: 'keychain' },
  'sources are resolved independently per credential and env values are trimmed',
);
assert.deepEqual(
  resolveCredentials({}, 'darwin', keychainWithoutNft),
  { apiKey: 'kc-api', apiKeySource: 'keychain', nftTokenId: '', nftTokenIdSource: 'none' },
  'the NFT token id stays optional: relaxed Mac workers never need one',
);
assert.deepEqual(
  resolveCredentials({ API_KEY: 'env-api' }, 'linux', untouchableKeychain),
  { apiKey: 'env-api', apiKeySource: 'env', nftTokenId: '', nftTokenIdSource: 'none' },
  'Linux never consults the Keychain, even for the optional NFT token id',
);

assert.throws(
  () => resolveCredentials({}, 'linux', untouchableKeychain),
  (error: unknown) => error instanceof Error && error.message === 'API_KEY is required',
  'off macOS the historical error text is preserved and the Keychain is not consulted',
);
assert.throws(
  () => resolveCredentials({}, 'win32', untouchableKeychain),
  (error: unknown) => error instanceof Error && error.message === 'API_KEY is required',
);
assert.throws(
  () => resolveCredentials({}, 'darwin', () => undefined),
  /API_KEY is required: set API_KEY or run `sogni-worker login` to store your Sogni API key in the macOS Keychain \(service com\.sogni\.worker\)/,
  'on macOS a missing key points at the login CLI',
);
assert.throws(
  () => resolveCredentials({ API_KEY: '' }, 'darwin', () => undefined),
  /sogni-worker login/,
  'a blank API_KEY with no Keychain entry is still missing',
);

assert.equal(missingApiKeyMessage('linux'), 'API_KEY is required');
assert.match(missingApiKeyMessage('darwin'), /sogni-worker login/);

// ---------------------------------------------------------------------------
// loadConfig surfaces the resolved sources
// ---------------------------------------------------------------------------
const originalApiKey = process.env.API_KEY;
const originalNftTokenId = process.env.NFT_TOKEN_ID;
try {
  process.env.API_KEY = 'test-key';
  process.env.NFT_TOKEN_ID = 'nft-1';
  delete process.env.SOGNI_WORKER_NETWORK;
  delete process.env.COMFY_PLATFORM;
  const fromEnv = loadConfig();
  assert.equal(fromEnv.apiKey, 'test-key');
  assert.equal(fromEnv.apiKeySource, 'env');
  assert.equal(fromEnv.nftTokenId, 'nft-1');
  assert.equal(fromEnv.nftTokenIdSource, 'env');

  delete process.env.NFT_TOKEN_ID;
  const withoutNft = loadConfig();
  assert.equal(withoutNft.apiKeySource, 'env');
  // On a Mac with a real `com.sogni.worker` entry this legitimately resolves
  // from the Keychain; everywhere else it is absent.
  assert.ok(
    withoutNft.nftTokenIdSource === 'none' || (process.platform === 'darwin' && withoutNft.nftTokenIdSource === 'keychain'),
    `unexpected NFT token id source ${withoutNft.nftTokenIdSource}`,
  );
  if (withoutNft.nftTokenIdSource === 'none') assert.equal(withoutNft.nftTokenId, '');

  if (process.platform !== 'darwin') {
    delete process.env.API_KEY;
    assert.throws(() => loadConfig(), /^Error: API_KEY is required$/);
  }
} finally {
  if (originalApiKey === undefined) delete process.env.API_KEY; else process.env.API_KEY = originalApiKey;
  if (originalNftTokenId === undefined) delete process.env.NFT_TOKEN_ID; else process.env.NFT_TOKEN_ID = originalNftTokenId;
}

console.log('Keychain credential tests passed');
