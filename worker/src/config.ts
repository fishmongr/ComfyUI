import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { DEFAULT_WATCHDOG_CONFIG, type WatchdogConfig } from './watchdog.js';
import { parseComfyPlatform, type ComfyPlatform } from './workflows/platformOverrides.js';
import { parseMacPolicySettings, type MacPolicySettings } from './support/macPowerPolicy.js';
import {
  KEYCHAIN_ACCOUNTS,
  KEYCHAIN_SERVICE,
  createKeychainReader,
  type KeychainReader,
} from './utils/keychain.js';

dotenv.config();

/** Where a credential came from; `none` only applies to the optional NFT token id. */
export type CredentialSource = 'env' | 'keychain' | 'none';

export interface ResolvedCredentials {
  apiKey: string;
  apiKeySource: Exclude<CredentialSource, 'none'>;
  nftTokenId: string;
  nftTokenIdSource: CredentialSource;
}

/** `process.env`-shaped input; only API_KEY and NFT_TOKEN_ID are read. */
export type CredentialEnv = Readonly<Record<string, string | undefined>>;

export function missingApiKeyMessage(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin'
    ? 'API_KEY is required: set API_KEY or run `sogni-worker login` to store your Sogni API key ' +
      `in the macOS Keychain (service ${KEYCHAIN_SERVICE})`
    : 'API_KEY is required';
}

/**
 * Resolve API_KEY and NFT_TOKEN_ID. The environment always wins; on macOS an
 * unset (or blank) variable falls back to the login Keychain entry written by
 * `sogni-worker login`. Other platforms never consult the Keychain. The NFT
 * token id stays optional everywhere: relaxed (Mac) workers never need one.
 */
export function resolveCredentials(
  env: CredentialEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  keychain: KeychainReader = createKeychainReader(platform),
): ResolvedCredentials {
  const fromKeychain = platform === 'darwin' ? keychain : () => undefined;
  const clean = (value: string | undefined): string | undefined => {
    const trimmed = (value ?? '').trim();
    return trimmed === '' ? undefined : trimmed;
  };

  const envApiKey = clean(env.API_KEY);
  const apiKey = envApiKey ?? fromKeychain(KEYCHAIN_ACCOUNTS.apiKey);
  if (!apiKey) {
    throw new Error(missingApiKeyMessage(platform));
  }

  const envNftTokenId = clean(env.NFT_TOKEN_ID);
  const keychainNftTokenId = envNftTokenId === undefined
    ? fromKeychain(KEYCHAIN_ACCOUNTS.nftTokenId)
    : undefined;
  const nftTokenId = envNftTokenId ?? keychainNftTokenId ?? '';

  return {
    apiKey,
    apiKeySource: envApiKey !== undefined ? 'env' : 'keychain',
    nftTokenId,
    nftTokenIdSource: envNftTokenId !== undefined
      ? 'env'
      : keychainNftTokenId !== undefined ? 'keychain' : 'none',
  };
}

export type SogniEnv = 'local' | 'staging' | 'production';

/**
 * Which Supernet pool the worker joins. sogni-socket classifies a worker as
 * Fast vs Relaxed purely by the reported hardwareRating (>= 70 is Fast,
 * jobsController.js), so the network setting is what decides that number.
 */
export type WorkerNetwork = 'fast' | 'relaxed';

export const WORKER_NETWORKS: readonly WorkerNetwork[] = ['fast', 'relaxed'];

/** 70 is the Fast threshold; 16 is what the Sogni Studio Pro Mac app reports. */
const WORKER_NETWORK_HARDWARE_RATING: Readonly<Record<WorkerNetwork, number>> = {
  fast: 70,
  relaxed: 16,
};

export function hardwareRatingForNetwork(network: WorkerNetwork): number {
  return WORKER_NETWORK_HARDWARE_RATING[network];
}

export function defaultWorkerNetwork(platform: NodeJS.Platform = process.platform): WorkerNetwork {
  return platform === 'darwin' ? 'relaxed' : 'fast';
}

/**
 * Resolve SOGNI_WORKER_NETWORK. Empty/unset takes the host default (relaxed on
 * macOS, fast elsewhere); any other value is rejected rather than silently
 * placing the worker in the wrong pool.
 */
