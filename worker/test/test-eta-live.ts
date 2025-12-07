/**
 * Live ETA Test - Shows real-time ETA predictions during generation.
 * Outputs progress every second with ETA updates.
 *
 * Usage: npx tsx test/test-eta-live.ts [workflow]
 *   workflow: t2v | t2v-fast | i2v | s2v | s2v-batch
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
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
  getBenchmarkStorage,
} from '../src/eta.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMFY_ROOT = path.resolve(__dirname, '../..');

// Workflow configurations
const WORKFLOWS: Record<string, {
  workflowId: WorkflowId;
  width: number;
  height: number;
  frames: number;
  description: string;
  requiresImage?: boolean;
  requiresAudio?: boolean;
}> = {
  't2v': {
    workflowId: 'wan_v2.2-14b-fp8_t2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 49,
    description: 'Text-to-Video (20 steps, 640×640)',
  },
  't2v-fast': {
    workflowId: 'wan_v2.2-14b-fp8_t2v_lightx2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 49,
    description: 'Text-to-Video Lightning (4 steps, 640×640)',
  },
  't2v-hires': {
    workflowId: 'wan_v2.2-14b-fp8_t2v' as WorkflowId,
    width: 720,
    height: 1280,
    frames: 49,
    description: 'Text-to-Video (20 steps, 720×1280 portrait)',
  },
  'i2v': {
    workflowId: 'wan_v2.2-14b-fp8_i2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 49,
    description: 'Image-to-Video (20 steps, 640×640)',
    requiresImage: true,
  },
  's2v': {
    workflowId: 'wan_v2.2-14b-fp8_s2v' as WorkflowId,
    width: 640,
    height: 640,
    frames: 77,
    description: 'Sound-to-Video (20 steps, 77 frames)',
    requiresImage: true,
    requiresAudio: true,
  },
  's2v-batch': {
    workflowId: 'wan_v2.2-14b-fp8_s2v_batch' as WorkflowId,
    width: 640,
    height: 640,
    frames: 231, // 3 batches × 77
    description: 'Sound-to-Video Batch (3 batches, 231 frames)',
    requiresImage: true,
    requiresAudio: true,
  },
};

const selectedWorkflow = process.argv[2] || 't2v';
const config = WORKFLOWS[selectedWorkflow];

if (!config) {
  console.error(`Unknown workflow: ${selectedWorkflow}`);
  console.error(`Available: ${Object.keys(WORKFLOWS).join(', ')}`);
  process.exit(1);
}

function clearLine() {
  process.stdout.write('\r\x1b[K');
}

function formatDuration(seconds: number): string {
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

async function runLiveTest() {
  console.log('\x1b[36m' + '═'.repeat(70) + '\x1b[0m');
  console.log('\x1b[36m  LIVE ETA TEST - ' + config.description + '\x1b[0m');
  console.log('\x1b[36m' + '═'.repeat(70) + '\x1b[0m\n');

  // Initialize ETA system
  const hwInfo = await getHardwareInfo();
  console.log(`\x1b[33m▶ GPU:\x1b[0m ${hwInfo.gpuBrand}`);

  await initializeETASystem(hwInfo.gpuBrand, COMFY_ROOT);
  const storage = getBenchmarkStorage();
  const stats = storage?.getStats();
  console.log(`\x1b[33m▶ Historical jobs:\x1b[0m ${stats?.totalJobsTracked || 0}`);
  console.log(`\x1b[33m▶ Avg prediction error:\x1b[0m ${stats?.avgPredictionError?.toFixed(1) || '?'}%\n`);

  // Load template
  const comfyConfig = {
    comfyUrl: process.env.COMFY_API_URL || 'http://127.0.0.1:8188',
    comfyRoot: COMFY_ROOT,
    workflowManifest: path.join(COMFY_ROOT, 'workflows', 'wan2.2', 'manifest.json'),
  };

  const templates = await WorkflowTemplateManager.create(comfyConfig.workflowManifest);
  const template = await templates.getTemplate(config.workflowId);
  if (!template) {
    throw new Error(`Template not found: ${config.workflowId}`);
  }

  // Create job
  const jobId = `live-eta-${Date.now()}`;
  const job: SogniJobPayload = {
    jobID: jobId,
    workflowId: config.workflowId,
    clientParams: {
      positivePrompt: 'A beautiful sunset over the ocean, waves gently rolling, golden light reflecting on water, cinematic quality',
      negativePrompt: '',
      width: config.width,
      height: config.height,
      frames: config.frames,
      fps: 16,
      seed: -1,
    },
  };

  // Prepare assets if needed
  const assets: Record<string, { path: string }> = {};
  if (config.requiresImage) {
    assets.referenceImage = { path: 'test/fixtures/slothi.jpg' };
  }
  if (config.requiresAudio) {
    assets.audio = { path: 'ghosttown-djs_-_my-boo-hitmans-mix.m4a' };
  }

  // Create ETA state
  const etaState = createETAState(config.workflowId, jobId, job.clientParams, true);
  const initialEstimate = getInitialETAEstimate(etaState);

  console.log('\x1b[33m▶ Initial ETA estimate:\x1b[0m ' + formatETA(initialEstimate.etaSeconds));
  console.log(`  └─ Model load: ${formatETA(initialEstimate.breakdown.modelLoadSeconds)}`);
  console.log(`  └─ Inference: ${formatETA(initialEstimate.breakdown.inferenceSeconds)}`);
  console.log(`  └─ Phases: ${etaState.totalPhases}\n`);

  // Build and queue
  const { prompt, seed, frames } = buildWorkflowPrompt(job, template, assets);
  console.log(`\x1b[33m▶ Seed:\x1b[0m ${seed}`);
  console.log(`\x1b[33m▶ Resolution:\x1b[0m ${config.width}×${config.height}`);
  console.log(`\x1b[33m▶ Frames:\x1b[0m ${frames}\n`);

  const session = new ComfySession(comfyConfig as any);
  await session.connect();

  console.log('\x1b[32m✓ Connected to ComfyUI\x1b[0m\n');
  console.log('\x1b[36m' + '─'.repeat(70) + '\x1b[0m');
  console.log('\x1b[36m  GENERATING - Live ETA Updates\x1b[0m');
  console.log('\x1b[36m' + '─'.repeat(70) + '\x1b[0m\n');

  markModelLoadStart(etaState);
  const promptId = await session.queuePrompt(prompt);
  const startTime = Date.now();

  let modelLoadRecorded = false;
  let lastDisplayTime = 0;
  let completionResolve: () => void;

  // Track last ETA result for display
  let lastEtaResult = {
    etaSeconds: -1, // -1 means "not yet estimated"
    confidenceInterval: { min: 0, max: 0 },
    avgStepDurationSec: 0,
    confidence: 'low' as const,
    timestamp: Date.now(),
  };
  let hasReceivedFirstProgress = false;
  const MIN_SAMPLES_BEFORE_ESTIMATE = 2; // Wait for at least 2 steps before showing ETA

  // Real-time display interval - counts down ETA naturally
  const displayInterval = setInterval(() => {
    const elapsed = (Date.now() - startTime) / 1000;

    const phaseInfo = etaState.totalPhases > 1
      ? `Phase ${etaState.currentPhase}/${etaState.totalPhases}`
      : '';
    const stepInfo = `Step ${etaState.stepsInPhase}/${etaState.maxStepsInPhase || '?'}`;

    // Calculate time-adjusted ETA (count down naturally)
    let displayEta: string;
    let confInfo = '';

    if (!hasReceivedFirstProgress) {
      // Still loading model
      displayEta = '\x1b[90mLoading model...\x1b[0m';
    } else if (lastEtaResult.etaSeconds < 0 || etaState.sampleCount < MIN_SAMPLES_BEFORE_ESTIMATE) {
      // Not enough data yet
      displayEta = '\x1b[90mMeasuring...\x1b[0m';
    } else {
      // Count down the ETA based on time elapsed since last update
      const timeSinceUpdate = (Date.now() - lastEtaResult.timestamp) / 1000;
      const adjustedEta = Math.max(0, Math.round(lastEtaResult.etaSeconds - timeSinceUpdate));
      displayEta = `\x1b[33mETA: ${formatETA(adjustedEta)}\x1b[0m`;

      // Also adjust confidence interval
      const adjMin = Math.max(0, Math.round(lastEtaResult.confidenceInterval.min - timeSinceUpdate));
      const adjMax = Math.max(0, Math.round(lastEtaResult.confidenceInterval.max - timeSinceUpdate));
      confInfo = ` \x1b[90m(${formatETA(adjMin)}-${formatETA(adjMax)})\x1b[0m`;
    }

    const speedInfo = lastEtaResult.avgStepDurationSec > 0
      ? `${Math.round(lastEtaResult.avgStepDurationSec)}s/step`
      : '';

    clearLine();
    process.stdout.write(
      `  \x1b[90m[${formatDuration(elapsed)}]\x1b[0m ` +
      `${phaseInfo ? phaseInfo + ' | ' : ''}${stepInfo} | ` +
      `${displayEta}${confInfo}` +
      `${speedInfo ? ` | ${speedInfo}` : ''}` +
      `${lastEtaResult.confidence !== 'low' || etaState.sampleCount >= MIN_SAMPLES_BEFORE_ESTIMATE ? ` | \x1b[90m${lastEtaResult.confidence}\x1b[0m` : ''}`
    );
  }, 1000);

  await new Promise<void>((resolve, reject) => {
    completionResolve = resolve;
    const timeout = 30 * 60 * 1000;
    const timeoutId = setTimeout(() => {
      clearInterval(displayInterval);
      reject(new Error('Generation timed out'));
    }, timeout);

    session.watchPrompt(promptId, {
      onProgress: (progress) => {
        if (!modelLoadRecorded) {
          markModelLoadComplete(etaState);
          modelLoadRecorded = true;
          etaState.inferenceStartTimestamp = Date.now();
        }

        hasReceivedFirstProgress = true;
        const etaResult = updateETAState(etaState, progress);

        // Store for display interval (with timestamp for countdown)
        lastEtaResult = {
          etaSeconds: etaResult.etaSeconds,
          confidenceInterval: etaResult.confidenceInterval,
          avgStepDurationSec: etaResult.avgStepDurationSec,
          confidence: etaResult.confidence,
          timestamp: Date.now(),
        };

        // Print milestone updates
        const overallProgress = etaResult.overallProgress;
        if (overallProgress >= 25 && !etaState.predictions.at25) {
          etaState.predictions.at25 = { etaSeconds: etaResult.etaSeconds, timestamp: Date.now() };
          clearLine();
          console.log(`  \x1b[32m▶ 25% MILESTONE\x1b[0m - ETA: ${formatETA(etaResult.etaSeconds)}`);
        }
        if (overallProgress >= 50 && !etaState.predictions.at50) {
          etaState.predictions.at50 = { etaSeconds: etaResult.etaSeconds, timestamp: Date.now() };
          clearLine();
          console.log(`  \x1b[32m▶ 50% MILESTONE\x1b[0m - ETA: ${formatETA(etaResult.etaSeconds)}`);
        }
        if (overallProgress >= 75 && !etaState.predictions.at75) {
          etaState.predictions.at75 = { etaSeconds: etaResult.etaSeconds, timestamp: Date.now() };
          clearLine();
          console.log(`  \x1b[32m▶ 75% MILESTONE\x1b[0m - ETA: ${formatETA(etaResult.etaSeconds)}`);
        }
      },
      onError: (err) => {
        clearTimeout(timeoutId);
        clearInterval(displayInterval);
        reject(err);
      },
      onSuccess: () => {
        clearTimeout(timeoutId);
        clearInterval(displayInterval);
        resolve();
      },
    });
  });

  clearLine();
  const totalDuration = (Date.now() - startTime) / 1000;

  // Record completion
  await recordJobCompletion(etaState);

  // Collect artifacts
  const artifacts = await session.collectArtifacts(promptId);
  const videoArtifact = artifacts.find(a => a.path.endsWith('.mp4') || a.path.endsWith('.webm'));

  // Results
  console.log('\n\x1b[36m' + '─'.repeat(70) + '\x1b[0m');
  console.log('\x1b[36m  RESULTS\x1b[0m');
  console.log('\x1b[36m' + '─'.repeat(70) + '\x1b[0m\n');

  console.log(`\x1b[33m▶ Total time:\x1b[0m ${formatDuration(totalDuration)}`);
  if (videoArtifact) {
    console.log(`\x1b[33m▶ Output:\x1b[0m ${videoArtifact.path}`);
  }

  // Calculate accuracy
  const predictions = etaState.predictions;
  const completionTime = Date.now();

  console.log('\n\x1b[33m▶ Prediction Accuracy:\x1b[0m');
  console.log('  ┌────────────┬────────────┬────────────┬─────────┐');
  console.log('  │ Milestone  │ Predicted  │   Actual   │  Error  │');
  console.log('  ├────────────┼────────────┼────────────┼─────────┤');

  let totalError = 0;
  let milestoneCount = 0;

  for (const [pct, data] of Object.entries(predictions)) {
    if (!data) continue;
    const actual = (completionTime - data.timestamp) / 1000;
    const error = Math.abs(data.etaSeconds - actual) / actual * 100;
    totalError += error;
    milestoneCount++;

    const pctStr = pct.replace('at', '').padStart(3) + '%';
    const predStr = formatETA(data.etaSeconds).padStart(10);
    const actualStr = formatDuration(actual).padStart(10);
    const errorStr = (error.toFixed(1) + '%').padStart(7);
    const errorColor = error < 10 ? '\x1b[32m' : error < 25 ? '\x1b[33m' : '\x1b[31m';

    console.log(`  │ ${pctStr.padEnd(10)} │ ${predStr} │ ${actualStr} │ ${errorColor}${errorStr}\x1b[0m │`);
  }

  console.log('  └────────────┴────────────┴────────────┴─────────┘');

  if (milestoneCount > 0) {
    const avgError = totalError / milestoneCount;
    const avgColor = avgError < 10 ? '\x1b[32m' : avgError < 25 ? '\x1b[33m' : '\x1b[31m';
    console.log(`\n  Average error: ${avgColor}${avgError.toFixed(1)}%\x1b[0m`);
  }

  session.close();
  await shutdownETASystem();

  console.log('\n\x1b[36m' + '═'.repeat(70) + '\x1b[0m');
  console.log('\x1b[36m  TEST COMPLETE\x1b[0m');
  console.log('\x1b[36m' + '═'.repeat(70) + '\x1b[0m\n');
}

runLiveTest().catch((err) => {
  console.error('\n\x1b[31m❌ Test failed:\x1b[0m', err.message);
  shutdownETASystem().finally(() => process.exit(1));
});

