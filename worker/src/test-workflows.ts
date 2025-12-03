/**
 * Test script for all WAN 2.2 workflows with benchmarking
 *
 * Creates a 5-second (80 frames @ 16fps) test video from each workflow.
 *
 * Usage:
 *   npx tsx src/test-workflows.ts [workflow-id...]
 *
 * If workflow-id is provided, only those workflows are tested.
 * Otherwise, all 5 workflows are tested sequentially.
 */

import fs from 'node:fs';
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
  width: 480,
  height: 480,
  steps: 4,          // Use distilled 4-step model
  shift: 8.0,
};

// Test assets from /input folder
const TEST_ASSETS = {
  image: 'sogni-photobooth-my-polar-bear-baby-raw.jpg',
  audio: 'boy-you-should-know.m4a',
  // Use single-person video for animate workflows (lil_yachty.mp4 has multiple people)
  video: 'boy-you-should-know_832x1216_160f_10.0s_with_ref_s2v_20251126_112759_00001_.mp4',
};

// Workflow test configurations
interface WorkflowTest {
  id: string;
  workflowId: WorkflowId;
  prompt: string;
  assets: AssetMap;
  extraParams?: Record<string, unknown>;
}

const WORKFLOW_TESTS: WorkflowTest[] = [
  {
    id: 'wan22-t2v-default',
    workflowId: 'wan/v2.2-14b-fp8/text-to-video-4step',
    prompt: 'A majestic polar bear walking through a snowy forest, cinematic lighting, 4K quality',
    assets: {},
  },
  {
    id: 'wan22-i2v-default',
    workflowId: 'wan/v2.2-14b-fp8/image-to-video-4step',
    prompt: 'The subject slowly turns their head and smiles warmly at the camera, gentle movement',
    assets: {
      // ComfyUI LoadImage expects just filename relative to input folder
      startImage: { path: TEST_ASSETS.image },
    },
  },
  {
    id: 'wan22-s2v-default',
    workflowId: 'wan/v2.2-14b-fp8/sound-to-video-4step',
    prompt: 'A person dancing energetically to music, dynamic movement, studio lighting',
    assets: {
      // ComfyUI expects just filenames relative to input folder
      audio: { path: TEST_ASSETS.audio },
      referenceImage: { path: TEST_ASSETS.image },
    },
  },
  {
    id: 'wan22-animate-move',
    workflowId: 'wan/v2.2-14b-fp8/animate-move-4step',
    prompt: 'The subject performs the movements from the reference video with natural motion',
    assets: {
      // ComfyUI expects just filenames relative to input folder
      characterImage: { path: TEST_ASSETS.image },
      drivingVideo: { path: TEST_ASSETS.video },
    },
  },
  {
    id: 'wan22-animate-replace',
    workflowId: 'wan/v2.2-14b-fp8/animate-replace-4step',
    prompt: 'The subject replaces the person in the video while maintaining their movements',
    assets: {
      // ComfyUI expects just filenames relative to input folder
      characterImage: { path: TEST_ASSETS.image },
      sourceVideo: { path: TEST_ASSETS.video },
    },
    // SAM2 click coordinates - center of frame for character detection
    extraParams: {
      sam2Coordinates: `[{"x": ${Math.floor(TEST_CONFIG.width / 2)}, "y": ${Math.floor(TEST_CONFIG.height / 2)}}]`,
    },
  },
];

interface BenchmarkResult {
  id: string;
  workflowId: string;
  success: boolean;
  duration: number;
  frames: number;
  fps: number;
  resolution: string;
  framesPerSecond?: number;
  secondsPerFrame?: number;
  error?: string;
  artifactPath?: string;
}

