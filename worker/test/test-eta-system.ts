/**
 * ETA System Test - Validates ETA predictions during actual job execution.
 *
 * This test:
 * 1. Initializes the ETA system with GPU info
 * 2. Runs a video generation job with ETA tracking
 * 3. Records predictions at 25/50/75% progress
 * 4. Compares predictions to actuals
 * 5. Reports accuracy metrics
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import WebSocket from 'ws';
import { ComfySession } from '../src/comfy/session.js';
import { WorkflowTemplateManager } from '../src/workflows/templateManager.js';
import { buildWorkflowPrompt } from '../src/workflows/builder.js';
import { SogniJobPayload, WorkflowId } from '../src/types.js';
import { getHardwareInfo } from '../src/hardware.js';
import {
  initializeETASystem,
  shutdownETASystem,
  createETAState,
  updateETAState,
  formatETA,
  getInitialETAEstimate,
  markModelLoadStart,
  markModelLoadComplete,
  recordJobCompletion,
  startETALogging,
  stopETALogging,
  getBenchmarkStorage,
} from '../src/eta.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Test configuration - pass CLI argument to select mode
// Usage: npx tsx test/test-eta-system.ts [fast|full|hires]
const testMode = process.argv[2] || 'full';

const TEST_CONFIGS = {
  // Fast 4-step lightning test
  fast: {
    workflowId: 'wan_v2.2-14b-fp8_t2v_lightx2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 49,
  },
  // Full 20-step test (best for ETA accuracy)
  full: {
    workflowId: 'wan_v2.2-14b-fp8_t2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 49,
  },
  // Higher resolution test
  hires: {
    workflowId: 'wan_v2.2-14b-fp8_t2v' as WorkflowId,
    width: 720,
    height: 1280,
    frames: 49,
  },
  // LTX-2 full quality (2-stage pipeline: 20 Stage1 + 4 Stage2)
  ltx2: {
    workflowId: 'ltx2-19b-fp8_t2v' as WorkflowId,
    width: 1920, // Output resolution (workflow uses 960x544 internally, then 2x upscales)
    height: 1088,
    frames: 97,
  },
  // LTX-2 distilled (2-stage pipeline: 8 Stage1 + 4 Stage2)
  ltx2fast: {
    workflowId: 'ltx2-19b-fp8_t2v_distilled' as WorkflowId,
    width: 1920,
    height: 1088,
    frames: 97,
  },
} as const;

const selectedConfig = TEST_CONFIGS[testMode as keyof typeof TEST_CONFIGS] || TEST_CONFIGS.full;

const TEST_CONFIG = {
  workflowId: selectedConfig.workflowId,
  prompt: 'A beautiful sunset over the ocean, waves gently rolling, golden light reflecting on water',
  negativePrompt: '',
  width: selectedConfig.width,
  height: selectedConfig.height,
  frames: selectedConfig.frames,
  fps: 16,
  seed: -1, // Random seed each run to avoid caching
};

interface ETAPrediction {
  progressPercent: number;
  predictedETA: number;
  confidenceMin: number;
  confidenceMax: number;
  timestamp: number;
  actualRemaining?: number;
}

function formatTime(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(1)}s`;
}

async function runETATest() {
  console.log('='.repeat(70));
  console.log('ETA SYSTEM TEST - Validating prediction accuracy');
  console.log('='.repeat(70));

  // Initialize ETA system
  console.log('\n[1/6] Initializing ETA system...');
  const hwInfo = await getHardwareInfo();
  console.log(`  GPU: ${hwInfo.gpuBrand}`);
  console.log(`  VRAM: ${hwInfo.vram || '?'}GB`);

  await initializeETASystem(hwInfo.gpuBrand, COMFY_ROOT);
  const storage = getBenchmarkStorage();
  if (storage) {
    const stats = storage.getStats();
    console.log(`  Historical jobs: ${stats?.totalJobsTracked || 0}`);
    console.log(`  Avg prediction error: ${stats?.avgPredictionError?.toFixed(1) || '?'}%`);
  }

  // Load workflow template
  console.log('\n[2/6] Loading workflow template...');
  // Select manifest based on workflow type
  const workflowDir = TEST_CONFIG.workflowId.startsWith('ltx2-') ? 'ltx2' : 'wan2.2';
  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowManifest: path.join(COMFY_ROOT, 'workflows', workflowDir, 'manifest.json'),
  };

  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);
  const template = await templates.getTemplate(TEST_CONFIG.workflowId);
  if (!template) {
    throw new Error(`Template not found: ${TEST_CONFIG.workflowId}`);
  }
  console.log(`  Workflow: ${TEST_CONFIG.workflowId}`);

  // Create job and ETA state
  console.log('\n[3/6] Creating ETA state...');
  const jobId = `eta-test-${Date.now()}`;
  const job: SogniJobPayload = {
    jobID: jobId,
    workflowId: TEST_CONFIG.workflowId,
    clientParams: {
      positivePrompt: TEST_CONFIG.prompt,
      negativePrompt: TEST_CONFIG.negativePrompt,
      width: TEST_CONFIG.width,
      height: TEST_CONFIG.height,
      frames: TEST_CONFIG.frames,
      fps: TEST_CONFIG.fps,
      seed: TEST_CONFIG.seed,
    },
  };

  // Simulate cold start (first job)
  const isColdStart = true;
  const etaState = createETAState(TEST_CONFIG.workflowId, jobId, job.clientParams, isColdStart);

  // Get initial estimate before inference starts
  const initialEstimate = getInitialETAEstimate(etaState);
  console.log(`  Initial ETA estimate: ${formatETA(initialEstimate.etaSeconds)}`);
  console.log(`  Confidence interval: ${formatETA(initialEstimate.confidenceInterval.min)} - ${formatETA(initialEstimate.confidenceInterval.max)}`);
  console.log(`  Breakdown:`);
  console.log(`    Model load: ${formatETA(initialEstimate.breakdown.modelLoadSeconds)}`);
  console.log(`    Inference: ${formatETA(initialEstimate.breakdown.inferenceSeconds)}`);
  console.log(`    Post-processing: ${formatETA(initialEstimate.breakdown.postProcessingSeconds)}`);
  console.log(`    Upload: ${formatETA(initialEstimate.breakdown.uploadSeconds)}`);

  // Build workflow prompt
  console.log('\n[4/6] Building workflow...');
  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, {});
  console.log(`  Seed: ${seed}, Frames: ${frames}`);
  console.log(`  Resolution: ${TEST_CONFIG.width}x${TEST_CONFIG.height}`);

  // Connect and queue
  console.log('\n[5/6] Connecting to ComfyUI...');
  const session = new ComfySession(comfyConfig as any);
  await session.connect();
  console.log('  Connected!');

  // Track model load time
  markModelLoadStart(etaState);
  console.log('\n[6/6] Starting generation (tracking ETA)...');
  console.log('-'.repeat(70));

  const promptQueueStart = Date.now();
  const promptId = await session.queuePrompt(prompt);
  console.log(`  Prompt ID: ${promptId}`);

  // Simulate model load completion after first progress event
  let modelLoadRecorded = false;

  // Collect predictions for analysis
  const predictions: ETAPrediction[] = [];
  let lastLogTime = 0;

  // Start ETA logging
  etaState.inferenceStartTimestamp = Date.now();
  startETALogging(etaState);

  const generationStart = Date.now();

  await new Promise<void>((resolve, reject) => {
    const timeout = 20 * 60 * 1000; // 20 minute timeout
    const timeoutId = setTimeout(() => {
      reject(new Error('Generation timed out'));
    }, timeout);

    session.watchPrompt(promptId, {
      onProgress: (progress) => {
        const now = Date.now();

        // Record model load on first progress
        if (!modelLoadRecorded) {
          markModelLoadComplete(etaState);
          modelLoadRecorded = true;
        }

        // Update ETA
        const etaResult = updateETAState(etaState, progress);

        // Log every second
        if (now - lastLogTime >= 1000) {
          const elapsed = formatTime(now - generationStart);
          const phaseInfo = etaResult.totalPhases > 1
            ? ` [phase ${etaResult.currentPhase}/${etaResult.totalPhases}]`
            : '';
          const confidenceInfo = `(${formatETA(etaResult.confidenceInterval.min)}-${formatETA(etaResult.confidenceInterval.max)})`;

          console.log(
            `  [${elapsed}] Step ${progress.value}/${progress.max}${phaseInfo} | ` +
            `ETA: ${formatETA(etaResult.etaSeconds)} ${confidenceInfo} | ` +
            `${etaResult.avgStepDurationSec.toFixed(1)}s/step | ` +
            `Conf: ${etaResult.confidence}`
          );
          lastLogTime = now;
        }

        // Record predictions at milestones
        if (etaResult.overallProgress >= 25 && !predictions.find(p => p.progressPercent === 25)) {
          predictions.push({
            progressPercent: 25,
            predictedETA: etaResult.etaSeconds,
            confidenceMin: etaResult.confidenceInterval.min,
            confidenceMax: etaResult.confidenceInterval.max,
            timestamp: now,
          });
          console.log(`\n  >>> MILESTONE: 25% - Predicted ${formatETA(etaResult.etaSeconds)} remaining\n`);
        }
        if (etaResult.overallProgress >= 50 && !predictions.find(p => p.progressPercent === 50)) {
          predictions.push({
            progressPercent: 50,
            predictedETA: etaResult.etaSeconds,
            confidenceMin: etaResult.confidenceInterval.min,
            confidenceMax: etaResult.confidenceInterval.max,
            timestamp: now,
          });
          console.log(`\n  >>> MILESTONE: 50% - Predicted ${formatETA(etaResult.etaSeconds)} remaining\n`);
        }
        if (etaResult.overallProgress >= 75 && !predictions.find(p => p.progressPercent === 75)) {
          predictions.push({
            progressPercent: 75,
            predictedETA: etaResult.etaSeconds,
            confidenceMin: etaResult.confidenceInterval.min,
            confidenceMax: etaResult.confidenceInterval.max,
            timestamp: now,
          });
          console.log(`\n  >>> MILESTONE: 75% - Predicted ${formatETA(etaResult.etaSeconds)} remaining\n`);
        }
      },
      onError: (err) => {
        clearTimeout(timeoutId);
        stopETALogging(etaState);
        reject(err);
      },
      onSuccess: () => {
        clearTimeout(timeoutId);
        stopETALogging(etaState);
        resolve();
      },
    });
  });

  const completionTime = Date.now();
  const totalDuration = completionTime - generationStart;

  // Calculate actual times for predictions
  for (const pred of predictions) {
    pred.actualRemaining = (completionTime - pred.timestamp) / 1000;
  }

  // Record completion
  await recordJobCompletion(etaState);

  // Collect artifacts
  console.log('\n' + '-'.repeat(70));
  console.log('Collecting artifacts...');
  const artifacts = await session.collectArtifacts(promptId);
  const videoArtifact = artifacts.find(a => a.path.endsWith('.mp4') || a.path.endsWith('.webm'));

  // Print results
  console.log('\n' + '='.repeat(70));
  console.log('ETA TEST RESULTS');
  console.log('='.repeat(70));
  console.log(`\nTotal generation time: ${formatTime(totalDuration)}`);
  if (videoArtifact) {
    console.log(`Output: ${videoArtifact.path}`);
  }

  console.log('\n--- Prediction Accuracy ---\n');
  console.log('Milestone | Predicted | Actual   | Error    | Within Range?');
  console.log('-'.repeat(60));

  let totalError = 0;
  let withinRangeCount = 0;

  for (const pred of predictions) {
    const error = pred.actualRemaining !== undefined
      ? Math.abs(pred.predictedETA - pred.actualRemaining) / pred.actualRemaining * 100
      : 0;
    const withinRange = pred.actualRemaining !== undefined
      ? pred.actualRemaining >= pred.confidenceMin && pred.actualRemaining <= pred.confidenceMax
      : false;

    totalError += error;
    if (withinRange) withinRangeCount++;

    console.log(
      `${pred.progressPercent.toString().padStart(3)}%      | ` +
      `${formatETA(pred.predictedETA).padEnd(9)} | ` +
      `${pred.actualRemaining !== undefined ? formatETA(pred.actualRemaining).padEnd(8) : 'N/A'.padEnd(8)} | ` +
      `${error.toFixed(1).padStart(6)}%  | ` +
      `${withinRange ? '✓ Yes' : '✗ No'}`
    );
  }

  console.log('-'.repeat(60));
  const avgError = predictions.length > 0 ? totalError / predictions.length : 0;
  const rangeAccuracy = predictions.length > 0 ? (withinRangeCount / predictions.length) * 100 : 0;
  console.log(`\nAverage prediction error: ${avgError.toFixed(1)}%`);
  console.log(`Confidence range accuracy: ${rangeAccuracy.toFixed(0)}% (${withinRangeCount}/${predictions.length} within range)`);

  // Print benchmark stats
  if (storage) {
    const stats = storage.getStats();
    console.log('\n--- Benchmark Storage Stats ---');
    console.log(`Total jobs tracked: ${stats?.totalJobsTracked || 0}`);
    console.log(`Historical avg error: ${stats?.avgPredictionError?.toFixed(1) || '?'}%`);
    console.log(`Best error achieved: ${stats?.bestPredictionError?.toFixed(1) || '?'}%`);
  }

  // Cleanup
  session.close();
  await shutdownETASystem();

  console.log('\n' + '='.repeat(70));
  console.log('Test complete!');
  console.log('='.repeat(70));
}

runETATest().catch((err) => {
  console.error('\n❌ Test failed:', err.message);
  shutdownETASystem().finally(() => process.exit(1));
});
