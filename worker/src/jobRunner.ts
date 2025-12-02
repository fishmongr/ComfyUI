import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkerConfig } from './config.js';
import { SogniJobPayload, JobTimings, JobResultPayload, isVideoWorkflow } from './types.js';
import { WorkflowTemplateManager } from './workflows/templateManager.js';
import { buildWorkflowPrompt } from './workflows/builder.js';
import { SogniClient, ensureCompleteTimings } from './sogni/client.js';
import { SogniAssetClient } from './sogni/assets.js';
import { JobAssetManager } from './assets/manager.js';
import { ComfySession } from './comfy/session.js';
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
  inferenceStart?: number;
  lastStep: number;
  cancelled: boolean;
  nsfwFailure: boolean;
  seed: number;
}

export class JobRunner {
  private readonly assetManager: JobAssetManager;
  private readonly activeJobs = new Map<string, ActiveJob>();

  constructor(
    private readonly config: WorkerConfig,
    private readonly templates: WorkflowTemplateManager,
    private readonly sogniSocket: SogniClient,
    private readonly sogniAssets: SogniAssetClient,
  ) {
    this.assetManager = new JobAssetManager(this.sogniAssets);
  }

  async run(job: SogniJobPayload) {
    logger.info(`Starting job ${job.jobID} (${job.workflowId})`);

    const activeJob: ActiveJob = {
      job,
      session: new ComfySession(this.config),
      timings: {},
      startTime: Date.now(),
      lastStep: 0,
      cancelled: false,
      nsfwFailure: false,
      seed: job.clientParams.seed ?? Math.floor(Math.random() * 2147483647),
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

      // Notify job started and model init
      this.sogniSocket.jobStarted(job.jobID, job.imageId);
      this.sogniSocket.initiatingModel(job.jobID, job.imageId);

      // Track model init time
      const modelInitStart = Date.now();

      // Queue the prompt
      activeJob.promptId = await activeJob.session.queuePrompt(prompt);
      activeJob.timings.modelInit = (Date.now() - modelInitStart) / 1000;

      // Start inference tracking
      activeJob.inferenceStart = Date.now();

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

    return new Promise<void>((resolve, reject) => {
      session.watchPrompt(promptId, {
        onProgress: async (progress: { value: number; max: number }) => {
          activeJob.lastStep = progress.value;

          // Send progress update
          this.sogniSocket.jobProgress(
            job.jobID,
            job.imageId,
            progress,
            false, // hasImage - would be true if we have a preview
          );

          // TODO: Preview streaming would go here
          // - Capture preview image at configured intervals
          // - Run NSFW check on preview (skip for video)
          // - Upload preview if safe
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
