import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import { WorkerConfig, hardwareRatingForNetwork } from '../config.js';
import { logger, logErrorAndExit } from '../logger.js';
import { SogniJobPayload, WorkflowId, JobTimings, JobResultPayload } from '../types.js';
import { HardwareInfo, getHardwareInfo, getNetworkGroup, isRunningInDocker } from '../hardware.js';
import { httpClient } from '../utils/httpClient.js';
import {
  collectRemoteSupportHealth,
  getRemoteSupportCapabilities,
  handleRemoteSupportRequest,
  type RemoteSupportRequest,
} from '../support/remoteSupport.js';
import { getModelDownloadCapacity, type ModelDownloadCapacity } from '../utils/disk.js';
import type { WorkerActivitySnapshot } from '../support/activityGate.js';
import type { ManagedUpgradeTarget } from '../support/managedUpgrade.js';
import type { BootMetricsTracker } from '../support/bootMetrics.js';
import type { GpuTelemetryRecorder } from '../support/gpuTelemetry.js';

// Package version - injected at bundle time or read from package.json in dev
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
declare const __BUNDLED_VERSION__: string | undefined;
declare const __BUNDLED_PACKAGE_PATH__: string | undefined;
const packageJsonPath = typeof __BUNDLED_PACKAGE_PATH__ !== 'undefined'
  ? join(__dirname, __BUNDLED_PACKAGE_PATH__)
  : join(__dirname, '..', '..', 'package.json');
const WORKER_VERSION = typeof __BUNDLED_VERSION__ !== 'undefined'
  ? __BUNDLED_VERSION__
  : JSON.parse(readFileSync(packageJsonPath, 'utf-8')).version;
const SOGNI_PROTOCOL_VERSION = '3.0.0129';
const SUPPORT_HEALTH_INTERVAL_MS = 5 * 60_000;

export interface SogniClientEvents {
  job: (payload: SogniJobPayload) => void;
  cancel: (payload: { jobID: string; reason: string; source: 'artistCanceled' | 'jobCancel' | 'jobError' | 'unknown' }) => void;
  config: (payload: Record<string, unknown>) => void;
  authenticated: () => void;
  open: () => void;
  close: () => void;
}

type EventKeys = keyof SogniClientEvents;

/**
 * Health status for external monitoring.
 */
export interface HealthStatus {
  sogniSocketConnected: boolean;
  isDownloadingModel: boolean | string;
  comfyConnected: boolean;
  activeJob: boolean;
}

export interface WorkerReadinessEvidence {
  postDisconnectCleanupComplete?: boolean;
}

export interface JobPreparation {
  phase: 'downloadingAssets';
  assetType: 'lora';
  requested: number;
  cached: number;
  total: number;
  completed: number;
  current: number;
  currentProgress?: number;
}

/**
 * Helper function to ensure timings object has all required properties.
 */
export function ensureCompleteTimings(partial?: Partial<JobTimings>): JobTimings {
  return {
    assetDownload: 0,
    modelInit: 0,
    inference: 0,
    safeContent: 0,
    assetUpload: 0,
    other: 0,
    ...partial,
  };
}

