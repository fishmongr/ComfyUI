/**
 * Offline regression tests for the SOGNI_WORKER_NETWORK setting and the
 * hardwareRating it maps to. sogni-socket classifies Fast vs Relaxed purely
 * by hardwareRating >= 70, so these numbers are the routing contract.
 *
 * Run: npm run test:worker-network
 */
import assert from 'node:assert/strict';

import {
  WORKER_NETWORKS,
  defaultWorkerNetwork,
  hardwareRatingForNetwork,
  loadConfig,
  parseWorkerNetwork,
} from '../src/config.js';

assert.deepEqual([...WORKER_NETWORKS], ['fast', 'relaxed']);

assert.equal(hardwareRatingForNetwork('fast'), 70, 'fast must reach the socket Fast threshold exactly');
assert.equal(hardwareRatingForNetwork('relaxed'), 16, 'relaxed reports what the Sogni Studio Pro Mac app reports');
assert.ok(hardwareRatingForNetwork('fast') >= 70, 'fast is classified Fast by sogni-socket');
assert.ok(hardwareRatingForNetwork('relaxed') < 70, 'relaxed is classified Relaxed by sogni-socket');

assert.equal(defaultWorkerNetwork('darwin'), 'relaxed', 'macOS defaults to the relaxed pool');
assert.equal(defaultWorkerNetwork('linux'), 'fast');
assert.equal(defaultWorkerNetwork('win32'), 'fast');

assert.equal(parseWorkerNetwork(undefined, 'darwin'), 'relaxed');
assert.equal(parseWorkerNetwork('', 'darwin'), 'relaxed', 'empty string takes the host default');
assert.equal(parseWorkerNetwork(undefined, 'linux'), 'fast');
assert.equal(parseWorkerNetwork('fast', 'darwin'), 'fast', 'an explicit fast wins on macOS');
assert.equal(parseWorkerNetwork('relaxed', 'linux'), 'relaxed', 'an explicit relaxed wins on Linux');
assert.equal(parseWorkerNetwork('  Relaxed ', 'linux'), 'relaxed', 'value is trimmed and case-insensitive');
assert.throws(
  () => parseWorkerNetwork('slow', 'linux'),
  /Unsupported SOGNI_WORKER_NETWORK: "slow" \(expected one of: fast, relaxed\)/,
  'an unknown network is rejected with a clear error',
);
assert.throws(() => parseWorkerNetwork('0', 'linux'), /Unsupported SOGNI_WORKER_NETWORK/);

// loadConfig() surfaces the setting and rejects bad values at boot.
process.env.API_KEY = process.env.API_KEY || 'test-key';
delete process.env.SOGNI_WORKER_NETWORK;
delete process.env.COMFY_PLATFORM;
const defaults = loadConfig();
assert.equal(defaults.workerNetwork, defaultWorkerNetwork(), 'config default follows the host platform');
assert.equal(defaults.comfyPlatform, process.platform === 'darwin' ? 'mps' : 'cuda');

process.env.SOGNI_WORKER_NETWORK = 'fast';
process.env.COMFY_PLATFORM = 'cuda';
const explicit = loadConfig();
assert.equal(explicit.workerNetwork, 'fast');
assert.equal(explicit.comfyPlatform, 'cuda');
assert.equal(hardwareRatingForNetwork(explicit.workerNetwork), 70);

process.env.SOGNI_WORKER_NETWORK = 'relaxed';
process.env.COMFY_PLATFORM = 'mps';
const relaxed = loadConfig();
assert.equal(relaxed.workerNetwork, 'relaxed');
assert.equal(relaxed.comfyPlatform, 'mps');
assert.equal(hardwareRatingForNetwork(relaxed.workerNetwork), 16);

process.env.SOGNI_WORKER_NETWORK = 'turbo';
assert.throws(() => loadConfig(), /Unsupported SOGNI_WORKER_NETWORK: "turbo"/, 'loadConfig refuses an unknown network');
process.env.SOGNI_WORKER_NETWORK = 'fast';
process.env.COMFY_PLATFORM = 'rocm';
assert.throws(() => loadConfig(), /Unsupported COMFY_PLATFORM: "rocm"/, 'loadConfig refuses an unknown platform');

console.log('Worker network and hardwareRating mapping tests passed');
