/**
 * Full quality (20-step) generation test for S2V batch workflow
 * Tests with tree-in-ur-hair image and ghosttown audio
 */

import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import type { SogniJobPayload } from '../src/types.js';

const COMFY_URL = process.env.COMFY_API_URL || 'http://127.0.0.1:8188';

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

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

async function getHistory(promptId: string): Promise<any> {
  const res = await fetch(`${COMFY_URL}/history/${promptId}`);
  if (!res.ok) return null;
  return res.json();
}

async function test() {
  console.log('='.repeat(60));
  console.log('S2V BATCH WORKFLOW - FULL QUALITY (20-STEP) TEST');
  console.log('='.repeat(60));
  console.log(`ComfyUI URL: ${COMFY_URL}`);
  console.log('Audio: ghosttown-djs_-_my-boo-hitmans-mix.m4a (starting at 15s)');
  console.log('Image: sogni-photobooth-tree-in-ur-hair-raw.jpg (832x1024)');
  console.log('Frames: 231 (3 batches × 77 = ~14.4s @ 16fps)');
  console.log('Steps: 20 (full quality, no lightning LoRA)');
  console.log('Expected time: ~20-25 minutes');
  console.log('='.repeat(60) + '\n');

  // Load template - use the FULL version (not lightx2v)
  console.log('Loading S2V batch FULL template...');
  const manager = await WorkflowTemplateManager.create('../workflows/wan2.2/manifest.json');
  const template = await manager.getTemplate('wan_v2.2-14b-fp8_s2v_batch');
  console.log(`✓ Loaded: ${template.descriptor.id}\n`);

  // Build workflow
  console.log('Building workflow...');
  const job: SogniJobPayload = {
    jobID: 'tree-hair-full-' + Date.now(),
    workflowId: 'wan_v2.2-14b-fp8_s2v_batch',
    clientParams: {
      positivePrompt: 'A woman with a magical tree growing from her hair, leaves swaying gently to music, enchanted forest atmosphere, cinematic lighting, smooth natural motion',
      negativePrompt: '色调艳丽，过曝，静态，细节模糊不清，字幕，低质量，畸形，blurry, low quality',
      width: 832,
      height: 1024,
      frames: 231,
      fps: 16,
      seed: -1, // Random seed
      audioStart: 15,
      audioDuration: 14.4375,
    }
  };

  const assets = {
    referenceImage: { path: 'prompts/headshot2/sogni-photobooth-tree-in-ur-hair-raw.jpg' },
    audio: { path: 'ghosttown-djs_-_my-boo-hitmans-mix.m4a' },
  };

  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, assets);
  console.log(`✓ Workflow built - Seed: ${seed}, Frames: ${frames}\n`);

  // Queue prompt
  console.log('Queueing job...');
  const startTime = Date.now();
  const { prompt_id } = await queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${prompt_id}\n`);

  // Poll for completion
  console.log('Generating video (20-step full quality)...');
  console.log('This will take approximately 20-25 minutes...\n');

  let completed = false;

  while (!completed) {
    await new Promise(resolve => setTimeout(resolve, 5000));

    try {
      const history = await getHistory(prompt_id);
      if (history && history[prompt_id]) {
        const status = history[prompt_id].status;
        if (status?.completed) {
          completed = true;
          const duration = Date.now() - startTime;
          console.log(`\n\n✓ Generation complete in ${formatTime(duration)}`);

          // Find output
          const outputs = history[prompt_id].outputs;
          if (outputs && outputs['108']) {
            const videoOutput = outputs['108'].video?.[0] || outputs['108'].gifs?.[0];
            if (videoOutput) {
              console.log(`\n📹 Output: ${COMFY_URL}/view?filename=${videoOutput.filename}&subfolder=${videoOutput.subfolder || ''}&type=${videoOutput.type || 'output'}`);
            }
          }
        }
      }

      // Show progress
      const queueRes = await fetch(`${COMFY_URL}/prompt`);
      if (queueRes.ok) {
        const queueData = await queueRes.json();
        const running = queueData.exec_info?.queue_remaining;
        if (running !== undefined) {
          const elapsed = formatTime(Date.now() - startTime);
          process.stdout.write(`\r  Elapsed: ${elapsed} - Queue remaining: ${running}   `);
        }
      }
    } catch (e) {
      // Connection error, keep trying
      process.stdout.write('.');
    }
  }

  console.log('\n' + '='.repeat(60));
  console.log('✅ S2V BATCH FULL QUALITY TEST COMPLETE!');
  console.log('='.repeat(60));
}

test().catch(err => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});




