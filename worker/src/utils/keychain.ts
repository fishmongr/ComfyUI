import { execFileSync } from 'node:child_process';

/**
 * macOS Keychain lookup for worker credentials.
 *
 * The native macOS worker has no Docker env file to hold API_KEY, so the
 * `sogni-worker login` CLI stores the Sogni API key (and an optional NFT token
 * id) as generic passwords under one service name. The worker reads them back
 * with the system `security` binary when the matching env var is unset.
 *
 * Secret values are returned to the caller and never logged, echoed into an
 * error, or written anywhere else.
 */
export const KEYCHAIN_SERVICE = 'com.sogni.worker';

export const KEYCHAIN_ACCOUNTS = {
  apiKey: 'api-key',
  nftTokenId: 'nft-token-id',
} as const;

export type KeychainAccount = (typeof KEYCHAIN_ACCOUNTS)[keyof typeof KEYCHAIN_ACCOUNTS];

/** Upper bound on one `security` call so a locked/prompting Keychain cannot hang boot. */
export const KEYCHAIN_LOOKUP_TIMEOUT_MS = 5_000;

/** Runs a command and returns its stdout; throws on any failure. Injected by tests. */
export type KeychainCommandRunner = (
  file: string,
  args: string[],
  options: { timeout: number },
) => string;

/** Reads one account's secret from the Keychain; undefined when absent or unreadable. */
export type KeychainReader = (account: KeychainAccount) => string | undefined;

export interface KeychainLookupOptions {
  service?: string;
  platform?: NodeJS.Platform;
  run?: KeychainCommandRunner;
}

function runSecurityCommand(file: string, args: string[], options: { timeout: number }): string {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: options.timeout,
    // stderr is discarded: `security` prints the item name there on failure and
    // we never want any part of a lookup to reach the logs.
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    maxBuffer: 64 * 1024,
  });
}

/**
 * Resolve a generic password from the login Keychain.
 *
 * Every failure mode — not macOS, no `security` binary, item missing (exit 44),
 * Keychain locked, timeout, empty value — is reported as "absent" so the
 * caller can fall through to its own error message. The secret is trimmed
 * because `security -w` terminates it with a newline.
 */
export function readKeychainPassword(
  account: KeychainAccount,
  options: KeychainLookupOptions = {},
): string | undefined {
  const {
    service = KEYCHAIN_SERVICE,
    platform = process.platform,
    run = runSecurityCommand,
  } = options;
  if (platform !== 'darwin') return undefined;

  try {
    const output = run(
      'security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { timeout: KEYCHAIN_LOOKUP_TIMEOUT_MS },
    );
    const value = typeof output === 'string' ? output.trim() : '';
    return value === '' ? undefined : value;
  } catch {
    // Deliberately swallowed without inspection: the thrown error carries the
    // child's stdout, which is the secret on a partial read.
    return undefined;
  }
}

export function createKeychainReader(
  platform: NodeJS.Platform = process.platform,
  run?: KeychainCommandRunner,
): KeychainReader {
  return (account) => readKeychainPassword(account, { platform, run });
}
