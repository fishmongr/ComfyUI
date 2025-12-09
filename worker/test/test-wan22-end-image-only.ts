/**
 * Test WAN 2.2 i2v workflow with ONLY referenceImageEnd (no start image)
 *
 * This tests whether the WanFirstLastFrameToVideo node can handle having
 * only an end frame without a start frame.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ComfySession } from '../src/comfy/session.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt, AssetMap } from '../src/workflows/builder.js';
import { SogniJobPayload, WorkflowId } from '../src/types.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Test image for the end frame
const TEST_IMAGE = path.join(COMFY_ROOT, 'worker/test-assets/placeholder.jpg');

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

/**
 * Remove a node and all references to it from a workflow prompt
 */
function removeNodeAndReferences(
  graph: Record<string, unknown>,
  nodeId: string
) {
  delete graph[nodeId];

  for (const [, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const nodeObj = node as Record<string, unknown>;
    const inputs = nodeObj.inputs as Record<string, unknown> | undefined;
    if (!inputs) continue;

    for (const [inputKey, inputValue] of Object.entries(inputs)) {
      if (Array.isArray(inputValue) && inputValue[0] === nodeId) {
        delete inputs[inputKey];
      }
    }
  }
}

async function main() {
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log('║     WAN 2.2 I2V - END IMAGE ONLY TEST (Lightning/LoRA version)       ║');
  console.log('╚══════════════════════════════════════════════════════════════════════╝');
  console.log('');
  console.log('Testing if WanFirstLastFrameToVideo can work with ONLY an end image.');
  console.log('');

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'wan2.2'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'wan2.2', 'manifest.json'),
  };

  // Connect to ComfyUI
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // Upload test image for end frame
  console.log('Uploading test image for end frame...');
  const imageBuffer = fs.readFileSync(TEST_IMAGE);
  const endImageFilename = await session.uploadAsset(
    imageBuffer,
    `test_end_image_${Date.now()}.jpg`,
    'image'
  );
  console.log(`  ✓ End image: ${endImageFilename}\n`);

  // Load templates
  console.log('Loading workflow templates...');
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);
  console.log('✓ Templates loaded\n');

  // Get the lightning i2v template
  const workflowId = 'wan_v2.2-14b-fp8_i2v_lightx2v';
  console.log(`Getting template for: ${workflowId}`);
  const template = await templates.getTemplate(workflowId);
  if (!template) {
    throw new Error(`Template not found: ${workflowId}`);
  }
  console.log(`✓ Template: ${template.descriptor.id}\n`);

  // Build job payload - providing ONLY referenceImageEnd
  const job: SogniJobPayload = {
    jobID: `test-end-only-${Date.now()}`,
    workflowId: workflowId,
    clientParams: {
      positivePrompt: 'A beautiful scene transitioning smoothly to the end frame, high quality, smooth motion',
      negativePrompt: 'blurry, low quality, static',
      width: 480,
      height: 480,
      frames: 1,  // Single frame for fast smoke test
      fps: 16,
      seed: 42,
      shift: 5.0,
    },
  };

  // Assets: ONLY end image, we'll still pass referenceImage to let builder work,
  // then manually remove the start_image node from the prompt
  const assets: AssetMap = {
    referenceImageEnd: { path: endImageFilename },
    referenceImage: { path: endImageFilename }, // Temporary, will be removed
  };

  console.log('='.repeat(70));
  console.log('TEST: WAN 2.2 I2V Lightning - End Image Only (NO start image)');
  console.log('='.repeat(70));
  console.log('');
  console.log(`End Image: ${endImageFilename}`);
  console.log(`Start Image: NONE (will be removed from workflow)`);
  console.log('');

  try {
    // Build prompt
    console.log('Building workflow prompt...');
    const { prompt, seed } = buildWorkflowPrompt(job, template, assets);
    console.log(`✓ Seed: ${seed}`);

    // CRITICAL: Remove the start_image node (node 80) and its references
    // This simulates having only an end image with no start image
    console.log('Removing start_image node (80) from workflow...');
    removeNodeAndReferences(prompt, '80');
    console.log('✓ Start image node removed');

    // Verify the WanFirstLastFrameToVideo node (81) now only has end_image
    const node81 = prompt['81'] as { inputs: Record<string, unknown> } | undefined;
    if (node81) {
      console.log(`  Node 81 inputs: ${JSON.stringify(Object.keys(node81.inputs))}`);
      if (node81.inputs.start_image) {
        console.log('  ⚠️  start_image still present - removal may have failed');
      } else {
        console.log('  ✓ start_image successfully removed');
      }
    }

    // Queue prompt
    console.log('\nQueueing job...');
    const startTime = Date.now();
    const promptId = await session.queuePrompt(prompt);
    console.log(`✓ Prompt ID: ${promptId}\n`);

    // Wait for completion with progress
    console.log('Generating...');
    let lastProgress = '';

    await new Promise<void>((resolve, reject) => {
      const timeout = 5 * 60 * 1000; // 5 minute timeout
      const timeoutId = setTimeout(() => {
        reject(new Error(`Generation timed out after 5 minutes`));
      }, timeout);

      session.watchPrompt(promptId, {
        onProgress: (progress) => {
          const { value, max } = progress;
          const percent = Math.round((value / max) * 100);
          const elapsed = formatTime(Date.now() - startTime);
          const status = `Progress: ${percent}% (${value}/${max}) - ${elapsed}`;
          if (status !== lastProgress) {
            process.stdout.write(`\r${status}    `);
            lastProgress = status;
          }
        },
        onError: (err) => {
          clearTimeout(timeoutId);
          reject(err);
        },
        onSuccess: () => {
          clearTimeout(timeoutId);
          process.stdout.write('\n');
          resolve();
        },
      });
    });

    const duration = Date.now() - startTime;

    // Collect artifacts
    const artifacts = await session.collectArtifacts(promptId);
    const videoArtifact = artifacts.find(a =>
      a.path.endsWith('.mp4') || a.path.endsWith('.webm')
    );

    console.log(`\n✅ SUCCESS - ${formatTime(duration)}`);
    if (videoArtifact) {
      console.log(`   Output: ${videoArtifact.path}`);
    }

    console.log('\n' + '='.repeat(70));
    console.log('RESULT: WanFirstLastFrameToVideo CAN work with only end_image!');
    console.log('');
    console.log('This means:');
    console.log('1. The node supports having only referenceImageEnd');
    console.log('2. We can update the manifest to allow end-image-only jobs');
    console.log('='.repeat(70));

  } catch (error) {
    const err = error as Error;
    console.log(`\n❌ FAILED: ${err.message}`);
    console.log('\n' + '='.repeat(70));
    console.log('RESULT: WanFirstLastFrameToVideo REQUIRES a start_image');
    console.log('');
    console.log('The node cannot work with only an end_image.');
    console.log('Users must provide referenceImage (start) or both images.');
    console.log('='.repeat(70));
    process.exit(1);
  }

  session.close();
}

main().catch((err) => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});

