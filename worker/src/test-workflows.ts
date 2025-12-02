/**
 * Test script for all WAN 2.2 workflows
 * 
 * Creates a 5-second (80 frames @ 16fps) test video from each workflow.
 * 
 * Usage:
 *   npx tsx src/test-workflows.ts [workflow-id]
 * 
 * If workflow-id is provided, only that workflow is tested.
 * Otherwise, all 5 workflows are tested sequentially.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ComfySession } from './comfy/session.js';
import { WorkflowTemplateManager } from './workflows/templateManager.js';
import { buildWorkflowPrompt, AssetMap } from './workflows/builder.js';
import { SogniJobPayload, WorkflowId } from './types.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');
const INPUT_DIR = path.join(COMFY_ROOT, 'input');

// Test configuration
const TEST_CONFIG = {
  frames: 80,        // 5 seconds at 16fps
  fps: 16,
  width: 832,
  height: 1216,
  steps: 4,          // Use distilled 4-step model
  shift: 8.0,
};

// Test assets from /input folder
const TEST_ASSETS = {
  image: 'sogni-photobooth-my-polar-bear-baby-raw.jpg',
  audio: 'boy-you-should-know.m4a',
  video: 'lil_yachty.mp4',
};

// Workflow test configurations
interface WorkflowTest {
  id: string;
  workflowId: WorkflowId;
  prompt: string;
  assets: AssetMap;
}

const WORKFLOW_TESTS: WorkflowTest[] = [
  {
    id: 'wan22-t2v-default',
    workflowId: 'wan/v2.2-14b/text-to-video',
    prompt: 'A majestic polar bear walking through a snowy forest, cinematic lighting, 4K quality',
    assets: {},
  },
  {
    id: 'wan22-i2v-default',
    workflowId: 'wan/v2.2-14b/image-to-video',
    prompt: 'The subject slowly turns their head and smiles warmly at the camera, gentle movement',
    assets: {
      startImage: { path: path.join(INPUT_DIR, TEST_ASSETS.image) },
    },
  },
  {
    id: 'wan22-s2v-default',
    workflowId: 'wan/v2.2-14b/sound-to-video',
    prompt: 'A person dancing energetically to music, dynamic movement, studio lighting',
    assets: {
      audio: { path: path.join(INPUT_DIR, TEST_ASSETS.audio) },
      referenceImage: { path: path.join(INPUT_DIR, TEST_ASSETS.image) },
    },
  },
  {
    id: 'wan22-animate-move',
    workflowId: 'wan/v2.2-14b/animate/move',
    prompt: 'The subject performs the movements from the reference video with natural motion',
    assets: {
      characterImage: { path: path.join(INPUT_DIR, TEST_ASSETS.image) },
      drivingVideo: { path: path.join(INPUT_DIR, TEST_ASSETS.video) },
    },
  },
  {
    id: 'wan22-animate-replace',
    workflowId: 'wan/v2.2-14b/animate/replace',
    prompt: 'The subject replaces the person in the video while maintaining their movements',
    assets: {
      characterImage: { path: path.join(INPUT_DIR, TEST_ASSETS.image) },
      sourceVideo: { path: path.join(INPUT_DIR, TEST_ASSETS.video) },
    },
  },
];

async function runWorkflowTest(
  session: ComfySession,
  templates: WorkflowTemplateManager,
  test: WorkflowTest,
): Promise<{ success: boolean; duration: number; error?: string; artifactPath?: string }> {
  const startTime = Date.now();
  
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Testing: ${test.id}`);
  console.log(`Workflow: ${test.workflowId}`);
  console.log(`${'='.repeat(60)}`);

  try {
    const template = await templates.getTemplate(test.workflowId);
    if (!template) {
      throw new Error(`Template not found: ${test.workflowId}`);
    }

    const job: SogniJobPayload = {
      jobID: `test-${test.id}-${Date.now()}`,
      workflowId: test.workflowId,
      clientParams: {
        positivePrompt: test.prompt,
        width: TEST_CONFIG.width,
        height: TEST_CONFIG.height,
        frames: TEST_CONFIG.frames,
        fps: TEST_CONFIG.fps,
        shift: TEST_CONFIG.shift,
      },
    };

    console.log(`Building prompt for ${TEST_CONFIG.frames} frames (${TEST_CONFIG.frames / TEST_CONFIG.fps}s)...`);
    const { prompt, seed, frames } = buildWorkflowPrompt(job, template, test.assets);
    console.log(`Seed: ${seed}, Frames: ${frames}`);

    console.log('Queueing prompt to ComfyUI...');
    const promptId = await session.queuePrompt(prompt);
    console.log(`Prompt ID: ${promptId}`);

    // Wait for completion with progress tracking
    await new Promise<void>((resolve, reject) => {
      let lastProgress = 0;
      
      session.watchPrompt(promptId, {
        onProgress: ({ value, max }) => {
          const percent = Math.round((value / max) * 100);
          if (percent !== lastProgress) {
            process.stdout.write(`\rProgress: ${percent}% (${value}/${max})`);
            lastProgress = percent;
          }
        },
        onError: (err) => {
          console.error(`\nError: ${err.message}`);
          reject(err);
        },
        onSuccess: () => {
          console.log('\nGeneration complete!');
          resolve();
        },
      });
    });

    // Collect artifacts
    const artifacts = await session.collectArtifacts(promptId);
    const videoArtifact = artifacts.find(a => 
      a.path.endsWith('.mp4') || a.path.endsWith('.webm')
    );

    const duration = Date.now() - startTime;
    
    if (videoArtifact) {
      console.log(`Output: ${videoArtifact.path}`);
      return { success: true, duration, artifactPath: videoArtifact.path };
    } else {
      console.log(`Artifacts: ${artifacts.map(a => a.path).join(', ') || 'none'}`);
      return { success: true, duration };
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed: ${errorMessage}`);
    return { success: false, duration, error: errorMessage };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const targetWorkflow = args[0];

  // Minimal config for testing
  const config = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'wan2.2'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'wan2.2', 'manifest.json'),
  };

  console.log('WAN 2.2 Workflow Test Suite');
  console.log('===========================');
  console.log(`ComfyUI URL: ${config.comfyUrl}`);
  console.log(`Workflow Root: ${config.workflowRoot}`);
  console.log(`Test Config: ${TEST_CONFIG.frames} frames @ ${TEST_CONFIG.fps}fps = ${TEST_CONFIG.frames / TEST_CONFIG.fps}s`);
  console.log(`Resolution: ${TEST_CONFIG.width}x${TEST_CONFIG.height}`);

  // Load templates
  const templates = new WorkflowTemplateManager(config.workflowManifest, config.workflowRoot);
  await templates.loadManifest();

  const availableWorkflows = templates.getAvailableWorkflowIds();
  console.log(`\nAvailable workflows: ${availableWorkflows.join(', ')}`);

  // Filter tests
  let testsToRun = WORKFLOW_TESTS;
  if (targetWorkflow) {
    testsToRun = WORKFLOW_TESTS.filter(t => 
      t.id === targetWorkflow || t.workflowId === targetWorkflow
    );
    if (testsToRun.length === 0) {
      console.error(`\nWorkflow not found: ${targetWorkflow}`);
      console.log('Available: ' + WORKFLOW_TESTS.map(t => t.id).join(', '));
      process.exit(1);
    }
  }

  // Create ComfyUI session
  const session = new ComfySession(config as any);
  await session.connect();
  console.log('\nConnected to ComfyUI');

  // Run tests
  const results: Array<{ id: string; success: boolean; duration: number; error?: string }> = [];

  for (const test of testsToRun) {
    // Check if workflow is available
    if (!availableWorkflows.includes(test.workflowId)) {
      console.log(`\nSkipping ${test.id} - workflow not available`);
      results.push({ id: test.id, success: false, duration: 0, error: 'Workflow not available' });
      continue;
    }

    const result = await runWorkflowTest(session, templates, test);
    results.push({ id: test.id, ...result });
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('TEST SUMMARY');
  console.log('='.repeat(60));
  
  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;
  
  for (const result of results) {
    const status = result.success ? '✓ PASS' : '✗ FAIL';
    const time = (result.duration / 1000).toFixed(1);
    console.log(`${status} ${result.id} (${time}s)${result.error ? ` - ${result.error}` : ''}`);
  }

  console.log(`\nTotal: ${passed} passed, ${failed} failed`);
  
  await session.disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});

