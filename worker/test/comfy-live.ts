/**
 * Live test against a running ComfyUI instance.
 * Requires ComfyUI to be running on localhost:8188
 */

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const COMFY_URL = process.env.COMFY_URL || 'http://127.0.0.1:8188';

async function checkComfyReady(): Promise<boolean> {
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`);
    if (!res.ok) return false;
    const data = await res.json() as { devices?: Array<{ name: string }> };
    console.log('ComfyUI devices:', data.devices?.map(d => d.name).join(', '));
    return true;
  } catch {
    return false;
  }
}

async function submitPrompt(prompt: Record<string, unknown>, clientId: string) {
  const res = await fetch(`${COMFY_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, client_id: clientId }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to queue prompt: ${res.status} ${text}`);
  }
  return await res.json() as { prompt_id: string; number: number; node_errors: Record<string, unknown> };
}

async function getHistory(promptId: string) {
  const res = await fetch(`${COMFY_URL}/history/${promptId}`);
  if (!res.ok) {
    throw new Error(`Failed to get history: ${res.status}`);
  }
  return await res.json();
}

async function runLiveTest() {
  console.log('=== Wan 2.2 Live ComfyUI Test ===\n');
  console.log(`ComfyUI URL: ${COMFY_URL}\n`);

  // Check ComfyUI is running
  console.log('Step 1: Checking ComfyUI connection...');
  const ready = await checkComfyReady();
  if (!ready) {
    console.error('ERROR: ComfyUI is not running or not reachable at', COMFY_URL);
    console.error('Start ComfyUI first: python main.py --listen 127.0.0.1 --port 8188');
    process.exit(1);
  }
  console.log('  ✓ ComfyUI is running\n');

  // Load templates
  console.log('Step 2: Loading workflow templates...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const template = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_text-to-video');
  console.log(`  ✓ Loaded template: ${template.descriptor.id}\n`);

  // Build a test workflow
  console.log('Step 3: Building T2V workflow...');
  const job: SogniJobPayload = {
    jobID: `live-test-${Date.now()}`,
    workflowId: 'wan_v2.2-14b-fp8-lightning_text-to-video',
    clientParams: {
      positivePrompt: 'A serene mountain lake at sunset, cinematic lighting, 4k quality',
      negativePrompt: 'blurry, low quality, distorted',
      width: 832,
      height: 480,  // Smaller for faster test
      frames: 41,   // Minimum frames for faster test
      fps: 16,
      seed: 42,
    },
  };

  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, {});
  console.log(`  Seed: ${seed}, Frames: ${frames}`);
  console.log('  ✓ Workflow built\n');

  // Validate the workflow structure
  console.log('Step 4: Validating workflow structure...');
  const nodeIds = Object.keys(prompt);
  console.log(`  Total nodes: ${nodeIds.length}`);

  // Check key nodes exist
  const requiredNodes = ['89', '72', '74', '81', '80']; // positive, negative, latent, sampler, save
  const missingNodes = requiredNodes.filter(id => !prompt[id]);
  if (missingNodes.length > 0) {
    throw new Error(`Missing required nodes: ${missingNodes.join(', ')}`);
  }
  console.log('  ✓ All required nodes present\n');

  // Submit to ComfyUI (dry run - just validate, don't execute)
  console.log('Step 5: Submitting workflow to ComfyUI queue...');
  const clientId = `test-${Date.now()}`;

  try {
    const result = await submitPrompt(prompt, clientId);

    if (Object.keys(result.node_errors || {}).length > 0) {
      console.error('  Node errors:', JSON.stringify(result.node_errors, null, 2));
      throw new Error('Workflow has node errors');
    }

    console.log(`  ✓ Queued successfully!`);
    console.log(`  Prompt ID: ${result.prompt_id}`);
    console.log(`  Queue position: ${result.number}\n`);

    // Note: We don't wait for completion since T2V takes a long time
    console.log('=== Live Test Passed ===');
    console.log('\nThe workflow was successfully queued to ComfyUI.');
    console.log('Check the ComfyUI web interface to monitor progress.');
    console.log(`Prompt ID: ${result.prompt_id}`);

  } catch (err: any) {
    if (err.message.includes('node_errors') || err.message.includes('Failed to queue')) {
      console.error('\n  ✗ Workflow validation failed');
      console.error('  This usually means a required model is not loaded or a node is misconfigured.');
      throw err;
    }
    throw err;
  }
}

runLiveTest().catch((err) => {
  console.error('\nTest failed:', err.message);
  process.exit(1);
});


