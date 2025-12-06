/**
 * One-off test job - runs a single text-to-video generation
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ComfySession } from '../src/comfy/session.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import { SogniJobPayload, WorkflowId } from '../src/types.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Configuration for this one-off job
// Note: Request 1 extra frame because the workflow skips the overbaked first frame
const DESIRED_FRAMES = 77;
const FIXED_SEED = 4196426966; // Same seed as previous run
const JOB_CONFIG = {
  workflowId: 'wan_v2.2-14b-fp8_t2v' as WorkflowId, // Full model (no speed lora)
  prompt: 'Cinematic pan out reveal shot, a young chubby Korean man with round baby face and distinctly Korean features explosively projectile vomiting an enormous torrent of silver sardines like a fire hose, fish flying everywhere in slow motion, his adorable cute Singaporean wife with sweet face and their precious cute 3 year old daughter with chubby cheeks lovingly patting his back looking concerned, Singapore flag waving majestically in the background, the camera dramatically pulls back to reveal the absurd scene, sardines splashing onto the floor in massive quantities, dramatic cinematic lighting, shallow depth of field, high quality 4K, film grain',
  negativePrompt: '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW',
  width: 720,
  height: 1280,
  frames: DESIRED_FRAMES + 1, // +1 to compensate for first-frame skip
  fps: 16,
  seed: FIXED_SEED, // Use fixed seed for reproducibility
  lightning: false, // Full 20-step model (no speed lora)
};

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runOneOffJob() {
  console.log('='.repeat(60));
  console.log('ONE-OFF TEXT-TO-VIDEO JOB');
  console.log('='.repeat(60));
  console.log(`Resolution: ${JOB_CONFIG.width}x${JOB_CONFIG.height} (portrait)`);
  console.log(`Frames: ${JOB_CONFIG.frames} @ ${JOB_CONFIG.fps}fps = ${(JOB_CONFIG.frames / JOB_CONFIG.fps).toFixed(1)}s video`);
  console.log(`Workflow: ${JOB_CONFIG.workflowId}`);
  console.log(`Prompt: ${JOB_CONFIG.prompt.slice(0, 80)}...`);
  console.log('');

  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'wan2.2'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'wan2.2', 'manifest.json'),
  };

  // Load templates
  console.log('Loading workflow templates...');
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);

  const template = await templates.getTemplate(JOB_CONFIG.workflowId);
  if (!template) {
    throw new Error(`Template not found: ${JOB_CONFIG.workflowId}`);
  }
  console.log('✓ Template loaded\n');

  // Build job payload
  const job: SogniJobPayload = {
    jobID: `oneoff-${Date.now()}`,
    workflowId: JOB_CONFIG.workflowId,
    clientParams: {
      positivePrompt: JOB_CONFIG.prompt,
      negativePrompt: JOB_CONFIG.negativePrompt,
      width: JOB_CONFIG.width,
      height: JOB_CONFIG.height,
        frames: JOB_CONFIG.frames,
        fps: JOB_CONFIG.fps,
        lightning: JOB_CONFIG.lightning,
        ...(JOB_CONFIG.seed && { seed: JOB_CONFIG.seed }),
      },
    };

  // Build prompt
  console.log('Building workflow prompt...');
  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, {});
  console.log(`✓ Seed: ${seed}, Frames: ${frames}\n`);

  // Connect to ComfyUI
  console.log(`Connecting to ComfyUI at ${comfyConfig.comfyUrl}...`);
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('✓ Connected to ComfyUI\n');

  // Queue prompt
  console.log('Queueing job...');
  const startTime = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`✓ Prompt ID: ${promptId}\n`);

  // Wait for completion with progress
  console.log('Generating video (this will take several minutes)...');
  let lastProgress = '';

  await new Promise<void>((resolve, reject) => {
    const timeout = 30 * 60 * 1000; // 30 minute timeout for long video
    const timeoutId = setTimeout(() => {
      reject(new Error(`Generation timed out after 30 minutes`));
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

  const videoArtifact = artifacts.find(a =>
    a.path.endsWith('.mp4') || a.path.endsWith('.webm')
  );

  console.log('\n' + '='.repeat(60));
  console.log('JOB COMPLETE');
  console.log('='.repeat(60));
  console.log(`Duration: ${formatTime(duration)}`);
  console.log(`Frames/sec: ${(frames / (duration / 1000)).toFixed(2)}`);

  if (videoArtifact) {
    console.log(`\n📹 Output: ${videoArtifact.path}`);
  } else {
    console.log(`Artifacts: ${artifacts.map(a => a.path).join(', ') || 'none'}`);
  }

  session.close();
}

runOneOffJob().catch((err) => {
  console.error('\n❌ Job failed:', err.message);
  process.exit(1);
});

