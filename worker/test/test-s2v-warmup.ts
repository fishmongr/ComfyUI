/**
 * Test script for S2V warmup - runs exactly what the warmup would run
 * This emulates the NodeJS path with 77 frames @ 640x640 like the Python script
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

async function waitForCompletion(promptId: string, timeoutMs = 600000): Promise<boolean> {
  const startTime = Date.now();
  let lastProgress = -1;

  while (Date.now() - startTime < timeoutMs) {
    // Check history for completion
    const historyRes = await fetch(`${COMFY_URL}/history/${promptId}`);
    if (historyRes.ok) {
      const history = await historyRes.json();
      if (history[promptId]?.outputs) {
        return true;
      }
      if (history[promptId]?.error) {
        console.error('Generation error:', history[promptId].error);
        return false;
      }
    }

    // Check queue status
    const queueRes = await fetch(`${COMFY_URL}/queue`);
    if (queueRes.ok) {
      const queue = await queueRes.json();
      const running = queue.queue_running?.find((item: any[]) => item[1] === promptId);
      if (running) {
        // Try to get progress
        const execRes = await fetch(`${COMFY_URL}/prompt/${promptId}`);
        if (execRes.ok) {
          const execInfo = await execRes.json();
          const progress = execInfo?.exec_info?.current_node;
          if (progress && progress !== lastProgress) {
            console.log(`  Progress: node ${progress}`);
            lastProgress = progress;
          }
        }
      }
    }

    await new Promise(r => setTimeout(r, 2000));
  }

  return false;
}

async function test() {
  console.log('='.repeat(60));
  console.log('S2V WARMUP TEST - NodeJS Path');
  console.log('Matches Python script: 77 frames @ 640x640');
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
  console.log('Step 2: Loading S2V lightning template...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const workflowId = 'wan_v2.2-14b-fp8_s2v_lightx2v';
  const template = await manager.getTemplate(workflowId);
  console.log(`  ✓ Loaded template: ${template.descriptor.id}\n`);

  // Build workflow - exactly matching Python script parameters
  console.log('Step 3: Building workflow (matching Python script)...');
  const testJob: SogniJobPayload = {
    jobID: 'warmup-s2v-test-' + Date.now(),
    workflowId,
    clientParams: {
      width: 640,
      height: 640,
      frames: 77,       // ~4.8s video
      steps: 4,         // Lightning steps
      positivePrompt: 'A person dancing to music, smooth motion',
      seed: 42,         // Fixed seed for reproducibility
    },
  };

  // Use test assets
  const assets: Record<string, { path: string }> = {
    audio: { path: path.join(__dirname, '../test-assets/placeholder.m4a') },
    referenceImage: { path: path.join(__dirname, '../test-assets/placeholder.jpg') },
  };

  console.log(`  Audio: ${assets.audio.path}`);
  console.log(`  Image: ${assets.referenceImage.path}`);

  const { prompt, seed, frames } = buildWorkflowPrompt(testJob, template, assets);
  console.log(`  Seed: ${seed}, Frames: ${frames}`);
  console.log(`  Node count: ${Object.keys(prompt).length}`);
  console.log('  ✓ Workflow built\n');

  // Queue and run
  console.log('Step 4: Queueing workflow for FULL generation...');
  const startTime = Date.now();

  try {
    const { prompt_id } = await queuePrompt(prompt);
    console.log(`  ✓ Prompt queued: ${prompt_id}`);
    console.log('  Waiting for generation (this will take several minutes)...\n');

    const success = await waitForCompletion(prompt_id, 600000); // 10 minute timeout
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    if (success) {
      console.log(`\n${'='.repeat(60)}`);
      console.log(`✅ S2V WARMUP TEST PASSED!`);
      console.log(`${'='.repeat(60)}`);
      console.log(`Generation completed in ${elapsed}s`);
      console.log('The NodeJS S2V path is working correctly.');
    } else {
      console.log(`\n${'='.repeat(60)}`);
      console.log(`❌ S2V WARMUP TEST FAILED`);
      console.log(`${'='.repeat(60)}`);
      console.log(`Generation did not complete after ${elapsed}s`);
      process.exit(1);
    }

  } catch (err: any) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error(`\n❌ TEST FAILED after ${elapsed}s:`, err.message);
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

