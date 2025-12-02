import { loadConfig } from '../config.js';
import { logger, registerAdditionalEventMetadata } from '../logger.js';
import { WorkflowTemplateManager } from '../workflows/templateManager.js';
import { WorkflowConfigLoader } from '../workflows/configLoader.js';
import { ModelDownloadManager } from '../models/downloadManager.js';
import { SogniClient } from '../sogni/client.js';
import { SogniAssetClient } from '../sogni/assets.js';
import { JobRunner } from '../jobRunner.js';
import { JobQueue } from '../jobQueue.js';
import { SogniJobPayload, WorkflowId, isVideoWorkflow } from '../types.js';
import { startHealthServer, HealthStatus } from '../health.js';
import { initializeNSFWModel } from '../services/safety.js';

const VERBOSE_LOGGING = !process.env.DATA_DOG_API_KEY;
const MODEL_SCAN_INTERVAL_MS = 10000; // How often secondary workers scan for new models
// Run a test job before connecting to Sogni to prime ComfyUI (enabled by default, like automatic-query)
const ENABLE_WARMUP = process.env.ENABLE_WARMUP !== '0';

async function main() {
  const config = loadConfig();

  // Track startup state for health checks
  let startupComplete = false;

  // Register worker metadata for logging
  registerAdditionalEventMetadata({
    workerType: config.workerType,
    sogniEnv: config.sogniEnv,
    gpuIndex: config.gpuIndex,
  });

  logger.info(`Comfy Worker initializing (env: ${config.sogniEnv})`);
  logger.info(`GPU Configuration: GPU ${config.gpuIndex + 1} of ${config.gpuCount} (${config.isPrimaryWorker ? 'PRIMARY' : 'SECONDARY'} worker)`);

  if (config.isPrimaryWorker) {
    logger.info('Primary worker - will download missing models');
  } else {
    logger.info('Secondary worker - will scan for models downloaded by primary');
  }

  // Initialize NSFW model (currently a stub for video workflows)
  await initializeNSFWModel();

  // Load workflow configuration from Sogni API
  const configLoader = new WorkflowConfigLoader(config);
  await configLoader.loadConfiguration();

  logger.info(`ComfyUI root: ${config.comfyRoot}`);

  // Initialize model download manager for on-demand downloads
  const downloadManager = new ModelDownloadManager({
    tempDir: `${config.comfyRoot}/.tmp-downloads`,
    maxConcurrentDownloads: 2,
    maxRetries: 3,
  });

  // Load local workflow templates
  const templates = await WorkflowTemplateManager.create(config.workflowManifest);

  // Check initial availability
  let availableWorkflows = configLoader.scanAvailableWorkflows(config.comfyRoot);
  logger.info(`Initially available workflows: ${availableWorkflows.length > 0 ? availableWorkflows.join(', ') : '(none)'}`);

  // Track workflows that have templates
  const getReadyWorkflows = (): WorkflowId[] => {
    return configLoader.getAvailableWorkflows().filter(w => templates.hasWorkflow(w));
  };

  // Initialize Sogni clients (but don't connect yet)
  const sogniSocket = new SogniClient(config);
  const sogniAssets = new SogniAssetClient(config);
  const runner = new JobRunner(config, templates, sogniSocket, sogniAssets);
  const queue = new JobQueue(config.maxConcurrentJobs);

  // Start health check server
  const getHealthStatus = (): HealthStatus => {
    const socketStatus = sogniSocket.getHealthStatus();
    return {
      ...socketStatus,
      startupComplete,
    };
  };
  startHealthServer(getHealthStatus);

  // Track if we've connected to Sogni yet
  let connectedToSogni = false;
  let lastReportedWorkflows = new Set<WorkflowId>();

  // Connect to Sogni and set up handlers
  const connectAndSetupSogni = async () => {
    if (connectedToSogni) return;
    connectedToSogni = true;

    // Set available workflows BEFORE connecting
    // These will be sent as part of workerInfo on authentication
    const readyWorkflows = getReadyWorkflows();
    sogniSocket.setAvailableWorkflows(readyWorkflows);
    readyWorkflows.forEach(w => lastReportedWorkflows.add(w));

    // Run warmup job to prime ComfyUI before connecting to Sogni
    // This ensures the first real job doesn't have cold-start latency
    // NOTE: Skip warmup for video workflows - they have minimum 41 frames and take too long
    // Warmup is designed for image models (Flux) which complete in seconds
    if (ENABLE_WARMUP && readyWorkflows.length > 0) {
      // Find an image workflow to warm up with, skip video workflows
      const imageWorkflow = readyWorkflows.find(w => !isVideoWorkflow(w));
      if (imageWorkflow) {
        logger.info(`Running warmup job to prime ComfyUI with workflow: ${imageWorkflow}`);
        const warmupSuccess = await runner.runWarmup(imageWorkflow);
        if (warmupSuccess) {
          logger.info('Warmup completed successfully');
        } else {
          logger.warn('Warmup failed - continuing anyway');
        }
      } else {
        logger.info('Skipping warmup - no image workflows available (video workflows are too slow for warmup)');
      }
    }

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
          // Check if workflow models are available, download if needed (primary only)
          if (!configLoader.isWorkflowAvailable(workflowId)) {
            if (config.isPrimaryWorker) {
              logger.info(`Models for ${workflowId} not available, attempting download...`);
              sogniSocket.setDownloadingModel(true);

              const requiredFiles = configLoader.getRequiredFilesForWorkflow(workflowId);
              const success = await downloadManager.ensureModelsForWorkflow(config.comfyRoot, requiredFiles);

              sogniSocket.setDownloadingModel(false);

              if (!success) {
                throw new Error(`Failed to download required models for workflow ${workflowId}`);
              }

              // Update available workflows after successful download
              configLoader.updateAvailableWorkflows(config.comfyRoot, false);

              // Notify Sogni of newly available workflow (incremental update)
              if (configLoader.isWorkflowAvailable(workflowId)) {
                sogniSocket.sendWorkerModelsChange({ added: [workflowId] });
                lastReportedWorkflows.add(workflowId);
              }
            } else {
              throw new Error(`Workflow ${workflowId} not available and secondary workers cannot download`);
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
      await runner.cancel(jobID, true);
      logger.info(`Cancel signal forwarded for job ${jobID}`);
    });

    // Log when connected (workerInfo will be sent on 'authenticated' automatically)
    sogniSocket.on('open', () => {
      logger.info('Comfy worker connected to Sogni socket');
    });

    // Start the Sogni WebSocket connection
    await sogniSocket.start();

    // Mark startup as complete once connected
    startupComplete = true;
  };

  // Function to check for newly available workflows and notify Sogni
  const checkAndReportNewWorkflows = () => {
    const currentAvailable = configLoader.scanAvailableWorkflows(config.comfyRoot);
    configLoader.updateAvailableWorkflows(config.comfyRoot, false);

    const newWorkflows = currentAvailable.filter(
      w => !lastReportedWorkflows.has(w) && templates.hasWorkflow(w)
    );

    if (newWorkflows.length > 0) {
      logger.info(`Detected ${newWorkflows.length} newly available workflow(s): ${newWorkflows.join(', ')}`);
      if (connectedToSogni) {
        sogniSocket.sendWorkerModelsChange({ added: newWorkflows });
      }
      newWorkflows.forEach(w => lastReportedWorkflows.add(w));
    }
  };

  // PRIMARY WORKER: Download models and connect when at least one is ready
  if (config.isPrimaryWorker && !config.disableAutomaticDownloads) {
    const missingFiles = configLoader.getMissingFiles(config.comfyRoot);

    if (missingFiles.length > 0) {
      logger.info(`Found ${missingFiles.length} missing model file(s) to download`);

      // Check if we already have at least one workflow ready
      if (availableWorkflows.length > 0) {
        // Connect immediately, download remaining in background
        const readyCount = availableWorkflows.length;
        const totalCount = configLoader.getTargetWorkflows().length;
        logger.info(`Connecting with ${readyCount}/${totalCount} workflows ready. Will download remaining in background.`);

        configLoader.updateAvailableWorkflows(config.comfyRoot, false);
        await connectAndSetupSogni();

        // Start background download of remaining models
        logger.info('Starting background download of remaining models...');
        sogniSocket.setDownloadingModel(true);

        downloadManager.ensureModelsForWorkflow(config.comfyRoot, missingFiles).then(success => {
          sogniSocket.setDownloadingModel(false);
          if (success) {
            logger.info('Background model download completed');
            checkAndReportNewWorkflows();
          } else {
            logger.warn('Some background model downloads failed');
          }
        });
      } else {
        // No workflows ready yet, download until at least one is available
        logger.info('No workflows available yet - downloading models...');
        sogniSocket.setDownloadingModel('waiting-for-models');

        // Download with progress callback to check availability
        let hasConnected = false;
        const checkAndConnect = async () => {
          if (hasConnected) return;

          const nowAvailable = configLoader.scanAvailableWorkflows(config.comfyRoot);
          if (nowAvailable.length > 0) {
            hasConnected = true;
            const readyCount = nowAvailable.length;
            const totalCount = configLoader.getTargetWorkflows().length;
            logger.info(`At least one workflow ready (${readyCount}/${totalCount}), connecting to Sogni...`);

            configLoader.updateAvailableWorkflows(config.comfyRoot, false);
            await connectAndSetupSogni();
          }
        };

        // Start downloads with periodic availability checks
        const downloadPromise = downloadManager.ensureModelsForWorkflow(config.comfyRoot, missingFiles);

        // Check every few seconds during download
        const checkInterval = setInterval(checkAndConnect, 5000);

        await downloadPromise;
        clearInterval(checkInterval);
        sogniSocket.setDownloadingModel(false);

        // Final check after all downloads complete
        if (!hasConnected) {
          configLoader.updateAvailableWorkflows(config.comfyRoot);
          const finalAvailable = getReadyWorkflows();

          if (finalAvailable.length === 0) {
            logger.error('No workflows available after download. Exiting...');
            process.exit(3);
          }

          await connectAndSetupSogni();
        }
      }
    } else {
      // All models already downloaded
      configLoader.updateAvailableWorkflows(config.comfyRoot);
      const readyWorkflows = getReadyWorkflows();

      if (readyWorkflows.length === 0) {
        logger.error('No workflow templates available. Exiting...');
        process.exit(3);
      }

      logger.info(`All models present. Ready workflows: ${readyWorkflows.join(', ')}`);
      await connectAndSetupSogni();
    }
  }
  // SECONDARY WORKER: Scan for models and wait for primary to download them
  else if (!config.isPrimaryWorker) {
    logger.info('Secondary worker - waiting for models from primary worker...');
    sogniSocket.setDownloadingModel('waiting-for-primary-worker');

    // Poll for model availability
    const waitForModels = async (): Promise<void> => {
      const maxWaitTime = 10 * 60 * 1000; // 10 minutes
      const startTime = Date.now();

      while (Date.now() - startTime < maxWaitTime) {
        const nowAvailable = configLoader.scanAvailableWorkflows(config.comfyRoot);

        if (nowAvailable.length > 0) {
          const readyCount = nowAvailable.length;
          const totalCount = configLoader.getTargetWorkflows().length;
          logger.info(`Secondary worker detected ${readyCount}/${totalCount} available workflows: ${nowAvailable.join(', ')}`);

          configLoader.updateAvailableWorkflows(config.comfyRoot, false);
          return;
        }

        logger.info('Secondary worker - still waiting for models...');
        await new Promise(resolve => setTimeout(resolve, MODEL_SCAN_INTERVAL_MS));
      }

      logger.warn('Secondary worker - timeout waiting for models, proceeding anyway');
    };

    await waitForModels();
    sogniSocket.setDownloadingModel(false);

    const readyWorkflows = getReadyWorkflows();
    if (readyWorkflows.length === 0) {
      logger.error('No workflows available. Exiting...');
      process.exit(3);
    }

    await connectAndSetupSogni();

    // Continue scanning for new models in background
    setInterval(() => {
      checkAndReportNewWorkflows();
    }, MODEL_SCAN_INTERVAL_MS);
  }
  // DISABLED DOWNLOADS (primary but no auto-download)
  else {
    configLoader.updateAvailableWorkflows(config.comfyRoot);
    const readyWorkflows = getReadyWorkflows();

    if (readyWorkflows.length === 0) {
      logger.error('No workflows available and automatic downloads disabled. Exiting...');
      process.exit(3);
    }

    logger.info(`Ready workflows: ${readyWorkflows.join(', ')}`);
    await connectAndSetupSogni();
  }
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

process.on('unhandledRejection', (err: unknown) => {
  const error = err as Error | null;
  logger.error('Unhandled rejection', { error: error?.message || String(err) });
});

main().catch((error) => {
  logger.error('Fatal worker error', { error: (error as Error).message });
  process.exit(1);
});
