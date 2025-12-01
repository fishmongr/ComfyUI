import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkerConfig } from './config.js';
import { SogniJobPayload } from './types.js';
import { WorkflowTemplateManager } from './workflows/templateManager.js';
import { buildWorkflowPrompt } from './workflows/builder.js';
import { SogniClient } from './sogni/client.js';
import { SogniAssetClient } from './sogni/assets.js';
import { JobAssetManager } from './assets/manager.js';
import { ComfySession } from './comfy/session.js';
import { logger } from './logger.js';

export class JobRunner {
  private readonly assetManager: JobAssetManager;
  private readonly activeSessions = new Map<string, ComfySession>();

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
    this.sogniSocket.jobStarted(job.jobID, job.imageId);
    const assets = await this.assetManager.prepare(job);
    const template = await this.templates.getTemplate(job.workflowId, job.clientParams.templateVariant as string | undefined);
    const { prompt } = buildWorkflowPrompt(job, template, assets);
    const session = new ComfySession(this.config);
    this.activeSessions.set(job.jobID, session);
    try {
      const promptId = await session.queuePrompt(prompt);
      await this.awaitCompletion(session, promptId, job);
      await this.publishArtifacts(job, session, promptId);
      this.sogniSocket.jobCompleted(job.jobID);
    } catch (error) {
      this.sogniSocket.jobError({
        error_message: (error as Error).message,
        jobID: job.jobID,
        error: 'genfailure',
        isFromWorker: true,
        imgID: job.imageId,
      });
      throw error;
    } finally {
      this.activeSessions.delete(job.jobID);
      session.close();
    }
  }

  async cancel(jobId: string) {
    const session = this.activeSessions.get(jobId);
    if (!session) {
      return;
    }
    logger.info(`Cancelling job ${jobId}`);
    await session.interrupt();
    session.close();
    this.activeSessions.delete(jobId);
  }

  private async awaitCompletion(
    session: ComfySession,
    promptId: string,
    job: SogniJobPayload,
  ) {
    await new Promise<void>((resolve, reject) => {
      session.watchPrompt(promptId, {
        onProgress: (progress: { value: number; max: number }) => {
          this.sogniSocket.jobProgress(job.jobID, progress);
        },
        onError: reject,
        onSuccess: resolve,
      });
    });
  }

  private async publishArtifacts(job: SogniJobPayload, session: ComfySession, promptId: string) {
    const artifacts = await session.collectArtifacts(promptId);
    const uploads = [];
    for (const artifact of artifacts) {
      const buffer = await fs.readFile(artifact.path);
      const resource = this.detectResource(artifact.path);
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
    this.sogniSocket.jobResult({
      jobID: job.jobID,
      imgID: job.imageId,
      prompt_id: promptId,
      artifacts: uploads,
    });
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

