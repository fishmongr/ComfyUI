import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { hardwareRatingForNetwork, loadConfig, resolveWorkerDataDir, shouldRecoverNosanaModelInventory } from '../config.js';
import { logger, registerAdditionalEventMetadata, logErrorAndExit, gracefulExit } from '../logger.js';
import { WorkflowTemplateManager } from '../workflows/templateManager.js';
import { WorkflowConfigLoader } from '../workflows/configLoader.js';
import { ModelDownloadManager, type RepairableModelFile } from '../models/downloadManager.js';
import { MODEL_DOWNLOAD_CAPACITY_ERROR_CODE, describeMinFreeDiskReserve } from '../utils/disk.js';
import { hasNgxRuntime, workflowRequiresNgx } from '../utils/ngxCapability.js';
import { LoraManager } from '../loras/loraManager.js';
import { activeLoraParams } from '../loras/loraParams.js';
import { JobPreparation, SogniClient } from '../sogni/client.js';
import { loadOrCreateWorkerId } from '../sogni/workerIdentity.js';
import { ConnectionWorkFence } from '../sogni/connectionWorkFence.js';
import { SogniAssetClient } from '../sogni/assets.js';
import { JobRunner } from '../jobRunner.js';
import { JobQueue } from '../jobQueue.js';
import { ComfySession } from '../comfy/session.js';
import { SogniJobPayload, WorkflowId } from '../types.js';
import { startHealthServer, HealthStatus } from '../health.js';
import { initializeNSFWModel, initializeNSFWTextTerms } from '../services/safety.js';
import { filterWorkflowsForHardware, getHardwareInfo, isWorkflowSupportedOnHardware } from '../hardware.js';
import { initializeETASystem, shutdownETASystem, getLastCompletedWorkflow } from '../eta.js';
import { JobAssetManager } from '../assets/manager.js';
import { WorkerActivityGate } from '../support/activityGate.js';
import { ManagedUpgradeCoordinator } from '../support/managedUpgrade.js';
import { CONTROL_TOKEN_FILE, WorkerControl, loadOrCreateControlToken } from '../support/workerControl.js';
import { MacPowerPolicy } from '../support/macPowerPolicy.js';
import { initBootMetrics, type BootEndReason, type BootMetricsTracker } from '../support/bootMetrics.js';
import { waitOutRestartBackoff } from '../support/restartBackoff.js';
import { GpuTelemetryRecorder } from '../support/gpuTelemetry.js';

// Get version - injected at bundle time or read from package.json in dev
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

/**
 * How often to re-announce initiatingModel while a LoRA downloads. The server
 * allows 120s between updates in that state; a third of it leaves plenty of
 * headroom for a slow tick.
 */
const LORA_DOWNLOAD_KEEPALIVE_MS = 40_000;
const POST_DISCONNECT_CLEANUP_TIMEOUT_MS = 15_000;
declare const __BUNDLED_VERSION__: string | undefined;
declare const __BUNDLED_PACKAGE_PATH__: string | undefined;
const packageJsonPath = typeof __BUNDLED_PACKAGE_PATH__ !== 'undefined'
  ? path.join(__dirname, __BUNDLED_PACKAGE_PATH__)
  : path.join(__dirname, '../../package.json');
const WORKER_VERSION = typeof __BUNDLED_VERSION__ !== 'undefined'
  ? __BUNDLED_VERSION__
  : require(packageJsonPath).version;

const VERBOSE_LOGGING = !process.env.DATA_DOG_API_KEY;
const MODEL_SCAN_INTERVAL_MS = 10000; // How often local workers refresh workflow/LoRA inventory
let localInventoryScanTimer: NodeJS.Timeout | undefined;

type JobSetupError = Error & {
  modelDownloadBlocked?: boolean;
  modelDownloadErrorCode?: string;
};

function modelDownloadBlockedError(message: string): JobSetupError {
  return Object.assign(new Error(message), {
    modelDownloadBlocked: true,
    modelDownloadErrorCode: MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
  });
}

// Run a test job before connecting to Sogni to prime ComfyUI
// DISABLED by default - warmup can cause OOM on Blackwell GPUs during warmup→first job transition
// Set ENABLE_WARMUP=1 to enable if needed
const ENABLE_WARMUP = process.env.ENABLE_WARMUP === '1';
// Track if we've logged the default workflow selection (to avoid duplicate logs)
let hasLoggedDefaultWorkflowSelection = false;
// JobRunner instance (created in main(), used in event handlers and shutdown)
let runner: JobRunner;
// Sogni socket client (created in main(), used in event handlers and shutdown)
let sogniSocket: SogniClient;
// Guards gracefulShutdown() against re-entry if SIGINT/SIGTERM fires more than once
let isShuttingDown = false;
// macOS power/idle/thermal policy poller; null on every other platform.
let macPowerPolicy: MacPowerPolicy | null = null;
let shutdownExitCode = 0;
// Persistent boot/restart ledger and rolling GPU telemetry, both reported to
// the Supernet for worker debugging
let bootMetrics: BootMetricsTracker | undefined;
let gpuTelemetry: GpuTelemetryRecorder | undefined;
// Set when a shutdown path knows why the worker is going away, so the next boot
// can attribute the restart instead of inferring an unclean kill
let managedUpgradeInProgress: () => boolean = () => false;

function exitCodePriority(exitCode: number): number {
  if (exitCode === 102) return 3;
  if (exitCode !== 0) return 2;
  return 1;
}

/**
 * Derive the base model ID from a workflow ID by stripping LoRA-related suffixes.
 * This is used to look up available LoRAs in the LoRA config.
 *
 * Examples:
 * - wan_v2.2-14b-fp8_t2v_lightx2v → wan_v2.2-14b-fp8_t2v
 * - wan_v2.2-14b-fp8_i2v_lightx2v → wan_v2.2-14b-fp8_i2v
 * - qwen_image_edit_2511_fp8_lightning → qwen_image_edit_2511_fp8
 * - qwen_image_2512_fp8_lightning → qwen_image_2512_fp8
 * - ltx23-22b-fp8_t2v_distilled → ltx23-22b-fp8_t2v
 * - wan_v2.2-14b-fp8_t2v → wan_v2.2-14b-fp8_t2v (no suffix, returns as-is)
 */
function getBaseModelIdFromWorkflow(workflowId: string): string {
  // Known LoRA suffixes (order matters - check longer suffixes first)
  const loraSuffixes = [
    '_lightx2v',   // WAN 2.2 speed LoRA
    '_lightning',  // Qwen Image lightning LoRA
    '_distilled',  // LTX-2 distilled LoRA
  ];

  for (const suffix of loraSuffixes) {
    if (workflowId.endsWith(suffix)) {
      return workflowId.slice(0, -suffix.length);
    }
  }

  // No LoRA suffix found, return as-is
  return workflowId;
}

