import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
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

      // Build assets map - i2v workflows need a reference image
      const assets: Record<string, { path: string }> = {};
      const isI2V = workflowId.includes('_i2v');
      if (isI2V) {
        // Use test fixture image for i2v warmup
        // __dirname is worker/dist/ at runtime, so go up one level to worker/
        const testImagePath = path.join(__dirname, '../test/fixtures/slothi.jpg');
        assets.referenceImage = { path: testImagePath };
        logger.info(`Using test image for i2v warmup: ${testImagePath}`);
      }

      const { prompt } = buildWorkflowPrompt(testJob, template, assets);

      const session = new ComfySession(this.config);
      const startTime = Date.now();

      try {
        const promptId = await session.queuePrompt(prompt);

        // Wait for completion with timeout
        let lastLoggedPercent = -10; // Start at -10 so first update at 0% logs
        await Promise.race([
          new Promise<void>((resolve, reject) => {
            session.watchPrompt(promptId, {
              onProgress: (progress) => {
                const percent = Math.round((progress.value / progress.max) * 100);
                if (percent >= lastLoggedPercent + 10) {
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
      const err = error as Error & { node_errors?: Record<string, unknown>; comfyError?: unknown };
      const logData: Record<string, unknown> = { error: err.message };
      if (err.node_errors) logData.node_errors = err.node_errors;
      if (err.comfyError) logData.comfyError = err.comfyError;
      logger.error('Warmup job failed', logData);
      return false;
    }
  }

  async run(job: SogniJobPayload) {
    // Generate imageId if not provided (matching automatic-query behavior)
    if (!job.imageId) {
      job.imageId = randomUUID().toUpperCase();
    }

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
      // Handle seed: -1 means "generate random seed" (matching automatic-query behavior)
      seed: (job.clientParams.seed === undefined || job.clientParams.seed === null || job.clientParams.seed === -1)
        ? Math.floor(Math.random() * 4294967296)
        : job.clientParams.seed,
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

      // For remote ComfyUI, upload assets and replace local paths with ComfyUI filenames
      if (this.config.isRemoteComfy && Object.keys(assets).length > 0) {
        for (const [key, asset] of Object.entries(assets)) {
          const buffer = await fs.readFile(asset.path);
          const filename = path.basename(asset.path);
          // Detect asset type from extension
          const ext = filename.split('.').pop()?.toLowerCase() || '';
          const assetType = ['mp4', 'mov', 'avi', 'webm'].includes(ext) ? 'video' : 'image';
          const comfyFilename = await activeJob.session.uploadAsset(buffer, filename, assetType);
          // Replace the local path with just the ComfyUI filename
          assets[key] = { path: comfyFilename };
        }
      }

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
        const err = error as Error & { node_errors?: Record<string, unknown>; comfyError?: unknown };

        // Build detailed error message including node errors
        let detailedMessage = err.message;
        if (err.node_errors && Object.keys(err.node_errors).length > 0) {
          // Extract the most useful info from node_errors
          const nodeErrorSummary = Object.entries(err.node_errors)
            .map(([nodeId, nodeErr]) => {
              const ne = nodeErr as { errors?: Array<{ type?: string; message?: string; details?: string }> };
              if (ne.errors?.length) {
                const firstErr = ne.errors[0];
                return `[Node ${nodeId}] ${firstErr.type}: ${firstErr.message}${firstErr.details ? ` - ${firstErr.details}` : ''}`;
              }
              return `[Node ${nodeId}] ${JSON.stringify(nodeErr)}`;
            })
            .join('; ');
          detailedMessage = `${err.message} | ${nodeErrorSummary}`;
        }

        const logData: Record<string, unknown> = {
          jobID: job.jobID,
          error: detailedMessage,
        };
        if (err.node_errors) logData.node_errors = err.node_errors;
        if (err.comfyError) logData.comfyError = err.comfyError;
        logger.error('Job failed', logData);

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
          error_message: detailedMessage,
          jobID: job.jobID,
          error: 'genfailure',
          isFromWorker: true,
          imgID: job.imageId,
        });
      }
      // Don't re-throw - error has been fully handled (logged + sent to Sogni)
    } finally {
      this.activeJobs.delete(job.jobID);
      activeJob.session.close();
    }
  }

  /**
   * Cancel an active job.
   * @param jobId - Job ID to cancel
   * @param userCanceled - Whether this was a user-initiated cancellation
   * @param skipNotifications - If true, don't send notifications to Sogni (e.g., when socket is disconnected)
   */
  async cancel(jobId: string, userCanceled = false, skipNotifications = false): Promise<void> {
    const activeJob = this.activeJobs.get(jobId);
    if (!activeJob) {
      return;
    }

    logger.info(`Cancelling job ${jobId}${skipNotifications ? ' (socket disconnected)' : ''}`);
    activeJob.cancelled = true;

    // Interrupt the ComfyUI session
    await activeJob.session.interrupt();

    // Send cancellation result (unless socket is disconnected)
    if (!skipNotifications) {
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
    }

    // Clean up
    activeJob.session.close();
    this.activeJobs.delete(jobId);
  }

  /**
   * Cancel all active jobs due to socket disconnect.
   * This interrupts ComfyUI without trying to send notifications.
   */
  async cancelAllDueToDisconnect(): Promise<void> {
    const activeJobIds = Array.from(this.activeJobs.keys());

    if (activeJobIds.length === 0) {
      return;
    }

    logger.info(`Socket disconnected - cancelling ${activeJobIds.length} active job(s): ${activeJobIds.join(', ')}`);

    // Cancel all active jobs in parallel
    await Promise.all(
      activeJobIds.map(jobId => this.cancel(jobId, false, true))
    );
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

    const isVideo = isVideoWorkflow(job.workflowId);

    // Calculate which steps should have previews
    // For video jobs: always upload previews when available (not limited by previewCount)
    // For image jobs: every 5 steps, limited by previewCount
    const calculateAllowedPreviewSteps = (): number[] => {
      const steps = job.clientParams.steps || 20;

      // Video jobs always allow previews at every step
      if (isVideo) {
        return Array.from({ length: steps }, (_, i) => i);
      }

      // Image jobs use previewCount limit
      if (!activeJob.previewCount || activeJob.previewCount <= 0) {
        return [];
      }
      const previewSteps: number[] = [];
      for (let step = 5; step < steps - 2; step += 5) {
        previewSteps.push(step);
      }
      return previewSteps.slice(0, activeJob.previewCount);
    };

    const allowedPreviewSteps = calculateAllowedPreviewSteps();
    let lastLoggedPercent = -10; // Start at -10 so first update logs
    let lastReportedPreviewCount = 0; // Track how many previews we've reported

    return new Promise<void>((resolve, reject) => {
      session.watchPrompt(promptId, {
        onProgress: async (progress: { value: number; max: number }) => {
          activeJob.lastStep = progress.value;

          // Log progress every 10%
          const percent = Math.round((progress.value / progress.max) * 100);
          if (percent >= lastLoggedPercent + 10) {
            logger.info(`Job ${job.jobID} progress: ${percent}% (${progress.value}/${progress.max})`);
            lastLoggedPercent = percent;
          }

          // Check if we have a new preview since last progress update
          // For video jobs: check if we've uploaded any new previews
          // For image jobs: check if we're at an allowed preview step
          const hasNewPreview = isVideo
            ? activeJob.requestedPreviewSteps.length > lastReportedPreviewCount
            : allowedPreviewSteps.some(
                step => step > activeJob.lastProcessedPreviewStep &&
                       step <= progress.value &&
                       !activeJob.requestedPreviewSteps.includes(step)
              );

          if (hasNewPreview) {
            lastReportedPreviewCount = activeJob.requestedPreviewSteps.length;
          }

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
          // Skip if job is done/cancelled
          if (activeJob.cancelled || activeJob.nsfwFailure) {
            return;
          }

          const currentStep = previewData.step;

          // Don't upload the same step twice (applies to both image and video)
          if (activeJob.requestedPreviewSteps.includes(currentStep)) {
            return;
          }

          // For image jobs, check previewCount limit and allowed steps
          if (!isVideo) {
            if (activeJob.previewCount <= 0) {
              return;
            }
            if (!allowedPreviewSteps.includes(currentStep)) {
              return;
            }
          }

          activeJob.requestedPreviewSteps.push(currentStep);

          // Skip uploading if there's already a pending upload
          if (activeJob.pendingPreviewUpload) {
            return;
          }

          // Run NSFW check on preview (skip for video workflows)
          if (!job.disableSafety && !isVideo) {
            const base64 = previewData.buffer.toString('base64');
            const { isNSFW } = await detectNSFW(base64, job.workflowId);
            if (isNSFW) {
              activeJob.nsfwPreviewsDetected = true;
              // Don't cancel job on preview NSFW, just skip the upload
              // Final image will run additional check
              return;
            }
          }

          // Upload the preview (always an image)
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
      // For remote ComfyUI, download via API; for local, read from filesystem
      const buffer = this.config.isRemoteComfy
        ? await session.downloadArtifact(artifact)
        : await fs.readFile(artifact.path);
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

      // Upload the artifact - use imageId for images, id for media
      const uploadPayload = {
        jobId: job.jobID,
        buffer,
        contentType: this.detectMime(artifact.path),
        artifactType: 'complete',
        ...(resource === 'image' ? { imageId: job.imageId } : { id: job.imageId }),
      };
      const ok = await this.sogniAssets.upload(resource, uploadPayload);

      // Fail the job if the final artifact upload failed
      if (!ok) {
        throw new Error(`Failed to upload final ${resource} artifact`);
      }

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
      return 'media' as const;
    }
    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      return 'image' as const;
    }
    return 'image' as const;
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
