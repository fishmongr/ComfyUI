/**
 * Live smoke test - runs a small fast render with each workflow
 * Requires ComfyUI running on localhost:8188
 */
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const COMFY_URL = process.env.COMFY_URL || 'http://127.0.0.1:8188';

// Minimal settings for fast renders
const MIN_WIDTH = 480;
const MIN_HEIGHT = 480;
const MIN_FRAMES = 1;  // Single frame for fast smoke test

// Test assets - these must exist in ComfyUI input/ folder
const TEST_IMAGE = 'slothi.jpg';
const TEST_AUDIO = 'ghosttown-djs_-_my-boo-hitmans-mix.m4a';
const TEST_VIDEO = 'lil_yachty.mp4';

interface AssetEntry {
  path: string;
}

interface WorkflowConfig {
  id: string;
  assets?: Record<string, AssetEntry>;
  skip?: boolean;
  skipReason?: string;
}

const WORKFLOW_CONFIGS: WorkflowConfig[] = [
  // T2V - no assets needed
  { id: 'wan_v2.2-14b-fp8_t2v_lightx2v' },
  { id: 'wan_v2.2-14b-fp8_t2v' },

  // I2V - needs referenceImage (jobKey for start_image)
  { id: 'wan_v2.2-14b-fp8_i2v_lightx2v', assets: { referenceImage: { path: TEST_IMAGE } } },
  { id: 'wan_v2.2-14b-fp8_i2v', assets: { referenceImage: { path: TEST_IMAGE } } },

  // S2V - needs audio and referenceImage
  { id: 'wan_v2.2-14b-fp8_s2v_lightx2v', assets: { audio: { path: TEST_AUDIO }, referenceImage: { path: TEST_IMAGE } } },
  { id: 'wan_v2.2-14b-fp8_s2v', assets: { audio: { path: TEST_AUDIO }, referenceImage: { path: TEST_IMAGE } } },

  // S2V batch - needs audio and image (longer workflow)
  { id: 'wan_v2.2-14b-fp8_s2v_batch_lightx2v', assets: { audio: { path: TEST_AUDIO }, referenceImage: { path: TEST_IMAGE } }, skip: true, skipReason: 'batch workflow - too long for smoke test' },
  { id: 'wan_v2.2-14b-fp8_s2v_batch', assets: { audio: { path: TEST_AUDIO }, referenceImage: { path: TEST_IMAGE } }, skip: true, skipReason: 'batch workflow - too long for smoke test' },

  // Animate - needs referenceImage (character) and video (driving)
  { id: 'wan_v2.2-14b-fp8_animate-move_lightx2v', assets: { referenceImage: { path: TEST_IMAGE }, video: { path: TEST_VIDEO } } },
  { id: 'wan_v2.2-14b-fp8_animate-move', assets: { referenceImage: { path: TEST_IMAGE }, video: { path: TEST_VIDEO } } },
  { id: 'wan_v2.2-14b-fp8_animate-replace_lightx2v', assets: { referenceImage: { path: TEST_IMAGE }, video: { path: TEST_VIDEO } } },
  { id: 'wan_v2.2-14b-fp8_animate-replace', assets: { referenceImage: { path: TEST_IMAGE }, video: { path: TEST_VIDEO } } },
];

async function checkComfyReady(): Promise<boolean> {
  try {
    const res = await fetch(`${COMFY_URL}/system_stats`);
    return res.ok;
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
    // Parse and show full error details
    try {
      const err = JSON.parse(text);
      if (err.node_errors) {
        for (const [nodeId, nodeErr] of Object.entries(err.node_errors)) {
          const e = nodeErr as { errors?: Array<{ message: string }> };
          console.log(`    Node ${nodeId}: ${e.errors?.map(x => x.message).join(', ')}`);
        }
      }
    } catch { /* ignore parse errors */ }
    throw new Error(`Queue failed: ${res.status}`);
  }
  return await res.json() as { prompt_id: string; number: number; node_errors: Record<string, unknown> };
}

async function waitForCompletion(promptId: string, timeout = 300000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const res = await fetch(`${COMFY_URL}/history/${promptId}`);
      const history = await res.json() as Record<string, { status?: { completed?: boolean } }>;
      if (history[promptId]) {
        return true; // Job completed (success or error)
      }
    } catch {
      // Ignore fetch errors
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

async function runAllWorkflows() {
  console.log('=== Live Smoke Test - All Workflows ===\n');

  // Check ComfyUI
  const ready = await checkComfyReady();
  if (!ready) {
    console.error('ERROR: ComfyUI not running at', COMFY_URL);
    process.exit(1);
  }
  console.log('✓ ComfyUI connected\n');

  // Load templates
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  console.log(`Loaded ${manager.listWorkflowIds().length} workflow templates\n`);

  const results: { id: string; status: string; time?: number; promptId?: string }[] = [];

  for (const config of WORKFLOW_CONFIGS) {
    if (config.skip) {
      console.log(`⏭ ${config.id} - SKIPPED (${config.skipReason})`);
      results.push({ id: config.id, status: 'skipped' });
      continue;
    }

    console.log(`\n▶ Testing ${config.id}...`);
    const startTime = Date.now();

    try {
      const template = await manager.getTemplate(config.id);

      const job: SogniJobPayload = {
        jobID: `smoke-${Date.now()}`,
        workflowId: config.id,
        clientParams: {
          positivePrompt: 'A cute pink sloth dancing, high quality',
          negativePrompt: 'blurry, low quality',
          width: MIN_WIDTH,
          height: MIN_HEIGHT,
          frames: MIN_FRAMES,
          fps: 16,
          seed: 12345,
        },
      };

      const { prompt } = buildWorkflowPrompt(job, template, config.assets || {});

      const result = await submitPrompt(prompt, `smoke-${Date.now()}`);

      if (Object.keys(result.node_errors || {}).length > 0) {
        console.log(`  ✗ Node errors: ${JSON.stringify(result.node_errors).slice(0, 100)}`);
        results.push({ id: config.id, status: 'error' });
        continue;
      }

      console.log(`  Queued: ${result.prompt_id}`);
      console.log(`  Waiting for completion...`);

      const completed = await waitForCompletion(result.prompt_id, 180000); // 3 min timeout per workflow
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

      if (completed) {
        console.log(`  ✓ Completed in ${elapsed}s`);
        results.push({ id: config.id, status: 'success', time: parseFloat(elapsed), promptId: result.prompt_id });
      } else {
        console.log(`  ⚠ Timeout after ${elapsed}s`);
        results.push({ id: config.id, status: 'timeout', promptId: result.prompt_id });
      }

    } catch (err: any) {
      console.log(`  ✗ Error: ${err.message}`);
      results.push({ id: config.id, status: 'error' });
    }
  }

  // Summary
  console.log('\n\n=== RESULTS ===\n');
  console.log('Workflow'.padEnd(45) + 'Status'.padEnd(10) + 'Time');
  console.log('-'.repeat(65));

  for (const r of results) {
    const timeStr = r.time ? `${r.time}s` : '-';
    const statusIcon = r.status === 'success' ? '✓' : r.status === 'skipped' ? '⏭' : '✗';
    console.log(`${statusIcon} ${r.id.padEnd(43)} ${r.status.padEnd(10)} ${timeStr}`);
  }

  const passed = results.filter(r => r.status === 'success').length;
  const failed = results.filter(r => r.status === 'error' || r.status === 'timeout').length;
  const skipped = results.filter(r => r.status === 'skipped').length;

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);

  if (failed > 0) process.exit(1);
}

runAllWorkflows().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});

