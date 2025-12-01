import { loadConfig } from '../config.js';
import { logger, registerAdditionalEventMetadata } from '../logger.js';
import { WorkflowTemplateManager } from '../workflows/templateManager.js';
import { WorkflowConfigLoader } from '../workflows/configLoader.js';
import { ModelDownloadManager } from '../models/downloadManager.js';
import { SogniClient } from '../sogni/client.js';
import { SogniAssetClient } from '../sogni/assets.js';
import { JobRunner } from '../jobRunner.js';
import { JobQueue } from '../jobQueue.js';
import { SogniJobPayload, WorkflowId } from '../types.js';

const VERBOSE_LOGGING = !process.env.DATA_DOG_API_KEY;

async function main() {
  const config = loadConfig();

  // Register worker metadata for logging
  registerAdditionalEventMetadata({
    workerType: config.workerType,
    sogniEnv: config.sogniEnv,
    gpuIndex: config.gpuIndex,
  });

  logger.info(`Wan 2.2 Comfy Worker initializing (env: ${config.sogniEnv})`);

  // Load workflow configuration from Sogni API
  const configLoader = new WorkflowConfigLoader(config);
  const wanConfig = await configLoader.loadConfiguration();

  logger.info(`ComfyUI root: ${config.comfyRoot}`);

  // Initialize model download manager for on-demand downloads
  const downloadManager = new ModelDownloadManager({
    tempDir: `${config.comfyRoot}/.tmp-downloads`,
    maxConcurrentDownloads: 2,
    maxRetries: 3,
  });

  // Check which workflows are available based on downloaded models
  let availableWorkflows = configLoader.updateAvailableWorkflows(config.comfyRoot);

  // If no workflows available, try to download missing models
  if (availableWorkflows.length === 0) {
    logger.warn('No workflows available - attempting to download missing models...');

    const missingFiles = configLoader.getMissingFiles(config.comfyRoot);
    if (missingFiles.length > 0) {
      logger.info(`Found ${missingFiles.length} missing model file(s) to download`);

      const success = await downloadManager.ensureModelsForWorkflow(config.comfyRoot, missingFiles);
      if (success) {
        // Re-check available workflows after download
        availableWorkflows = configLoader.updateAvailableWorkflows(config.comfyRoot);
      }
    }

    if (availableWorkflows.length === 0) {
      logger.error('No workflows available after download attempt. Exiting...');
      logger.info('Check network connectivity and Cloudflare R2 access');
      process.exit(3);
    }
  }

  // Load local workflow templates
  const templates = await WorkflowTemplateManager.create(config.workflowManifest);

  // Verify templates exist for available workflows
  const templatesReady: WorkflowId[] = [];
  for (const workflowId of availableWorkflows) {
    if (templates.hasWorkflow(workflowId)) {
      templatesReady.push(workflowId);
    } else {
      logger.warn(`No template found for workflow: ${workflowId}`);
    }
  }

  if (templatesReady.length === 0) {
    logger.error('No workflow templates available. Exiting...');
    process.exit(3);
  }

  logger.info(`Ready to handle workflows: ${templatesReady.join(', ')}`);

  // Initialize Sogni clients
  const sogniSocket = new SogniClient(config);
  const sogniAssets = new SogniAssetClient(config);
  const runner = new JobRunner(config, templates, sogniSocket, sogniAssets);
  const queue = new JobQueue(config.maxConcurrentJobs);

  // Handle incoming job requests
  sogniSocket.on('job', (job: SogniJobPayload) => {
    const workflowId = job.workflowId;

    // Validate template exists first
    if (!templates.hasWorkflow(workflowId)) {
      logger.warn(`Rejecting job ${job.jobID}: no template for workflow ${workflowId}`);
      sogniSocket.sendJobError(job.jobID, job.imageId, {
        error: 'templateMissing',
        error_message: `No template configured for workflow ${workflowId}`,
        isFromWorker: true,
      });
      return;
    }

    if (VERBOSE_LOGGING) {
      logger.info(`Job request received: ${job.jobID} (${workflowId})`);
    }

    queue.enqueue(async () => {
      try {
        // Check if workflow models are available, download if needed
        if (!configLoader.isWorkflowAvailable(workflowId)) {
          logger.info(`Models for ${workflowId} not available, attempting download...`);

          const requiredFiles = configLoader.getRequiredFilesForWorkflow(workflowId);
          const success = await downloadManager.ensureModelsForWorkflow(config.comfyRoot, requiredFiles);

          if (!success) {
            throw new Error(`Failed to download required models for workflow ${workflowId}`);
          }

          // Update available workflows after successful download
          configLoader.updateAvailableWorkflows(config.comfyRoot);

          // Notify Sogni of newly available workflow
          if (configLoader.isWorkflowAvailable(workflowId)) {
            sogniSocket.sendWorkerWorkflowsChange({ added: [workflowId] });
          }
        }

        await runner.run(job);
      } catch (error) {
        logger.error('Job failed', { jobID: job.jobID, error: (error as Error).message });
        sogniSocket.sendJobError(job.jobID, job.imageId, {
          error: 'jobExecutionFailed',
          error_message: (error as Error).message,
          isFromWorker: true,
        });
      }
    });
  });

  // Handle job cancellation
  sogniSocket.on('cancel', async ({ jobID }: { jobID: string }) => {
    await runner.cancel(jobID);
    logger.info(`Cancel signal forwarded for job ${jobID}`);
  });

  // Notify Sogni of available workflows after connection
  sogniSocket.on('open', () => {
    sogniSocket.sendWorkerWorkflowsChange({ added: templatesReady });
    logger.info('Wan 2.2 worker ready and connected to Sogni');
  });

  // Start the Sogni WebSocket connection
  await sogniSocket.start();
}

// Graceful shutdown handler
async function gracefulShutdown(reason: string) {
  logger.info(`Graceful shutdown initiated: ${reason}`);
  // Allow time for cleanup
  setTimeout(() => {
    process.exit(0);
  }, 1000);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', { error: err.message, stack: err.stack });
});

process.on('unhandledRejection', (err: any) => {
  logger.error('Unhandled rejection', { error: err?.message || String(err) });
});

main().catch((error) => {
  logger.error('Fatal worker error', { error: (error as Error).message });
  process.exit(1);
});