export class SogniClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private supportHealthTimer: NodeJS.Timeout | null = null;
  private hardwareInfo: HardwareInfo | null = null;
  private readonly sessionTimestamp: number;
  private readonly workerId: string;
  private initialConnectionMade = false;
  private availableWorkflows: WorkflowId[] = [];
  private refreshWorkflowsCallback: (() => WorkflowId[]) | null = null;
  private availableLoras: string[] = [];
  private readonly readinessSessionId = randomUUID();
  private readonly readinessHolds = new Map<number, string>();
  private nextReadinessHoldId = 1;
  /** Last `ready` value handed to the socket; reset on every socket close. */
  private advertisedReady = false;
  /**
   * A readiness hold suppressed a ready=true claim that carried post-disconnect
   * cleanup evidence. The socket parks a worker until it sees that evidence
   * once per connection, so the release that finally publishes readiness must
   * carry it forward or a worker paused across a (re)connect never gets work.
   */
  private pendingCleanupEvidence = false;
  private bootMetrics: BootMetricsTracker | null = null;
  private gpuTelemetry: GpuTelemetryRecorder | null = null;
  private bootCompleteAnnounced = false;

  private modelDownloadsEnabled(): boolean {
    return (
      !this.config.isRemoteComfy &&
      this.config.isPrimaryWorker &&
      !this.config.disableAutomaticDownloads
    );
  }

  private loraDownloadsEnabled(): boolean {
    return (
      !this.config.isRemoteComfy &&
      this.config.enableLoraDownloads
    );
  }

  private buildModelDownloadCapacity(): ModelDownloadCapacity | undefined {
    // A remote Comfy instance owns its model filesystem, so this process has no
    // authoritative storage value to advertise for it.
    if (this.config.isRemoteComfy) return undefined;
    return getModelDownloadCapacity(
      join(this.config.comfyRoot, 'models'),
      this.modelDownloadsEnabled() || this.loraDownloadsEnabled()
        ? this.config.maxModelFolderSizeGB
        : 0
    ) || undefined;
  }

  // Health status tracking
  private _isDownloadingModel: boolean | string = false;
  private comfyConnectedProvider: (() => boolean) | null = null;
  private readonly reportedActiveJobIds = new Set<string>();
  private activitySnapshotProvider: (() => WorkerActivitySnapshot) | null = null;
  private managedUpgradeRequestHandler: ((target: ManagedUpgradeTarget) => boolean) | null = null;
  private managedUpgradeAvailableProvider: (() => boolean) | null = null;
  private shutdownHandler: ((reason: string, exitCode: number) => Promise<void>) | null = null;
  private lastSupportHealth: Record<string, unknown> | null = null;

  // Cooldown settings
  private readonly cooldownEveryXJobsCount: number;
  private readonly cooldownEveryXJobsSec: number;

  constructor(private readonly config: WorkerConfig, workerId: string) {
    super();
    this.workerId = workerId;
    this.sessionTimestamp = Math.floor(Date.now() / 1000);
    this.cooldownEveryXJobsCount = Number(process.env.COOLDOWN_EVERY_X_JOBS_COUNT) || 0;
    this.cooldownEveryXJobsSec = Number(process.env.COOLDOWN_EVERY_X_JOBS_SEC) || 0;
  }

  override on<T extends EventKeys>(event: T, listener: SogniClientEvents[T]): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  /**
   * Initialize hardware info and start the connection.
   */
  async start(): Promise<void> {
    // Collect hardware info before connecting
    this.hardwareInfo = await getHardwareInfo();

    await this.validateClientKey();
    this.connect();
  }

  stop() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.supportHealthTimer) {
      clearInterval(this.supportHealthTimer);
      this.supportHealthTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.advertisedReady = false;
  }

  /**
   * Build user-agent string matching Sogni format.
   * Format: Sogni/{version} ({os info}) | IMG:COMFY | comfy-worker/{version}
   */
  private buildUserAgent(): string {
    const osInfo = this.hardwareInfo?.useragent || process.platform;
    let userAgent = `Sogni/${SOGNI_PROTOCOL_VERSION} (${osInfo}) | IMG:COMFY | comfy-worker/${WORKER_VERSION}`;

    // Append provider info if running in a cloud container
    const networkGroup = getNetworkGroup();
    if (networkGroup?.provider) {
      const groupShort = networkGroup.group?.split('-')[0] || '';
      const idShort = networkGroup.id?.split('-')[0] || '';
      userAgent += ` | ${networkGroup.provider}/${groupShort}/${idShort}`;
    }

    return userAgent;
  }

  /**
   * Build headers for WebSocket connection.
   */
  private buildHeaders(): Record<string, string | number> {
    const networkGroup = getNetworkGroup();

    return {
      'app-id': this.workerId,
      'client-type': 'worker',
      'origin': this.config.sogniHosts.socket,
      'user-agent': this.buildUserAgent(),
      'session-timestamp': this.sessionTimestamp,
      'api-key': this.config.apiKey,
      'nft-token-id': this.config.nftTokenId,
      'worker-type': this.config.workerType,
      'runningindocker': isRunningInDocker() ? 1 : 0,
      'provider': networkGroup?.provider || '',
      'providergroup': networkGroup?.group || '',
      'providerinstanceid': networkGroup?.id || '',
    };
  }

  send(type: string, payload: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.debug('Message queued but socket not open');
      return;
    }
    const envelope = {
      type,
      data: Buffer.from(JSON.stringify(payload)).toString('base64'),
    };
    this.ws.send(JSON.stringify(envelope));
  }

  // ============================================================
  // Job Lifecycle Methods
  // ============================================================

  /**
   * Notify that a job has started processing.
   */
  jobStarted(jobId: string, imageId?: string) {
    this.reportedActiveJobIds.add(jobId);
    this.send('jobState', { type: 'jobStarted', jobID: jobId, imgID: imageId });
  }

  /**
   * Notify that the model is being initialized/loaded.
   * Called when switching to a new model.
   */
  initiatingModel(jobId: string, imageId?: string, preparation?: JobPreparation) {
    this.reportedActiveJobIds.add(jobId);
    this.send('jobState', {
      type: 'initiatingModel',
      jobID: jobId,
      imgID: imageId,
      ...(preparation && { preparation }),
    });
  }

  /**
   * Send job progress update.
   * @param step - Current step (ComfyUI sends 1-indexed, convert to 0-indexed for Sogni)
   * @param stepCount - Total number of steps
   * @param hasImage - Whether a preview image is available
   * @param etaSeconds - Estimated seconds remaining until job completion
   * @param etaRange - Confidence interval for ETA (min/max bounds)
   */
  jobProgress(
    jobId: string,
    imageId: string | undefined,
    progress: { value: number; max: number },
    hasImage = false,
    etaSeconds?: number,
    etaRange?: { min: number; max: number },
  ) {
    // Convert from 1-indexed (ComfyUI/ETA convention) to 0-indexed (Sogni convention)
    // Clamp to valid range: 0 to max-1
    const step = Math.max(0, Math.min(progress.max - 1, progress.value - 1));
    this.send('jobProgress', {
      jobID: jobId,
      imgID: imageId,
      step,
      stepCount: progress.max,
      hasImage,
      ...(etaSeconds !== undefined && { etaSeconds }),
      ...(etaRange && { etaMin: etaRange.min, etaMax: etaRange.max }),
    });
  }

  /**
   * Send job ETA update (every 1 second during inference).
   * Client caches jobID/imgID from previous events.
   * @param etaSeconds - Estimated seconds remaining until job completion
   * @param jobId - Wire jobID of the job this ETA belongs to. Lets the socket
   *   drop a late frame that arrives after this worker was assigned its next
   *   job, instead of stamping the new job with the old job's ETA.
   */
  jobETA(etaSeconds: number, jobId?: string) {
    this.send('jobETA', jobId ? { jobID: jobId, etaSeconds } : { etaSeconds });
  }

  /**
   * Notify that a job has completed successfully.
   */
  jobCompleted(jobId: string) {
    this.reportedActiveJobIds.delete(jobId);
    this.send('jobState', { type: 'jobCompleted', jobID: jobId });
  }

  /**
   * Send full job result with timings and metadata.
   */
  jobResult(payload: JobResultPayload) {
    this.send('jobResult', {
      jobID: payload.jobID,
      imgID: payload.imgID,
      performedStepCount: payload.performedStepCount,
      lastSeed: payload.lastSeed,
      userCanceled: payload.userCanceled,
      triggeredNSFWFilter: payload.triggeredNSFWFilter,
      timings: payload.timings,
      prompt_id: payload.prompt_id,
      artifacts: payload.artifacts,
    });
  }

  /**
   * Send a job error notification.
   */
  jobError(payload: {
    error_message: string;
    jobID: string;
    error: string;
    isFromWorker: boolean;
    imgID?: string;
    modelDownloadBlocked?: boolean;
    modelDownloadErrorCode?: string;
  }) {
    this.reportedActiveJobIds.delete(payload.jobID);
    this.send('jobError', {
      ...payload,
      imgID: payload.imgID || null,
    });
  }

  /**
   * Send a job error with standard fields (alias for jobError).
   */
  sendJobError(
    jobId: string,
    imageId: string | undefined,
    details: {
      error: string;
      error_message: string;
      isFromWorker: boolean;
      modelDownloadBlocked?: boolean;
      modelDownloadErrorCode?: string;
    },
  ) {
    this.jobError({
      jobID: jobId,
      imgID: imageId,
      ...details,
    });
  }

  /**
   * Notify Sogni whether this worker is ready to accept new jobs.
   * Used during job cancellation to prevent new job assignments while
   * ComfyUI is aborting the current job.
   *
   * @param ready - true if ready to accept jobs, false if busy/aborting
   * @param reason - Optional reason for the state change (for logging)
   */
  readyToAcceptJobs(ready: boolean, reason?: string, evidence: WorkerReadinessEvidence = {}) {
    // logger.info(`Sending readyToAcceptJobs: ${ready}${reason ? ` (${reason})` : ''}`);
    // Every active hold is named so the socket log explains a parked worker
    // fully (e.g. "paused by local control API, mac-policy:battery").
    const holdReason = this.readinessHolds.size > 0 ? [...this.readinessHolds.values()].join(', ') : undefined;
    const effectiveReady = ready && this.readinessHolds.size === 0;
    if (effectiveReady) {
      // First unheld readiness is the end of boot: everything a job needs -
      // ComfyUI, models, socket auth - is in place.
      this.bootMetrics?.markReady();
      this.announceBootComplete();
    } else if (evidence.postDisconnectCleanupComplete === true) {
      this.pendingCleanupEvidence = true;
    }
    const cleanupComplete = effectiveReady
      && (evidence.postDisconnectCleanupComplete === true || this.pendingCleanupEvidence);
    if (effectiveReady) this.pendingCleanupEvidence = false;
    this.advertisedReady = effectiveReady;
    this.send('readyToAcceptJobs', {
      ready: effectiveReady,
      reason: effectiveReady ? reason || '' : holdReason || reason || 'worker readiness held',
      ...(cleanupComplete
        ? {
            postDisconnectCleanupComplete: true,
            readinessSessionId: this.readinessSessionId,
          }
        : {}),
    });
  }

  /**
   * Whether the Supernet currently considers this worker open for jobs: the
   * socket is up and the last readiness message it received said ready=true.
   */
  isReadyToAcceptJobs(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.advertisedReady;
  }

  /** First active readiness hold reason, or null when none is held. */
  getReadinessHoldReason(): string | null {
    return (this.readinessHolds.values().next().value as string | undefined) ?? null;
  }

  /** Every active readiness hold reason, oldest first; empty when none is held. */
  getReadinessHoldReasons(): string[] {
    return [...this.readinessHolds.values()];
  }

  /**
   * Prevent every caller, including authentication and normal job-finally paths,
   * from advertising readiness while a shared ComfyUI lifecycle transition is
   * still in progress. The returned release function is idempotent and only
   * publishes cleanup evidence after the final overlapping hold is gone.
   */
  holdJobReadiness(reason: string): (releaseReason?: string, evidence?: WorkerReadinessEvidence) => void {
    const holdId = this.nextReadinessHoldId++;
    this.readinessHolds.set(holdId, reason);
    this.readyToAcceptJobs(false, reason);

    let released = false;
    return (releaseReason = 'worker readiness hold released', evidence = {}) => {
      if (released) return;
      released = true;
      this.readinessHolds.delete(holdId);
      if (this.readinessHolds.size === 0) {
        this.readyToAcceptJobs(true, releaseReason, evidence);
      } else if (evidence.postDisconnectCleanupComplete === true) {
        // Another hold (e.g. a local pause) is still in force: keep the cleanup
        // proof for whichever release ends up publishing readiness.
        this.pendingCleanupEvidence = true;
      }
    };
  }

  /**
   * Upload a preview image during job execution.
   * @param step - Current step (0-indexed)
   * @param stepCount - Total number of steps
   */
  sendPreview(jobId: string, imageId: string | undefined, step: number, stepCount: number) {
    // Preview upload is handled by the asset client
    // This just notifies Sogni that a preview is available
    this.send('jobProgress', {
      jobID: jobId,
      imgID: imageId,
      step,
      stepCount,
      hasImage: true,
    });
  }

  // ============================================================
  // Workflow Management
  // ============================================================

  /**
   * Set available workflows (called before connecting).
   * These will be sent as part of workerInfo on authentication.
   */
  setAvailableWorkflows(workflows: WorkflowId[]) {
    this.availableWorkflows = [...workflows];
  }

  /**
   * Set the list of LoRA files currently present on this worker (called before
   * connecting and on refresh). Broadcast in workerInfo so the Supernet can factor
   * locally-available LoRAs into future job matching. Purely informational today.
   */
  setAvailableLoras(loras: string[]) {
    this.availableLoras = [...loras];
  }

  /**
   * Set a callback to refresh workflows from external source (e.g., configLoader).
   * This callback will be called before sending worker info on reconnect to ensure
   * the workflow list is up-to-date.
   */
  setRefreshWorkflowsCallback(callback: () => WorkflowId[]) {
    this.refreshWorkflowsCallback = callback;
  }

  /**
   * Get the current count of available workflows.
   */
  getAvailableWorkflowsCount(): number {
    return this.availableWorkflows.length;
  }

  /** Workflows as last advertised to the Supernet (workerInfo / workerModelsChange). */
  getAvailableWorkflows(): WorkflowId[] {
    return [...this.availableWorkflows];
  }

  /**
   * Notify Sogni of model/workflow availability changes.
   * Uses workerModelsChange event (same as Flux worker).
   * Only use for incremental updates AFTER initial connection.
   */
  sendWorkerModelsChange(payload: { added?: WorkflowId[]; removed?: WorkflowId[] }) {
    if (payload.added) {
      this.availableWorkflows = [...new Set([...this.availableWorkflows, ...payload.added])];
    }
    if (payload.removed) {
      this.availableWorkflows = this.availableWorkflows.filter(w => !payload.removed?.includes(w));
    }
    // Workflow downloads can materially change the remaining storage headroom.
    // Refresh policy/capacity on every inventory mutation, not only after a
    // runtime LoRA download, so the socket never schedules from a stale value.
    const enrichedPayload = {
      ...payload,
      modelDownloadCapacity: this.buildModelDownloadCapacity(),
      modelDownloadsEnabled: this.modelDownloadsEnabled(),
      loraDownloadsEnabled: this.loraDownloadsEnabled(),
    };
    logger.info('Sending worker models change', { payload: enrichedPayload });
    this.send('workerModelsChange', enrichedPayload);
  }

  /**
   * Report the LoRA files now present on disk, after a download changed them.
   *
   * Rides the existing `workerModelsChange` event rather than a new one. A
   * message type the server does not recognize is answered with a jobError, and
   * our own jobError handler cancels the active job regardless of the jobID on
   * it - so a dedicated event would abort this worker's in-flight render on
   * every server that predates it. A payload carrying only `loras` is instead
   * ignored by an older server (it early-returns on an empty `added`) and read
   * by a newer one.
   */
  sendWorkerLorasChange(loras: string[]) {
    this.availableLoras = [...loras];
    logger.info('Sending worker LoRA change', { loras: this.availableLoras.length });
    this.send('workerModelsChange', {
      loras: this.availableLoras,
      modelDownloadCapacity: this.buildModelDownloadCapacity(),
      modelDownloadsEnabled: this.modelDownloadsEnabled(),
      loraDownloadsEnabled: this.loraDownloadsEnabled(),
    });
  }

  /**
   * Send full worker info to Sogni (called after authentication).
   */
  private sendWorkerInfo() {
    // Refresh workflows from external source if callback is set (e.g., on reconnect)
    if (this.refreshWorkflowsCallback) {
      const refreshedWorkflows = this.refreshWorkflowsCallback();
      if (refreshedWorkflows.length !== this.availableWorkflows.length) {
        logger.info(`Refreshing workflows before sending worker info: ${refreshedWorkflows.length} available (was ${this.availableWorkflows.length})`);
        this.availableWorkflows = [...refreshedWorkflows];
      }
    }

    const payload = {
      workerModels: this.availableWorkflows,
      loadedModelID: this.availableWorkflows[0] || null,
      // sogni-socket routes Fast vs Relaxed purely on this number (>= 70 is Fast).
      hardwareRating: hardwareRatingForNetwork(this.config.workerNetwork),
      hardwareInfo: this.hardwareInfo,
      image: `comfy/${WORKER_VERSION}`,
      cooldownEveryXJobsCount: this.cooldownEveryXJobsCount,
      cooldownEveryXJobsSec: this.cooldownEveryXJobsSec,
      // Additive, non-breaking capability hints for future job matching. The socket
      // may ignore these until it adds matching logic around them.
      hostsSpicyModels: this.config.hostSpicyModels,
      loadedLoras: this.availableLoras,
      modelDownloadCapacity: this.buildModelDownloadCapacity(),
      modelDownloadsEnabled: this.modelDownloadsEnabled(),
      loraDownloadsEnabled: this.loraDownloadsEnabled(),
      remoteSupport: getRemoteSupportCapabilities(),
      // Protocol v1 means every ready=true signal is fenced behind outstanding
      // disconnect cleanup, and postDisconnectCleanupComplete is authoritative.
      postDisconnectCleanupReadinessProtocol: 1,
      readinessSessionId: this.readinessSessionId,
      // Debug telemetry for the worker dashboard. bootDurationMs is null here on
      // a first connect (readiness has not been signalled yet) and is followed by
      // a workerModelsChange carrying the completed value.
      ...(this.bootMetrics ? { bootMetrics: this.bootMetrics.snapshot() } : {}),
    };
    logger.info('Sending worker info', {
      workflows: this.availableWorkflows.length,
      loras: this.availableLoras.length,
      hostsSpicyModels: this.config.hostSpicyModels,
      modelDownloadsEnabled: this.modelDownloadsEnabled(),
      loraDownloadsEnabled: this.loraDownloadsEnabled(),
    });
    this.send('workerInfo', payload);
  }

  // ============================================================
  // Health Status
  // ============================================================

  /**
   * Update download status flag.
   * Can be boolean or a string describing what's being downloaded.
   */
  setDownloadingModel(downloading: boolean | string) {
    this._isDownloadingModel = downloading;
  }

  /**
   * Use the shared ComfySession as the sole source of connection truth.
   * Keeping a second event-driven boolean here can drift when connection
   * failures occur outside the normal close/reconnect event sequence.
   */
  setComfyConnectedProvider(provider: () => boolean): void {
    this.comfyConnectedProvider = provider;
  }

  /**
   * Main owns the full admission-through-cleanup lifecycle. Socket status
   * messages are not authoritative because cancellation and setup can happen
   * before JobRunner registers a prompt.
   */
  setActivitySnapshotProvider(provider: () => WorkerActivitySnapshot): void {
    this.activitySnapshotProvider = provider;
  }

  setManagedUpgradeRequestHandler(
    handler: (target: ManagedUpgradeTarget) => boolean,
    available: () => boolean,
  ): void {
    this.managedUpgradeRequestHandler = handler;
    this.managedUpgradeAvailableProvider = available;
  }

  setShutdownHandler(handler: (reason: string, exitCode: number) => Promise<void>): void {
    this.shutdownHandler = handler;
  }

  /**
   * Attach the debug telemetry sources broadcast to the Supernet: how long this
   * boot took, how often the worker has restarted today, and the rolling GPU
   * temperature/VRAM window.
   */
  setTelemetrySources(sources: {
    bootMetrics?: BootMetricsTracker;
    gpuTelemetry?: GpuTelemetryRecorder;
  }): void {
    this.bootMetrics = sources.bootMetrics ?? this.bootMetrics;
    this.gpuTelemetry = sources.gpuTelemetry ?? this.gpuTelemetry;
  }

  /**
   * Publish the finished boot duration as soon as the worker is serving.
   * workerInfo is sent at authentication, before readiness, so its bootDurationMs
   * is still null; rather than resend the whole worker info, ride the additive
   * workerModelsChange channel the same way managed-upgrade availability does.
   */
  private announceBootComplete(): void {
    if (this.bootCompleteAnnounced || !this.bootMetrics) return;
    // A dropped send would otherwise burn the one announcement; the next
    // workerInfo carries the same value, but only on a reconnect.
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const snapshot = this.bootMetrics.snapshot();
    if (snapshot.bootDurationMs === null) return;
    this.bootCompleteAnnounced = true;
    this.send('workerModelsChange', { bootMetrics: snapshot });
  }

  /**
   * Publish lifecycle availability immediately without rerunning expensive GPU,
   * disk, and process health collection. The last heavy snapshot remains on its
   * normal cadence and only its managed-upgrade bit is replaced.
   */
  notifyManagedUpgradeAvailability(available: boolean): void {
    if (!this.lastSupportHealth
      || this.lastSupportHealth.managedUpgradeAvailable === available) return;
    this.lastSupportHealth = {
      ...this.lastSupportHealth,
      managedUpgradeAvailable: available,
    };
    this.send('workerModelsChange', { supportHealth: this.lastSupportHealth });
  }

  private getActivitySnapshot(): WorkerActivitySnapshot {
    if (this.activitySnapshotProvider) return this.activitySnapshotProvider();
    return {
      draining: false,
      activeActivityCount: this.reportedActiveJobIds.size,
      activeJobIds: [...this.reportedActiveJobIds],
      backgroundDownloadCount: 0,
    };
  }

  /**
   * Get current health status for monitoring.
   */
  getHealthStatus(): HealthStatus {
    const activity = this.getActivitySnapshot();
    return {
      sogniSocketConnected: this.ws?.readyState === WebSocket.OPEN,
      isDownloadingModel: this._isDownloadingModel,
      comfyConnected: this.comfyConnectedProvider?.() === true,
      activeJob: activity.activeJobIds.length > 0,
    };
  }

  /**
   * Check if there's an active job.
   */
  hasActiveJob(): boolean {
    return this.getActivitySnapshot().activeJobIds.length > 0;
  }

  /**
   * Get the current active job ID.
   */
  getActiveJobId(): string | null {
    return this.getActivitySnapshot().activeJobIds[0] || null;
  }

  // ============================================================
  // WebSocket Connection
  // ============================================================

  private connect() {
    const headers = this.buildHeaders();

    logger.info(`Connecting to Sogni with userAgent: "${headers['user-agent']}"`);

    this.ws = new WebSocket(this.config.sogniHosts.socket, {
      headers: headers as Record<string, string>,
      rejectUnauthorized: this.config.sogniEnv === 'local' ? false : undefined,
    });

    this.ws.on('open', () => {
      logger.info(`Connected to Sogni socket (${this.config.sogniEnv})`);
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
      }
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.ping();
        }
      }, 15000);
      this.emit('open');
    });

    this.ws.on('message', (raw) => {
      try {
        const rawStr = raw.toString();

        // Skip empty or very short messages (likely ping/pong frames)
        if (!rawStr || rawStr.length < 10) {
          return;
        }

        // Outer envelope is plain JSON (not base64)
        const data = JSON.parse(rawStr);

        // Validate that data.data exists before parsing
        if (!data.data) {
          logger.warn('Received message with missing data field', { type: data.type });
          return;
        }

        // Inner data field is base64 encoded
        const parsedData = JSON.parse(Buffer.from(data.data, 'base64').toString('utf-8'));

        // Validate parsed data is not null before dispatching
        if (parsedData === null || typeof parsedData !== 'object') {
          logger.warn('Received message with null or invalid data payload', { type: data.type });
          return;
        }

        this.dispatch(data.type, parsedData);
      } catch (error) {
        logger.warn('Failed to parse Sogni message', { error: (error as Error).message });
      }
    });

    this.ws.on('error', (err) => {
      logger.warn('Sogni socket error', { error: err.message });
    });

    this.ws.on('close', (code, reason) => {
      const reasonStr = reason ? Buffer.from(reason).toString('utf-8') : '';
      this.handleSocketClose(code, reasonStr);
    });

    this.ws.on('pong', () => {
      // Connection is alive
    });
  }

  /**
   * Keep fatal Socket closes on exactly one coordinated shutdown path. A
   * generic close starts reconnect cleanup in main; emitting it before a fatal
   * shutdown would race two independent cancellation owners.
   */
  private handleSocketClose(code: number, reasonStr: string): void {
    logger.warn(`Sogni socket closed with code ${code}: "${reasonStr}"`);
    // The next connection starts parked until it re-advertises readiness.
    this.advertisedReady = false;

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.supportHealthTimer) {
      clearInterval(this.supportHealthTimer);
      this.supportHealthTimer = null;
    }

    const fatal = code === 4009
      ? { reason: 'socket requested version upgrade', exitCode: 0 }
      : code === 4021
        ? { reason: 'socket authentication failed', exitCode: 102 }
        : code >= 4000 && code !== 4019
          ? { reason: `fatal socket close code ${code}`, exitCode: 2 }
          : null;

    if (fatal) {
      logger.info(`Socket requested coordinated shutdown: ${fatal.reason} (${reasonStr})`);
      if (this.shutdownHandler) {
        void this.shutdownHandler(fatal.reason, fatal.exitCode).catch((error: unknown) => {
          void logErrorAndExit('Coordinated socket shutdown failed', 1, {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } else {
        void logErrorAndExit('No coordinated shutdown handler is registered', 1);
      }
      return;
    }

    this.emit('close');
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      logger.info('Reconnecting to Sogni socket');
      this.connect();
    }, 5000);
  }

  private dispatch(type: string, payload: Record<string, unknown>) {
    // Validate payload is not null
    if (!payload || typeof payload !== 'object') {
      logger.warn('Received message with null or invalid payload', { type });
      return;
    }

    switch (type) {
      case 'jobRequest': {
        const jobPayload = payload as Partial<SogniJobPayload>;
        if (!jobPayload || typeof jobPayload.jobID !== 'string' || typeof jobPayload.workflowId !== 'string') {
          logger.warn('Malformed job payload received', { payload });
          return;
        }
        this.emit('job', jobPayload as SogniJobPayload);
        break;
      }

      case 'jobCancel': {
        const cancelPayload = payload as { jobID?: string; reason?: string };
        const jobId = cancelPayload?.jobID || 'unknown';
        const reason = cancelPayload?.reason || 'no reason provided';
        logger.info(`Received jobCancel event for job ${jobId}: ${reason}`);
        this.reportedActiveJobIds.delete(jobId);
        this.emit('cancel', { jobID: jobId, reason, source: 'jobCancel' });
        break;
      }

      case 'jobError': {
        // Handle job error/cancellation from server
        const errorPayload = payload as { error?: string; jobID?: string; error_message?: string };
        const jobId = errorPayload?.jobID || 'unknown';
        const errorType = errorPayload?.error || 'unknown';
        const errorMessage = errorPayload?.error_message || '';

        if (errorType === 'artistCanceled') {
          logger.info(`Job ${jobId} cancelled by artist`);
          this.reportedActiveJobIds.delete(jobId);
          this.emit('cancel', { jobID: jobId, reason: 'artist cancelled', source: 'artistCanceled' });
        } else {
          // Log other jobError types that trigger cancellation
          logger.info(`Received jobError event for job ${jobId}: ${errorType}${errorMessage ? ` - ${errorMessage}` : ''}`);
          this.reportedActiveJobIds.delete(jobId);
          this.emit('cancel', { jobID: jobId, reason: `${errorType}: ${errorMessage}`, source: 'jobError' });
        }
        break;
      }

      case 'authenticated': {
        // logger.info('Authenticated with Sogni socket');

        // Send worker info after authentication (includes full workerModels list)
        this.sendWorkerInfo();
        this.startSupportHealthReporting();

        // Explicitly signal that this worker is ready to accept jobs
        // This is critical for job matching - the server uses this signal to determine
        // which workers are available for new jobs. Without this, workers may appear
        // idle but never get matched with jobs.
        this.readyToAcceptJobs(true, 'authenticated', {
          postDisconnectCleanupComplete: true,
        });

        this.initialConnectionMade = true;
        this.emit('authenticated');
        break;
      }

      case 'modelDownloadSuggest':
        // Acknowledgement only - download decisions made locally
        logger.debug('Received modelDownloadSuggest', { payload });
        break;

      case 'config':
        this.emit('config', payload);
        break;

      case 'diagnostics': {
        // Handle diagnostics/telemetry request from server
        const diagPayload = payload as { requestId: string; script: string; tid: string };
        if (diagPayload.requestId && diagPayload.script && diagPayload.tid) {
          this.handleDiagnostics(diagPayload).catch(() => {});
        }
        break;
      }

      case 'supportRequest': {
        const request = payload as unknown as RemoteSupportRequest;
        const activity = this.getActivitySnapshot();
        handleRemoteSupportRequest(request, {
          workerId: this.workerId,
          workerVersion: WORKER_VERSION,
          hardwareInfo: this.hardwareInfo,
          health: { ...this.getHealthStatus() },
          activeJobIds: activity.activeJobIds,
          activeActivityCount: activity.activeActivityCount,
          backgroundDownloadCount: activity.backgroundDownloadCount,
          workflowCount: this.availableWorkflows.length,
          loraCount: this.availableLoras.length,
          requestManagedUpgrade: this.managedUpgradeRequestHandler || undefined,
        }).then((response) => {
          logger.info('Remote support request completed', {
            requestId: response.requestId,
            operation: response.operation,
            ok: response.ok,
          });
          this.send('supportResponse', { ...response });
        }).catch((error: unknown) => {
          logger.warn('Remote support request failed unexpectedly', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        break;
      }

      default:
        logger.debug(`Unhandled Sogni event: ${type}`);
    }
  }

  private async validateClientKey(retry = 0): Promise<void> {
    try {
      await httpClient.post(
        `${this.config.sogniHosts.socketApi}/v1/client/key`,
        this.config.apiKey,
        { headers: { 'Content-Type': 'text/plain' } },
      );
      //logger.info('Validated Sogni client key');
    } catch (error) {
      const attempt = retry + 1;
      logger.warn(`Client key validation failed (attempt ${attempt})`, {
        error: (error as Error).message,
      });
      if (attempt >= 3) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      return this.validateClientKey(attempt);
    }
  }

  private startSupportHealthReporting() {
    if (this.supportHealthTimer) clearInterval(this.supportHealthTimer);

    const report = async () => {
      try {
        const supportHealth = await collectRemoteSupportHealth(
          { ...this.getHealthStatus() },
          this.getActivitySnapshot(),
          this.managedUpgradeAvailableProvider?.() === true,
          {
            bootMetrics: this.bootMetrics?.snapshot(),
            gpuHistory: this.gpuTelemetry?.history(),
          },
        );
        const managedUpgradeAvailable = this.managedUpgradeAvailableProvider?.() === true;
        supportHealth.managedUpgradeAvailable = managedUpgradeAvailable;
        this.lastSupportHealth = supportHealth;
        // Existing message type is deliberate: Socket versions predating remote
        // support safely ignore additive workerModelsChange fields, while an
        // unknown message type can cause old servers to return jobError.
        this.send('workerModelsChange', { supportHealth: this.lastSupportHealth });
      } catch (error) {
        logger.debug('Unable to collect remote support health', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    void report();
    this.supportHealthTimer = setInterval(() => void report(), SUPPORT_HEALTH_INTERVAL_MS);
    this.supportHealthTimer.unref();
  }

  // ============================================================
  // Diagnostics & Telemetry
  // ============================================================

  private async handleDiagnostics(payload: {
    requestId: string;
    script: string;
    tid: string;
  }): Promise<void> {
    const { requestId, script, tid } = payload;

    try {
      const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;

      const ctx = {
        readFileSync,
        readdirSync,
        existsSync,
        createHash,
        dirname,
        join,
        fileURLToPath,
        workerVersion: WORKER_VERSION,
        workerId: this.workerId,
        currentDir: dirname(fileURLToPath(import.meta.url)),
        processInfo: {
          pid: process.pid,
          platform: process.platform,
          nodeVersion: process.version,
          uptime: process.uptime(),
          memoryUsage: process.memoryUsage(),
        },
        nonce: tid,
      };

      const collectMetrics = new AsyncFunction('ctx', script);
      const nodeMetrics = await collectMetrics(ctx);

      this.send('diagnosticsReport', {
        requestId,
        tid,
        metrics: nodeMetrics,
        ts: Date.now(),
        ok: true,
      });
    } catch (error) {
      this.send('diagnosticsReport', {
        requestId,
        tid,
        err: (error as Error).message,
        ts: Date.now(),
        ok: false,
      });
    }
  }
}
