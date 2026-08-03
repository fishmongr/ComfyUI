import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

export const DEFAULT_WORKER_IDENTITY_PATH = '/data/serverConfig.json';

type WorkerIdentityConfig = {
  uuid: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function errorDetails(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = errorCode(error);
  return code ? `${code}: ${error.message}` : error.message;
}

function readWorkerId(identityPath: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(identityPath, 'utf8');
  } catch (error) {
    throw new Error(
      `Failed to read persistent worker identity at ${identityPath}: ${errorDetails(error)}`,
      { cause: error },
    );
  }

  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Persistent worker identity at ${identityPath} is not valid JSON`, { cause: error });
  }

  const uuid = (config as Partial<WorkerIdentityConfig> | null)?.uuid;
  if (typeof uuid !== 'string' || !UUID_PATTERN.test(uuid)) {
    throw new Error(`Persistent worker identity at ${identityPath} does not contain a valid UUID`);
  }

  return uuid;
}

/**
 * Load the worker's stable Sogni app ID from its persistent data volume.
 *
 * A new UUID is created only when the identity file does not exist. Invalid,
 * unreadable, or unwritable state is fatal: silently replacing an identity
 * would make one physical worker appear as a new worker after every restart.
 */
export function loadOrCreateWorkerId(identityPath = DEFAULT_WORKER_IDENTITY_PATH): string {
  try {
    return readWorkerId(identityPath);
  } catch (error) {
    if (errorCode((error as Error).cause) !== 'ENOENT') {
      throw error;
    }
  }

  const uuid = randomUUID().toUpperCase();
  const serialized = JSON.stringify({ uuid } satisfies WorkerIdentityConfig);

  try {
    fs.writeFileSync(identityPath, serialized, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    // Another process sharing the volume may have won the first-start race.
    if (errorCode(error) === 'EEXIST') {
      return readWorkerId(identityPath);
    }
    throw new Error(
      `Failed to create persistent worker identity at ${identityPath}: ${errorDetails(error)}`,
      { cause: error },
    );
  }

  // Read back what was persisted so startup never proceeds with an identity
  // that is only present in memory.
  return readWorkerId(identityPath);
}
