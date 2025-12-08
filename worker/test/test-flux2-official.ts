/**
 * Test using the OFFICIAL Flux.2 workflow directly
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ComfySession } from '../src/comfy/session.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Use the slothi.jpg fixture as the reference image
const REFERENCE_IMAGE = path.join(__dirname, 'fixtures', 'slothi.jpg');

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runOfficialWorkflow() {
  console.log('='.repeat(60));
  console.log('FLUX.2 DEV - OFFICIAL WORKFLOW TEST');
  console.log('='.repeat(60));

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
  };

  // Connect to ComfyUI
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // Upload the reference image
  console.log('Uploading reference image...');
  const imageBuffer = fs.readFileSync(REFERENCE_IMAGE);
  const filename = path.basename(REFERENCE_IMAGE);
  const comfyFilename = await session.uploadAsset(imageBuffer, filename, 'image');
  console.log(`✓ Uploaded as: ${comfyFilename}\n`);

  // Load the official workflow
  const officialWorkflowPath = path.join(COMFY_ROOT, 'user', 'default', 'workflows', 'image_flux2.json');
  const officialWorkflow = JSON.parse(fs.readFileSync(officialWorkflowPath, 'utf-8'));

  // Extract just the nodes as API format
  const prompt: Record<string, any> = {};
  
  for (const node of officialWorkflow.nodes) {
    // Skip bypassed nodes (mode 4)
    if (node.mode === 4) continue;
    
    const nodeData: any = {
      class_type: node.type,
      inputs: {},
    };
    
    // Get inputs from links
    if (node.inputs) {
      for (const input of node.inputs) {
        if (input.link !== null) {
          // Find the link
          const link = officialWorkflow.links.find((l: any) => l[0] === input.link);
          if (link) {
            const sourceNodeId = link[1];
            const sourceSlot = link[2];
            nodeData.inputs[input.name] = [String(sourceNodeId), sourceSlot];
          }
        } else if (input.widget) {
          // Widget value - get from widgets_values
          const widgetIndex = node.inputs.filter((i: any) => i.widget).indexOf(input);
          if (node.widgets_values && widgetIndex >= 0 && widgetIndex < node.widgets_values.length) {
            nodeData.inputs[input.name] = node.widgets_values[widgetIndex];
          }
        }
      }
    }
    
    // Get widget values
    if (node.widgets_values && node.widgets_values.length > 0) {
      // Map widget values based on node type
      switch (node.type) {
        case 'LoadImage':
          nodeData.inputs.image = node.widgets_values[0];
          break;
        case 'CLIPTextEncode':
          nodeData.inputs.text = node.widgets_values[0];
          break;
        case 'RandomNoise':
          nodeData.inputs.noise_seed = node.widgets_values[0];
          break;
        case 'FluxGuidance':
          nodeData.inputs.guidance = node.widgets_values[0];
          break;
        case 'KSamplerSelect':
          nodeData.inputs.sampler_name = node.widgets_values[0];
          break;
        case 'SaveImage':
          nodeData.inputs.filename_prefix = node.widgets_values[0];
          break;
        case 'VAELoader':
          nodeData.inputs.vae_name = node.widgets_values[0];
          break;
        case 'UNETLoader':
          nodeData.inputs.unet_name = node.widgets_values[0];
          nodeData.inputs.weight_dtype = node.widgets_values[1];
          break;
        case 'CLIPLoader':
          nodeData.inputs.clip_name = node.widgets_values[0];
          nodeData.inputs.type = node.widgets_values[1];
          nodeData.inputs.device = node.widgets_values[2];
          break;
        case 'EmptyFlux2LatentImage':
          nodeData.inputs.width = node.widgets_values[0];
          nodeData.inputs.height = node.widgets_values[1];
          nodeData.inputs.batch_size = node.widgets_values[2];
          break;
        case 'Flux2Scheduler':
          nodeData.inputs.steps = node.widgets_values[0];
          break;
        case 'ImageScaleToTotalPixels':
          nodeData.inputs.upscale_method = node.widgets_values[0];
          nodeData.inputs.megapixels = node.widgets_values[1];
          break;
        case 'PrimitiveNode':
          // Skip primitive nodes, they just hold values
          continue;
      }
    }
    
    prompt[String(node.id)] = nodeData;
  }

  // Set the reference image to our uploaded file
  if (prompt['46']) {
    prompt['46'].inputs.image = comfyFilename;
  }
  
  // Set a simple prompt that should use the reference
  if (prompt['6']) {
    prompt['6'].inputs.text = 'The same sloth character, photorealistic';
  }
  
  // Use random seed
  if (prompt['25']) {
    prompt['25'].inputs.noise_seed = Math.floor(Math.random() * 1000000000);
  }
  
  // Update filename prefix
  if (prompt['9']) {
    prompt['9'].inputs.filename_prefix = 'flux2_official_test';
  }

  console.log('Prompt nodes:', Object.keys(prompt).join(', '));
  console.log('Node 46 (LoadImage):', JSON.stringify(prompt['46'], null, 2));
  console.log('Node 43 (ReferenceLatent):', JSON.stringify(prompt['43'], null, 2));
  console.log('');

  // Queue prompt
  console.log('Queueing job...');
  const startTime = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${promptId}\n`);

  // Wait for completion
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

  console.log('\n' + '='.repeat(60));
  console.log('JOB COMPLETE');
  console.log('='.repeat(60));
  console.log(`Duration: ${formatTime(duration)}`);

  if (artifacts.length > 0) {
    console.log(`\n🖼️  Output: ${artifacts[0].path}`);
  }

  session.close();
}

runOfficialWorkflow().catch((err) => {
  console.error('\n❌ Test failed:', err.message);
  process.exit(1);
});

