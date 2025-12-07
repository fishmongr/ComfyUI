/**
 * Live test for S2V batch workflow - validates the workflow can be queued
 */

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const COMFY_URL = process.env.COMFY_API_URL || 'http://127.0.0.1:8188';

async function queuePrompt(prompt: Record<string, unknown>): Promise<{ prompt_id: string }> {
  const res = await fetch(`${COMFY_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });

  if (!res.ok) {
    const error = await res.json();
    throw new Error(`Queue failed: ${JSON.stringify(error)}`);
  }

  return res.json();
}

async function cancelPrompt(promptId: string): Promise<void> {
  await fetch(`${COMFY_URL}/interrupt`, { method: 'POST' });
  await fetch(`${COMFY_URL}/queue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delete: [promptId] }),
  });
}

async function test() {
  console.log('='.repeat(60));
  console.log('S2V BATCH WORKFLOW LIVE VALIDATION TEST');
  console.log('='.repeat(60));
  console.log(`ComfyUI URL: ${COMFY_URL}\n`);

  // Check ComfyUI is running
  console.log('Step 1: Checking ComfyUI connection...');
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`);
    if (!res.ok) throw new Error('ComfyUI not responding');
    console.log('  ✓ ComfyUI is running\n');
  } catch (err) {
    console.error('ERROR: ComfyUI is not running at', COMFY_URL);
    process.exit(1);
  }

  // Load template
  console.log('Step 2: Loading S2V batch template...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const template = await manager.getTemplate('wan_v2.2-14b-fp8_s2v_batch_lightx2v');
  console.log(`  ✓ Loaded template: ${template.descriptor.id}\n`);

  // Build workflow
  console.log('Step 3: Building workflow...');
  const job: SogniJobPayload = {
    jobID: 'live-test-batch-' + Date.now(),
    workflowId: 'wan_v2.2-14b-fp8_s2v_batch_lightx2v',
    clientParams: {
      positivePrompt: 'A person singing and moving to music, smooth motion',
      negativePrompt: '色调艳丽，过曝，静态，低质量',
      width: 512, // Smaller for faster test
      height: 512,
      frames: 231,
      fps: 16,
      seed: 42,
    }
  };

  // Use actual files from input folder
  const assets = {
    referenceImage: { path: 'download.jpg' },
    audio: { path: 'ghosttown-djs_-_my-boo-hitmans-mix.m4a' },
  };

  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, assets);
  console.log(`  Seed: ${seed}, Frames: ${frames}`);
  console.log(`  Node count: ${Object.keys(prompt).length}`);
  console.log('  ✓ Workflow built\n');

  // Queue and immediately cancel (just to validate workflow structure)
  console.log('Step 4: Queueing workflow for validation...');
  try {
    const { prompt_id } = await queuePrompt(prompt);
    console.log(`  ✓ Prompt queued: ${prompt_id}`);

    // Cancel immediately - we just wanted to validate it can be queued
    console.log('  Canceling (validation only)...');
    await cancelPrompt(prompt_id);
    console.log('  ✓ Canceled\n');

    console.log('='.repeat(60));
    console.log('✅ S2V BATCH WORKFLOW VALIDATION PASSED!');
    console.log('='.repeat(60));
    console.log('\nThe workflow is structurally valid and can be queued.');
    console.log('To run a full generation, use oneoff-job.ts with the batch workflow ID.');

  } catch (err: any) {
    console.error('\n❌ VALIDATION FAILED:', err.message);
    if (err.message.includes('node_errors')) {
      console.error('Node errors detected - check workflow structure');
    }
    process.exit(1);
  }
}

test().catch(err => {
  console.error('Test failed:', err.message);
  process.exit(1);
});

