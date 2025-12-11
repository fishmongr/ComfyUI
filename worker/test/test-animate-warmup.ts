/**
 * Test script for Animate Move/Replace warmup - runs exactly what the warmup would run
 * Tests both animate-move and animate-replace workflows
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload, WorkflowId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_URL = process.env.COMFY_API_URL || 'http://127.0.0.1:8188';

// Which workflow to test (default: animate-move lightning)
const WORKFLOW_TYPE = process.env.ANIMATE_TYPE || 'move'; // 'move' or 'replace'
const FULL_QUALITY = process.env.FULL_QUALITY === '1';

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

async function waitForCompletion(promptId: string, timeoutMs = 600000): Promise<boolean> {
  const startTime = Date.now();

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

    await new Promise(r => setTimeout(r, 2000));
  }

  return false;
}

async function testWorkflow(
  manager: WorkflowTemplateManager,
  workflowId: WorkflowId,
  workflowName: string,
  validateOnly: boolean = false
): Promise<boolean> {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Testing: ${workflowName}`);
  console.log(`Workflow: ${workflowId}`);
  console.log(`Mode: ${validateOnly ? 'VALIDATE ONLY' : 'FULL GENERATION'}`);
  console.log('='.repeat(60));

  try {
    // Load template
    console.log('\nStep 1: Loading template...');
    const template = await manager.getTemplate(workflowId);
    console.log(`  ✓ Loaded template: ${template.descriptor.id}`);

    // Build workflow
    console.log('\nStep 2: Building workflow...');
    const testJob: SogniJobPayload = {
      jobID: `warmup-animate-test-${Date.now()}`,
      workflowId,
      clientParams: {
        width: 512,
        height: 768,
        frames: 49,       // ~3s video
        steps: 6,         // Lightning steps
        positivePrompt: 'A person moving naturally, smooth motion',
        seed: 42,         // Fixed seed for reproducibility
      },
    };

    // Use test assets
    const assets: Record<string, { path: string }> = {
      referenceImage: { path: path.join(__dirname, '../test-assets/placeholder.jpg') },
      video: { path: path.join(__dirname, '../test-assets/placeholder.mp4') },
    };

    console.log(`  Image: ${assets.referenceImage.path}`);
    console.log(`  Video: ${assets.video.path}`);

    const { prompt, seed, frames } = buildWorkflowPrompt(testJob, template, assets);
    console.log(`  Seed: ${seed}, Frames: ${frames}`);
    console.log(`  Node count: ${Object.keys(prompt).length}`);
    console.log('  ✓ Workflow built');

    // Queue prompt
    console.log('\nStep 3: Queueing workflow...');
    const startTime = Date.now();
    const { prompt_id } = await queuePrompt(prompt);
    console.log(`  ✓ Prompt queued: ${prompt_id}`);

    if (validateOnly) {
      // Cancel immediately - just validating structure
      console.log('  Canceling (validation only)...');
      await cancelPrompt(prompt_id);
      console.log('  ✓ Canceled');
      console.log(`\n✅ ${workflowName} VALIDATION PASSED!`);
      return true;
    }

    // Wait for full generation
    console.log('  Waiting for generation (this will take several minutes)...');
    const success = await waitForCompletion(prompt_id, 600000);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

    if (success) {
      console.log(`\n✅ ${workflowName} GENERATION PASSED! (${elapsed}s)`);
      return true;
    } else {
      console.log(`\n❌ ${workflowName} GENERATION FAILED (${elapsed}s)`);
      return false;
    }

  } catch (err: any) {
    console.error(`\n❌ ${workflowName} FAILED:`, err.message);
    if (err.message.includes('node_errors')) {
      console.error('Node errors detected - check workflow structure');
    }
    return false;
  }
}

async function main() {
  console.log('='.repeat(60));
  console.log('ANIMATE WORKFLOW TEST - NodeJS Path');
  console.log('='.repeat(60));
  console.log(`ComfyUI URL: ${COMFY_URL}`);
  console.log(`Test type: ${WORKFLOW_TYPE}`);
  console.log(`Quality: ${FULL_QUALITY ? 'FULL' : 'LIGHTNING'}`);

  // Check ComfyUI is running
  console.log('\nChecking ComfyUI connection...');
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`);
    if (!res.ok) throw new Error('ComfyUI not responding');
    console.log('  ✓ ComfyUI is running');
  } catch (err) {
    console.error('ERROR: ComfyUI is not running at', COMFY_URL);
    process.exit(1);
  }

  // Load templates
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');

  // Determine which workflow to test
  let workflowId: WorkflowId;
  let workflowName: string;

  if (WORKFLOW_TYPE === 'replace') {
    workflowId = FULL_QUALITY
      ? 'wan_v2.2-14b-fp8_animate-replace'
      : 'wan_v2.2-14b-fp8_animate-replace_lightx2v';
    workflowName = FULL_QUALITY ? 'Animate Replace (Full)' : 'Animate Replace (Lightning)';
  } else {
    workflowId = FULL_QUALITY
      ? 'wan_v2.2-14b-fp8_animate-move'
      : 'wan_v2.2-14b-fp8_animate-move_lightx2v';
    workflowName = FULL_QUALITY ? 'Animate Move (Full)' : 'Animate Move (Lightning)';
  }

  // Run in validate-only mode by default (set RUN_FULL=1 to do full generation)
  const validateOnly = process.env.RUN_FULL !== '1';

  const success = await testWorkflow(manager, workflowId, workflowName, validateOnly);

  if (success) {
    console.log(`\n${'='.repeat(60)}`);
    console.log('✅ ALL TESTS PASSED');
    console.log('='.repeat(60));
    console.log('\nThe NodeJS animate workflow path is working correctly.');
    if (validateOnly) {
      console.log('To run a full generation test, set RUN_FULL=1');
    }
  } else {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Test failed:', err.message);
  process.exit(1);
});

