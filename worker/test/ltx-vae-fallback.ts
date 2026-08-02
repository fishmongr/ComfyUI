import {
  canFallbackToLtx23OriginalVae,
  createLtx23OriginalVaePrompt,
} from '../src/comfy/session.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERT FAILED: ${message}`);
  }
}

const prompt = {
  '12': {
    class_type: 'VAELoader',
    inputs: {
      vae_name: 'pruna_ltx2.3_vae_comfy_bf16.safetensors',
    },
  },
  '13': {
    class_type: 'OtherNode',
    inputs: { value: 1 },
  },
};

const fallbackPrompt = createLtx23OriginalVaePrompt(prompt);
assert(fallbackPrompt, 'Pruna prompt should produce a fallback prompt');
assert(fallbackPrompt !== prompt, 'fallback should not mutate the original prompt object');
assert(
  ((fallbackPrompt['12'] as Record<string, unknown>).inputs as Record<string, unknown>).vae_name
    === 'LTX23_video_vae_bf16.safetensors',
  'fallback should use the original LTX-2.3 VAE',
);
assert(
  ((prompt['12'] as Record<string, unknown>).inputs as Record<string, unknown>).vae_name
    === 'pruna_ltx2.3_vae_comfy_bf16.safetensors',
  'fallback should leave the original prompt unchanged',
);

const validationError = Object.assign(
  new Error('prompt_outputs_failed_validation: Prompt outputs failed validation'),
  {
    node_errors: {
      '12': {
        errors: [{
          type: 'value_not_in_list',
          message: 'Value not in list',
          details: "vae_name: 'pruna_ltx2.3_vae_comfy_bf16.safetensors' not in ['LTX23_video_vae_bf16.safetensors']",
        }],
      },
    },
  },
);

assert(
  canFallbackToLtx23OriginalVae(validationError),
  'validation response advertising the original VAE should allow fallback',
);
assert(
  !canFallbackToLtx23OriginalVae(new Error('Allocation on device')),
  'OOM failures must not trigger a VAE retry',
);
assert(
  !canFallbackToLtx23OriginalVae(Object.assign(
    new Error('prompt_outputs_failed_validation'),
    { node_errors: { '12': { errors: [{ type: 'value_not_in_list', details: 'Pruna unavailable' }] } } },
  )),
  'fallback must require proof that the original VAE is installed',
);

console.log('LTX-2.3 VAE fallback tests passed');