export function parseWorkerNetwork(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform,
): WorkerNetwork {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') {
    return defaultWorkerNetwork(platform);
  }
  if ((WORKER_NETWORKS as readonly string[]).includes(value)) {
    return value as WorkerNetwork;
  }
  throw new Error(
    `Unsupported SOGNI_WORKER_NETWORK: "${raw}" (expected one of: ${WORKER_NETWORKS.join(', ')})`,
  );
}

/**
 * Directory for the worker's persistent state (worker identity, boot-metrics
 * ledger). The Docker image mounts `/data`; a native macOS worker has no such
 * volume, so it defaults to the user's Application Support folder there.
 * WORKER_DATA_DIR overrides both.
 */
export function resolveWorkerDataDir(
  raw: string | undefined = process.env.WORKER_DATA_DIR,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): string {
  const value = (raw ?? '').trim();
  if (value !== '') {
    return path.resolve(value);
  }
  return platform === 'darwin'
    ? path.join(homedir, 'Library', 'Application Support', 'sogni-comfy-worker')
    : '/data';
}

const SOGNI_HOSTS: Record<SogniEnv, { socket: string; socketApi: string; api: string }> = {
  local: {
    socket: 'wss://socket-local.sogni.ai',
    socketApi: 'https://socket-local.sogni.ai/api',
    api: 'https://api-local.sogni.ai',
  },
  staging: {
    socket: 'wss://socket-staging.sogni.ai',
    socketApi: 'https://socket-staging.sogni.ai/api',
    api: 'https://api-staging.sogni.ai',
  },
  production: {
    socket: 'wss://socket.sogni.ai',
    socketApi: 'https://socket.sogni.ai/api',
    api: 'https://api.sogni.ai',
  },
};

