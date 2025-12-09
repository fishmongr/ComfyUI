/**
 * Test 3-image context workflows for Qwen Image Edit and Flux.2 Dev
 *
 * Tests:
 * 1. Qwen Image Edit (full 20-step) - edit-3ref variant
 * 2. Qwen Image Edit Lightning (4-step) - edit-3ref variant
 * 3. Flux.2 Dev - context-3ref variant
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import sharp from 'sharp';
import { ComfySession } from '../src/comfy/session.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt, AssetMap } from '../src/workflows/builder.js';
import { SogniJobPayload, WorkflowId } from '../src/types.js';

dotenv.config();

/**
 * Center-crop an image to a square (CSS "cover" style)
 * Crops from center to make a 1:1 aspect ratio, then resizes to target size
 */
async function centerCropSquare(imageBuffer: Buffer, targetSize: number): Promise<Buffer> {
  const metadata = await sharp(imageBuffer).metadata();
  const { width, height } = metadata;

  if (!width || !height) {
    throw new Error('Could not read image dimensions');
  }

  // Calculate crop dimensions (take the smaller dimension as the square size)
  const cropSize = Math.min(width, height);

  // Calculate crop position (center)
  const left = Math.floor((width - cropSize) / 2);
  const top = Math.floor((height - cropSize) / 2);

  // Crop to square from center, then resize to target size
  return sharp(imageBuffer)
    .extract({ left, top, width: cropSize, height: cropSize })
    .resize(targetSize, targetSize, { fit: 'fill' })
    .jpeg({ quality: 95 })
    .toBuffer();
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Test images - using 3 separate placeholder images from test-assets
const TEST_IMAGES = [
  path.join(COMFY_ROOT, 'worker/test-assets/placeholder.jpg'),
  path.join(COMFY_ROOT, 'worker/test-assets/placeholder2.jpg'),
  path.join(COMFY_ROOT, 'worker/test-assets/placeholder3.jpg'),
];

interface TestConfig {
  name: string;
  workflowId: WorkflowId;
  templateVariant: string;
  prompt: string;
  steps: number;
  cfg: number;
  width?: number;
  height?: number;
  guidance?: number;
  shift?: number;
}

const TEST_CONFIGS: TestConfig[] = [
  {
    name: 'Qwen Image Edit (Full 25-step) - 3 Images',
    workflowId: 'qwen_image_edit_plus_fp8',
    templateVariant: 'edit-3ref',
    prompt: 'Merge the pink sloth, woman with bow, and mountain lake scene into one cohesive scene',
    steps: 25,
    cfg: 3.5, // Higher CFG for better prompt adherence
    width: 1024,
    height: 1024,
    shift: 3.0,
  },
  {
    name: 'Qwen Image Edit Lightning (4-step) - 3 Images',
    workflowId: 'qwen_image_edit_plus_fp8_lightning',
    templateVariant: 'edit-3ref',
    prompt: 'Merge the pink sloth, woman with bow, and mountain lake scene into one cohesive scene',
    steps: 4,
    cfg: 1.0,
    width: 1024,
    height: 1024,
    shift: 3.0,
  },
  {
    name: 'Flux.2 Dev Context - 3 Images',
    workflowId: 'flux2_dev_fp8',
    templateVariant: 'context-3ref',
    prompt: 'Merge the pink sloth, woman with bow, and mountain lake scene into one cohesive scene',
    steps: 25,
    cfg: 4.0,
    width: 1024,
    height: 1024,
    guidance: 4.0,
  },
];

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runTest(
  config: TestConfig,
  session: ComfySession,
  templates: WorkflowTemplateManager,
  uploadedImages: string[]
): Promise<{ success: boolean; duration: number; output?: string; error?: string }> {
  console.log('\n' + '='.repeat(70));
  console.log(`TEST: ${config.name}`);
  console.log('='.repeat(70));
  console.log(`Workflow: ${config.workflowId} (${config.templateVariant})`);
  console.log(`Steps: ${config.steps}, CFG: ${config.cfg}`);
  console.log(`Prompt: ${config.prompt.slice(0, 60)}...`);
  console.log('');

  try {
    // Get template
    const template = await templates.getTemplate(config.workflowId, config.templateVariant);
    if (!template) {
      throw new Error(`Template not found: ${config.workflowId} (${config.templateVariant})`);
    }
    console.log(`✓ Template: ${template.descriptor.id}`);

    // Build job payload
    const job: SogniJobPayload = {
      jobID: `test-3ref-${config.workflowId}-${Date.now()}`,
      workflowId: config.workflowId,
      clientParams: {
        positivePrompt: config.prompt,
        steps: config.steps,
        cfg: config.cfg,
        seed: -1,
        templateVariant: config.templateVariant,
        frames: 1,
        width: config.width || 1024,
        height: config.height || 1024,
        ...(config.guidance && { guidance: config.guidance }),
        ...(config.shift && { shift: config.shift }),
      },
    };

    // Set up assets with all 3 context images
    const assets: AssetMap = {
      contextImage1: { path: uploadedImages[0] },
      contextImage2: { path: uploadedImages[1] },
      contextImage3: { path: uploadedImages[2] },
    };

    // Build prompt
    console.log('Building workflow prompt...');
    const { prompt, seed } = buildWorkflowPrompt(job, template, assets);
    console.log(`✓ Seed: ${seed}`);

    // Queue prompt
    console.log('Queueing job...');
    const startTime = Date.now();
    const promptId = await session.queuePrompt(prompt);
    console.log(`✓ Prompt ID: ${promptId}\n`);

    // Wait for completion with progress
    console.log('Generating...');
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
    const imageArtifact = artifacts.find(a =>
      a.path.endsWith('.png') || a.path.endsWith('.jpg') || a.path.endsWith('.jpeg')
    );

    console.log(`\n✅ SUCCESS - ${formatTime(duration)} (${(duration / 1000 / config.steps).toFixed(2)}s/step)`);
    if (imageArtifact) {
      console.log(`   Output: ${imageArtifact.path}`);
    }

    return { success: true, duration, output: imageArtifact?.path };
  } catch (error) {
    const err = error as Error;
    console.log(`\n❌ FAILED: ${err.message}`);
    return { success: false, duration: 0, error: err.message };
  }
}

async function main() {
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log('║           3-IMAGE CONTEXT WORKFLOW TEST SUITE                        ║');
  console.log('╠══════════════════════════════════════════════════════════════════════╣');
  console.log('║  Testing Qwen Image Edit (Full), Qwen Lightning, and Flux.2 Dev      ║');
  console.log('╚══════════════════════════════════════════════════════════════════════╝');
  console.log('');

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'image'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'image', 'manifest.json'),
  };

  // Connect to ComfyUI
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // Upload test images with center-crop for square output
  // The first image determines Qwen's output dimensions, so we crop it square
  console.log('Uploading test images (center-cropping first image to 1024x1024 for square output)...');
  const uploadedImages: string[] = [];
  for (let i = 0; i < TEST_IMAGES.length; i++) {
    const imagePath = TEST_IMAGES[i];
    let imageBuffer: Buffer = fs.readFileSync(imagePath);

    // Center-crop the first image to ensure square output from Qwen
    if (i === 0) {
      console.log(`  Applying center-crop to first image...`);
      imageBuffer = Buffer.from(await centerCropSquare(imageBuffer, 1024));
    }

    const filename = `test_context_${i + 1}_${path.basename(imagePath)}`;
    const comfyFilename = await session.uploadAsset(imageBuffer, filename, 'image');
    uploadedImages.push(comfyFilename);
    console.log(`  ✓ Image ${i + 1}: ${comfyFilename}${i === 0 ? ' (cropped to 1024x1024)' : ''}`);
  }
  console.log('');

  // Load templates
  console.log('Loading workflow templates...');
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);
  console.log('✓ Templates loaded\n');

  // Run all tests
  const results: Array<{ name: string; success: boolean; duration: number; output?: string; error?: string }> = [];

  for (const config of TEST_CONFIGS) {
    const result = await runTest(config, session, templates, uploadedImages);
    results.push({ name: config.name, ...result });
  }

  // Print summary
  console.log('\n');
  console.log('╔══════════════════════════════════════════════════════════════════════╗');
  console.log('║                           TEST SUMMARY                               ║');
  console.log('╚══════════════════════════════════════════════════════════════════════╝');
  console.log('');

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  for (const result of results) {
    const status = result.success ? '✅ PASS' : '❌ FAIL';
    const time = result.success ? formatTime(result.duration) : result.error || 'Unknown error';
    console.log(`${status} | ${result.name}`);
    console.log(`       ${result.success ? `Time: ${time}` : `Error: ${time}`}`);
    if (result.output) {
      console.log(`       Output: ${result.output}`);
    }
    console.log('');
  }

  console.log('─'.repeat(70));
  console.log(`Total: ${passed} passed, ${failed} failed`);
  console.log('');

  session.close();

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\n❌ Test suite failed:', err.message);
  process.exit(1);
});

