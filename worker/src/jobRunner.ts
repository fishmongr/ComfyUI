import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerConfig } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { SogniJobPayload, JobTimings, JobResultPayload, isVideoWorkflow, WorkflowId } from './types.js';
import { WorkflowTemplateManager } from './workflows/templateManager.js';
import { buildWorkflowPrompt } from './workflows/builder.js';
import { SogniClient, ensureCompleteTimings } from './sogni/client.js';
import { SogniAssetClient } from './sogni/assets.js';
import { JobAssetManager } from './assets/manager.js';
import { ComfySession, PreviewData } from './comfy/session.js';
import { logger } from './logger.js';
import { checkIfPromptIsNSFW, detectNSFW } from './services/safety.js';
import { validateMetadata } from './services/metadata.js';

/**
 * Active job context with timing information.
 */
interface ActiveJob {
  job: SogniJobPayload;
  session: ComfySession;
  promptId?: string;
  timings: Partial<JobTimings>;
  startTime: number;
  modelInitStart?: number;
  inferenceStart?: number;
  lastStep: number;
  sentJobStart: boolean;
  cancelled: boolean;
  nsfwFailure: boolean;
  seed: number;
  // Preview tracking
  previewCount: number;
  requestedPreviewSteps: number[];
  lastProcessedPreviewStep: number;
  pendingPreviewUpload?: Promise<boolean>;
  nsfwPreviewsDetected: boolean;
}

export class JobRunner {
  private readonly assetManager: JobAssetManager;
  private readonly activeJobs = new Map<string, ActiveJob>();

  // Track currently loaded workflow to know when to send initiatingModel
  private currentlyLoadedWorkflow: WorkflowId | null = null;

  constructor(
    private readonly config: WorkerConfig,
    private readonly templates: WorkflowTemplateManager,
    private readonly sogniSocket: SogniClient,
    private readonly sogniAssets: SogniAssetClient,
  ) {
    this.assetManager = new JobAssetManager(this.sogniAssets);
  }

  /**
   * Run a warmup/test job to prime ComfyUI before connecting to Sogni.
   * This ensures the first real job doesn't have cold-start latency.
   *
   * @param workflowId - Workflow to use for warmup
   * @param timeoutMs - Maximum time to wait (default 9 minutes like automatic-query)
   */
  async runWarmup(workflowId: WorkflowId, timeoutMs = 540000): Promise<boolean> {
    logger.info(`Running warmup job with workflow: ${workflowId}`);

    try {
      const template = await this.templates.getTemplate(workflowId);
      if (!template) {
        logger.warn(`No template found for warmup workflow: ${workflowId}`);
        return false;
      }

      // Create a minimal test job - use 1 frame to generate just a single image
      const testJob: SogniJobPayload = {
        jobID: 'warmup-' + Date.now(),
        workflowId,
        clientParams: {
          width: 512,
          height: 512,
          frames: 1,    // Single frame = single image
          steps: 4,     // Minimum steps
          positivePrompt: 'hello world',
        },
      };

      // Build assets map - i2v workflows need a start image
      const assets: Record<string, { path: string }> = {};
      const isI2V = workflowId.includes('_i2v');
      if (isI2V) {
        // Use test fixture image for i2v warmup
        // __dirname is worker/dist/ at runtime, so go up one level to worker/
        const testImagePath = path.join(__dirname, '../test/fixtures/slothi.jpg');
        assets.startImage = { path: testImagePath };
        logger.info(`Using test image for i2v warmup: ${testImagePath}`);
      }

      const { prompt } = buildWorkflowPrompt(testJob, template, assets);

      const session = new ComfySession(this.config);
      const startTime = Date.now();

      try {
        const promptId = await session.queuePrompt(prompt);

        // Wait for completion with timeout
        let lastLoggedPercent = 0;
        await Promise.race([
          new Promise<void>((resolve, reject) => {
            session.watchPrompt(promptId, {
              onProgress: (progress) => {
                const percent = Math.round((progress.value / progress.max) * 100);
                if (percent >= lastLoggedPercent + 10 || progress.value === progress.max) {
                  logger.info(`Warmup progress: ${percent}% (${progress.value}/${progress.max})`);
                  lastLoggedPercent = percent;
                }
              },
              onError: reject,
              onSuccess: resolve,
            });
          }),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('Warmup timeout')), timeoutMs)
          ),
        ]);

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        logger.info(`Warmup completed successfully in ${elapsed}s`);

        // Mark this workflow as loaded
        this.currentlyLoadedWorkflow = workflowId;

