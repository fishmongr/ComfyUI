/**
 * Test Flux.2 Dev 3-ref workflow only
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { ComfySession } from '../src/comfy/session.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt, AssetMap } from '../src/workflows/builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

async function centerCropSquare(imageBuffer: Buffer, targetSize: number): Promise<Buffer> {
  const metadata = await sharp(imageBuffer).metadata();
  const { width, height } = metadata;
  if (!width || !height) throw new Error('Could not read image dimensions');
  const cropSize = Math.min(width, height);
  const left = Math.floor((width - cropSize) / 2);
  const top = Math.floor((height - cropSize) / 2);
  return sharp(imageBuffer)
    .extract({ left, top, width: cropSize, height: cropSize })
    .resize(targetSize, targetSize, { fit: 'fill' })
    .jpeg({ quality: 95 })
    .toBuffer();
}

async function main() {
  console.log('Testing Flux.2 Dev 3-ref only...\n');

  const session = new ComfySession({
    comfyUrl: 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'image'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'image', 'manifest.json'),
  } as any);

  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // Upload images with center-crop for first image
  const images = [
    path.join(COMFY_ROOT, 'worker/test-assets/placeholder.jpg'),
    path.join(COMFY_ROOT, 'worker/test-assets/placeholder2.jpg'),
    path.join(COMFY_ROOT, 'worker/test-assets/placeholder3.jpg'),
  ];

  console.log('Uploading images...');
  const uploaded: string[] = [];
  for (let i = 0; i < images.length; i++) {
    let buf: Buffer = fs.readFileSync(images[i]);
    if (i === 0) {
      console.log('  Center-cropping first image to 1024x1024...');
      buf = Buffer.from(await centerCropSquare(buf, 1024));
    }
    const name = await session.uploadAsset(buf, `flux_3ref_test_${i + 1}.jpg`, 'image');
    uploaded.push(name);
    console.log(`  ✓ Image ${i + 1}: ${name}`);
  }

  console.log('\nLoading template...');
  const templates = await WorkflowTemplateManager.create(
    path.join(COMFY_ROOT, 'workflows', 'image', 'manifest.json')
  );
  const template = await templates.getTemplate('flux2_dev_fp8', 'context-3ref');
  if (!template) throw new Error('Template not found');
  console.log(`✓ Template: ${template.descriptor.id}\n`);

  const job = {
    jobID: `flux-3ref-test-${Date.now()}`,
    workflowId: 'flux2_dev_fp8' as const,
    clientParams: {
      positivePrompt: 'Merge the pink sloth, woman with bow, and mountain lake scene into one cohesive scene',
      steps: 25,
      cfg: 4.0,
      seed: -1,
      width: 1024,
      height: 1024,
      guidance: 4.0,
    },
  };

  const assets: AssetMap = {
    contextImage1: { path: uploaded[0] },
    contextImage2: { path: uploaded[1] },
    contextImage3: { path: uploaded[2] },
  };

  console.log('Building prompt...');
  const { prompt, seed } = buildWorkflowPrompt(job, template, assets);
  console.log(`✓ Seed: ${seed}\n`);

  console.log('Queueing job...');
  const startTime = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${promptId}\n`);

  console.log('Generating...');
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timeout after 5 minutes')), 5 * 60 * 1000);
    session.watchPrompt(promptId, {
      onProgress: (p) => {
        const pct = Math.round((p.value / p.max) * 100);
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        process.stdout.write(`\rProgress: ${pct}% (${p.value}/${p.max}) - ${elapsed}s    `);
      },
      onError: (e) => {
        clearTimeout(timeout);
        reject(e);
      },
      onSuccess: () => {
        clearTimeout(timeout);
        console.log('\n');
        resolve();
      },
    });
  });

  const duration = ((Date.now() - startTime) / 1000).toFixed(1);
  const artifacts = await session.collectArtifacts(promptId);
  const imageArtifact = artifacts.find(a => a.path.endsWith('.png') || a.path.endsWith('.jpg'));

  console.log(`✅ SUCCESS - ${duration}s`);
  if (imageArtifact) {
    console.log(`   Output: ${imageArtifact.path}`);
  }

  session.close();
}

main().catch((e) => {
  console.error(`\n❌ FAILED: ${e.message}`);
  process.exit(1);
});






