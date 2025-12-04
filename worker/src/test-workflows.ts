/**
 * Test script for all WAN 2.2 workflows with benchmarking
 *
 * Features:
 * - All 5 WAN 2.2 workflows (t2v, i2v, s2v, animate-move, animate-replace)
 * - FILM interpolation support (16fps -> 32fps)
 * - Detailed timing breakdown
 * - Queue status display
 * - Auto timeout based on frame count
 * - Detailed error reporting with node errors
 * - File size display
 * - Seed in output filename
 * - Audio trimming for s2v
 * - Default negative prompts
 * - Retry logic for GPU conflicts
 * - CRF quality control
 *
 * Usage:
 *   npx tsx src/test-workflows.ts [options] [workflow-id...]
 *
 * Options:
 *   --interpolate film    Run FILM interpolation after generation
 *   --crf 18              Set CRF quality (10=near-lossless, 18=excellent, 23=high)
 *   --frames 80           Number of frames to generate
 *   --width 480           Video width
 *   --height 480          Video height
 *   --audio-start 0       Audio start time in seconds (s2v only)
 *   --audio-duration 5    Audio duration in seconds (s2v only)
 *   --lightning true/false  Use 4-step LoRA for faster generation (default: true)
 *   --no-lightning        Disable 4-step LoRA (slower but potentially higher quality)
 *   --seed 12345          Fixed seed for reproducible results (default: random)
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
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
const SCRIPTS_DIR = path.join(COMFY_ROOT, 'scripts');

// Default negative prompt (Chinese + English - from Python scripts)
const DEFAULT_NEGATIVE_PROMPT =
  '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，' +
  '最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，' +
  '画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，' +
  '杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW';

// Test configuration with defaults
interface TestConfig {
  frames: number;
  fps: number;
  width: number;
  height: number;
  steps: number;
  shift: number;
  interpolate: 'film' | 'none';
  crf: number;
  audioStart: number;
  audioDuration: number | null;
  timeout: number | null; // null = auto
  lightning: boolean; // Use 4-step LoRA (default: true)
  seed: number | null; // null = random per workflow
}

const DEFAULT_CONFIG: TestConfig = {
  frames: 80,        // 5 seconds at 16fps
  fps: 16,
  width: 480,
  height: 480,
  steps: 4,          // Use distilled 4-step model
  shift: 8.0,
  interpolate: 'none',
  crf: 18,           // Excellent quality
  audioStart: 0,
  audioDuration: null, // Auto-calculate from frames
  timeout: null,     // Auto based on frame count
  lightning: true,   // Use 4-step LoRA by default
  seed: null,        // null = random per workflow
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
  negativePrompt?: string;
  assets: AssetMap;
  extraParams?: Record<string, unknown>;
}

function getWorkflowTests(config: TestConfig): WorkflowTest[] {
  // Use lightning or full workflow IDs based on config
  const suffix = config.lightning ? '-lightning' : '-full';
  const modelPrefix = config.lightning
    ? 'wan_v2.2-14b-fp8-lightning_'
    : 'wan_v2.2-14b-fp8_';

  return [
    {
      id: `wan22-t2v${suffix}`,
      workflowId: `${modelPrefix}text-to-video` as WorkflowId,
      prompt: 'A majestic polar bear walking through a snowy forest, cinematic lighting, 4K quality',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {},
    },
    {
      id: `wan22-i2v-start${suffix}`,
      workflowId: `${modelPrefix}image-to-video` as WorkflowId,
      prompt: 'The subject slowly turns their head and smiles warmly at the camera, gentle movement',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        startImage: { path: TEST_ASSETS.image },
      },
    },
    {
      id: `wan22-i2v-end${suffix}`,
      workflowId: `${modelPrefix}image-to-video` as WorkflowId,
      prompt: 'A scene that gradually leads up to this final moment, building anticipation',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        endImage: { path: TEST_ASSETS.image },
      },
    },
    {
      id: `wan22-i2v-flf${suffix}`,
      workflowId: `${modelPrefix}image-to-video` as WorkflowId,
      prompt: 'A smooth transition between the start and end frames with natural motion',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        startImage: { path: TEST_ASSETS.image },
        endImage: { path: TEST_ASSETS.image },
      },
    },
    {
      id: `wan22-s2v${suffix}`,
      workflowId: `${modelPrefix}sound-to-video` as WorkflowId,
      prompt: 'A person dancing energetically to music, dynamic movement, studio lighting',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        audio: { path: TEST_ASSETS.audio },
        referenceImage: { path: TEST_ASSETS.image },
      },
      extraParams: {
        audioStart: config.audioStart,
        audioDuration: config.audioDuration ?? config.frames / config.fps,
      },
    },
    {
      id: `wan22-animate-move${suffix}`,
      workflowId: `${modelPrefix}animate-move` as WorkflowId,
      prompt: 'The subject performs the movements from the reference video with natural motion',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        characterImage: { path: TEST_ASSETS.image },
        drivingVideo: { path: TEST_ASSETS.video },
      },
    },
    {
      id: `wan22-animate-replace${suffix}`,
      workflowId: `${modelPrefix}animate-replace` as WorkflowId,
      prompt: 'The subject replaces the person in the video while maintaining their movements',
      negativePrompt: DEFAULT_NEGATIVE_PROMPT,
      assets: {
        characterImage: { path: TEST_ASSETS.image },
        sourceVideo: { path: TEST_ASSETS.video },
      },
      // SAM2 click coordinates - center of frame for character detection
      extraParams: {
        sam2Coordinates: `[{"x": ${Math.floor(config.width / 2)}, "y": ${Math.floor(config.height / 2)}}]`,
      },
    },
  ];
}

// Timing breakdown
interface Timings {
  templateLoad: number;
  promptBuild: number;
  queueSubmit: number;
  generation: number;
  artifactCollection: number;
  interpolation?: number;
  total: number;
}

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
  interpolatedPath?: string;
  fileSize?: number;
  interpolatedFileSize?: number;
  seed?: number;
  timings?: Timings;
}

// Format time in human-readable format
function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`;
  } else if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m ${secs.toFixed(1)}s`;
  } else {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    return `${hours}h ${mins}m ${secs.toFixed(1)}s`;
  }
}

// Format file size
function formatFileSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(2)} MB`;
}

// Calculate auto timeout based on frame count
function calculateTimeout(frames: number): number {
  if (frames >= 200) {
    return 1800 * 1000; // 30 minutes for very long videos
  } else if (frames >= 100) {
    return 1200 * 1000; // 20 minutes for long videos
  } else {
    return 900 * 1000;  // 15 minutes for standard videos
  }
}

// Run FILM interpolation
async function runFilmInterpolation(
  inputVideo: string,
  crf: number,
  maxRetries: number = 3,
): Promise<{ success: boolean; outputPath?: string; duration: number }> {
  const startTime = Date.now();
  const inputPath = path.parse(inputVideo);
  const outputVideo = path.join(
    inputPath.dir,
    `${inputPath.name}_film_32fps_hq.mp4`
  );

  console.log('\n' + '='.repeat(70));
  console.log('FILM Frame Interpolation (16fps -> 32fps)');
  console.log('='.repeat(70));
  console.log(`[INFO] Input: ${inputVideo}`);
  console.log(`[INFO] Output: ${outputVideo}`);
  console.log(`[INFO] Quality: CRF ${crf}`);

  const interpolateScript = path.join(SCRIPTS_DIR, 'interpolate_pipeline.py');
  if (!fs.existsSync(interpolateScript)) {
    console.log(`[ERROR] Interpolation script not found: ${interpolateScript}`);
    return { success: false, duration: Date.now() - startTime };
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (attempt > 1) {
      const waitTime = 2 * attempt;
      console.log(`\n[INFO] Retry attempt ${attempt}/${maxRetries} (waiting ${waitTime}s for GPU to settle)...`);
      await new Promise(r => setTimeout(r, waitTime * 1000));
    }

    try {
      console.log(`[INFO] Running FILM interpolation (attempt ${attempt}/${maxRetries})...`);

      const result = await new Promise<number>((resolve) => {
        const proc = spawn('python', [
          interpolateScript,
          inputVideo,
          '--method', 'film',
          '--crf', String(crf),
          '--output', outputVideo,
        ], {
          cwd: COMFY_ROOT,
          stdio: 'inherit',
        });

        proc.on('close', (code) => resolve(code ?? 1));
        proc.on('error', () => resolve(1));
      });

      if (result === 0 && fs.existsSync(outputVideo)) {
        const duration = Date.now() - startTime;
        console.log(`\n[SUCCESS] FILM interpolation completed in ${formatTime(duration)}`);
        return { success: true, outputPath: outputVideo, duration };
      }
    } catch (err) {
      console.log(`[WARNING] Attempt ${attempt} failed: ${err}`);
    }
  }

  console.log(`\n[ERROR] All ${maxRetries} interpolation attempts failed`);
  return { success: false, duration: Date.now() - startTime };
}

async function runWorkflowTest(
  session: ComfySession,
  templates: WorkflowTemplateManager,
  test: WorkflowTest,
  config: TestConfig,
): Promise<BenchmarkResult> {
  const totalStartTime = Date.now();
  const timings: Partial<Timings> = {};

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Testing: ${test.id}`);
  console.log(`Workflow: ${test.workflowId}`);
  console.log(`${'='.repeat(60)}`);

  // Calculate timeout
  const timeout = config.timeout ?? calculateTimeout(config.frames);
  console.log(`Timeout: ${formatTime(timeout)}`);

  try {
    // Load template
    const templateStartTime = Date.now();
    const template = await templates.getTemplate(test.workflowId);
    if (!template) {
      throw new Error(`Template not found: ${test.workflowId}`);
    }
    timings.templateLoad = Date.now() - templateStartTime;

    // Build prompt
    const buildStartTime = Date.now();
    const job: SogniJobPayload = {
      jobID: `test-${test.id}-${Date.now()}`,
      workflowId: test.workflowId,
      clientParams: {
        positivePrompt: test.prompt,
        negativePrompt: test.negativePrompt ?? DEFAULT_NEGATIVE_PROMPT,
        width: config.width,
        height: config.height,
        frames: config.frames,
        fps: config.fps,
        shift: config.shift,
        lightning: config.lightning,
        ...(config.seed !== null && { seed: config.seed }),
        ...test.extraParams,
      },
    };

    console.log(`Building prompt for ${config.frames} frames (${config.frames / config.fps}s)...`);
    const { prompt, seed, frames } = buildWorkflowPrompt(job, template, test.assets);
    timings.promptBuild = Date.now() - buildStartTime;
    console.log(`Seed: ${seed}, Frames: ${frames}`);

    // Debug: show key node values
    const p = prompt as Record<string, any>;
    if (p['62']) console.log(`Node 62 (LoadImage): ${JSON.stringify(p['62'].inputs)}`);
    if (p['90']) console.log(`Node 90 (LoadVideo): ${JSON.stringify(p['90'].inputs)}`);
    if (p['95']) console.log(`Node 95 (SAM2): ${JSON.stringify(p['95']?.inputs?.coordinates_positive)}`);
    if (p['98']) console.log(`Node 98 (ImageScale): width=${p['98']?.inputs?.width}, height=${p['98']?.inputs?.height}, crop=${p['98']?.inputs?.crop}`);
    if (p['100']) console.log(`Node 100 (WanAnimateToVideo): width=${p['100']?.inputs?.width}, height=${p['100']?.inputs?.height}`);

    // Queue prompt
    const queueStartTime = Date.now();
    console.log('Queueing prompt to ComfyUI...');
    const promptId = await session.queuePrompt(prompt);
    timings.queueSubmit = Date.now() - queueStartTime;
    console.log(`Prompt ID: ${promptId}`);

    // Wait for completion with status display
    const generationStartTime = Date.now();
    let lastStatus = '';

    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Generation timed out after ${formatTime(timeout)}`));
      }, timeout);

      session.watchPrompt(promptId, {
        onProgress: (progress) => {
          const { value, max } = progress;
          const node = (progress as any).node;
          const percent = Math.round((value / max) * 100);
          const status = node ? `[${node}] ${percent}%` : `${percent}%`;
          if (status !== lastStatus) {
            process.stdout.write(`\rProgress: ${percent}% (${value}/${max})`);
            lastStatus = status;
          }
        },
        onError: (err) => {
          clearTimeout(timeoutId);
          // Enhanced error reporting
          console.error(`\n[ERROR] ${err.message}`);
          if ((err as any).nodeErrors) {
            console.error('Node errors:');
            for (const [nodeId, nodeErr] of Object.entries((err as any).nodeErrors)) {
              console.error(`  Node ${nodeId}: ${JSON.stringify(nodeErr)}`);
            }
          }
          reject(err);
        },
        onSuccess: () => {
          clearTimeout(timeoutId);
          console.log('\n[SUCCESS] Generation complete!');
          resolve();
        },
      });
    });
    timings.generation = Date.now() - generationStartTime;

    // Collect artifacts
    const artifactStartTime = Date.now();
    const artifacts = await session.collectArtifacts(promptId);
    timings.artifactCollection = Date.now() - artifactStartTime;

    const videoArtifact = artifacts.find(a =>
      a.path.endsWith('.mp4') || a.path.endsWith('.webm')
    );

    // Get file size
    let fileSize: number | undefined;
    if (videoArtifact && fs.existsSync(videoArtifact.path)) {
      const stats = fs.statSync(videoArtifact.path);
      fileSize = stats.size;
    }

    const duration = Date.now() - totalStartTime;
    const durationSec = duration / 1000;
    const framesPerSecond = frames / (timings.generation / 1000);
    const secondsPerFrame = (timings.generation / 1000) / frames;

    // Timing summary
    console.log(`\n${'─'.repeat(50)}`);
    console.log('TIMING BREAKDOWN');
    console.log(`${'─'.repeat(50)}`);
    console.log(`  Template Load:       ${formatTime(timings.templateLoad ?? 0)}`);
    console.log(`  Prompt Build:        ${formatTime(timings.promptBuild ?? 0)}`);
    console.log(`  Queue Submit:        ${formatTime(timings.queueSubmit ?? 0)}`);
    console.log(`  Generation:          ${formatTime(timings.generation ?? 0)}`);
    console.log(`  Artifact Collection: ${formatTime(timings.artifactCollection ?? 0)}`);

    console.log(`\nBenchmark: ${frames} frames in ${formatTime(timings.generation ?? 0)}`);
    console.log(`  → ${framesPerSecond.toFixed(2)} frames/sec`);
    console.log(`  → ${secondsPerFrame.toFixed(2)} sec/frame`);

    if (videoArtifact) {
      console.log(`Output: ${videoArtifact.path}`);
      if (fileSize) {
        console.log(`Size: ${formatFileSize(fileSize)}`);
      }
    } else {
      console.log(`Artifacts: ${artifacts.map(a => a.path).join(', ') || 'none'}`);
    }

    // Run interpolation if requested
    let interpolatedPath: string | undefined;
    let interpolatedFileSize: number | undefined;

    if (config.interpolate === 'film' && videoArtifact) {
      const interpResult = await runFilmInterpolation(
        videoArtifact.path,
        config.crf,
        3
      );
      timings.interpolation = interpResult.duration;

      if (interpResult.success && interpResult.outputPath) {
        interpolatedPath = interpResult.outputPath;
        if (fs.existsSync(interpolatedPath)) {
          const stats = fs.statSync(interpolatedPath);
          interpolatedFileSize = stats.size;
          console.log(`Interpolated: ${interpolatedPath}`);
          console.log(`Size: ${formatFileSize(interpolatedFileSize)} (${(interpolatedFileSize / (fileSize ?? 1)).toFixed(1)}x)`);
        }
      }
    }

    timings.total = Date.now() - totalStartTime;
    console.log(`\nTotal time: ${formatTime(timings.total)}`);

    return {
      id: test.id,
      workflowId: test.workflowId,
      success: true,
      duration,
      frames,
      fps: config.fps,
      resolution: `${config.width}x${config.height}`,
      framesPerSecond,
      secondsPerFrame,
      artifactPath: videoArtifact?.path,
      interpolatedPath,
      fileSize,
      interpolatedFileSize,
      seed,
      timings: timings as Timings,
    };
  } catch (error) {
    timings.total = Date.now() - totalStartTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`[FAILED] ${errorMessage}`);
    // Log full error details for debugging
    if (error instanceof Error && (error as any).response) {
      console.error('Response data:', JSON.stringify((error as any).response.data, null, 2));
    }
    if ((error as any).node_errors) {
      console.error('Node errors:', JSON.stringify((error as any).node_errors, null, 2));
    }
    return {
      id: test.id,
      workflowId: test.workflowId,
      success: false,
      duration: timings.total,
      frames: config.frames,
      fps: config.fps,
      resolution: `${config.width}x${config.height}`,
      error: errorMessage,
      timings: timings as Timings,
    };
  }
}

function parseArgs(): { config: TestConfig; workflowIds: string[] } {
  const args = process.argv.slice(2);
  const config = { ...DEFAULT_CONFIG };
  const workflowIds: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextArg = args[i + 1];

    switch (arg) {
      case '--interpolate':
        if (nextArg === 'film') {
          config.interpolate = 'film';
          i++;
        }
        break;
      case '--crf':
        config.crf = parseInt(nextArg, 10);
        i++;
        break;
      case '--frames':
        config.frames = parseInt(nextArg, 10);
        i++;
        break;
      case '--width':
        config.width = parseInt(nextArg, 10);
        i++;
        break;
      case '--height':
        config.height = parseInt(nextArg, 10);
        i++;
        break;
      case '--fps':
        config.fps = parseInt(nextArg, 10);
        i++;
        break;
      case '--shift':
        config.shift = parseFloat(nextArg);
        i++;
        break;
      case '--audio-start':
        config.audioStart = parseFloat(nextArg);
        i++;
        break;
      case '--audio-duration':
        config.audioDuration = parseFloat(nextArg);
        i++;
        break;
      case '--timeout':
        config.timeout = parseInt(nextArg, 10) * 1000;
        i++;
        break;
      case '--lightning':
        config.lightning = true;
        break;
      case '--no-lightning':
        config.lightning = false;
        break;
      case '--seed':
        config.seed = parseInt(nextArg, 10);
        i++;
        break;
      default:
        if (!arg.startsWith('--')) {
          workflowIds.push(arg);
        }
        break;
    }
  }

  return { config, workflowIds };
}

async function main() {
  const { config, workflowIds } = parseArgs();

  // Minimal config for testing
  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowRoot: path.join(COMFY_ROOT, 'workflows', 'wan2.2'),
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'wan2.2', 'manifest.json'),
  };

  console.log('WAN 2.2 Workflow Test Suite');
  console.log('===========================');
  console.log(`ComfyUI URL: ${comfyConfig.comfyUrl}`);
  console.log(`Workflow Root: ${comfyConfig.workflowRoot}`);
  console.log(`Test Config: ${config.frames} frames @ ${config.fps}fps = ${config.frames / config.fps}s`);
  console.log(`Resolution: ${config.width}x${config.height}`);
  if (config.interpolate !== 'none') {
    console.log(`Interpolation: ${config.interpolate.toUpperCase()} (CRF ${config.crf})`);
  }
  if (config.audioStart > 0 || config.audioDuration !== null) {
    console.log(`Audio: start=${config.audioStart}s, duration=${config.audioDuration ?? 'auto'}s`);
  }

  // Load templates
  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);

  const availableWorkflows = templates.listWorkflowIds();
  console.log(`\nAvailable workflows: ${availableWorkflows.join(', ')}`);

  // Get workflow tests based on config
  const allTests = getWorkflowTests(config);

  // Filter tests if specific workflows requested
  let testsToRun = allTests;
  if (workflowIds.length > 0) {
    testsToRun = allTests.filter(t =>
      workflowIds.includes(t.id) || workflowIds.includes(t.workflowId)
    );
    if (testsToRun.length === 0) {
      console.error(`\nNo matching workflows found for: ${workflowIds.join(', ')}`);
      console.log('Available: ' + allTests.map(t => t.id).join(', '));
      process.exit(1);
    }
  }

  // Create ComfyUI session
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('\nConnected to ComfyUI');

  // Run tests
  const results: BenchmarkResult[] = [];
  const overallStartTime = Date.now();

  for (const test of testsToRun) {
    // Check if workflow is available
    if (!templates.hasWorkflow(test.workflowId)) {
      console.log(`\nSkipping ${test.id} - workflow not available`);
      results.push({
        id: test.id,
        workflowId: test.workflowId,
        success: false,
        duration: 0,
        frames: config.frames,
        fps: config.fps,
        resolution: `${config.width}x${config.height}`,
        error: 'Workflow not available',
      });
      continue;
    }

    const result = await runWorkflowTest(session, templates, test, config);
    results.push(result);
  }

  const overallDuration = Date.now() - overallStartTime;

  // Summary
  console.log('\n' + '='.repeat(70));
  console.log('BENCHMARK SUMMARY');
  console.log('='.repeat(70));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  console.log(`\nTest Configuration:`);
  console.log(`  Resolution: ${config.width}x${config.height}`);
  console.log(`  Frames: ${config.frames} @ ${config.fps}fps = ${config.frames / config.fps}s video`);
  console.log(`  Steps: ${config.steps}`);
  if (config.interpolate !== 'none') {
    console.log(`  Interpolation: ${config.interpolate.toUpperCase()} (CRF ${config.crf})`);
  }

  console.log(`\nResults:`);
  console.log('-'.repeat(70));
  console.log(`${'Workflow'.padEnd(25)} ${'Status'.padEnd(8)} ${'Time'.padEnd(10)} ${'FPS'.padEnd(10)} ${'sec/frame'}`);
  console.log('-'.repeat(70));

  for (const result of results) {
    const status = result.success ? '✓ PASS' : '✗ FAIL';
    const time = formatTime(result.duration);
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

    console.log(`\nAverages (successful runs):`);
    console.log(`  Frames/sec: ${avgFps.toFixed(2)}`);
    console.log(`  Sec/frame: ${avgSpf.toFixed(2)}`);
    console.log(`  Total time: ${formatTime(overallDuration)}`);
  }

  console.log(`\nTotal: ${passed} passed, ${failed} failed`);

  // Save benchmark results to file
  const benchmarkFile = path.join(COMFY_ROOT, 'benchmarks', `wan22_${config.width}x${config.height}_${Date.now()}.json`);
  const benchmarkData = {
    timestamp: new Date().toISOString(),
    config,
    results,
    summary: {
      passed,
      failed,
      avgFps: successfulResults.length > 0
        ? successfulResults.reduce((sum, r) => sum + (r.framesPerSecond || 0), 0) / successfulResults.length
        : null,
      totalDuration: overallDuration,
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