async function main() {
  // First, so a boot that dies in config or identity loading is still counted
  // as a start and still closes out the previous run's record.
  const workerDataDir = resolveWorkerDataDir();
  try {
    fs.mkdirSync(workerDataDir, { recursive: true });
  } catch (error: any) {
    logger.warn(`Unable to create worker data directory ${workerDataDir}: ${error?.message}`);
  }
  bootMetrics = initBootMetrics({ workerVersion: WORKER_VERSION, ledgerPath: path.join(workerDataDir, 'bootMetrics.json') });
  const config = loadConfig();
  const workerId = loadOrCreateWorkerId(path.join(workerDataDir, 'serverConfig.json'));

  // Track startup state for health checks
  let startupComplete = false;

  // Register worker metadata for logging
  registerAdditionalEventMetadata({
    appId: workerId,
    workerType: config.workerType,
    sogniEnv: config.sogniEnv,
    gpuIndex: config.gpuIndex,
  });

  // Print version banner at startup
  logger.info(`=== Node Supervisor v${WORKER_VERSION} ===`);
  logger.info(`Comfy Worker initializing (env: ${config.sogniEnv})`);
  logger.info(
    `Credentials: API key from ${config.apiKeySource}; NFT token id ` +
    (config.nftTokenIdSource === 'none' ? 'not set' : `from ${config.nftTokenIdSource}`),
  );
  logger.info(
    `Worker network: ${config.workerNetwork} (hardwareRating ${hardwareRatingForNetwork(config.workerNetwork)}); ` +
    `ComfyUI platform: ${config.comfyPlatform}`
  );
  logger.info(`GPU Configuration: GPU ${config.gpuIndex + 1} of ${config.gpuCount} (${config.isPrimaryWorker ? 'PRIMARY' : 'SECONDARY'} worker)`);
  logger.info(`ComfyUI endpoint: ${config.comfyUrl} (${config.isRemoteComfy ? 'REMOTE' : 'LOCAL'})`);

  // Log DEFAULT_WORKFLOW_ID and WARMUP_WORKFLOW configuration (similar to automatic-query's DEFAULT_MODEL_ID)
  if (config.warmupWorkflow) {
    logger.info(`WARMUP_WORKFLOW override set: ${config.warmupWorkflow}`);
  }

  if (config.isRemoteComfy) {
    if (config.trustRemoteModels) {
      logger.info('Remote ComfyUI mode - trusting all models exist (TRUST_REMOTE_MODELS=1)');
    } else {
      logger.info('Remote ComfyUI mode - will check models via API, no local downloads');
    }
  } else if (config.isPrimaryWorker) {
    if (config.disableAutomaticDownloads) {
      logger.info('Primary worker - automatic workflow model downloads disabled; serving preinstalled workflows only');
    } else {
      logger.info('Primary worker - will download missing workflow models');
    }
    // Log MAX_MODEL_FOLDER_SIZE_GB configuration (similar to automatic-query)
    if (config.maxModelFolderSizeGB !== undefined) {
      if (config.maxModelFolderSizeGB === 0) {
        logger.info(`MAX_MODEL_FOLDER_SIZE_GB set to 0, downloads disabled`);
      } else {
        logger.info(`MAX_MODEL_FOLDER_SIZE_GB loaded from environment: ${config.maxModelFolderSizeGB}GB`);
      }
    } else {
      logger.info('MAX_MODEL_FOLDER_SIZE_GB not set, model download space is not restricted');
    }
    logger.info(`Model download free-disk reserve: ${describeMinFreeDiskReserve()}`);
  } else {
    logger.info('Secondary worker - will scan for models downloaded by primary');
  }
  logger.info(
    config.enableLoraDownloads
      ? 'Runtime LoRA downloads enabled'
      : 'Runtime LoRA downloads disabled; serving cached LoRAs only',
  );

  // Initialize ETA system with GPU info for accurate predictions
  // Store benchmark data in ComfyUI's user directory for automatic Docker persistence
  // (user/ directory is typically mounted alongside models/)
  const hardwareInfo = await getHardwareInfo();
  const etaStoragePath = path.join(config.comfyRoot || process.cwd(), 'user', 'default', 'eta_benchmarks');
  await initializeETASystem(hardwareInfo.gpuBrand, etaStoragePath);

  // Log CUDA/PyTorch environment variables for troubleshooting OOM issues
  const cudaEnvVars = [
    'PYTORCH_CUDA_ALLOC_CONF',
    'CUDA_VISIBLE_DEVICES',
    'CUDA_LAUNCH_BLOCKING',
    'CUDA_MODULE_LOADING',
    'TORCH_COMPILE',
    'OMP_NUM_THREADS',
  ];
  const envLogParts = cudaEnvVars
    .filter(key => process.env[key])
    .map(key => `${key}=${process.env[key]}`);
  if (envLogParts.length > 0) {
    logger.info(`CUDA/PyTorch env: ${envLogParts.join(', ')}`);
  }

  // Clean up any stale job asset directories from previous runs
  // Important for Docker containers that may have crashed without proper cleanup
  await JobAssetManager.cleanupStaleDirectories();

  // Clean up old output files from ComfyUI (for local ComfyUI only)
  // This prevents disk space exhaustion in Docker deployments
  if (!config.isRemoteComfy) {
    await JobAssetManager.cleanupStaleOutputFiles(config.comfyRoot);
  }

  // Load workflow configuration from Sogni API
  const configLoader = new WorkflowConfigLoader(config);
  // Set VRAM before loading the catalog because high-VRAM Nosana nodes use a
  // reduced MiniMax configuration endpoint as well as VRAM workflow filtering.
  configLoader.setVRAM(hardwareInfo.vram);
  await configLoader.loadConfiguration();
  // Prompt-safety vocabulary is served from its dedicated endpoint. initializeNSFWTextTerms
  // throws when it comes up empty: a worker must never run unfiltered.
  const promptSafety = await configLoader.loadPromptSafety();
  initializeNSFWTextTerms(promptSafety?.nsfwTextTerms);

  // Initialize NSFW image model (prompt text terms are loaded from API config above)
  await initializeNSFWModel();

  logger.info(`ComfyUI root: ${config.comfyRoot}`);

  // With DISABLE_SPICY_MODELS=purge, reclaim disk by removing any previously-downloaded
  // spicy-exclusive model files. Only a LOCAL PRIMARY worker prunes: it owns the shared
  // models volume, whereas remote-ComfyUI workers do not own the files and secondary
  // workers must not race on the volume. Plain opt-out (DISABLE_SPICY_MODELS=1) stops
  // serving spicy models but keeps the files. Shared SFW deps are always preserved.
  if (!config.isRemoteComfy && config.isPrimaryWorker && config.purgeSpicyModels) {
    try {
      configLoader.pruneSpicyModelFiles(config.comfyRoot);
    } catch (err) {
      logger.warn(`Spicy model cleanup skipped due to error: ${(err as Error)?.message ?? err}`);
    }
  }

  // Initialize model download manager for on-demand downloads
  const downloadManager = new ModelDownloadManager({
    tempDir: `${config.comfyRoot}/.tmp-downloads`,
    maxConcurrentDownloads: 1,
    maxRetries: 3,
    maxModelFolderSizeGB: config.maxModelFolderSizeGB,
    maxDownloadFileSizeGB: hardwareInfo.vram,
    modelsRoot: `${config.comfyRoot}/models`,
    // Only the primary local worker owns the shared persistent models volume.
    allowLegacyModelCleanup: !config.isRemoteComfy && config.isPrimaryWorker,
  });

  // Initialize LoRA manager for runtime LoRA downloads
  const loraManager = new LoraManager(config, downloadManager);
  if (!config.isRemoteComfy) {
    // Cached-only workers still need the catalog to resolve logical LoRA IDs
    // to the filenames they already host. Await the initial catalog so the
    // first socket inventory cannot advertise a corrupt catalog-backed file as
    // though it were an unrelated operator LoRA.
    const loraConfig = await loraManager.fetchLoraConfig();
    if (!loraConfig) {
      logger.warn('LoRA catalog unavailable during initial local inventory classification');
    }
  }

  // Load local workflow templates
  const templates = await WorkflowTemplateManager.create(config.workflowManifest, {
    platform: config.comfyPlatform,
  });

  // Load additional workflow manifests (e.g., image workflows)
  if (config.additionalManifests.length > 0) {
    const loaded = await templates.loadAdditionalManifests(config.additionalManifests);
    if (loaded > 0) {
      logger.info(`Loaded ${loaded} additional workflow manifest(s)`);
    }
  }

  // The Docker image and API model catalog are deployed independently. Fail
  // closed if a newly baked workflow names a LoRA that the API catalog does
  // not yet provide; accepting work in that state only produces ComfyUI's
  // value_not_in_list validation error. A restart after the API deploy will
  // reload the catalog and proceed normally.
  const targetWorkflows = configLoader.getTargetWorkflows();
  const staticLoraReferences = await templates.listStaticLoraReferences(targetWorkflows);
  const missingStaticLoras = staticLoraReferences.filter(
    (reference) => !configLoader.hasCatalogModelFile(reference.filename, 'models/loras')
  );
  if (missingStaticLoras.length > 0) {
    const details = missingStaticLoras
      .map((reference) =>
        `${reference.workflowId}/${reference.templateId} node ${reference.nodeId}: ${reference.filename}`
      )
      .join('\n  - ');
    throw new Error(
      `Workflow templates require LoRAs missing from the API model catalog; refusing to advertise incompatible workflows:\n  - ${details}`
    );
  }

  // Log all available workflow template IDs
  const allTemplateWorkflows = templates.listWorkflowIds();
  logger.info(`Workflow templates available (${allTemplateWorkflows.length}): ${allTemplateWorkflows.join(', ')}`);

  // Create a temporary ComfySession for model checking (used for remote mode)
  let remoteCheckSession: ComfySession | null = null;

  // Check initial availability (silently - will log ready workflows later)
  // For remote ComfyUI with trust mode, skip verification - assume all workflows available
  // For remote ComfyUI without trust, check via API
  // For local, check the filesystem
  let availableWorkflows: WorkflowId[];
  if (config.isRemoteComfy && config.trustRemoteModels) {
    // Trust mode: assume all target workflows are available
    availableWorkflows = configLoader.getTargetWorkflows();
    logger.info(`Trust mode: assuming all ${availableWorkflows.length} target workflows are available`);
  } else if (config.isRemoteComfy) {
    remoteCheckSession = new ComfySession(config);
    availableWorkflows = await configLoader.scanAvailableWorkflowsRemote(remoteCheckSession);
  } else {
    availableWorkflows = configLoader.scanAvailableWorkflows(config.comfyRoot);
  }
  availableWorkflows = filterWorkflowsForHardware(availableWorkflows, hardwareInfo.gpuBrand);

  // Validate and update DEFAULT_WORKFLOW_ID based on available workflows
  // Similar to automatic-query's validateAndUpdateDefaultModel
  const defaultWorkflowResult = configLoader.validateAndUpdateDefaultWorkflow(
    availableWorkflows,
    'startup'
  );
  if (defaultWorkflowResult.success && !hasLoggedDefaultWorkflowSelection) {
    hasLoggedDefaultWorkflowSelection = true;
    if (defaultWorkflowResult.wasUpdated) {
      logger.warn(
        `DEFAULT_WORKFLOW_ID "${defaultWorkflowResult.originalWorkflowId}" was invalid. ` +
        `Updated to "${defaultWorkflowResult.workflowId}"`
      );
    }
  } else if (!defaultWorkflowResult.success) {
    logger.warn('No valid default workflow could be determined');
  }

  // Track workflows that have templates
  let hasLoggedNgxExclusion = false;
  const getReadyWorkflows = (): WorkflowId[] => {
    // Hardware filtering first, then the NGX capability gate: a workflow the
    // GPU cannot run should never reach the capability check, and a workflow the
    // container cannot initialise should never be advertised even if it does.
    const withTemplates = filterWorkflowsForHardware(
      configLoader.getAvailableWorkflows().filter(w => templates.hasWorkflow(w)),
      hardwareInfo.gpuBrand,
    );
    if (hasNgxRuntime()) {
      return withTemplates;
    }
    const excluded = withTemplates.filter(w => workflowRequiresNgx(w));
    if (excluded.length > 0 && !hasLoggedNgxExclusion) {
      hasLoggedNgxExclusion = true;
      logger.warn(
        `Not advertising ${excluded.join(', ')}: the NVIDIA NGX runtime is not visible to this ` +
        'container. Add `ngx` to NVIDIA_DRIVER_CAPABILITIES (e.g. compute,utility,ngx) and ' +
        'recreate the container. Re-running worker-generator will write a compose file that ' +
        'already includes it.'
      );
    }
    return withTemplates.filter(w => !workflowRequiresNgx(w));
  };

  // LoRA files currently present locally, broadcast to the Supernet for future job
  // matching. Empty in remote-ComfyUI mode (the worker does not own local files there).
  const getLoadedLoras = (): string[] => {
    return config.isRemoteComfy ? [] : loraManager.listAdvertisableLocalLoraFilenames();
  };

  // Initialize Sogni clients (but don't connect yet)
  sogniSocket = new SogniClient(config, workerId);
  const sogniAssets = new SogniAssetClient(config);
  runner = new JobRunner(config, templates, sogniSocket, sogniAssets);
  sogniSocket.setComfyConnectedProvider(
    () => runner.getComfyHealthStatus().connected,
  );
  const queue = new JobQueue(config.maxConcurrentJobs);
  const connectionWorkFence = new ConnectionWorkFence();
  const activityGate = new WorkerActivityGate();
  const startupActivity = activityGate.tryAcquireStartup('pre-admission-setup');
  if (!startupActivity) {
    throw new Error('Worker lifecycle drain began before startup setup could be admitted');
  }
  sogniSocket.setActivitySnapshotProvider(() => activityGate.snapshot());
  const managedUpgrade = new ManagedUpgradeCoordinator({
    activityGate,
    holdReadiness: () => sogniSocket.holdJobReadiness('managed lifecycle change in progress'),
    onAvailabilityChange: (available) => sogniSocket.notifyManagedUpgradeAvailability(available),
  });
  sogniSocket.setManagedUpgradeRequestHandler(
    (target) => managedUpgrade.request(target),
    () => managedUpgrade.isAvailable(),
  );
  managedUpgradeInProgress = () => managedUpgrade.upgradeInProgress();
  sogniSocket.setShutdownHandler((reason, exitCode) => gracefulShutdown(reason, exitCode));

  // Rolling GPU temperature/VRAM window for the worker dashboard
  gpuTelemetry = new GpuTelemetryRecorder();
  gpuTelemetry.start();
  sogniSocket.setTelemetrySources({ bootMetrics, gpuTelemetry });

  // Start health check server with both Sogni and ComfyUI status
  const getHealthStatus = (): HealthStatus => {
    const socketStatus = sogniSocket.getHealthStatus();
    const comfyHealth = runner.getComfyHealthStatus();
    return {
      ...socketStatus,
      comfyHealthy: comfyHealth.healthy,
      comfyCrashed: comfyHealth.crashDetected,
      startupComplete,
    };
  };

  // Local control API (Sogni Studio Pro coordination). Pause is a plain
  // SogniClient readiness hold, the same primitive the managed-upgrade and
  // post-disconnect paths use, so an admitted job always runs to completion.
  let controlToken: string | null = null;
  try {
    controlToken = loadOrCreateControlToken(path.join(workerDataDir, CONTROL_TOKEN_FILE));
  } catch (error: any) {
    logger.warn(
      `Local control token unavailable; POST /control/pause and /control/resume are disabled: ${error?.message}`,
    );
  }
  // macOS only: battery / user-idle / thermal conditions each take their own
  // readiness hold (one per reason), composing with the control-API pause
  // above - readiness comes back only when every hold is released.
  if (process.platform === 'darwin') {
    macPowerPolicy = new MacPowerPolicy({
      settings: config.macPolicy,
      holdReadiness: (reason) => sogniSocket.holdJobReadiness(reason),
      // The free-memory rule pauses intake only between jobs: "busy" is the
      // same activity-gate job lease the control status reports.
      isWorkerBusy: () => sogniSocket.hasActiveJob(),
    });
  }
  const workerControl = new WorkerControl({
    version: WORKER_VERSION,
    network: config.workerNetwork,
    comfyPlatform: config.comfyPlatform,
    token: controlToken,
    holdReadiness: (reason) => sogniSocket.holdJobReadiness(reason),
    macPolicy: () => macPowerPolicy?.status() ?? null,
    snapshot: () => ({
      busy: sogniSocket.hasActiveJob(),
      currentJobId: sogniSocket.getActiveJobId(),
      readyToAcceptJobs: sogniSocket.isReadyToAcceptJobs(),
      readinessHolds: sogniSocket.getReadinessHoldReasons(),
      // The advertised list is empty until the first connect; fall back to the
      // same local inventory the connect path advertises.
      workflows: sogniSocket.getAvailableWorkflowsCount() > 0
        ? sogniSocket.getAvailableWorkflows()
        : getReadyWorkflows(),
    }),
  });
  startHealthServer(getHealthStatus, { control: workerControl });
  macPowerPolicy?.start();

  // Set up ComfyUI crash detection handlers
  const comfySession = runner.getComfySession();

  comfySession.on('crashed', async (reason: string) => {
    logger.error(`ComfyUI crash detected: ${reason}`);
    logger.error('Initiating shutdown to allow container orchestrator to restart...');

    // Cancel any active jobs without sending notifications (ComfyUI is dead)
    runner.cancelAllDueToDisconnect().catch(() => {});

    // Exit with error code to trigger container restart
    // Use a specific exit code (5) to indicate ComfyUI crash vs other errors
    bootMetrics?.noteExitIntent('comfyCrash');
    await logErrorAndExit('Exiting process due to ComfyUI crash (exit code 5)', 5);
  });

  comfySession.on('disconnected', (reason: string) => {
    logger.warn(`ComfyUI WebSocket disconnected: ${reason}`);
    // Don't exit immediately - the health monitor will detect if it's a real crash
  });

  comfySession.on('reconnected', () => {
    logger.info('ComfyUI WebSocket reconnected');
  });

  // Mark startup as complete now that config is loaded and health server is running
  // This allows the startup probe to pass during model downloads
  startupComplete = true;

  // Track if we've connected to Sogni yet
  let connectedToSogni = false;
  let lastReportedWorkflows = new Set<WorkflowId>();
  let lastReportedLoras = new Set<string>();
  // A capacity failure is connection-scoped. The socket quarantines this
  // worker from jobs that need downloads; this local guard protects older
  // socket servers and already-queued jobs from repeating the same failure.
  let modelDownloadsBlockedForConnection = false;
  let sogniConnectionPromise: Promise<void> | undefined;

  // Connect to Sogni and set up handlers
  const setupSogniConnection = async (): Promise<void> => {
    // A worker that keeps dying seconds after boot restarts, reconnects, takes
    // a test job, fails it, and exits again - forever, when the cause is a GPU
    // holder this container does not own. Hold here, after the health server
    // is answering /startup and before we rejoin the network, so the retry
    // rate collapses without the container ever looking dead. Memoized by
    // connectAndSetupSogni, so this runs once per process.
    await waitOutRestartBackoff(bootMetrics?.snapshot() ?? null);

    // Set available workflows BEFORE connecting
    // These will be sent as part of workerInfo on authentication
    const readyWorkflows = getReadyWorkflows();
    sogniSocket.setAvailableWorkflows(readyWorkflows);
    const loadedLoras = getLoadedLoras();
    sogniSocket.setAvailableLoras(loadedLoras);
    lastReportedLoras = new Set(loadedLoras);
    readyWorkflows.forEach(w => lastReportedWorkflows.add(w));

    // Set callback to refresh workflows on reconnect (ensures we send correct count)
    sogniSocket.setRefreshWorkflowsCallback(() => {
      // Skip workflow refresh for remote mode - models are managed externally
      if (!config.isRemoteComfy) {
        configLoader.updateAvailableWorkflows(config.comfyRoot, false);
      }
      // Refresh locally-available LoRAs too so reconnects report newly-downloaded ones.
      const refreshedLoras = getLoadedLoras();
      sogniSocket.setAvailableLoras(refreshedLoras);
      lastReportedLoras = new Set(refreshedLoras);
      return getReadyWorkflows();
    });

    // Log GPU memory state at startup (helpful for troubleshooting OOM issues)
    try {
      await runner.logGPUMemoryState('startup');
    } catch (err) {
      logger.warn('Could not log GPU memory at startup', { error: (err as Error).message });
    }

    // Warmup is DISABLED by default to avoid OOM on Blackwell GPUs
    // Set ENABLE_WARMUP=1 to enable if needed for specific use cases
    //
    // When enabled, warmup runs a test job before connecting to Sogni
    // to prime ComfyUI and reduce cold-start latency for the first real job.
    //
    // Warmup preference order (prioritizes matching expected jobs over speed):
    // 1. WARMUP_WORKFLOW env var override (for testing specific workflows)
    // 2. DEFAULT_WORKFLOW_ID (user-configured preference - MOST IMPORTANT for matching jobs)
    // 3. First workflow in PREFERRED_WORKFLOW_IDS (if set)
    // 4. Last completed workflow before restart (enables hot start)
    // 5. wan_v2.2-14b-fp8_i2v_lightx2v (if available - common workflow)
    // 6. z_image_turbo_bf16 (fast fallback when no heavy models needed)
    // 7. Any available workflow
    if (ENABLE_WARMUP && readyWorkflows.length > 0) {
      // Optional delay before warmup to let CUDA contexts fully initialize
      if (config.warmupDelayMs > 0) {
        logger.info(`Waiting ${config.warmupDelayMs}ms before warmup to let CUDA contexts settle...`);
        await new Promise(resolve => setTimeout(resolve, config.warmupDelayMs));
        logger.info('Warmup delay complete, proceeding with warmup');
      }
      let warmupWorkflow: WorkflowId;

      // 1. Allow forcing a specific warmup workflow for testing (highest priority)
      const forcedWarmup = config.warmupWorkflow as WorkflowId | undefined;
      if (forcedWarmup && readyWorkflows.includes(forcedWarmup)) {
        warmupWorkflow = forcedWarmup;
        logger.info(`Using forced warmup workflow from WARMUP_WORKFLOW env: ${warmupWorkflow}`);
      }
      // 2. Use DEFAULT_WORKFLOW_ID if configured - this is the most important for Blackwell GPUs
      // Warmup should match the expected primary workload to prime CUDA memory patterns correctly
      else if (configLoader.getDefaultWorkflowId() && readyWorkflows.includes(configLoader.getDefaultWorkflowId()!)) {
        warmupWorkflow = configLoader.getDefaultWorkflowId()!;
        logger.info(`Using DEFAULT_WORKFLOW_ID for warmup (primes GPU for expected workload): ${warmupWorkflow}`);
      }
      // 3. Use first workflow in PREFERRED_WORKFLOW_IDS if set
      else if (process.env.PREFERRED_WORKFLOW_IDS) {
        const preferredList = process.env.PREFERRED_WORKFLOW_IDS.split(',').map(id => id.trim()) as WorkflowId[];
        const firstAvailablePreferred = preferredList.find(id => readyWorkflows.includes(id));
        if (firstAvailablePreferred) {
          warmupWorkflow = firstAvailablePreferred;
          logger.info(`Using first available from PREFERRED_WORKFLOW_IDS for warmup: ${warmupWorkflow}`);
        } else {
          // Fall through to defaults
          warmupWorkflow = selectDefaultWarmupWorkflow(readyWorkflows);
        }
      }
      // 4. Use last completed workflow from before restart (enables hot start)
      else if (getLastCompletedWorkflow() && readyWorkflows.includes(getLastCompletedWorkflow() as WorkflowId)) {
        warmupWorkflow = getLastCompletedWorkflow() as WorkflowId;
        logger.info(`Using last completed workflow for warmup (hot start): ${warmupWorkflow}`);
      }
      // 5-7. Fall through to default selection
      else {
        warmupWorkflow = selectDefaultWarmupWorkflow(readyWorkflows);
      }

      const warmupSuccess = await runner.runWarmup(warmupWorkflow);
      if (!warmupSuccess) {
        await logErrorAndExit('Warmup failed - cannot continue without successful warmup', 4);
      }
    } else {
      // Warmup is disabled - log and proceed directly to Sogni connection
      logger.info('Warmup disabled (ENABLE_WARMUP!=1) - connecting to Sogni without self-test');
    }

    // Helper function to select default warmup workflow when no explicit preference
    function selectDefaultWarmupWorkflow(workflows: WorkflowId[]): WorkflowId {
      // 5. Prefer 14B WAN model (common workflow, primes GPU for heavy workloads)
      const wanWorkflow: WorkflowId = 'wan_v2.2-14b-fp8_i2v_lightx2v';
      if (workflows.includes(wanWorkflow)) {
        logger.info(`Using default warmup workflow (14B WAN): ${wanWorkflow}`);
        return wanWorkflow;
      }
      // 6. Fall back to Z-Image Turbo (fast, lightweight)
      if (workflows.includes('z_image_turbo_bf16')) {
        logger.info(`Using Z-Image Turbo for warmup (lightweight fallback): z_image_turbo_bf16`);
        return 'z_image_turbo_bf16';
      }
      // 7. Any available workflow
      logger.info(`Using first available workflow for warmup: ${workflows[0]}`);
      return workflows[0];
    }

    // Handle incoming job requests
    sogniSocket.on('job', (job: SogniJobPayload) => {
      const workflowId = job.workflowId;
      const jobActivity = activityGate.tryAcquireJob(job.jobID);
      if (!jobActivity) {
        logger.info(`Rejecting job ${job.jobID}: worker lifecycle drain is in progress`);
        sogniSocket.sendJobError(job.jobID, job.imageId, {
          error: 'workerUnavailable',
          error_message: 'Worker is temporarily unavailable',
          isFromWorker: true,
        });
        return;
      }

      // Validate template exists first
      if (!templates.hasWorkflow(workflowId)) {
        logger.warn(`Rejecting job ${job.jobID}: no template for workflow ${workflowId}`);
        sogniSocket.sendJobError(job.jobID, job.imageId, {
          error: 'templateMissing',
          error_message: `No template configured for workflow ${workflowId}`,
          isFromWorker: true,
        });
        jobActivity.settle();
        return;
      }

      if (!isWorkflowSupportedOnHardware(workflowId, hardwareInfo.gpuBrand)) {
        logger.warn(
          `Rejecting job ${job.jobID}: workflow ${workflowId} is not supported on ${hardwareInfo.gpuBrand}`,
        );
        sogniSocket.sendJobError(job.jobID, job.imageId, {
          error: 'unsupportedHardware',
          error_message: `Workflow ${workflowId} is not supported on this GPU architecture`,
          isFromWorker: true,
        });
        jobActivity.settle();
        return;
      }

      // Check if workflow was filtered out due to VRAM requirements
      // This prevents downloading models that won't run on this GPU
      const vramFilteredWorkflows = configLoader.getVramFilteredWorkflows();
      if (vramFilteredWorkflows.includes(workflowId)) {
        logger.warn(`Rejecting job ${job.jobID}: workflow ${workflowId} requires more VRAM than available`);
        sogniSocket.sendJobError(job.jobID, job.imageId, {
          error: 'insufficientVRAM',
          error_message: `Workflow ${workflowId} requires more VRAM than this GPU has available`,
          isFromWorker: true,
        });
        jobActivity.settle();
        return;
      }

      if (VERBOSE_LOGGING) {
        logger.info(`Job request received: ${job.jobID} (${workflowId})`);
      }

      // CRITICAL: Generate imageId if not provided BEFORE sending any events.
      // This ensures all events (initiatingModel, jobStarted, jobProgress, jobResult, etc.)
      // have a consistent imageId for job tracking on sogni-socket side.
      // Without this, events sent before jobRunner.ts generates the imageId would be missing it.
      if (!job.imageId) {
        job.imageId = randomUUID().toUpperCase();
        logger.debug(`Generated imageId ${job.imageId} for job ${job.jobID}`);
      }

      // CRITICAL: Send immediate acknowledgment to Sogni Socket BEFORE queuing.
      // This resets the 60-second timeout clock on the server while we set up the job.
      // Without this, jobs could timeout during asset download or queue wait time.
      const currentlyLoadedWorkflow = runner.getCurrentlyLoadedWorkflow();

      // A LoRA the worker does not have yet must be fetched before the job can
      // run, and some are hundreds of MB. That download happens under whatever
      // status we announce here, and the server's dead-job scan only allows 45s
      // in `jobStarted` versus 120s in `initiatingModel`. Announcing jobStarted
      // for a first-use LoRA download therefore got the job killed as
      // jobTimedOut on any worker that already had the model loaded. Treat a
      // missing LoRA as model init so it gets the longer budget.
      const pendingLoraIds = (job.clientParams?.loras as string[] | undefined) ?? [];
      const pendingBaseModelId = getBaseModelIdFromWorkflow(workflowId);
      const pendingMissingLoraIds = pendingLoraIds.filter(
        (loraId) => !loraManager.isLoraDownloaded(pendingBaseModelId, loraId),
      );
      const needsLoraDownload =
        config.enableLoraDownloads &&
        !config.isRemoteComfy &&
        pendingLoraIds.length > 0 &&
        pendingMissingLoraIds.length > 0;

      const needsModelInit = currentlyLoadedWorkflow !== workflowId || needsLoraDownload;

      if (needsModelInit) {
        // Workflow is different - send initiatingModel immediately
        // logger.info(`Job ${job.jobID}: Sending immediate initiatingModel (switching from ${currentlyLoadedWorkflow || '(none)'} to ${workflowId})`);
        const preparation: JobPreparation | undefined =
          currentlyLoadedWorkflow === workflowId && needsLoraDownload
            ? {
                phase: 'downloadingAssets',
                assetType: 'lora',
                requested: pendingLoraIds.length,
                cached: pendingLoraIds.length - pendingMissingLoraIds.length,
                total: pendingMissingLoraIds.length,
                completed: 0,
                current: 1,
                currentProgress: 0,
              }
            : undefined;
        sogniSocket.initiatingModel(job.jobID, job.imageId, preparation);
      } else {
        // Same workflow - send jobStarted immediately
        //logger.info(`Job ${job.jobID}: Sending immediate jobStarted (same workflow: ${workflowId})`);
        sogniSocket.jobStarted(job.jobID, job.imageId);
      }

      // Track what event was sent so jobRunner.ts knows to send jobStarted after model init.
      // This fixes a race condition where another job may complete and change currentlyLoadedWorkflow
      // before this job runs, causing jobRunner.ts to incorrectly assume jobStarted was already sent.
      job.sentInitiatingModel = needsModelInit;

      const connectionWork = connectionWorkFence.accept();
      queue.enqueue(async () => {
        try {
          // A queued task accepted by a closed Socket generation must never
          // enter setup or GPU execution after the replacement authenticates.
          if (!connectionWork.isCurrent() || jobActivity.signal.aborted) return;

          // Check if workflow models are available
          if (!configLoader.isWorkflowAvailable(workflowId)) {
            // Stop advertising a workflow as soon as a missing dependency is
            // detected. This prevents another concurrent job from selecting it
            // while the primary worker repairs the local model set.
            if (lastReportedWorkflows.delete(workflowId)) {
              sogniSocket.sendWorkerModelsChange({ removed: [workflowId] });
            }

            // Remote mode: cannot download, just error out
            if (config.isRemoteComfy) {
              throw new Error(`Workflow ${workflowId} not available on remote ComfyUI server`);
            }
            // Primary worker: download if needed
            else if (config.isPrimaryWorker && !config.disableAutomaticDownloads) {
              if (modelDownloadsBlockedForConnection) {
                throw modelDownloadBlockedError(
                  'Model downloads remain blocked after a storage capacity failure; reconnect the worker after freeing space',
                );
              }
              logger.info(`Models for ${workflowId} not available, attempting download...`);
              sogniSocket.setDownloadingModel(true);

              const requiredFiles = configLoader.getRequiredFilesForWorkflow(workflowId);
              const downloadResult = await downloadManager
                .ensureModelsForWorkflowDetailed(
                  config.comfyRoot,
                  requiredFiles,
                )
                .finally(() => sogniSocket.setDownloadingModel(false));

              if (!downloadResult.success) {
                const message =
                  `Failed to download required models for workflow ${workflowId}` +
                  (downloadResult.error ? `: ${downloadResult.error}` : '');
                if (downloadResult.errorCode === MODEL_DOWNLOAD_CAPACITY_ERROR_CODE) {
                  throw modelDownloadBlockedError(message);
                }
                throw new Error(message);
              }

              // Update available workflows after successful download
              configLoader.updateAvailableWorkflows(config.comfyRoot, false);

              // Notify Sogni of newly available workflow (incremental update)
              if (
                configLoader.isWorkflowAvailable(workflowId) &&
                isWorkflowSupportedOnHardware(workflowId, hardwareInfo.gpuBrand)
              ) {
                sogniSocket.sendWorkerModelsChange({ added: [workflowId] });
                lastReportedWorkflows.add(workflowId);
              }
            } else {
              throw new Error(`Workflow ${workflowId} not available and cannot download (secondary worker or downloads disabled)`);
            }
          }

          // Check if job requires LoRAs and ensure they're downloaded
          // New format: loras[] contains LoRA IDs which are resolved to filenames via config API
          const requestedLoraIds = job.clientParams?.loras as string[] | undefined;
          const requestedLoraStrengths = job.clientParams?.loraStrengths as number[] | undefined;
          const { loraIds, loraStrengths, omittedCount } = activeLoraParams(
            requestedLoraIds,
            requestedLoraStrengths,
          );

          if (omittedCount > 0) {
            logger.info(`Job ${job.jobID}: omitted ${omittedCount} zero-strength LoRA(s)`);
          }
          if (loraIds.length > 0) {
            job.clientParams.loras = loraIds;
            job.clientParams.loraStrengths = loraStrengths;
          } else {
            delete job.clientParams.loras;
            delete job.clientParams.loraStrengths;
          }

          if (loraIds.length > 0 && !config.isRemoteComfy) {
            const baseModelId = getBaseModelIdFromWorkflow(workflowId);
            logger.info(`Job ${job.jobID} requires ${loraIds.length} LoRA(s) for base model ${baseModelId}`);
            await loraManager.fetchLoraConfig();

            // Process each LoRA ID: download if needed and resolve to filename
            const resolvedFilenames: string[] = [];
            const missingLoraIds = loraIds.filter(
              (loraId) => !loraManager.isLoraDownloaded(baseModelId, loraId),
            );
            const missingLoraIdSet = new Set(missingLoraIds);
            let completedDownloads = 0;
            let latestPreparation: JobPreparation | undefined;
            const reportPreparation = (preparation: JobPreparation) => {
              if (!connectionWork.isCurrent() || jobActivity.signal.aborted) return;
              latestPreparation = preparation;
              sogniSocket.initiatingModel(job.jobID, job.imageId, preparation);
            };

            // Every worker status update resets the server's dead-job clock, so
            // re-announcing initiatingModel while downloading keeps an arbitrarily
            // long fetch alive instead of letting it age out mid-transfer. Well
            // inside the 120s initiatingModel budget.
            const keepAlive = missingLoraIds.length > 0
              ? setInterval(() => {
                  if (!connectionWork.isCurrent() || jobActivity.signal.aborted) return;
                  logger.info(`Job ${job.jobID}: still downloading LoRA(s), holding the job open`);
                  sogniSocket.initiatingModel(job.jobID, job.imageId, latestPreparation);
                }, LORA_DOWNLOAD_KEEPALIVE_MS)
              : undefined;

            try {
              for (const loraId of loraIds) {
                logger.info(`Processing LoRA: ${loraId}`);
                const requiresDownload = missingLoraIdSet.has(loraId);
                const currentDownload = completedDownloads + 1;
                let lastProgressSentAt = 0;
                let lastProgressPercent = -1;

                if (requiresDownload) {
                  if (modelDownloadsBlockedForConnection) {
                    throw modelDownloadBlockedError(
                      'Model downloads remain blocked after a storage capacity failure; reconnect the worker after freeing space',
                    );
                  }
                  reportPreparation({
                    phase: 'downloadingAssets',
                    assetType: 'lora',
                    requested: loraIds.length,
                    cached: loraIds.length - missingLoraIds.length,
                    total: missingLoraIds.length,
                    completed: completedDownloads,
                    current: currentDownload,
                    currentProgress: 0,
                  });
                }

                // Download the LoRA if not already present
                const loraResult = await loraManager.ensureLoraAvailable(baseModelId, loraId, {
                  onProgress: (downloaded, total) => {
                    if (!requiresDownload || total <= 0) return;
                    const percent = Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
                    const now = Date.now();
                    if (percent === lastProgressPercent) return;
                    if (percent < 100 && now - lastProgressSentAt < 1000) {
                      return;
                    }
                    lastProgressPercent = percent;
                    lastProgressSentAt = now;
                    reportPreparation({
                      phase: 'downloadingAssets',
                      assetType: 'lora',
                      requested: loraIds.length,
                      cached: loraIds.length - missingLoraIds.length,
                      total: missingLoraIds.length,
                      completed: completedDownloads,
                      current: currentDownload,
                      currentProgress: percent,
                    });
                  },
                });
                if (!loraResult.success) {
                  const message = `Failed to download LoRA ${loraId}: ${loraResult.error}`;
                  if (loraResult.errorCode === MODEL_DOWNLOAD_CAPACITY_ERROR_CODE) {
                    throw modelDownloadBlockedError(message);
                  }
                  throw new Error(message);
                }
                if (requiresDownload) {
                  completedDownloads++;
                  reportPreparation({
                    phase: 'downloadingAssets',
                    assetType: 'lora',
                    requested: loraIds.length,
                    cached: loraIds.length - missingLoraIds.length,
                    total: missingLoraIds.length,
                    completed: completedDownloads,
                    current: currentDownload,
                    currentProgress: 100,
                  });
                }

                // Get the filename(s) for this LoRA ID
                const filenames = await loraManager.getLoraFilenames(baseModelId, loraId);
                if (!filenames || filenames.length === 0) {
                  throw new Error(`Could not resolve LoRA ID '${loraId}' to filename`);
                }

                // Add the first filename (typically only one file per LoRA)
                resolvedFilenames.push(filenames[0]);
                logger.info(`LoRA ${loraId} ready: ${filenames[0]}`);
              }
            } finally {
              if (keepAlive) clearInterval(keepAlive);
              // Report every successful download even when a later LoRA in the
              // same job fails. The socket can immediately route cached-LoRA
              // work here without assuming the whole batch rolled back.
              // Use the original missing-LoRA signal rather than the completed
              // count because one logical LoRA may contain multiple files and
              // leave an earlier file cached when a later file fails.
              // Recompute at execution time: a file can be deleted after the
              // socket matched this job but before its queue slot runs. Report
              // any mismatch immediately, including cached-only failures, so
              // the socket stops assigning that stale inventory within this
              // same job rather than waiting for the periodic disk scan.
              if (missingLoraIds.length > 0) {
                const loadedLoras = getLoadedLoras();
                sogniSocket.sendWorkerLorasChange(loadedLoras);
                lastReportedLoras = new Set(loadedLoras);
              }
            }

            // Replace LoRA IDs with resolved filenames in job params
            // The builder expects filenames, not LoRA IDs
            job.clientParams.loras = resolvedFilenames;
            logger.info(`Resolved LoRA filenames for job ${job.jobID}: ${resolvedFilenames.join(', ')}`);
          }

          // No await is permitted between this generation fence and run():
          // run() registers the active job synchronously before its first await,
          // so a close either invalidates this task here or finds it in the
          // runner's cancellation map. There is no unowned middle state.
          if (!connectionWork.isCurrent() || jobActivity.signal.aborted) return;
          await runner.run(job);
        } catch (error) {
          if (!connectionWork.isCurrent() || jobActivity.signal.aborted) {
            logger.info(`Discarded inactive setup pipeline for job ${job.jobID}`);
            return;
          }
          // This catch handles errors from model availability/download checks above
          // runner.run() handles its own errors internally and doesn't re-throw
          const setupError = error as JobSetupError;
          if (setupError.modelDownloadBlocked) {
            modelDownloadsBlockedForConnection = true;
          }
          logger.error('Job setup failed', { jobID: job.jobID, error: setupError.message });
          sogniSocket.sendJobError(job.jobID, job.imageId, {
            error: 'jobSetupFailed',
            error_message: setupError.message,
            isFromWorker: true,
            ...(setupError.modelDownloadBlocked
              ? {
                  modelDownloadBlocked: true,
                  modelDownloadErrorCode:
                    setupError.modelDownloadErrorCode || MODEL_DOWNLOAD_CAPACITY_ERROR_CODE,
                }
              : {}),
          });
        } finally {
          connectionWork.settle();
          jobActivity.settle();
        }
      });
    });

    // Handle job cancellation from Sogni Socket
    // The cancel event includes reason and source to help diagnose why jobs are being cancelled
    sogniSocket.on('cancel', async ({ jobID, reason, source }: { jobID: string; reason: string; source: string }) => {
      const isArtistCancelled = source === 'artistCanceled';
      logger.info(`Received cancel for job ${jobID} (source: ${source}, reason: ${reason})`);
      const cancellationActivity = activityGate.extendJobCleanup(jobID);
      activityGate.cancelJob(jobID);
      try {
        await runner.cancel(jobID, isArtistCancelled, false, reason);
        logger.info(`Cancel completed for job ${jobID}`);
      } finally {
        cancellationActivity?.settle();
      }
    });

    // Handle socket disconnect - cancel any active jobs in ComfyUI. Acquire the
    // readiness hold synchronously inside the close emission so a reconnect can
    // never authenticate as ready while the old prompt is still unwinding.
    sogniSocket.on('close', () => {
      const closedGeneration = connectionWorkFence.closeCurrentGeneration();
      const releaseReadiness = sogniSocket.holdJobReadiness('post-disconnect cleanup in progress');
      const cleanup = Promise.all([
        runner.cancelAllDueToDisconnect(),
        closedGeneration.settled,
      ]).then(() => undefined);
      let cleanupTimeout: NodeJS.Timeout | undefined;
      const boundedCleanup = Promise.race([
        cleanup,
        new Promise<void>((_resolve, reject) => {
          cleanupTimeout = setTimeout(
            () => reject(new Error(`post-disconnect cleanup exceeded ${POST_DISCONNECT_CLEANUP_TIMEOUT_MS}ms`)),
            POST_DISCONNECT_CLEANUP_TIMEOUT_MS,
          );
        }),
      ]).finally(() => {
        if (cleanupTimeout) clearTimeout(cleanupTimeout);
      });

      void boundedCleanup
        .then(() => {
          releaseReadiness('post-disconnect cleanup complete', {
            postDisconnectCleanupComplete: true,
          });
        })
        .catch((error: Error) => {
          return logErrorAndExit('Post-disconnect job cleanup failed; restarting worker', 1, {
            error: error.message,
          });
        });
    });

    // Log when connected (workerInfo will be sent on 'authenticated' automatically)
    sogniSocket.on('open', () => {
      logger.info('Comfy worker connected to Sogni socket');
    });

    sogniSocket.on('authenticated', () => {
      if (modelDownloadsBlockedForConnection) {
        logger.info('Clearing model download capacity block for the new socket connection');
      }
      modelDownloadsBlockedForConnection = false;
    });

    // Start the Sogni WebSocket connection
    await sogniSocket.start();
    connectedToSogni = true;
    startLocalInventoryScanner();
    startupActivity.settle();

    // Mark as connected to Sogni (startup was already marked complete earlier)
    // This allows differentiation between "starting up" and "connected" states
  };

  const connectAndSetupSogni = (): Promise<void> => {
    sogniConnectionPromise ??= setupSogniConnection();
    return sogniConnectionPromise;
  };

  // Check for local workflow/LoRA inventory changes and notify Sogni. This also
  // catches files an operator adds or removes from the persistent volume while
  // the worker is running, which is essential for cached-only routing.
  // For remote mode, this is a no-op since we can't detect remote model changes easily
  async function checkAndReportNewWorkflows() {
    if (config.isRemoteComfy) {
      // Skip periodic checks for remote mode - models are managed externally
      return;
    }

    // Refreshes only after the catalog TTL, while returning the cached last-good
    // catalog between polls and across transient API failures.
    await loraManager.fetchLoraConfig();

    configLoader.scanAvailableWorkflows(config.comfyRoot);
    configLoader.updateAvailableWorkflows(config.comfyRoot, false);
    const readyWorkflows = getReadyWorkflows();
    const currentWorkflowSet = new Set(readyWorkflows);

    const newWorkflows = readyWorkflows.filter(w => !lastReportedWorkflows.has(w));
    const removedWorkflows = [...lastReportedWorkflows].filter(w => !currentWorkflowSet.has(w));

    if (newWorkflows.length > 0 || removedWorkflows.length > 0) {
      logger.info('Detected workflow availability changes', {
        added: newWorkflows,
        removed: removedWorkflows,
      });
      if (connectedToSogni) {
        sogniSocket.setAvailableWorkflows(readyWorkflows);
        sogniSocket.sendWorkerModelsChange({
          ...(newWorkflows.length > 0 ? { added: newWorkflows } : {}),
          ...(removedWorkflows.length > 0 ? { removed: removedWorkflows } : {}),
        });
      }
      lastReportedWorkflows = currentWorkflowSet;
    }

    const loadedLoras = getLoadedLoras();
    const currentLoraSet = new Set(loadedLoras);
    const loraInventoryChanged =
      currentLoraSet.size !== lastReportedLoras.size ||
      loadedLoras.some((lora) => !lastReportedLoras.has(lora));
    if (loraInventoryChanged) {
      logger.info('Detected LoRA inventory changes', {
        previous: lastReportedLoras.size,
        current: currentLoraSet.size,
      });
      if (connectedToSogni) {
        sogniSocket.sendWorkerLorasChange(loadedLoras);
      }
      lastReportedLoras = currentLoraSet;
    }
  }

  // Start exactly one scanner for every connected local-worker posture. Keeping
  // this at connection scope avoids gaps when model downloads continue in the
  // background and avoids accumulating branch-specific intervals.
  function startLocalInventoryScanner() {
    if (config.isRemoteComfy || localInventoryScanTimer) return;

    localInventoryScanTimer = setInterval(() => {
      void checkAndReportNewWorkflows().catch((error: Error) => {
        logger.warn('Failed to refresh local workflow/LoRA inventory', {
          error: error.message,
        });
      });
    }, MODEL_SCAN_INTERVAL_MS);
    localInventoryScanTimer.unref();
  }

  /**
   * Relax only Nosana's implicit cached-only model policy when the node has no
   * installed catalog files or a stable catalog file proves from its own
   * safetensors header that it is truncated. Explicit operator opt-outs and
   * storage caps remain authoritative. LoRA downloads stay cached-only.
   */
  let nosanaModelRecoveryAttempted = false;
  const enableNosanaModelInventoryRecovery = async (
    corruptFiles: RepairableModelFile[] = [],
  ): Promise<boolean> => {
    const inventory = configLoader.getLocalModelInventory(config.comfyRoot);
    if (
      nosanaModelRecoveryAttempted ||
      !shouldRecoverNosanaModelInventory(
        config,
        inventory.verifiedFiles.length,
        corruptFiles.length,
      ) ||
      (inventory.installedFiles.length > 0 && corruptFiles.length === 0)
    ) {
      return false;
    }

    // The startup route may be re-entered after recovery. This hard guard keeps
    // repair and the downloader's bounded retries to one pass per process.
    nosanaModelRecoveryAttempted = true;
    const cleanup = await downloadManager.deleteCorruptModels(
      config.comfyRoot,
      corruptFiles,
    );
    if (
      inventory.installedFiles.length > 0 &&
      cleanup.deleted + cleanup.alreadyMissing === 0
    ) {
      logger.warn(
        `Nosana model recovery stayed disabled: ${cleanup.preserved} candidate file(s) were ` +
        'preserved because deletion safety checks did not pass',
      );
      return false;
    }
    config.disableAutomaticDownloads = false;
    logger.warn(
      inventory.installedFiles.length === 0
        ? 'Nosana model recovery enabled: no catalog models are installed; ' +
          'workflow model downloads are enabled for this worker session'
        : `Nosana model recovery enabled: ${corruptFiles.length} of ` +
          `${inventory.installedFiles.length} installed catalog model file(s) failed integrity ` +
          `verification; deleted ${cleanup.deleted}, ` +
          `${cleanup.preserved} preserved, ${cleanup.alreadyMissing} already missing; workflow model ` +
          'downloads are enabled for this worker session (single recovery pass)',
    );
    return true;
  };

  startupModelRouting: while (true) {
  // REMOTE COMFY MODE: Check models via API (or trust), no downloads
  if (config.isRemoteComfy) {
    if (config.trustRemoteModels) {
      // Trust mode: mark all target workflows as available
      logger.info('Remote ComfyUI mode - trusting all models exist...');
      for (const workflowId of configLoader.getTargetWorkflows()) {
        configLoader.markWorkflowAvailable(workflowId);
      }
    } else {
      // Verify mode: check via API
      logger.info('Remote ComfyUI mode - checking model availability via API...');

      // Use the session we created earlier for model checking
      if (remoteCheckSession) {
        await configLoader.updateAvailableWorkflowsRemote(remoteCheckSession);
        remoteCheckSession.close();
        remoteCheckSession = null;
      }
    }

    const readyWorkflows = getReadyWorkflows();

    if (readyWorkflows.length === 0) {
      logger.error('No workflows available on remote ComfyUI server. Exiting...');
      await logErrorAndExit('Ensure the remote ComfyUI server has the required models installed.', 3);
    }

    logger.info(`Remote ComfyUI ready. Available workflows (${readyWorkflows.length}):\n  - ${readyWorkflows.join('\n  - ')}`);
    await connectAndSetupSogni();
  }
  // PRIMARY WORKER: Download models and connect when at least one is ready
  else if (config.isPrimaryWorker && !config.disableAutomaticDownloads) {
    // Use prioritized missing files to download models in priority order:
    // 1. DEFAULT_WORKFLOW_ID (if set via env var)
    // 2. Last completed workflow (if available)
    // 3. Z-Image Turbo (fastest, smallest - good for quick warmup)
    // (similar to how automatic-query prioritizes DEFAULT_MODEL_ID)
    const lastCompleted = getLastCompletedWorkflow() as WorkflowId | null;
    const missingFiles = configLoader.getMissingFilesPrioritized(config.comfyRoot, lastCompleted);

    if (missingFiles.length > 0) {
      logger.info(`Found ${missingFiles.length} missing model file(s) to download`);

      // Check if we already have at least one workflow ready
      if (availableWorkflows.length > 0) {
        // Connect immediately, download remaining in background
        const readyCount = availableWorkflows.length;
        const totalCount = configLoader.getTargetWorkflows().length;
        logger.info(`Connecting with ${readyCount}/${totalCount} workflows ready. Will download remaining in background.`);

        const backgroundActivity = activityGate.tryAcquireBackgroundDownload('startup-model-downloads');
        if (!backgroundActivity) {
          throw new Error('Worker lifecycle drain began before startup model downloads could be admitted');
        }

        configLoader.updateAvailableWorkflows(config.comfyRoot, false);
        try {
          await connectAndSetupSogni();
        } catch (error) {
          backgroundActivity.settle();
          throw error;
        }

        // Start background download of remaining models
        logger.info('Starting background download of remaining models...');
        sogniSocket.setDownloadingModel(true);

        void (async () => {
          try {
            const success = await downloadManager.ensureModelsForWorkflow(config.comfyRoot, missingFiles, {
              onFileComplete: async (result) => {
                if (result.success && connectedToSogni) {
                  await checkAndReportNewWorkflows();
                }
              },
            });
            logger[success ? 'info' : 'warn'](
              success
                ? 'Background model download completed'
                : 'Some background model downloads failed',
            );
          } catch (error) {
            logger.error('Background model download failed unexpectedly', {
              error: (error as Error).message,
            });
          } finally {
            sogniSocket.setDownloadingModel(false);
            try {
              // Reconcile partial success as well as complete success.
              await checkAndReportNewWorkflows();
            } catch (error) {
              logger.warn('Failed to reconcile inventory after background model download', {
                error: (error as Error).message,
              });
            } finally {
              backgroundActivity.settle();
            }
          }
        })();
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
            const readyCount = nowAvailable.length;
            const totalCount = configLoader.getTargetWorkflows().length;
            logger.info(`At least one workflow ready (${readyCount}/${totalCount}), connecting to Sogni...`);

            configLoader.updateAvailableWorkflows(config.comfyRoot, false);
            await connectAndSetupSogni();
            hasConnected = true;
          }
        };

        // Start downloads with periodic availability checks and incremental workflow registration.
        // Acquire before the first await that can connect the socket, so remote
        // lifecycle requests always observe this background work.
        const backgroundActivity = activityGate.tryAcquireBackgroundDownload('startup-model-downloads');
        if (!backgroundActivity) {
          throw new Error('Worker lifecycle drain began before startup model downloads could be admitted');
        }
        const downloadPromise = downloadManager.ensureModelsForWorkflow(config.comfyRoot, missingFiles, {
          onFileComplete: async (result, filename) => {
            if (result.success) {
              // Check for newly available workflows after each model completes
              if (hasConnected && connectedToSogni) {
                await checkAndReportNewWorkflows();
              } else {
                // Check if we can connect now - force a fresh scan after file completes
                configLoader.updateAvailableWorkflows(config.comfyRoot, false);
                await checkAndConnect();
              }
            }
          },
        });

        try {
          await downloadPromise;
          sogniSocket.setDownloadingModel(false);

          // Final check after all downloads complete
          if (!hasConnected) {
            configLoader.updateAvailableWorkflows(config.comfyRoot);
            const finalAvailable = getReadyWorkflows();

            if (finalAvailable.length === 0) {
              await logErrorAndExit('No workflows available after download. Exiting...', 3);
            }

            await connectAndSetupSogni();
          } else {
            // Already connected - check for newly available workflows after downloads complete
            await checkAndReportNewWorkflows();
          }
        } finally {
          sogniSocket.setDownloadingModel(false);
          backgroundActivity.settle();
        }
      }
    } else {
      // All models already downloaded
      configLoader.updateAvailableWorkflows(config.comfyRoot);
      const readyWorkflows = getReadyWorkflows();

      if (readyWorkflows.length === 0) {
        await logErrorAndExit('No workflow templates available. Exiting...', 3);
      }

      logger.info(`All models present. Ready workflows (${readyWorkflows.length}):\n  - ${readyWorkflows.join('\n  - ')}`);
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
      await logErrorAndExit('No workflows available. Exiting...', 3);
    }

    await connectAndSetupSogni();
  }
  // DISABLED DOWNLOADS (primary but no auto-download)
  else {
    // A zero-dependency workflow (for example RTX VSR) can be available even
    // when the node has no model weights at all. Decide Nosana recovery from
    // verified and unverified catalog files, never from the workflow count.
    const initialModelInventory = configLoader.getLocalModelInventory(config.comfyRoot);
    const unverifiedExistingFiles = configLoader.getUnverifiedExistingFiles(config.comfyRoot);
    const mustResolveNosanaModelRecovery = shouldRecoverNosanaModelInventory(
      config,
      initialModelInventory.verifiedFiles.length,
      unverifiedExistingFiles.length,
    );
    if (unverifiedExistingFiles.length > 0) {
      const verificationActivity = activityGate.tryAcquireBackgroundDownload(
        'startup-model-integrity-verification',
      );
      if (!verificationActivity) {
        throw new Error('Worker lifecycle drain began before cached model verification could be admitted');
      }

      sogniSocket.setDownloadingModel('verifying-cached-models');
      let hasConnected = false;

      const reconcileVerifiedInventory = async (): Promise<void> => {
        configLoader.updateAvailableWorkflows(config.comfyRoot, false);
        const readyNow = getReadyWorkflows();
        if (!hasConnected && readyNow.length > 0) {
          logger.info(
            `Cached verification made ${readyNow.length} workflow(s) available; connecting to Sogni`,
          );
          await connectAndSetupSogni();
          hasConnected = true;
        } else if (hasConnected && connectedToSogni) {
          await checkAndReportNewWorkflows();
        }
      };

      const verifyCachedFiles = async (): Promise<RepairableModelFile[]> => {
        const totalFiles = unverifiedExistingFiles.length;
        let passedFiles = 0;
        let failedFiles = 0;
        const corruptFiles: RepairableModelFile[] = [];
        logger.info(
          `Found ${totalFiles} existing cached model file(s) without current integrity verification ` +
          '(integrity marker missing, stale, or invalid); verifying file contents after health startup; ' +
          'network acquisition remains disabled',
        );

        try {
          const verification = await downloadManager.verifyExistingModelsDetailed(
            config.comfyRoot,
            unverifiedExistingFiles,
            {
              onFileComplete: async (result, _filename, file) => {
                if (result.success) {
                  passedFiles++;
                  if (!mustResolveNosanaModelRecovery) {
                    await reconcileVerifiedInventory();
                  }
                } else {
                  failedFiles++;
                  if (result.repairableExistingFile) {
                    corruptFiles.push({ file, identity: result.repairableExistingFile });
                  }
                }
              },
            },
          );
          logger[verification.success ? 'info' : 'warn'](
            verification.success
              ? `Cached model integrity verification completed successfully: ${passedFiles}/${totalFiles} file(s) passed`
              : `Cached model integrity verification completed with failures: ${passedFiles} passed, ` +
                `${failedFiles} failed; failed files remain unavailable`,
            verification.success ? undefined : { error: verification.error },
          );
          return corruptFiles;
        } catch (error) {
          logger.error(
            `Cached model integrity verification aborted unexpectedly after ` +
            `${passedFiles + failedFiles}/${totalFiles} file(s): ${passedFiles} passed, ${failedFiles} failed`,
            { error: (error as Error).message },
          );
          throw error;
        }
      };

      if (availableWorkflows.length > 0 && !mustResolveNosanaModelRecovery) {
        // Advertise only workflows that were already verified, then verify the
        // remaining cached files incrementally without blocking health/startup.
        configLoader.updateAvailableWorkflows(config.comfyRoot, false);
        try {
          await connectAndSetupSogni();
          hasConnected = true;
        } catch (error) {
          verificationActivity.settle();
          throw error;
        }

        void (async () => {
          try {
            await verifyCachedFiles();
          } catch {
            // verifyCachedFiles logs the partial result before rethrowing.
          } finally {
            sogniSocket.setDownloadingModel(false);
            try {
              await checkAndReportNewWorkflows();
            } catch (error) {
              logger.warn('Failed to reconcile inventory after cached model verification', {
                error: (error as Error).message,
              });
            } finally {
              verificationActivity.settle();
            }
          }
        })();
      } else {
        // Nosana repair must finish before connection so startup routing cannot
        // advertise a partial inventory and then re-enter after connecting.
        // Non-repairable failures stay untouched and fail closed.
        let retryWithNosanaRecovery = false;
        try {
          const corruptFiles = await verifyCachedFiles();
          sogniSocket.setDownloadingModel(false);
          if (
            mustResolveNosanaModelRecovery &&
            await enableNosanaModelInventoryRecovery(corruptFiles)
          ) {
            retryWithNosanaRecovery = true;
          } else {
            await reconcileVerifiedInventory();
            if (!hasConnected) {
              await logErrorAndExit(
                'No verified workflows available and automatic downloads disabled. Exiting...',
                3,
              );
            }
          }
        } finally {
          sogniSocket.setDownloadingModel(false);
          verificationActivity.settle();
        }
        if (retryWithNosanaRecovery) {
          continue startupModelRouting;
        }
      }
    } else {
      if (await enableNosanaModelInventoryRecovery()) {
        continue startupModelRouting;
      }

      configLoader.updateAvailableWorkflows(config.comfyRoot);
      const readyWorkflows = getReadyWorkflows();

      if (readyWorkflows.length === 0) {
        await logErrorAndExit('No workflows available and automatic downloads disabled. Exiting...', 3);
      }

      logger.info(`Ready workflows (${readyWorkflows.length}):\n  - ${readyWorkflows.join('\n  - ')}`);
      await connectAndSetupSogni();
    }
  }
  break;
  }
}

