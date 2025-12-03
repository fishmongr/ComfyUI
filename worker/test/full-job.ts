/**
 * Full job test - simulates a complete Sogni job lifecycle.
 * Tests: template loading → workflow building → ComfyUI submission → progress tracking → artifact collection
 */

import { randomUUID } from 'node:crypto';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const COMFY_URL = process.env.COMFY_URL || 'http://127.0.0.1:8188';
const WAIT_FOR_COMPLETION = process.argv.includes('--wait');

interface QueueResponse {
  prompt_id: string;
  number: number;
  node_errors: Record<string, unknown>;
}

interface HistoryEntry {
  status?: { status_str: string; completed: boolean };
  outputs?: Record<string, { videos?: Array<{ filename: string; subfolder: string }> }>;
}

async function checkComfyReady(): Promise<boolean> {
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`);
    return res.ok;
  } catch {
    return false;
  }
}

async function submitPrompt(prompt: Record<string, unknown>, clientId: string): Promise<QueueResponse> {
  const res = await fetch(`${COMFY_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, client_id: clientId }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to queue: ${res.status} ${text}`);
  }
  return await res.json() as QueueResponse;
}

async function getHistory(promptId: string): Promise<HistoryEntry | null> {
  const res = await fetch(`${COMFY_URL}/history/${promptId}`);
  if (!res.ok) return null;
  const data = await res.json() as Record<string, HistoryEntry>;
  return data[promptId] || null;
}

async function getQueueStatus(): Promise<{ running: number; pending: number }> {
  const res = await fetch(`${COMFY_URL}/queue`);
  if (!res.ok) return { running: 0, pending: 0 };
  const data = await res.json() as { queue_running: unknown[]; queue_pending: unknown[] };
  return {
    running: data.queue_running?.length || 0,
    pending: data.queue_pending?.length || 0,
  };
}

async function waitForCompletion(promptId: string, timeoutMs = 600000): Promise<HistoryEntry> {
  const start = Date.now();
  let lastProgress = '';

  while (Date.now() - start < timeoutMs) {
    const history = await getHistory(promptId);
    if (history?.status?.completed) {
      return history;
    }

    const queue = await getQueueStatus();
    const progress = `Running: ${queue.running}, Pending: ${queue.pending}`;
    if (progress !== lastProgress) {
      console.log(`  [${Math.round((Date.now() - start) / 1000)}s] ${progress}`);
      lastProgress = progress;
    }

    await new Promise(r => setTimeout(r, 2000));
  }

  throw new Error(`Timeout waiting for prompt ${promptId}`);
}

async function runFullJobTest() {
  console.log('=== Full Sogni Job Simulation ===\n');

  // Verify ComfyUI
  if (!await checkComfyReady()) {
    console.error('ERROR: ComfyUI not running at', COMFY_URL);
    process.exit(1);
  }
  console.log('✓ ComfyUI connected\n');

  // Simulate a Sogni job payload
  const jobId = `sogni-${randomUUID().slice(0, 8)}`;
  const clientId = randomUUID();

  const sogniJob: SogniJobPayload = {
    jobID: jobId,
    workflowId: 'wan_v2.2-14b-fp8-lightning_text-to-video',
    clientParams: {
      positivePrompt: 'A majestic eagle soaring through clouds at golden hour, cinematic, slow motion',
      negativePrompt: 'blurry, distorted, low quality, static',
      width: 832,
      height: 480,
      frames: 41,  // Minimum for faster test
      fps: 16,
      seed: Math.floor(Math.random() * 1000000),
    },
  };

  console.log('Job Details:');
  console.log(`  Job ID: ${jobId}`);
  console.log(`  Client ID: ${clientId}`);
  console.log(`  Workflow: ${sogniJob.workflowId}`);
  console.log(`  Prompt: "${sogniJob.clientParams.positivePrompt?.slice(0, 50)}..."`);
  console.log(`  Resolution: ${sogniJob.clientParams.width}x${sogniJob.clientParams.height}`);
  console.log(`  Frames: ${sogniJob.clientParams.frames}\n`);

  // Load template and build workflow
  console.log('Building workflow...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const template = await manager.getTemplate('wan_v2.2-14b-fp8-lightning_text-to-video');
  const { prompt, seed, frames } = buildWorkflowPrompt(sogniJob, template, {});
  console.log(`  ✓ Built with seed=${seed}, frames=${frames}\n`);

  // Submit to ComfyUI
  console.log('Submitting to ComfyUI...');
  const result = await submitPrompt(prompt, clientId);

  if (Object.keys(result.node_errors || {}).length > 0) {
    console.error('Node errors:', JSON.stringify(result.node_errors, null, 2));
    process.exit(1);
  }

  console.log(`  ✓ Queued: prompt_id=${result.prompt_id}`);
  console.log(`  Queue position: ${result.number}\n`);

  if (!WAIT_FOR_COMPLETION) {
    console.log('=== Job Queued Successfully ===');
    console.log('\nTo wait for completion, run with --wait flag');
    console.log(`Prompt ID: ${result.prompt_id}`);
    return;
  }

  // Wait for completion
  console.log('Waiting for completion (this may take several minutes)...');
  const history = await waitForCompletion(result.prompt_id);

  console.log(`\n✓ Job completed: ${history.status?.status_str}`);

  // Check outputs
  const outputs = history.outputs || {};
  const artifacts: string[] = [];

  for (const [nodeId, output] of Object.entries(outputs)) {
    const videos = output.videos || [];
    for (const video of videos) {
      const path = `output/${video.subfolder}/${video.filename}`;
      artifacts.push(path);
      console.log(`  Output [${nodeId}]: ${path}`);
    }
  }

  if (artifacts.length === 0) {
    console.log('  (No video outputs found)');
  }

  console.log('\n=== Full Job Test Passed ===');
}

runFullJobTest().catch((err) => {
  console.error('\nTest failed:', err.message);
  process.exit(1);
});