export interface WorkerConfig {
  apiKey: string;
  /** `env` or, on macOS when API_KEY is unset, `keychain` (`sogni-worker login`). */
  apiKeySource: Exclude<CredentialSource, 'none'>;
  nftTokenId: string;
  nftTokenIdSource: CredentialSource;
  sogniEnv: SogniEnv;
  sogniHosts: typeof SOGNI_HOSTS[SogniEnv];
  comfyUrl: string;
  comfyWsUrl: string;
  comfyClientIdPrefix: string;
  workerType: string;
  /**
   * Supernet pool this worker advertises itself into via hardwareRating.
   * SOGNI_WORKER_NETWORK=fast|relaxed; defaults to relaxed on macOS, fast elsewhere.
   */
  workerNetwork: WorkerNetwork;
  /**
   * Compute backend ComfyUI runs on. Drives the template loader overrides and
   * the matching model-catalog substitutions (fp8/nvfp4 -> GGUF/bf16 on mps).
   * COMFY_PLATFORM=cuda|mps; defaults to mps on macOS, cuda elsewhere.
   */
  comfyPlatform: ComfyPlatform;
  /**
   * macOS power/idle/thermal/memory policy (SOGNI_MAC_RUN_ON_BATTERY,
   * SOGNI_MAC_IDLE_ONLY_MINUTES, SOGNI_MAC_PAUSE_WHEN_THROTTLED,
   * SOGNI_MAC_MIN_FREE_GB). Parsed on every platform, enforced only by the
   * darwin supervisor.
   */
  macPolicy: MacPolicySettings;
  gpuIndex: number;
  gpuCount: number;
  isPrimaryWorker: boolean;
  maxConcurrentJobs: number;
  comfyRoot: string;
  workflowRoot: string;
  workflowManifest: string;
  /** Additional workflow manifest paths for image workflows etc. */
  additionalManifests: string[];
  queuePollIntervalMs: number;
  historyPollIntervalMs: number;
  artifactUploadTimeoutMs: number;
  downloadTimeoutMs: number;
  /**
   * Whether this host is willing to serve "spicy" (uncensored/mature) models
   * such as 10Eros and dark_beast. Defaults to true; set DISABLE_SPICY_MODELS=1
   * (also true/yes/purge) to opt out, which skips downloading and serving any
   * download pack flagged spicy.
   */
  hostSpicyModels: boolean;
  /**
   * When true (DISABLE_SPICY_MODELS=purge), a local primary worker additionally
   * deletes previously-downloaded spicy-exclusive model files on startup to
   * reclaim disk. Implies hostSpicyModels=false. Files shared with SFW models
   * are always preserved.
   */
  purgeSpicyModels: boolean;
  /**
   * Enable preview streaming for progress thumbnails.
   * Set via COMFY_ENABLE_PREVIEWS=1 or WAN_ENABLE_PREVIEWS=1.
   *
   * Behavior:
   * - Image workflows: Previews are enabled by default (5 previews if job.previews not set).
   *   Set job.previews to 0 to disable for a specific job.
   * - Video workflows: Previews are only enabled when this flag is true
   *   (opt-in due to memory overhead concerns on large models)
   *
   * Note: Uses 'latent2rgb' preview method which is lightweight (simple matrix
   * transform, not a full VAE decode), so memory overhead is minimal.
   */
  enablePreviewStreaming: boolean;
  disableAutomaticDownloads: boolean;
  /** True when the worker is running under a Nosana job group. */
  isNosanaWorker: boolean;
  /**
   * True only when Nosana's implicit cached-only default supplied the workflow
   * model download opt-out. An explicit operator opt-out must never be relaxed
   * by empty-cache recovery.
   */
  nosanaDownloadOptOutWasDefaulted: boolean;
  /** True when connecting to a remote ComfyUI instance (non-localhost) */
  isRemoteComfy: boolean;
  /** Skip model verification for remote instances - trust all models exist */
  trustRemoteModels: boolean;
  /**
   * Default workflow ID to hot-load at boot.
   * Similar to DEFAULT_MODEL_ID in automatic-query, this specifies which workflow
   * should be prioritized for model downloads and used for the warmup job.
   * If not set or invalid, falls back to automatic selection based on available workflows.
   */
  defaultWorkflowId: string | null;
  /**
   * Force a specific workflow for warmup (overrides defaultWorkflowId for warmup only).
   * Use this to test specific workflows without changing the default.
   */
  warmupWorkflow: string | null;
  /**
   * Whether to unload models after warmup.
   * On some GPUs (like RTX 5090/Blackwell), the model unload->reload cycle
   * can cause OOM due to memory fragmentation. Set to false to keep warmup
   * models loaded (at the cost of using warmup memory until first job).
   *
   * Default: true (unload models after warmup to free memory)
   */
  unloadModelsAfterWarmup: boolean;
  /**
   * Whether to attempt OOM recovery before failing a job.
   * When enabled, on OOM error the worker will unload models, free memory,
   * and retry the job once before giving up.
   *
   * Default: true
   */
  attemptOOMRecovery: boolean;
  /**
   * Delay in milliseconds between ComfyUI readiness and starting warmup.
   * This gives CUDA contexts time to fully initialize before loading models.
   * Particularly helpful on Blackwell GPUs (5090, RTX PRO 6000) where early
   * model loading can cause memory allocation issues.
   *
   * Default: 0 (no delay)
   * Recommended for Blackwell: 5000-10000 (5-10 seconds)
   */
  warmupDelayMs: number;
  /**
   * Maximum size in GB for the models folder.
   * When set to a positive number, model downloads will be blocked if the folder exceeds this size.
   * Set to 0 to disable model downloads entirely.
   * If not set (undefined), model downloads are unlimited (only checks 30GB free space).
   *
   * Default: undefined (unlimited, only checks free space)
   */
  maxModelFolderSizeGB: number | undefined;
  /**
   * Whether to enable runtime LoRA downloads.
   * When enabled, workers will download LoRAs on-demand when a job requests them.
   * LoRAs are downloaded to the persistent volume (models/loras/).
   *
   * Default: true
   */
  enableLoraDownloads: boolean;
  /**
   * Render watchdog: aborts the worker (and therefore the container, which
   * Docker restarts fresh) when a render is pathologically slow — e.g. the
   * Windows/WDDM VRAM-spill state where sampling steps take 50-100x longer
   * than normal, or a wedged decode that emits no progress for many minutes.
   * A restart fully resets ComfyUI, the CUDA context, and the allocator.
   *
   * Always enabled with centrally defined thresholds from watchdog.ts. Worker
   * operators cannot disable or retune this fleet-safety mechanism.
   */
  renderWatchdog: Readonly<WatchdogConfig>;

