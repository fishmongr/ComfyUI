/**
 * Offline tests for the free-disk reserve default.
 *
 * Apple Silicon swaps to the boot volume that also holds the models, so a
 * full disk takes swap down with it (kernel panic "LOW swap space",
 * 2026-08-20). macOS therefore reserves max(20, RAM + 20) GB by default;
 * MIN_FREE_DISK_GB still overrides everywhere.
 *
 * Run: npm run test:disk-reserve
 */
import assert from 'node:assert/strict';

import {
  DEFAULT_MIN_FREE_DISK_GB,
  defaultMinFreeDiskGB,
  describeMinFreeDiskReserve,
  gbToBytes,
  getMinFreeDiskBytes,
  resolveMinFreeDiskReserve,
} from '../src/utils/disk.js';

const GiB = 1024 * 1024 * 1024;

assert.equal(DEFAULT_MIN_FREE_DISK_GB, 20);

// Platform default
assert.equal(defaultMinFreeDiskGB('linux', 64 * GiB), 20, 'Linux keeps the flat reserve regardless of RAM');
assert.equal(defaultMinFreeDiskGB('win32', 128 * GiB), 20, 'Windows keeps the flat reserve regardless of RAM');
assert.equal(defaultMinFreeDiskGB('darwin', 64 * GiB), 84, 'macOS reserves RAM + 20GB');
assert.equal(defaultMinFreeDiskGB('darwin', 16 * GiB), 36);
assert.equal(defaultMinFreeDiskGB('darwin', 8 * GiB), 28, 'small-RAM Macs still get RAM + 20');
assert.equal(defaultMinFreeDiskGB('darwin', 0), 20, 'unknown RAM falls back to the flat reserve');
assert.equal(defaultMinFreeDiskGB('darwin', Number.NaN), 20);
assert.equal(defaultMinFreeDiskGB('darwin', 36 * GiB - 1), 56, 'RAM is rounded up to whole GiB');

// Resolution with the env override
assert.deepEqual(
  resolveMinFreeDiskReserve('50', 'darwin', 64 * GiB),
  { gb: 50, source: 'env', totalRamGB: null },
  'MIN_FREE_DISK_GB overrides the unified-memory default',
);
assert.deepEqual(resolveMinFreeDiskReserve('0', 'darwin', 64 * GiB), { gb: 0, source: 'env', totalRamGB: null }, 'zero is a valid explicit reserve');
assert.deepEqual(resolveMinFreeDiskReserve(' 12.5 ', 'linux', 64 * GiB), { gb: 12.5, source: 'env', totalRamGB: null });
assert.deepEqual(
  resolveMinFreeDiskReserve(undefined, 'darwin', 64 * GiB),
  { gb: 84, source: 'unified-memory', totalRamGB: 64 },
);
assert.deepEqual(
  resolveMinFreeDiskReserve('', 'darwin', 64 * GiB),
  { gb: 84, source: 'unified-memory', totalRamGB: 64 },
  'a blank MIN_FREE_DISK_GB is unset, not a zero reserve',
);
assert.deepEqual(resolveMinFreeDiskReserve(undefined, 'linux', 64 * GiB), { gb: 20, source: 'default', totalRamGB: null });
assert.deepEqual(resolveMinFreeDiskReserve('junk', 'linux', 64 * GiB), { gb: 20, source: 'default', totalRamGB: null }, 'junk falls back to the default');
assert.deepEqual(resolveMinFreeDiskReserve('-5', 'darwin', 64 * GiB), { gb: 84, source: 'unified-memory', totalRamGB: 64 }, 'a negative value falls back to the default');

// Boot log wording
assert.equal(describeMinFreeDiskReserve(resolveMinFreeDiskReserve(undefined, 'darwin', 64 * GiB)), '84GB (macOS unified-memory default: 64GB RAM + 20GB)');
assert.equal(describeMinFreeDiskReserve(resolveMinFreeDiskReserve('30', 'darwin', 64 * GiB)), '30GB (MIN_FREE_DISK_GB)');
assert.equal(describeMinFreeDiskReserve(resolveMinFreeDiskReserve(undefined, 'linux', 64 * GiB)), '20GB (default)');

// getMinFreeDiskBytes reads the process env and the host platform
const originalMinFree = process.env.MIN_FREE_DISK_GB;
try {
  process.env.MIN_FREE_DISK_GB = '7';
  assert.equal(getMinFreeDiskBytes(), gbToBytes(7));
  delete process.env.MIN_FREE_DISK_GB;
  assert.equal(getMinFreeDiskBytes(), gbToBytes(defaultMinFreeDiskGB()), 'unset env uses the host platform default');
  if (process.platform === 'darwin') {
    assert.ok(getMinFreeDiskBytes() > gbToBytes(DEFAULT_MIN_FREE_DISK_GB), 'on this Mac the reserve exceeds the flat 20GB');
  } else {
    assert.equal(getMinFreeDiskBytes(), gbToBytes(DEFAULT_MIN_FREE_DISK_GB));
  }
} finally {
  if (originalMinFree === undefined) delete process.env.MIN_FREE_DISK_GB;
  else process.env.MIN_FREE_DISK_GB = originalMinFree;
}

console.log(`Disk reserve tests passed (host default: ${describeMinFreeDiskReserve()})`);
