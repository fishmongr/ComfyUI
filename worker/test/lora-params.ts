/**
 * Offline regression tests for zero-strength LoRA request normalization.
 *
 * Run: npm run test:lora-params
 */
import { activeLoraParams } from '../src/loras/loraParams.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

const mixed = activeLoraParams(
  ['off', 'positive', 'negative', 'negative-zero'],
  [0, 2.5, -3, -0],
);
assert(
  JSON.stringify(mixed.loraIds) === JSON.stringify(['positive', 'negative']),
  'zero and negative-zero LoRAs are omitted without dropping bipolar negative strengths',
);
assert(
  JSON.stringify(mixed.loraStrengths) === JSON.stringify([2.5, -3]),
  'remaining strengths stay aligned with their LoRA IDs',
);
assert(mixed.omittedCount === 2, 'reports the number of inactive LoRAs');

const defaults = activeLoraParams(['explicit', 'defaulted'], [0.75]);
assert(
  JSON.stringify(defaults.loraStrengths) === JSON.stringify([0.75, 1]),
  'missing strengths retain the worker default of 1',
);

const allOff = activeLoraParams(['first', 'second'], [0, 0]);
assert(allOff.loraIds.length === 0, 'an all-zero request has no active LoRA IDs');
assert(allOff.loraStrengths.length === 0, 'an all-zero request has no active strengths');

console.log('All LoRA parameter normalization checks passed.');