  // Note: ComfyUI health monitoring is configured via environment variables:
  // - COMFY_HEALTH_CHECK_INTERVAL_MS: Interval between health checks (default: 5000)
  // - COMFY_HEALTH_CHECK_TIMEOUT_MS: Timeout for each health check (default: 3000)
  // - COMFY_MAX_HEALTH_FAILURES: Consecutive failures before crash detection (default: 3)
  //   For ECONNREFUSED errors, crash is detected immediately on first failure.
}

const numeric = (value: string | undefined, fallback: number) => {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * Nosana workers receive their workflow assets through the deployment resource
 * bundle, so runtime workflow-model downloads are disabled by default. User
 * LoRAs remain eligible for on-demand download unless an operator explicitly
 * opts out. Preserve any supplied value, including false-like values such as
 * 0, false, and no.
 */
function applyNosanaDownloadDefaults(): {
  isNosanaWorker: boolean;
  automaticDownloadOptOutWasDefaulted: boolean;
} {
  if (process.env.NOSANA_GROUP_ID === undefined) {
    return {
      isNosanaWorker: false,
      automaticDownloadOptOutWasDefaulted: false,
    };
  }

  const automaticDownloadOptOutWasDefaulted =
    process.env.DISABLE_AUTOMATIC_DOWNLOADS === undefined;
  if (process.env.DISABLE_AUTOMATIC_DOWNLOADS === undefined) {
    process.env.DISABLE_AUTOMATIC_DOWNLOADS = '1';
  }
  if (process.env.DISABLE_LORA_DOWNLOADS === undefined) {
    process.env.DISABLE_LORA_DOWNLOADS = '0';
  }

  return {
    isNosanaWorker: true,
    automaticDownloadOptOutWasDefaulted,
  };
}

/**
 * Nosana's cached-only default may be relaxed when the node cannot serve even
 * one verified catalog model or when an installed catalog file still needs
 * verification/repair. Explicit download opt-outs and non-positive storage
 * caps remain authoritative.
 */
export function shouldRecoverNosanaModelInventory(
  config: Pick<
    WorkerConfig,
    | 'isNosanaWorker'
    | 'nosanaDownloadOptOutWasDefaulted'
    | 'disableAutomaticDownloads'
    | 'maxModelFolderSizeGB'
  >,
  verifiedModelFileCount: number,
  unverifiedModelFileCount = 0,
): boolean {
  return (
    (verifiedModelFileCount === 0 || unverifiedModelFileCount > 0) &&
    config.isNosanaWorker &&
    config.nosanaDownloadOptOutWasDefaulted &&
    config.disableAutomaticDownloads &&
    (config.maxModelFolderSizeGB === undefined || config.maxModelFolderSizeGB > 0)
  );
}

/**
 * Check if a host is a local/loopback address.
 * Returns false (i.e., "is remote") for any non-localhost address.
 */
function isLocalHost(host: string): boolean {
  const localAddresses = [
    '127.0.0.1',
    'localhost',
    '0.0.0.0',
    '::1',
  ];
  return localAddresses.includes(host.toLowerCase());
}

export function loadConfig(): WorkerConfig {
  const nosanaDefaults = applyNosanaDownloadDefaults();

  const { apiKey, apiKeySource, nftTokenId, nftTokenIdSource } = resolveCredentials();
  const sogniEnv = (process.env.SOGNI_ENV as SogniEnv) || 'production';
  const sogniHosts = SOGNI_HOSTS[sogniEnv];
  if (!sogniHosts) {
    throw new Error(`Unsupported SOGNI_ENV: ${sogniEnv}`);
  }

  const comfyHost = process.env.COMFY_HOST || '127.0.0.1';
  const comfyPort = process.env.COMFY_PORT || '8188';
  const comfyUrl = `http://${comfyHost}:${comfyPort}`;
  const comfyWsUrl = `${comfyUrl.replace('http', 'ws')}/ws`;
  const comfyClientIdPrefix = process.env.COMFY_CLIENT_PREFIX || 'comfy-worker';
  const isRemoteComfy = !isLocalHost(comfyHost);
  // Trust that remote server has all models - skip API verification
  // Defaults to true for remote connections (set TRUST_REMOTE_MODELS=0 to verify via API)
  const trustRemoteModels = isRemoteComfy
    ? process.env.TRUST_REMOTE_MODELS !== '0'
    : process.env.TRUST_REMOTE_MODELS === '1';

  // Spicy (uncensored/mature) models are hosted by default. Opt out explicitly with
  // DISABLE_SPICY_MODELS=1 (also accepts true/yes) to stop downloading and serving any
  // download pack flagged spicy. DISABLE_SPICY_MODELS=purge opts out AND deletes any
  // previously-downloaded spicy-exclusive files from disk to reclaim space.
  const disableSpicyRaw = (process.env.DISABLE_SPICY_MODELS || '').trim().toLowerCase();
  const purgeSpicyModels = disableSpicyRaw === 'purge';
  const disableSpicyModels = purgeSpicyModels || ['1', 'true', 'yes'].includes(disableSpicyRaw);
  const hostSpicyModels = !disableSpicyModels;

  const workerType = process.env.SOGNI_WORKER_TYPE || 'Comfy.FastWorker';
  const workerNetwork = parseWorkerNetwork(process.env.SOGNI_WORKER_NETWORK);
  const comfyPlatform = parseComfyPlatform(process.env.COMFY_PLATFORM);
  const gpuIndex = numeric(process.env.GPU_INDEX, 0);
  const gpuCount = numeric(process.env.GPU_COUNT, 1);
  const isPrimaryWorker = gpuIndex === 0;
  const maxConcurrentJobs = Math.max(numeric(process.env.COMFY_MAX_CONCURRENT || process.env.WAN_MAX_CONCURRENT, 1), 1);
  const disableAutomaticDownloadsRequested = ['1', 'true', 'yes'].includes(
    (process.env.DISABLE_AUTOMATIC_DOWNLOADS || '').trim().toLowerCase(),
  );

  // Workflow paths - default to parent directory (ComfyUI root) since worker runs from worker/
  const comfyRoot = process.env.COMFY_ROOT || path.resolve(process.cwd(), '..');
  const workflowRoot = process.env.WAN_WORKFLOW_ROOT || path.join(comfyRoot, 'workflows', 'wan2.2');
  const workflowManifest =
    process.env.WAN_WORKFLOW_MANIFEST || path.join(workflowRoot, 'manifest.json');

  // Additional workflow manifests (e.g., image workflows, LTX-2.3/LTX-2.5 video, audio)
  // Can be set via ADDITIONAL_WORKFLOW_MANIFESTS env var (comma-separated paths)
  // Defaults to include the image, LTX-2.3, LTX-2.5, and audio workflow manifests
  const imageManifest = path.join(comfyRoot, 'workflows', 'image', 'manifest.json');
  const ltx23Manifest = path.join(comfyRoot, 'workflows', 'ltx23', 'manifest.json');
  const ltx25Manifest = path.join(comfyRoot, 'workflows', 'ltx25', 'manifest.json');
  const minimaxH3Manifest = path.join(comfyRoot, 'workflows', 'minimax-h3', 'manifest.json');
  const audioManifest = path.join(comfyRoot, 'workflows', 'audio', 'manifest.json');
  const defaultManifests = [imageManifest, ltx23Manifest, ltx25Manifest, minimaxH3Manifest, audioManifest];
  const additionalManifests = process.env.ADDITIONAL_WORKFLOW_MANIFESTS
    ? process.env.ADDITIONAL_WORKFLOW_MANIFESTS.split(',').map(p => p.trim())
    : defaultManifests;

  // Default workflow ID for hot-loading at boot (similar to DEFAULT_MODEL_ID in automatic-query)
  // This workflow will be prioritized for model downloads and used for warmup
  const defaultWorkflowId = process.env.DEFAULT_WORKFLOW_ID || null;

  // Warmup workflow override (only affects warmup, not model prioritization)
  const warmupWorkflow = process.env.WARMUP_WORKFLOW || null;

  // Whether to unload models after warmup (default true)
  // On Blackwell GPUs (5090, RTX PRO 6000), keeping models loaded can prevent OOM
  const unloadModelsAfterWarmup = process.env.UNLOAD_MODELS_AFTER_WARMUP !== '0';

  // Whether to attempt OOM recovery (default true)
  // On OOM, tries to free memory and retry once before failing
  const attemptOOMRecovery = process.env.ATTEMPT_OOM_RECOVERY !== '0';

  // Delay before warmup to let CUDA contexts initialize (default 0, recommended 5000+ for Blackwell)
  const warmupDelayMs = numeric(process.env.WARMUP_DELAY_MS, 5000);

  // Maximum model folder size in GB (default undefined = unlimited, only checks free space)
  // Similar to automatic-query's implementation
  // - undefined (not set) = unlimited downloads (only checks 30GB free space)
  // - 0 = disable downloads entirely
  // - positive number = enforce size limit
  const maxModelFolderSizeGB = process.env.MAX_MODEL_FOLDER_SIZE_GB
    ? numeric(process.env.MAX_MODEL_FOLDER_SIZE_GB, 0)
    : undefined;
  // A non-positive folder allowance means "no downloads" at the storage gate.
  // Promote it to both top-level policies so startup and socket routing do not
  // attempt work that the downloader will inevitably reject. Invalid numeric
  // input also resolves to zero above and therefore fails closed.
  const downloadsBlockedByStorageCap =
    maxModelFolderSizeGB !== undefined && maxModelFolderSizeGB <= 0;
  const disableAutomaticDownloads =
    disableAutomaticDownloadsRequested ||
    downloadsBlockedByStorageCap;

  // An explicit false-like LoRA policy separates workflow-model and user-LoRA
  // downloads. With no LoRA policy, keep DISABLE_AUTOMATIC_DOWNLOADS=1's
  // historical fully cached-only behavior for regular operators. Nosana's
  // provider default above supplies the explicit split policy. A non-positive
  // shared model-folder cap still blocks both kinds of download.
  // Keep ENABLE_LORA_DOWNLOADS=0/false/no as a backwards-compatible alias.
  const loraDownloadPolicy =
    (process.env.DISABLE_LORA_DOWNLOADS || '').trim().toLowerCase();
  const disableLoraDownloads = ['1', 'true', 'yes'].includes(loraDownloadPolicy);
  const enableLoraDownloadsExplicitly = ['0', 'false', 'no'].includes(loraDownloadPolicy);
  const legacyLoraDownloadsDisabled = ['0', 'false', 'no'].includes(
    (process.env.ENABLE_LORA_DOWNLOADS || '').trim().toLowerCase(),
  );
  const enableLoraDownloads =
    !downloadsBlockedByStorageCap &&
    !disableLoraDownloads &&
    !legacyLoraDownloadsDisabled &&
    (!disableAutomaticDownloadsRequested || enableLoraDownloadsExplicitly);

  return {
    apiKey,
    apiKeySource,
    nftTokenId,
    nftTokenIdSource,
    sogniEnv,
    sogniHosts,
    comfyUrl,
    comfyWsUrl,
    comfyClientIdPrefix,
    workerType,
    workerNetwork,
    comfyPlatform,
    macPolicy: parseMacPolicySettings(process.env),
    gpuIndex,
    gpuCount,
    isPrimaryWorker,
    maxConcurrentJobs,
    comfyRoot,
    workflowRoot,
    workflowManifest,
    additionalManifests,
    // Hardcoded performance settings (not configurable by end users)
    queuePollIntervalMs: 1000,
    historyPollIntervalMs: 1500,
    artifactUploadTimeoutMs: 60000,
    downloadTimeoutMs: 20000,
    hostSpicyModels,
    purgeSpicyModels,
    enablePreviewStreaming: false, // Controlled by job.previews, not environment
    disableAutomaticDownloads,
    isNosanaWorker: nosanaDefaults.isNosanaWorker,
    nosanaDownloadOptOutWasDefaulted:
      nosanaDefaults.automaticDownloadOptOutWasDefaulted,
    isRemoteComfy,
    trustRemoteModels,
    defaultWorkflowId,
    warmupWorkflow,
    unloadModelsAfterWarmup,
    attemptOOMRecovery,
    warmupDelayMs,
    maxModelFolderSizeGB,
    enableLoraDownloads,
    renderWatchdog: DEFAULT_WATCHDOG_CONFIG,
  };
}
