/**
 * Test Z-Image Turbo text-to-image
 */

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

// Configuration for Z-Image Turbo test
const JOB_CONFIG = {
  workflowId: 'z_image_turbo_bf16' as WorkflowId,
  templateVariant: 't2i',
  prompt: `Character 1: A Chinese man wearing a T-shirt with the text “Z-IMAGE” laughing mockingly and pointing at Character 2.
Character 2: american fat man wearing a T-shirt with the text “FLUX 2 (so heavy)”, (full body shot:1.2).
Scene: Dramatic lighting, detailed, (satiric style:1.65), (goofy:1.25), CGI, (realistic image:1.2)`,
  width: 1248,
  height: 832,
  steps: 8, // Z-Image Turbo uses fewer steps
  guidance: 4.0,
  seed: -1, // Random seed
};

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runZImageTest() {
  console.log('='.repeat(60));
  console.log('Z-IMAGE TURBO - TEXT TO IMAGE TEST');
  console.log('='.repeat(60));
  console.log(`Resolution: ${JOB_CONFIG.width}x${JOB_CONFIG.height}`);
  console.log(`Steps: ${JOB_CONFIG.steps}, Guidance: ${JOB_CONFIG.guidance}`);
  console.log(`Template: ${JOB_CONFIG.workflowId} (${JOB_CONFIG.templateVariant})`);
  console.log(`Prompt: ${JOB_CONFIG.prompt.slice(0, 60)}...`);
  console.log('');

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'image'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'image', 'manifest.json'),
  };

  // 1. Connect to ComfyUI
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // 2. Load templates
  console.log('Loading workflow templates...');
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);

  const template = await templates.getTemplate(JOB_CONFIG.workflowId, JOB_CONFIG.templateVariant);
  if (!template) {
    throw new Error(`Template not found: ${JOB_CONFIG.workflowId} (${JOB_CONFIG.templateVariant})`);
  }
  console.log(`✓ Template loaded: ${template.descriptor.id}\n`);

  // 3. Build job payload
  const job: SogniJobPayload = {
    jobID: `z-image-${Date.now()}`,
    workflowId: JOB_CONFIG.workflowId,
    clientParams: {
      positivePrompt: JOB_CONFIG.prompt,
      width: JOB_CONFIG.width,
      height: JOB_CONFIG.height,
      steps: JOB_CONFIG.steps,
      guidance: JOB_CONFIG.guidance,
      seed: JOB_CONFIG.seed,
      templateVariant: JOB_CONFIG.templateVariant,
      frames: 1,
    },
  };

  // 4. Build prompt
  console.log('Building workflow prompt...');
  const assets: AssetMap = {};
  const { prompt, seed } = buildWorkflowPrompt(job, template, assets);
  console.log(`✓ Seed: ${seed}\n`);

  // 5. Queue prompt
  console.log('Queueing job...');
  const startTime = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${promptId}\n`);

  // Wait for completion with progress
  console.log('Generating image...');
  let lastProgress = '';

  await new Promise<void>((resolve, reject) => {
    const timeout = 10 * 60 * 1000;
    const timeoutId = setTimeout(() => {
      reject(new Error(`Generation timed out after 10 minutes`));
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
        console.error(`\n[ERROR] ${err.message}`);
        reject(err);
      },
      onSuccess: () => {
        clearTimeout(timeoutId);
        process.stdout.write('\n');
        console.log('\n✓ Generation complete!');
        resolve();
      },
    });
  });

  const duration = Date.now() - startTime;

  // Collect artifacts
  console.log('\nCollecting output...');
  const artifacts = await session.collectArtifacts(promptId);

  const imageArtifact = artifacts.find(a =>
    a.path.endsWith('.png') || a.path.endsWith('.jpg') || a.path.endsWith('.jpeg')
  );

  console.log('\n' + '='.repeat(60));
  console.log('JOB COMPLETE');
  console.log('='.repeat(60));
  console.log(`Duration: ${formatTime(duration)}`);
  console.log(`Seconds/step: ${(duration / 1000 / JOB_CONFIG.steps).toFixed(2)}`);

  if (imageArtifact) {
    console.log(`\n🖼️  Output: ${imageArtifact.path}`);
  } else {
    console.log(`Artifacts: ${artifacts.map(a => a.path).join(', ') || 'none'}`);
  }

  session.close();
}

runZImageTest().catch((err) => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});