        return true;
      } finally {
        session.close();
      }
    } catch (error) {
      logger.error('Warmup job failed', { error: (error as Error).message });
      return false;
    }
  }

  async run(job: SogniJobPayload) {
    logger.info(`Starting job ${job.jobID} (${job.workflowId})`);

    const activeJob: ActiveJob = {
      job,
      session: new ComfySession(this.config),
      timings: {},
      startTime: Date.now(),
      lastStep: 0,
      sentJobStart: false,
      cancelled: false,
      nsfwFailure: false,
      seed: job.clientParams.seed ?? Math.floor(Math.random() * 2147483647),
      // Preview tracking
      previewCount: job.previews ?? 0,
      requestedPreviewSteps: [],
      lastProcessedPreviewStep: 0,
      nsfwPreviewsDetected: false,
    };

    this.activeJobs.set(job.jobID, activeJob);

    try {
      // Check NSFW prompt (disabled for video)
      if (!job.disableSafety && !isVideoWorkflow(job.workflowId)) {
        const isNSFWPrompt = checkIfPromptIsNSFW(
          job.clientParams.positivePrompt || '',
          job.clientParams.negativePrompt || '',
          '',
          job.workflowId,
        );

        if (isNSFWPrompt) {
          this.handleNSFWDetected(activeJob, true);
          return;
        }
      }

      // Download assets
      const assetDownloadStart = Date.now();
      const assets = await this.assetManager.prepare(job);
      activeJob.timings.assetDownload = (Date.now() - assetDownloadStart) / 1000;

      // Build workflow
      const template = await this.templates.getTemplate(
        job.workflowId,
        job.clientParams.templateVariant as string | undefined,
      );
      const { prompt } = buildWorkflowPrompt(job, template, assets);

      // Check if we need model init (workflow changed)
      const needsModelInit = this.currentlyLoadedWorkflow !== job.workflowId;

      if (needsModelInit) {
        // Workflow is different - send initiatingModel, track model init time
        logger.info(`Switching workflow from ${this.currentlyLoadedWorkflow || '(none)'} to ${job.workflowId}`);
        this.sogniSocket.initiatingModel(job.jobID, job.imageId);
        activeJob.modelInitStart = Date.now();
        this.currentlyLoadedWorkflow = job.workflowId;
      } else {
        // Same workflow - send jobStarted immediately, start inference timing
        this.sogniSocket.jobStarted(job.jobID, job.imageId);
        activeJob.sentJobStart = true;
        activeJob.inferenceStart = Date.now();
      }

      // Queue the prompt
      activeJob.promptId = await activeJob.session.queuePrompt(prompt);

      // If we were doing model init, calculate that time now and start inference
      if (activeJob.modelInitStart) {
        activeJob.timings.modelInit = (Date.now() - activeJob.modelInitStart) / 1000;
        delete activeJob.modelInitStart;

        // Now send jobStarted and begin inference tracking
        this.sogniSocket.jobStarted(job.jobID, job.imageId);
        activeJob.sentJobStart = true;
        activeJob.inferenceStart = Date.now();
      }

      // Wait for completion with progress
      await this.awaitCompletion(activeJob);

      // Check for cancellation during execution
      if (activeJob.cancelled) {
        logger.info(`Job ${job.jobID} was cancelled`);
        return;
      }

      if (activeJob.nsfwFailure) {
        return;
      }

      // Finalize timings
      if (activeJob.inferenceStart) {
        activeJob.timings.inference = (Date.now() - activeJob.inferenceStart) / 1000;
      }

      // Upload artifacts
      const uploadStart = Date.now();
      const artifacts = await this.publishArtifacts(activeJob);
      activeJob.timings.assetUpload = (Date.now() - uploadStart) / 1000;

      // Calculate "other" time
      const totalTime = (Date.now() - activeJob.startTime) / 1000;
      const accountedTime = Object.values(activeJob.timings).reduce((sum, t) => sum + (t || 0), 0);
      activeJob.timings.other = Math.max(0, totalTime - accountedTime);

      // Send result
      const result: JobResultPayload = {
        jobID: job.jobID,
        imgID: job.imageId,
        performedStepCount: activeJob.lastStep,
        lastSeed: activeJob.seed,
        userCanceled: false,
        triggeredNSFWFilter: false,
        timings: ensureCompleteTimings(activeJob.timings),
        prompt_id: activeJob.promptId,
        artifacts,
      };

      this.sogniSocket.jobResult(result);
      this.sogniSocket.jobCompleted(job.jobID);

      logger.info(`Job ${job.jobID} completed`, { timings: result.timings });
    } catch (error) {
      if (!activeJob.cancelled && !activeJob.nsfwFailure) {
        logger.error('Job failed', { jobID: job.jobID, error: (error as Error).message });

        // Send error result with timings
        const result: JobResultPayload = {
          jobID: job.jobID,
          imgID: job.imageId,
          performedStepCount: activeJob.lastStep,
          lastSeed: activeJob.seed,
          userCanceled: false,
          triggeredNSFWFilter: false,
          timings: ensureCompleteTimings(activeJob.timings),
        };

        this.sogniSocket.jobResult(result);
        this.sogniSocket.jobError({
          error_message: (error as Error).message,
          jobID: job.jobID,
          error: 'genfailure',
          isFromWorker: true,
          imgID: job.imageId,
        });
      }
      throw error;
    } finally {
      this.activeJobs.delete(job.jobID);
      activeJob.session.close();
    }
  }

  /**
   * Cancel an active job.
   */
  async cancel(jobId: string, userCanceled = false): Promise<void> {
    const activeJob = this.activeJobs.get(jobId);
    if (!activeJob) {
      return;
    }

    logger.info(`Cancelling job ${jobId}`);
    activeJob.cancelled = true;

    // Interrupt the ComfyUI session
    await activeJob.session.interrupt();

    // Send cancellation result
    const result: JobResultPayload = {
      jobID: jobId,
      imgID: activeJob.job.imageId,
      performedStepCount: activeJob.lastStep,
      lastSeed: activeJob.seed,
      userCanceled,
      triggeredNSFWFilter: false,
      timings: ensureCompleteTimings(activeJob.timings),
    };

    this.sogniSocket.jobResult(result);

    // Only send jobCompleted if not a user cancel
    if (!userCanceled) {
      this.sogniSocket.jobCompleted(jobId);
    }

    // Clean up
    activeJob.session.close();
    this.activeJobs.delete(jobId);
  }

  /**
   * Handle NSFW content detection.
   */
  private handleNSFWDetected(activeJob: ActiveJob, wasPromptCheck: boolean): void {
    activeJob.nsfwFailure = true;
    activeJob.cancelled = true;

    const { jobID, imageId } = activeJob.job;

    logger.warn(`Job ${jobID} cancelled due to NSFW content detection (prompt: ${wasPromptCheck})`);

    // Send result with NSFW flag
    const result: JobResultPayload = {
      jobID,
      imgID: imageId,
      performedStepCount: activeJob.lastStep,
      lastSeed: activeJob.seed,
      userCanceled: false,
      triggeredNSFWFilter: true,
      timings: ensureCompleteTimings(activeJob.timings),
    };

    // Add a delay to ensure any pending operations complete
    setTimeout(() => {
      this.sogniSocket.jobResult(result);
      this.sogniSocket.jobError({
        error_message: 'Sensitive content detected.',
        jobID,
        error: 'sensitiveContent',
        isFromWorker: true,
        imgID: imageId,
      });
      this.sogniSocket.jobCompleted(jobID);
    }, 1000);
  }

  private async awaitCompletion(activeJob: ActiveJob): Promise<void> {
    const { session, promptId, job } = activeJob;
    if (!promptId) throw new Error('No prompt ID');

    // Calculate which steps should have previews
    // Similar to automatic-query: every 5 steps, limited by previewCount
    const calculateAllowedPreviewSteps = (): number[] => {
      if (!activeJob.previewCount || activeJob.previewCount <= 0) {
        return [];
      }
      const steps = job.clientParams.steps || 20;
      const previewSteps: number[] = [];
      for (let step = 5; step < steps - 2; step += 5) {
        previewSteps.push(step);
      }
      return previewSteps.slice(0, activeJob.previewCount);
    };

    const allowedPreviewSteps = calculateAllowedPreviewSteps();
    let lastLoggedPercent = 0;

    return new Promise<void>((resolve, reject) => {
      session.watchPrompt(promptId, {
        onProgress: async (progress: { value: number; max: number }) => {
          activeJob.lastStep = progress.value;

          // Log progress every 10% or at completion
          const percent = Math.round((progress.value / progress.max) * 100);
          if (percent >= lastLoggedPercent + 10 || progress.value === progress.max) {
            logger.info(`Job ${job.jobID} progress: ${percent}% (${progress.value}/${progress.max})`);
            lastLoggedPercent = percent;
          }

          // Check if we should have captured a preview at any step we might have missed
          const hasNewPreview = allowedPreviewSteps.some(
            step => step > activeJob.lastProcessedPreviewStep &&
                   step <= progress.value &&
                   !activeJob.requestedPreviewSteps.includes(step)
          );

          activeJob.lastProcessedPreviewStep = progress.value;

          // Send progress update
          this.sogniSocket.jobProgress(
            job.jobID,
            job.imageId,
            progress,
            hasNewPreview, // hasImage - true if we have a pending preview
          );
        },

        // Handle preview images from ComfyUI
        onPreview: async (previewData: PreviewData) => {
          // Skip if job is done/cancelled or no previews requested
          if (activeJob.cancelled || activeJob.nsfwFailure || activeJob.previewCount <= 0) {
            return;
          }

          // Check if this step is in our allowed preview steps
          const currentStep = previewData.step;
          if (!allowedPreviewSteps.includes(currentStep)) {
            return;
          }

          // Don't upload the same step twice
          if (activeJob.requestedPreviewSteps.includes(currentStep)) {
            return;
          }
          activeJob.requestedPreviewSteps.push(currentStep);

          // Skip uploading if there's already a pending upload
          if (activeJob.pendingPreviewUpload) {
            return;
          }

          // Run NSFW check on preview (skip for video workflows)
          if (!job.disableSafety && !isVideoWorkflow(job.workflowId)) {
            const base64 = previewData.buffer.toString('base64');
            const { isNSFW } = await detectNSFW(base64, job.workflowId);
            if (isNSFW) {
              activeJob.nsfwPreviewsDetected = true;
              // Don't cancel job on preview NSFW, just skip the upload
              // Final image will run additional check
              return;
            }
          }

          // Upload the preview
          activeJob.pendingPreviewUpload = this.sogniAssets.upload('image', {
            jobId: job.jobID,
            imageId: job.imageId,
            buffer: previewData.buffer,
            contentType: previewData.mimeType,
            artifactType: 'preview',
          });

          try {
            await activeJob.pendingPreviewUpload;
          } finally {
            delete activeJob.pendingPreviewUpload;
          }
        },

        onError: (error: Error) => {
          if (!activeJob.cancelled) {
            reject(error);
          } else {
            resolve();
          }
        },
        onSuccess: () => {
          resolve();
        },
      });
    });
  }

  private async publishArtifacts(activeJob: ActiveJob): Promise<JobResultPayload['artifacts']> {
    const { session, promptId, job } = activeJob;
    if (!promptId) return [];

    const artifacts = await session.collectArtifacts(promptId);
    const uploads: NonNullable<JobResultPayload['artifacts']> = [];

    for (const artifact of artifacts) {
      const buffer = await fs.readFile(artifact.path);
      const resource = this.detectResource(artifact.path);

      // Run NSFW check on final images (disabled for video)
      if (!job.disableSafety && !isVideoWorkflow(job.workflowId) && resource === 'image') {
        const base64 = buffer.toString('base64');

        // Run safety content check
        const safetyStart = Date.now();
        const { isNSFW } = await detectNSFW(base64, job.workflowId);
        activeJob.timings.safeContent = (Date.now() - safetyStart) / 1000;

        if (isNSFW) {
          this.handleNSFWDetected(activeJob, false);
          return [];
        }

        // Validate metadata (disabled for video)
        const validation = validateMetadata(
          base64,
          {
            Steps: job.clientParams.steps,
            Size: `${job.clientParams.width}x${job.clientParams.height}`,
            Seed: activeJob.seed,
            Prompt: job.clientParams.positivePrompt,
          },
          job.workflowId,
        );

        if (!validation.valid) {
          const failedChecks = Object.entries(validation.results)
            .filter(([_, r]) => !r.valid)
            .map(([k, r]) => `${k}: ${r.reason || `expected ${r.expected}, got ${r.found}`}`)
            .join(', ');

          logger.warn(`Malformed image detected: ${failedChecks}`);
          throw new Error('Malformed image');
        }
      }

      // Upload the artifact
      const ok = await this.sogniAssets.upload(resource, {
        jobId: job.jobID,
        imageId: job.imageId,
        buffer,
        contentType: this.detectMime(artifact.path),
        artifactType: 'complete',
      });

      uploads.push({
        nodeId: artifact.nodeId,
        file: path.basename(artifact.path),
        success: ok,
      });
    }

    return uploads;
  }

  private detectResource(filePath: string) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.mp4' || ext === '.mov') {
      return 'video' as const;
    }
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return 'image' as const;
    }
    return 'asset' as const;
  }

  private detectMime(filePath: string) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.mp4':
        return 'video/mp4';
      case '.mov':
        return 'video/quicktime';
      case '.png':
        return 'image/png';
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.webp':
        return 'image/webp';
      default:
        return 'application/octet-stream';
    }
  }
}
