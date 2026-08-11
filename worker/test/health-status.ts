/**
 * Offline regression coverage for ComfyUI connection health telemetry.
 *
 * Run: npm run test:health-status
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { WorkerConfig } from '../src/config.js';
import { SogniClient } from '../src/sogni/client.js';

const client = new SogniClient({} as WorkerConfig, 'health-test-worker');

assert.equal(
  client.getHealthStatus().comfyConnected,
  false,
  'health remains disconnected until the authoritative Comfy provider is registered',
);

let comfyConnected = false;
client.setComfyConnectedProvider(() => comfyConnected);

assert.equal(client.getHealthStatus().comfyConnected, false);
comfyConnected = true;
assert.equal(
  client.getHealthStatus().comfyConnected,
  true,
  'health samples the current ComfySession state instead of a stale copied flag',
);
comfyConnected = false;
assert.equal(
  client.getHealthStatus().comfyConnected,
  false,
  'health reflects a later ComfySession disconnect',
);

const mainSource = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
assert.match(
  mainSource,
  /setComfyConnectedProvider\(\s*\(\) => runner\.getComfyHealthStatus\(\)\.connected,?\s*\)/,
  'main must wire Sogni health telemetry to the shared ComfySession state',
);

const clientSource = readFileSync(new URL('../src/sogni/client.ts', import.meta.url), 'utf8');
assert.doesNotMatch(
  clientSource,
  /_comfyConnected/,
  'the removed duplicate Comfy connection boolean must not return',
);

console.log('health status tests passed');