/**
 * Classify why this process is going away, for the persistent restart ledger.
 *
 * A managed upgrade reaches the worker as an ordinary SIGTERM - the installer's
 * updater stops the container, the worker never exits itself - so the only way
 * to tell it apart from an operator stop is the coordinator's own request state.
 */
function classifyShutdown(exitCode: number): BootEndReason {
  if (managedUpgradeInProgress()) return 'managedUpgrade';
  if (exitCode === 5) return 'comfyCrash';
  if (exitCode !== 0) return 'error';
  return 'clean';
}

// Graceful shutdown handler
async function gracefulShutdown(reason: string, exitCode = 0) {
  if (exitCodePriority(exitCode) > exitCodePriority(shutdownExitCode)) {
    shutdownExitCode = exitCode;
  }
  if (isShuttingDown) {
    logger.info(`Graceful shutdown already in progress, ignoring duplicate signal: ${reason}`);
    return;
  }
  isShuttingDown = true;

  // Recorded before any teardown: the coordinator state that distinguishes a
  // managed upgrade from an operator stop is torn down along with everything
  // else below.
  bootMetrics?.noteExitIntent(classifyShutdown(shutdownExitCode));
  gpuTelemetry?.stop();
  // Stop polling only; its holds stay so the socket is not told ready=true
  // moments before it closes.
  macPowerPolicy?.stop();

  logger.info(`Graceful shutdown initiated: ${reason}`);

  if (localInventoryScanTimer) {
    clearInterval(localInventoryScanTimer);
    localInventoryScanTimer = undefined;
  }

  // Before tearing down ComfySession below: tell the server we're going away
  // and cancel any active jobs WITH notification. Without this, in-flight jobs
  // only fail once the server notices the socket close (workerDisconnected),
  // and ComfyUI can keep rendering an orphaned prompt (wasted GPU time) on
  // non-docker deployments in the meantime.
  // runner/sogniSocket are guaranteed to exist since shutdown handlers are only
  // registered after main() creates them.
  if (typeof runner !== 'undefined') {
    const socketOpen = typeof sogniSocket !== 'undefined' && sogniSocket.getHealthStatus().sogniSocketConnected;

    try {
      if (socketOpen) {
        // Stop new job assignment immediately, then cancel any active jobs
        // with notification so the server doesn't have to wait out a
        // disconnect timeout to learn the job failed.
        sogniSocket.readyToAcceptJobs(false, 'worker shutting down');
        await runner.cancelAllForShutdown('Worker shutting down');

        // Small flush delay so the ws frames above hit the wire before we
        // close the socket during teardown below.
        await new Promise(resolve => setTimeout(resolve, 300));
      } else {
        logger.info('Graceful shutdown: socket not connected, skipping job notifications');
        // Still interrupt ComfyUI (if a job was active) so the GPU is freed
        // rather than left rendering an orphaned prompt.
        await runner.cancelAllForShutdown('Worker shutting down', { notify: false });
      }
    } catch (error) {
      logger.warn('Graceful shutdown: failed to notify server / cancel active jobs', { error: (error as Error).message });
    }
  }

  // Close shared ComfySession
  if (typeof runner !== 'undefined') {
    runner.shutdown();
  }

  // Flush ETA benchmark data
  await shutdownETASystem();

  // Flush logs, cleanup, and exit
  await gracefulExit(shutdownExitCode);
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

main().catch(async (error) => {
  await logErrorAndExit('Fatal worker error', 1, { error: (error as Error).message });
});