async function runWorkflowTest(
  session: ComfySession,
  templates: WorkflowTemplateManager,
  test: WorkflowTest,
): Promise<BenchmarkResult> {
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
        ...test.extraParams,
      },
    };

    console.log(`Building prompt for ${TEST_CONFIG.frames} frames (${TEST_CONFIG.frames / TEST_CONFIG.fps}s)...`);
    const { prompt, seed, frames } = buildWorkflowPrompt(job, template, test.assets);
    console.log(`Seed: ${seed}, Frames: ${frames}`);
    
    // Debug: show key node values
    const p = prompt as Record<string, any>;
    if (p['62']) console.log(`Node 62 (LoadImage): ${JSON.stringify(p['62'].inputs)}`);
    if (p['90']) console.log(`Node 90 (LoadVideo): ${JSON.stringify(p['90'].inputs)}`);
    if (p['95']) console.log(`Node 95 (SAM2): ${JSON.stringify(p['95']?.inputs?.coordinates_positive)}`);
    if (p['98']) console.log(`Node 98 (ImageScale): width=${p['98']?.inputs?.width}, height=${p['98']?.inputs?.height}, crop=${p['98']?.inputs?.crop}`);
    if (p['100']) console.log(`Node 100 (WanAnimateToVideo): width=${p['100']?.inputs?.width}, height=${p['100']?.inputs?.height}`);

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
    const durationSec = duration / 1000;
    const framesPerSecond = frames / durationSec;
    const secondsPerFrame = durationSec / frames;

    console.log(`\nBenchmark: ${frames} frames in ${durationSec.toFixed(1)}s`);
    console.log(`  → ${framesPerSecond.toFixed(2)} frames/sec`);
    console.log(`  → ${secondsPerFrame.toFixed(2)} sec/frame`);

    if (videoArtifact) {
      console.log(`Output: ${videoArtifact.path}`);
    } else {
      console.log(`Artifacts: ${artifacts.map(a => a.path).join(', ') || 'none'}`);
    }

    return {
      id: test.id,
      workflowId: test.workflowId,
      success: true,
      duration,
      frames,
      fps: TEST_CONFIG.fps,
      resolution: `${TEST_CONFIG.width}x${TEST_CONFIG.height}`,
      framesPerSecond,
      secondsPerFrame,
      artifactPath: videoArtifact?.path,
    };
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed: ${errorMessage}`);
    return {
      id: test.id,
      workflowId: test.workflowId,
      success: false,
      duration,
      frames: TEST_CONFIG.frames,
      fps: TEST_CONFIG.fps,
      resolution: `${TEST_CONFIG.width}x${TEST_CONFIG.height}`,
      error: errorMessage,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);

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
  const templates = await WorkflowTemplateManager.create(config.workflowManifest);

  const availableWorkflows = templates.listWorkflowIds();
  console.log(`\nAvailable workflows: ${availableWorkflows.join(', ')}`);

  // Filter tests - support multiple workflow IDs as arguments
  let testsToRun = WORKFLOW_TESTS;
  if (args.length > 0) {
    testsToRun = WORKFLOW_TESTS.filter(t =>
      args.includes(t.id) || args.includes(t.workflowId)
    );
    if (testsToRun.length === 0) {
      console.error(`\nNo matching workflows found for: ${args.join(', ')}`);
      console.log('Available: ' + WORKFLOW_TESTS.map(t => t.id).join(', '));
      process.exit(1);
    }
  }

  // Create ComfyUI session
  const session = new ComfySession(config as any);
  await session.connect();
  console.log('\nConnected to ComfyUI');

  // Run tests
  const results: BenchmarkResult[] = [];

  for (const test of testsToRun) {
    // Check if workflow is available
    if (!templates.hasWorkflow(test.workflowId)) {
      console.log(`\nSkipping ${test.id} - workflow not available`);
      results.push({
        id: test.id,
        workflowId: test.workflowId,
        success: false,
        duration: 0,
        frames: TEST_CONFIG.frames,
        fps: TEST_CONFIG.fps,
        resolution: `${TEST_CONFIG.width}x${TEST_CONFIG.height}`,
        error: 'Workflow not available',
      });
      continue;
    }

    const result = await runWorkflowTest(session, templates, test);
    results.push(result);
  }

  // Summary
  console.log('\n' + '='.repeat(70));
  console.log('BENCHMARK SUMMARY');
  console.log('='.repeat(70));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  console.log(`\nTest Configuration:`);
  console.log(`  Resolution: ${TEST_CONFIG.width}x${TEST_CONFIG.height}`);
  console.log(`  Frames: ${TEST_CONFIG.frames} @ ${TEST_CONFIG.fps}fps = ${TEST_CONFIG.frames / TEST_CONFIG.fps}s video`);
  console.log(`  Steps: ${TEST_CONFIG.steps}`);

  console.log(`\nResults:`);
  console.log('-'.repeat(70));
  console.log(`${'Workflow'.padEnd(25)} ${'Status'.padEnd(8)} ${'Time'.padEnd(10)} ${'FPS'.padEnd(10)} ${'sec/frame'}`);
  console.log('-'.repeat(70));

  for (const result of results) {
    const status = result.success ? '✓ PASS' : '✗ FAIL';
    const time = `${(result.duration / 1000).toFixed(1)}s`;
    const fps = result.framesPerSecond ? result.framesPerSecond.toFixed(2) : 'N/A';
    const spf = result.secondsPerFrame ? result.secondsPerFrame.toFixed(2) : 'N/A';
    console.log(`${result.id.padEnd(25)} ${status.padEnd(8)} ${time.padEnd(10)} ${fps.padEnd(10)} ${spf}`);
  }

  console.log('-'.repeat(70));

  // Calculate averages for successful runs
  const successfulResults = results.filter(r => r.success && r.framesPerSecond);
  if (successfulResults.length > 0) {
    const avgFps = successfulResults.reduce((sum, r) => sum + (r.framesPerSecond || 0), 0) / successfulResults.length;
    const avgSpf = successfulResults.reduce((sum, r) => sum + (r.secondsPerFrame || 0), 0) / successfulResults.length;
    const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

    console.log(`\nAverages (successful runs):`);
    console.log(`  Frames/sec: ${avgFps.toFixed(2)}`);
    console.log(`  Sec/frame: ${avgSpf.toFixed(2)}`);
    console.log(`  Total time: ${(totalDuration / 1000).toFixed(1)}s`);
  }

  console.log(`\nTotal: ${passed} passed, ${failed} failed`);

  // Save benchmark results to file
  const benchmarkFile = path.join(COMFY_ROOT, 'benchmarks', `wan22_${TEST_CONFIG.width}x${TEST_CONFIG.height}_${Date.now()}.json`);
  const benchmarkData = {
    timestamp: new Date().toISOString(),
    config: TEST_CONFIG,
    results,
    summary: {
      passed,
      failed,
      avgFps: successfulResults.length > 0
        ? successfulResults.reduce((sum, r) => sum + (r.framesPerSecond || 0), 0) / successfulResults.length
        : null,
    },
  };

  try {
    fs.mkdirSync(path.dirname(benchmarkFile), { recursive: true });
    fs.writeFileSync(benchmarkFile, JSON.stringify(benchmarkData, null, 2));
    console.log(`\nBenchmark saved: ${benchmarkFile}`);
  } catch (err) {
    console.error(`Failed to save benchmark: ${err}`);
  }

  session.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});

