/**
 * Test Flux.2 Dev with context image (reference-guided generation)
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

// Configuration for Flux.2 context test
const JOB_CONFIG = {
  workflowId: 'flux2-dev' as WorkflowId,
  templateVariant: 'context-1ref', // Single reference image
  // Prompt for VERY different style from the neon/colorful source image
  prompt: 'This character reimagined as a realistic bronze sculpture in a museum, classical renaissance art style, marble pedestal, museum lighting, sepia tones, muted earth colors, ancient artifact aesthetic, photorealistic museum photograph',
  width: 1024,
  height: 1024,
  steps: 25,
  guidance: 5.0,
  seed: -1, // Random seed to avoid any caching
};

// Use the slothi.jpg fixture as the reference image
const REFERENCE_IMAGE = path.join(__dirname, 'fixtures', 'slothi.jpg');

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runFlux2ContextTest() {
  console.log('='.repeat(60));
  console.log('FLUX.2 DEV - CONTEXT IMAGE TEST');
  console.log('='.repeat(60));
  console.log(`Resolution: ${JOB_CONFIG.width}x${JOB_CONFIG.height}`);
  console.log(`Steps: ${JOB_CONFIG.steps}, Guidance: ${JOB_CONFIG.guidance}`);
  console.log(`Template: ${JOB_CONFIG.workflowId} (${JOB_CONFIG.templateVariant})`);
  console.log(`Reference: ${REFERENCE_IMAGE}`);
  console.log(`Prompt: ${JOB_CONFIG.prompt.slice(0, 60)}...`);
  console.log('');

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'image'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'image', 'manifest.json'),
  };

  // 1. Connect to ComfyUI FIRST
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // 2. Upload the reference image and get the ComfyUI filename
  console.log('Uploading reference image...');
  const imageBuffer = fs.readFileSync(REFERENCE_IMAGE);
  const filename = path.basename(REFERENCE_IMAGE);
  const comfyFilename = await session.uploadAsset(imageBuffer, filename, 'image');
  console.log(`✓ Uploaded as: ${comfyFilename}\n`);

  // 3. Load templates
  console.log('Loading workflow templates...');
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);

  const template = await templates.getTemplate(JOB_CONFIG.workflowId, JOB_CONFIG.templateVariant);
  if (!template) {
    throw new Error(`Template not found: ${JOB_CONFIG.workflowId} (${JOB_CONFIG.templateVariant})`);
  }
  console.log(`✓ Template loaded: ${template.descriptor.id}\n`);

  // 4. Build job payload
  const job: SogniJobPayload = {
    jobID: `flux2-context-${Date.now()}`,
    workflowId: JOB_CONFIG.workflowId,
    clientParams: {
      positivePrompt: JOB_CONFIG.prompt,
      width: JOB_CONFIG.width,
      height: JOB_CONFIG.height,
      steps: JOB_CONFIG.steps,
      guidance: JOB_CONFIG.guidance,
      seed: JOB_CONFIG.seed,
      templateVariant: JOB_CONFIG.templateVariant,
      frames: 1, // Image workflow
    },
  };

  // 5. Set up assets with the UPLOADED filename (not local path)
  // This matches how jobRunner.ts handles remote assets
  const assets: AssetMap = {
    contextImage1: {
      path: comfyFilename, // Use the ComfyUI filename, not local path
    },
  };

  // 6. Build prompt with correct assets
  console.log('Building workflow prompt...');
  const { prompt, seed } = buildWorkflowPrompt(job, template, assets);
  console.log(`✓ Seed: ${seed}`);

  // Debug: dump key nodes
  console.log('\n--- KEY NODES IN PROMPT ---');
  console.log('Node 46 (LoadImage):', JSON.stringify(prompt['46'], null, 2));
  console.log('Node 45 (ImageScale):', JSON.stringify(prompt['45'], null, 2));
  console.log('Node 44 (VAEEncode):', JSON.stringify(prompt['44'], null, 2));
  console.log('Node 43 (ReferenceLatent):', JSON.stringify(prompt['43'], null, 2));
  console.log('Node 22 (BasicGuider):', JSON.stringify(prompt['22'], null, 2));
  console.log('--- END KEY NODES ---\n');

  // 7. Queue prompt
  console.log('Queueing job...');
  const startTime = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${promptId}\n`);

  // Wait for completion with progress
  console.log('Generating image...');
  let lastProgress = '';

  await new Promise<void>((resolve, reject) => {
    const timeout = 10 * 60 * 1000; // 10 minute timeout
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

runFlux2ContextTest().catch((err) => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});
