import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Client } from '@stable-canvas/comfyui-client';
import WebSocket from 'ws';
import fetch from 'node-fetch';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';

const LTX23_PRUNA_VAE = 'pruna_ltx2.3_vae_comfy_bf16.safetensors';
const LTX23_ORIGINAL_VAE = 'LTX23_video_vae_bf16.safetensors';

type ComfyPromptError = Error & {
  node_errors?: Record<string, unknown>;
  comfyError?: unknown;
};

/**
 * Replace the preferred LTX-2.3 Pruna VAE with the original VAE without
 * mutating the workflow prompt. Returns undefined when the prompt does not
 * reference the Pruna VAE.
 */
export function createLtx23OriginalVaePrompt(
  prompt: Record<string, unknown>,
): Record<string, unknown> | undefined {
  let replaced = false;
  const fallbackPrompt: Record<string, unknown> = { ...prompt };

  for (const [nodeId, nodeValue] of Object.entries(prompt)) {
    if (!nodeValue || typeof nodeValue !== 'object' || Array.isArray(nodeValue)) {
      continue;
    }

    const node = nodeValue as Record<string, unknown>;
    const inputs = node.inputs;
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      continue;
    }

    const nodeInputs = inputs as Record<string, unknown>;
    if (nodeInputs.vae_name !== LTX23_PRUNA_VAE) {
      continue;
    }

    fallbackPrompt[nodeId] = {
      ...node,
      inputs: {
        ...nodeInputs,
        vae_name: LTX23_ORIGINAL_VAE,
      },
    };
    replaced = true;
  }

  return replaced ? fallbackPrompt : undefined;
}

/**
 * ComfyUI reports the installed model names in a value_not_in_list validation
 * error. Only fall back when that response proves the preferred VAE is absent
 * and the original VAE is installed.
 */
export function canFallbackToLtx23OriginalVae(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const comfyError = error as ComfyPromptError;
  let details = error.message;
  try {
    details += ` ${JSON.stringify(comfyError.node_errors ?? {})}`;
    details += ` ${JSON.stringify(comfyError.comfyError ?? {})}`;
  } catch {
    return false;
  }

  return details.includes('value_not_in_list')
    && details.includes(LTX23_PRUNA_VAE)
    && details.includes(LTX23_ORIGINAL_VAE);
}

export interface PreviewData {
  buffer: Buffer;
  mimeType: string;
  step: number;
  maxSteps: number;
}

/**
 * Events emitted by ComfySession for health monitoring.
 */
export interface ComfySessionEvents {
  /** Emitted when ComfyUI connection is established */
  connected: () => void;
  /** Emitted when ComfyUI connection is lost (WebSocket close) */
  disconnected: (reason: string) => void;
  /** Emitted when ComfyUI is detected as crashed (consecutive health check failures) */
  crashed: (reason: string) => void;
  /** Emitted when attempting to reconnect */
  reconnecting: () => void;
  /** Emitted when successfully reconnected */
  reconnected: () => void;
}

export interface PromptHandlers {
  onProgress?: (data: { value: number; max: number; node: string }) => void;
  onPreview?: (data: PreviewData) => void;
  onStatus?: (status: string) => void;
  onError?: (error: Error) => void;
  onSuccess?: () => void;
  /** Called when execution is interrupted (e.g., job cancelled) */
  onInterrupted?: () => void;
}

export interface ComfyArtifact {
  /** Local file path (only valid for local ComfyUI) */
  path: string;
  /** Filename on the ComfyUI server */
  filename: string;
  /** Subfolder on the ComfyUI server */
  subfolder: string;
  /** Type (usually 'output') */
  type: string;
  mimeType?: string;
  nodeId: string;
}

/**
 * Remote model info fetched from ComfyUI API.
 */
export interface RemoteModelInfo {
  /** Map of folder name -> list of model filenames */
  folders: Map<string, string[]>;
}

/** Read-only status calls. Short: nothing here is allowed to be slow. */
const COMFY_STATUS_TIMEOUT_MS = 30_000;

/**
 * /free unloads every model and empties the torch cache, which genuinely takes
 * time on a full 32GB card, so it gets a wider budget than a status read. It is
 * still bounded: it runs on the cancel path with readiness already withdrawn, so
 * a stall there takes the worker off the network for as long as it lasts.
 */
const COMFY_FREE_TIMEOUT_MS = 120_000;

export class ComfySession extends EventEmitter {
  private readonly client: Client;
  private connected = false;
  private unsubscribers: Array<() => void> = [];

  // Track current progress for correlating preview images
  private currentStep = 0;
  private maxSteps = 0;

  // Health monitoring
  private healthCheckInterval: NodeJS.Timeout | null = null;
  private consecutiveHealthFailures = 0;
  private lastSuccessfulHealthCheck = 0;
  private isHealthy = false;
  private isCrashDetected = false;

  // Configuration for health checks
  private readonly healthCheckIntervalMs: number;
  private readonly healthCheckTimeoutMs: number;
  private readonly maxConsecutiveFailures: number;

  constructor(private readonly config: WorkerConfig, private readonly clientId = randomUUID()) {
    super();
    const url = new URL(this.config.comfyUrl);
    this.client = new Client({
      api_host: url.host,
      api_base: url.pathname.replace(/\/$/, ''),
      clientId: this.clientId,
      ssl: url.protocol === 'https:',
      WebSocket,
      fetch,
    });

    // Health check configuration (can be tuned via env vars)
    this.healthCheckIntervalMs = Number(process.env.COMFY_HEALTH_CHECK_INTERVAL_MS) || 5000;
    this.healthCheckTimeoutMs = Number(process.env.COMFY_HEALTH_CHECK_TIMEOUT_MS) || 3000;
    this.maxConsecutiveFailures = Number(process.env.COMFY_MAX_HEALTH_FAILURES) || 3;

    // Set up client event listeners for crash detection
    this.setupClientEventListeners();
  }

  /**
   * Set up event listeners on the comfyui-client for connection state changes.
   */
  private setupClientEventListeners(): void {
    // Listen for WebSocket close event (connection lost)
    this.client.on('close', () => {
      logger.warn('ComfyUI WebSocket connection closed');
      this.connected = false;
      this.isHealthy = false;
      this.emit('disconnected', 'WebSocket closed');
    });

    // Listen for reconnecting event
    this.client.on('reconnecting', () => {
      logger.info('ComfyUI client attempting to reconnect...');
      this.emit('reconnecting');
    });

    // Listen for reconnected event
    this.client.on('reconnected', () => {
      logger.info('ComfyUI client reconnected successfully');
      this.connected = true;
      this.isHealthy = true;
      this.consecutiveHealthFailures = 0;
      this.lastSuccessfulHealthCheck = Date.now();
      this.emit('reconnected');
    });

    // Listen for connection error event
    this.client.on('connection_error', (error: unknown) => {
      let errorMsg: string;
      if (error instanceof Error) {
        errorMsg = error.message;
      } else if (typeof error === 'object' && error !== null) {
        // Handle object errors by extracting useful properties or stringifying
        const errObj = error as Record<string, unknown>;
        errorMsg = errObj.message as string || errObj.error as string || JSON.stringify(error);
      } else {
        errorMsg = String(error);
      }
      logger.error('ComfyUI connection error', { error: errorMsg });
      this.connected = false;
      this.isHealthy = false;

      // Check if this is a fatal connection error that indicates a crash
      const isFatalError = errorMsg.includes('ECONNREFUSED') ||
                          errorMsg.includes('ECONNRESET') ||
                          errorMsg.includes('EPIPE') ||
                          errorMsg.includes('ETIMEDOUT') ||
                          errorMsg.includes('socket hang up');

      if (isFatalError) {
        // Increment failure count and check if we should trigger crash detection
        this.consecutiveHealthFailures++;
        if (this.consecutiveHealthFailures >= this.maxConsecutiveFailures) {
          this.triggerCrashDetection(`Connection error after ${this.consecutiveHealthFailures} attempts: ${errorMsg}`);
        }
      }
    });
  }

  async connect() {
    if (this.connected) {
      return;
    }
    // Retry connection with increasing timeouts
    const timeouts = [15000, 30000, 60000];
    let lastError: Error | undefined;
    for (const timeout_ms of timeouts) {
      try {
        await this.client.connect({ websocket: { enabled: true }, timeout_ms });
        this.connected = true;
        this.isHealthy = true;
        this.consecutiveHealthFailures = 0;
        this.lastSuccessfulHealthCheck = Date.now();
        this.emit('connected');

        // Start health monitoring after successful connection
        this.startHealthMonitoring();
        return;
      } catch (err) {
        lastError = err as Error;
        console.warn(`WebSocket connection attempt failed (timeout: ${timeout_ms}ms), retrying...`);
      }
    }
    throw lastError ?? new Error('WebSocket connection failed');
  }

  /**
   * Start periodic health monitoring of ComfyUI.
   * Checks HTTP API responsiveness to detect crashes even when WebSocket appears connected.
   */
  startHealthMonitoring(): void {
    if (this.healthCheckInterval) {
      return; // Already monitoring
    }

    logger.info(`Starting ComfyUI health monitoring (interval: ${this.healthCheckIntervalMs}ms, timeout: ${this.healthCheckTimeoutMs}ms, max failures: ${this.maxConsecutiveFailures})`);

    this.healthCheckInterval = setInterval(async () => {
      await this.performHealthCheck();
    }, this.healthCheckIntervalMs);

    // Perform initial health check
    this.performHealthCheck().catch(() => {});
  }

  /**
   * Stop health monitoring.
   */
  stopHealthMonitoring(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  /**
   * Perform a single health check against ComfyUI.
   * Uses a lightweight HTTP request with timeout to verify responsiveness.
   */
  private async performHealthCheck(): Promise<boolean> {
    if (this.isCrashDetected) {
      // Already detected crash, don't keep checking
      return false;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.healthCheckTimeoutMs);

    try {
      const url = new URL(this.config.comfyUrl);
      const queueUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/queue`;

      const response = await fetch(queueUrl, {
        signal: controller.signal as AbortSignal,
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        // Health check succeeded
        if (this.consecutiveHealthFailures > 0) {
          logger.info(`ComfyUI health check recovered after ${this.consecutiveHealthFailures} failures`);
        }
        this.consecutiveHealthFailures = 0;
        this.lastSuccessfulHealthCheck = Date.now();
        this.isHealthy = true;
        return true;
      } else {
        // Non-OK response - count as failure
        return this.handleHealthCheckFailure(`HTTP ${response.status}: ${response.statusText}`);
      }
    } catch (error) {
      clearTimeout(timeoutId);
      const errMsg = error instanceof Error ? error.message : String(error);

      // Determine if this is a connection error (likely crash) vs timeout
      const isConnectionError = errMsg.includes('ECONNREFUSED') ||
                                errMsg.includes('ECONNRESET') ||
                                errMsg.includes('EPIPE') ||
                                errMsg.includes('ETIMEDOUT') ||
                                errMsg.includes('socket hang up') ||
                                errMsg.includes('network');

      return this.handleHealthCheckFailure(errMsg, isConnectionError);
    }
  }

  /**
   * Handle a health check failure.
   * Tracks consecutive failures and triggers crash detection when threshold is exceeded.
   */
  private handleHealthCheckFailure(reason: string, isConnectionError = false): boolean {
    this.consecutiveHealthFailures++;
    this.isHealthy = false;

    // Log with appropriate severity based on failure count
    if (this.consecutiveHealthFailures === 1) {
      logger.warn(`ComfyUI health check failed (1/${this.maxConsecutiveFailures}): ${reason}`);
    } else if (this.consecutiveHealthFailures < this.maxConsecutiveFailures) {
      logger.warn(`ComfyUI health check failed (${this.consecutiveHealthFailures}/${this.maxConsecutiveFailures}): ${reason}`);
    }

    // For connection errors (ECONNREFUSED, etc.), detect crash immediately
    // These indicate ComfyUI process is definitely not running
    if (isConnectionError && this.consecutiveHealthFailures >= 1) {
      logger.error(`ComfyUI connection error detected - process likely crashed: ${reason}`);
      this.triggerCrashDetection(`Connection error: ${reason}`);
      return false;
    }

    // For other errors (timeouts, etc.), wait for consecutive failures
    if (this.consecutiveHealthFailures >= this.maxConsecutiveFailures) {
      logger.error(`ComfyUI appears to have crashed: ${this.consecutiveHealthFailures} consecutive health check failures`);
      this.triggerCrashDetection(`${this.consecutiveHealthFailures} consecutive failures: ${reason}`);
      return false;
    }

    return false;
  }

  /**
   * Trigger crash detection - emits crash event and stops health monitoring.
   * Also closes the client to stop automatic reconnection attempts.
   */
  private triggerCrashDetection(reason: string): void {
    if (this.isCrashDetected) {
      return; // Already triggered
    }

    this.isCrashDetected = true;
    this.isHealthy = false;
    this.connected = false;
    this.stopHealthMonitoring();

    // Close the client to stop automatic reconnection attempts
    // This prevents infinite reconnection loops when ComfyUI is permanently down
    try {
      this.client.close();
    } catch (error) {
      logger.debug('Error closing client during crash detection', { error: (error as Error).message });
    }

    logger.error(`ComfyUI crash detected: ${reason}`);
    this.emit('crashed', reason);
  }

  /**
   * Check if ComfyUI is currently healthy (connected and responsive).
   */
  isComfyHealthy(): boolean {
    return this.isHealthy && this.connected && !this.isCrashDetected;
  }

  /**
   * Check if a crash has been detected.
   */
  hasCrashBeenDetected(): boolean {
    return this.isCrashDetected;
  }

  /**
   * Get the time in milliseconds since the last successful health check.
   */
  getTimeSinceLastHealthCheck(): number {
    if (this.lastSuccessfulHealthCheck === 0) {
      return Infinity;
    }
    return Date.now() - this.lastSuccessfulHealthCheck;
  }

  /**
   * Get current health status for monitoring.
   */
  getHealthStatus(): {
    connected: boolean;
    healthy: boolean;
    crashDetected: boolean;
    consecutiveFailures: number;
    lastHealthCheckMs: number;
  } {
    return {
      connected: this.connected,
      healthy: this.isHealthy,
      crashDetected: this.isCrashDetected,
      consecutiveFailures: this.consecutiveHealthFailures,
      lastHealthCheckMs: this.getTimeSinceLastHealthCheck(),
    };
  }

  /**
   * Queue a prompt for execution.
   *
   * @param prompt - The workflow prompt to execute
   * @param options - Optional settings for the prompt execution
   * @param options.enablePreviews - If true, enables latent preview streaming via WebSocket.
   *                                  Use for image workflows where progress thumbnails are needed.
   *                                  For video workflows, keep false to reduce memory usage.
   */
  async queuePrompt(prompt: Record<string, unknown>, options?: { enablePreviews?: boolean }) {
    await this.connect();

    // Use native fetch to capture full error response body
    // (client.fetchApi throws on non-2xx before we can read the body)
    const url = new URL(this.config.comfyUrl);
    const promptUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/prompt`;

    // Set preview_method based on workflow requirements:
    // - 'latent2rgb': Fast preview generation for image workflows (enables progress thumbnails)
    // - 'none': Disable previews for video workflows to reduce memory usage
    // This is especially important for RTX 5090s with large models
    const previewMethod = options?.enablePreviews ? 'latent2rgb' : 'none';
    const extraData = { preview_method: previewMethod };

    const submitPrompt = async (promptToSubmit: Record<string, unknown>): Promise<string> => {
      const response = await fetch(promptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: promptToSubmit, client_id: this.clientId, extra_data: extraData }),
      });

      // Always try to parse response body for error details
      let data: {
        prompt_id?: string;
        error?: { type?: string; message?: string; details?: string; extra_info?: unknown };
        node_errors?: Record<string, unknown>;
      };

      try {
        data = await response.json() as typeof data;
      } catch (jsonError) {
        // If JSON parsing fails, include response content in error
        let text: string;
        try {
          text = await response.text();
        } catch (textError) {
          text = `unable to read response body: ${textError}`;
        }
        throw new Error(`ComfyUI returned ${response.status} ${response.statusText} (non-JSON response): ${text.substring(0, 500)}`);
      }

      if (!response.ok || data.error) {
        // Build detailed error message from ComfyUI response
        let errorMessage = `ComfyUI error (${response.status})`;
        if (data.error) {
          const parts = [data.error.type, data.error.message, data.error.details].filter(Boolean);
          if (parts.length > 0) {
            errorMessage = parts.join(': ');
          }
        }

        const error = new Error(errorMessage) as ComfyPromptError;

        // Attach node_errors for detailed node-level error info
        if (data.node_errors && Object.keys(data.node_errors).length > 0) {
          error.node_errors = data.node_errors;
        }

        // Attach the full error response for debugging
        if (data.error) {
          error.comfyError = data.error;
        }

        throw error;
      }

      if (!data.prompt_id) {
        throw new Error('ComfyUI did not return a prompt_id');
      }

      return data.prompt_id;
    };

    try {
      return await submitPrompt(prompt);
    } catch (error) {
      if (!canFallbackToLtx23OriginalVae(error)) {
        throw error;
      }

      const fallbackPrompt = createLtx23OriginalVaePrompt(prompt);
      if (!fallbackPrompt) {
        throw error;
      }

      logger.warn('Preferred LTX-2.3 Pruna VAE is unavailable; retrying prompt validation with original VAE', {
        preferredVae: LTX23_PRUNA_VAE,
        fallbackVae: LTX23_ORIGINAL_VAE,
      });
      return submitPrompt(fallbackPrompt);
    }
  }

  /**
   * Watch a prompt for progress and preview events.
   *
   * @param promptId - The prompt ID to watch
   * @param handlers - Callbacks for progress, preview, error, and success events
   * @param options - Optional settings
   * @param options.enablePreviews - If true, enables preview image listening via WebSocket.
   *                                  Overrides the enablePreviewStreaming config for this prompt.
   *                                  Use for image workflows where progress thumbnails are needed.
   */
  watchPrompt(promptId: string, handlers: PromptHandlers, options?: { enablePreviews?: boolean }) {
    // Reset step tracking for new prompt
    this.currentStep = 0;
    this.maxSteps = 0;

    if (handlers.onProgress) {
      const unsub = this.client.on('progress', (payload) => {
        if (payload.prompt_id === promptId) {
          this.currentStep = payload.value;
          this.maxSteps = payload.max;
          handlers.onProgress?.({ value: payload.value, max: payload.max, node: payload.node });
        }
      });
      this.unsubscribers.push(unsub);
    }

    // Handle preview images from ComfyUI WebSocket
    // Enable if: handler provided AND options.enablePreviews is true
    const shouldListenForPreviews = handlers.onPreview && options?.enablePreviews;

    if (shouldListenForPreviews) {
      const unsub = this.client.on('image_data', (data: { image: ArrayBuffer; mime: string }) => {
        try {
          const buffer = Buffer.from(data.image);
          handlers.onPreview?.({
            buffer,
            mimeType: data.mime || 'image/jpeg',
            step: this.currentStep,
            maxSteps: this.maxSteps,
          });
        } catch (error) {
          logger.warn('Failed to process preview image', { error: (error as Error).message });
        }
      });
      this.unsubscribers.push(unsub);
    }

    if (handlers.onStatus) {
      const unsub = this.client.on('status', (status) => {
        handlers.onStatus?.(JSON.stringify(status || {}));
      });
      this.unsubscribers.push(unsub);
    }

    if (handlers.onError) {
      const unsub = this.client.on('execution_error', (payload) => {
        if (payload.prompt_id === promptId) {
          handlers.onError?.(new Error(payload.exception_message));
        }
      });
      this.unsubscribers.push(unsub);
    }

    if (handlers.onSuccess) {
      const unsub = this.client.on('execution_success', (payload) => {
        if (payload.prompt_id === promptId) {
          handlers.onSuccess?.();
        }
      });
      this.unsubscribers.push(unsub);
    }

    // Listen for execution_interrupted (job cancelled/aborted)
    // This is critical for proper cleanup when jobs are cancelled
    if (handlers.onInterrupted) {
      const unsub = this.client.on('execution_interrupted', (payload) => {
        // execution_interrupted may not have a prompt_id, so we always call the handler
        // The handler is responsible for checking if this is relevant to its job
        handlers.onInterrupted?.();
      });
      this.unsubscribers.push(unsub);
    }
  }

  /**
   * Collect artifacts from a completed prompt.
   *
   * IMPORTANT: There's a race condition in ComfyUI where the `execution_success` WebSocket
   * message is sent BEFORE the history is written via `task_done()`. This means the worker
   * may query `/history/{promptId}` before the entry exists, especially when:
   * - Execution is very fast (e.g., all nodes cached)
   * - Network latency between worker and ComfyUI is very low
   *
   * To handle this, we retry the history query with exponential backoff.
   *
   * @param promptId - The prompt ID to collect artifacts for
   * @param maxRetries - Maximum number of retry attempts (default: 5)
   * @param initialDelayMs - Initial delay in milliseconds before first retry (default: 50ms)
   */
  async collectArtifacts(promptId: string, maxRetries = 5, initialDelayMs = 50): Promise<ComfyArtifact[]> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const response = await this.client.fetchApi(`/history/${promptId}`);
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`ComfyUI API error (${response.status}): ${text.substring(0, 200)}`);
      }

      const history = await response.json();
      const record = history[promptId];

      if (record) {
        // Success - history entry found
        if (attempt > 0) {
          logger.info(`History found for prompt ${promptId} after ${attempt} retries`);
        }
        return this.extractArtifactsFromRecord(promptId, record);
      }

      // History not found yet - this is likely due to the race condition
      // between execution_success WebSocket message and task_done() history write
      lastError = new Error(`No Comfy history found for prompt ${promptId}`);

      if (attempt < maxRetries) {
        // Exponential backoff: 50ms, 100ms, 200ms, 400ms, 800ms
        const delayMs = initialDelayMs * Math.pow(2, attempt);
        logger.debug(`History not found for prompt ${promptId}, retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    // All retries exhausted
    throw lastError!;
  }

  /**
   * Extract artifacts from a history record.
   * Separated from collectArtifacts for clarity and to avoid code duplication.
   */
  private extractArtifactsFromRecord(promptId: string, record: any): ComfyArtifact[] {
    const artifacts: ComfyArtifact[] = [];
    const outputs = record.outputs || {};
    Object.entries(outputs).forEach(([nodeId, output]) => {
      const payload = output as any;
      const buckets = ['videos', 'files', 'images', 'audio'];
      buckets.forEach((bucket) => {
        const items = payload[bucket];
        if (!Array.isArray(items)) {
          return;
        }
        for (const item of items) {
          const filename = item?.filename;
          if (!filename) {
            continue;
          }
          const type = item?.type || 'output';
          const subfolder = item?.subfolder || '';
          const localPath = path.resolve(this.config.comfyRoot, 'output', subfolder || type, filename);

          artifacts.push({
            path: localPath,
            filename,
            subfolder,
            type,
            nodeId,
            mimeType: item?.mime,
          });
        }
      });
    });
    return artifacts;
  }

  /**
   * Download an artifact from the remote ComfyUI server.
   * Uses the /view endpoint to fetch output files.
   */
  async downloadArtifact(artifact: ComfyArtifact): Promise<Buffer> {
    await this.connect();

    const params = new URLSearchParams({
      filename: artifact.filename,
      type: artifact.type,
    });
    if (artifact.subfolder) {
      params.set('subfolder', artifact.subfolder);
    }

    const response = await this.client.fetchApi(`/view?${params.toString()}`);
    if (!response.ok) {
      throw new Error(`Failed to download artifact ${artifact.filename}: ${response.status} ${response.statusText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Upload a file to the remote ComfyUI server's input folder.
   * Supports images, videos, and audio for different workflow types.
   * Returns the filename that can be used in workflows.
   *
   * @param buffer - File content
   * @param filename - Original filename (used for extension detection)
   * @param type - Asset type used for logging and MIME detection
   */
  async uploadAsset(buffer: Buffer, filename: string, type: 'image' | 'video' | 'audio' = 'image'): Promise<string> {
    await this.connect();

    const url = new URL(this.config.comfyUrl);
    // ComfyUI uses /upload/image for images, we'll use the same for videos
    // as they go to the input folder
    const uploadUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/upload/image`;

    // Create multipart boundary
    const boundary = `----FormBoundary${Date.now()}`;
    const crlf = '\r\n';

    // Determine content type based on file extension
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    let contentType = 'application/octet-stream';
    if (['jpg', 'jpeg'].includes(ext)) contentType = 'image/jpeg';
    else if (ext === 'png') contentType = 'image/png';
    else if (ext === 'webp') contentType = 'image/webp';
    else if (ext === 'mp4') contentType = 'video/mp4';
    else if (ext === 'mov') contentType = 'video/quicktime';
    else if (ext === 'm4a') contentType = 'audio/mp4';
    else if (ext === 'mp3') contentType = 'audio/mpeg';
    else if (ext === 'wav') contentType = 'audio/wav';
    else if (ext === 'flac') contentType = 'audio/flac';
    else if (ext === 'ogg') contentType = 'audio/ogg';
    else if (ext === 'aac') contentType = 'audio/aac';

    // Build multipart body manually
    const parts: Buffer[] = [];

    // File part
    parts.push(Buffer.from(
      `--${boundary}${crlf}` +
      `Content-Disposition: form-data; name="image"; filename="${filename}"${crlf}` +
      `Content-Type: ${contentType}${crlf}${crlf}`
    ));
    parts.push(buffer);
    parts.push(Buffer.from(crlf));

    // Overwrite field
    parts.push(Buffer.from(
      `--${boundary}${crlf}` +
      `Content-Disposition: form-data; name="overwrite"${crlf}${crlf}` +
      `true${crlf}`
    ));

    // Final boundary
    parts.push(Buffer.from(`--${boundary}--${crlf}`));

    const body = Buffer.concat(parts);

    const response = await fetch(uploadUrl, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to upload ${type} to ComfyUI: ${response.status} ${text}`);
    }

    const result = await response.json() as { name: string; subfolder?: string; type?: string };
    logger.info(`Uploaded ${type} to ComfyUI: ${result.name}`);
    return result.name;
  }

  /**
   * Upload an image to the remote ComfyUI server's input folder.
   * @deprecated Use uploadAsset instead
   */
  async uploadImage(buffer: Buffer, filename: string): Promise<string> {
    return this.uploadAsset(buffer, filename, 'image');
  }

  async interrupt() {
    await this.client.interrupt();
  }

  /**
   * Interrupt the current execution and wait for ComfyUI to be ready.
   *
   * ComfyUI's interrupt flow:
   * 1. POST /interrupt - Signals ComfyUI to abort the current execution
   * 2. ComfyUI sends 'execution_interrupted' WebSocket event when abort is complete
   * 3. Alternatively, 'execution_error' or 'execution_success' may be sent if the job
   *    was already finishing when the interrupt was received
   *
   * This method:
   * - Sends the interrupt signal via POST /interrupt
   * - Waits for 'execution_interrupted', 'execution_error', or 'execution_success' event
   * - Falls back to polling the queue if no event is received (for robustness)
   *
   * @param timeoutMs - Maximum time to wait for interrupt completion (default 5 minutes)
   * @returns true if ComfyUI is ready, false if timeout was reached
   */
  async interruptAndWaitForReady(timeoutMs = 300000): Promise<boolean> {
    await this.connect();

    return new Promise<boolean>((resolve) => {
      let resolved = false;
      let pollInterval: NodeJS.Timeout | null = null;
      const unsubscribers: Array<() => void> = [];

      const cleanup = () => {
        if (pollInterval) {
          clearInterval(pollInterval);
          pollInterval = null;
        }
        unsubscribers.forEach(unsub => unsub());
      };

      const completeSuccess = (reason: string) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        logger.info(`ComfyUI interrupt complete: ${reason}`);
        resolve(true);
      };

      const completeTimeout = () => {
        if (resolved) return;
        resolved = true;
        cleanup();
        logger.warn(`Timeout waiting for ComfyUI interrupt completion after ${timeoutMs}ms`);
        resolve(false);
      };

      // Listen for execution_interrupted event (the proper way to know interrupt completed)
      const unsubInterrupted = this.client.on('execution_interrupted', () => {
        completeSuccess('received execution_interrupted event');
      });
      unsubscribers.push(unsubInterrupted);

      // Also listen for execution_error (job may have errored during interrupt)
      const unsubError = this.client.on('execution_error', () => {
        completeSuccess('received execution_error event');
      });
      unsubscribers.push(unsubError);

      // Also listen for execution_success (job may have completed before interrupt took effect)
      const unsubSuccess = this.client.on('execution_success', () => {
        completeSuccess('received execution_success event');
      });
      unsubscribers.push(unsubSuccess);

      // Set up timeout
      const timeoutId = setTimeout(completeTimeout, timeoutMs);
      unsubscribers.push(() => clearTimeout(timeoutId));

      // Also poll queue as a fallback (in case WebSocket events are missed)
      // This is less ideal but provides robustness
      const pollQueueFallback = async () => {
        if (resolved) return;
        try {
          const queueStatus = await this.getQueueStatus();
          if (queueStatus.running === 0 && queueStatus.pending === 0) {
            completeSuccess('queue is empty (fallback poll)');
          }
        } catch (error) {
          logger.debug('Queue poll failed during interrupt wait', {
            error: (error as Error).message,
          });
        }
      };

      // Start polling every 500ms as fallback
      pollInterval = setInterval(pollQueueFallback, 500);

      // Send the interrupt signal
      this.client.interrupt().catch((error) => {
        logger.warn('Failed to send interrupt signal', { error: (error as Error).message });
        // Don't fail - the job might already be done
      });
    });
  }

  /**
   * Bound a control-plane call to ComfyUI.
   *
   * This module uses node-fetch v3, which dropped the `timeout` option and applies
   * no default of its own, so an unbounded call here waits forever rather than for
   * some long-but-finite interval. /system_stats and /free reach into the CUDA
   * driver (get_free_memory, get_cuda_health_status in server.py), which makes them
   * exactly the calls a wedged GPU can park, and the health monitor cannot cover for
   * them: it polls /queue, which touches no CUDA and keeps answering normally while
   * the driver is stuck. getQueueStatus and unloadModels also sit on the cancel
   * path, after readiness has been withdrawn — a hang there removes the worker from
   * the network with no error, no log and no recovery short of a restart.
   *
   * Deliberately NOT applied to queuePrompt or artifact upload: /prompt legitimately
   * blocks while a model loads, and an upload legitimately takes as long as the file
   * needs. Only the short status/control calls are bounded here.
   */
  private async fetchComfyApi(
    url: string,
    timeoutMs: number,
    init: Parameters<typeof fetch>[1] = {},
  ): Promise<Awaited<ReturnType<typeof fetch>>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal as AbortSignal });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Get the current ComfyUI queue status.
   * Returns the count of running and pending prompts.
   */
  async getQueueStatus(): Promise<{ running: number; pending: number }> {
    await this.connect();

    const url = new URL(this.config.comfyUrl);
    const queueUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/queue`;

    const response = await this.fetchComfyApi(queueUrl, COMFY_STATUS_TIMEOUT_MS);
    if (!response.ok) {
      throw new Error(`Failed to get queue status: ${response.status} ${response.statusText}`);
    }

    const data = await response.json() as {
      queue_running: Array<unknown>;
      queue_pending: Array<unknown>;
    };

    return {
      running: data.queue_running?.length || 0,
      pending: data.queue_pending?.length || 0,
    };
  }

  /**
   * GPU memory stats returned from ComfyUI /system_stats endpoint.
   */
  public static formatMemoryGB(bytes: number): string {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
  }

  /**
   * Fetch current GPU memory stats from ComfyUI.
   * Useful for troubleshooting OOM issues.
   */
  async getGPUMemoryStats(): Promise<{
    vramTotal: number;
    vramFree: number;
    vramUsed: number;
    vramUsedPercent: number;
    torchVramTotal: number;
    torchVramFree: number;
    deviceName: string;
  } | null> {
    try {
      await this.connect();
      const url = new URL(this.config.comfyUrl);
      const statsUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/system_stats`;

      const response = await this.fetchComfyApi(statsUrl, COMFY_STATUS_TIMEOUT_MS);
      if (!response.ok) {
        const text = await response.text().catch(() => 'unable to read response');
        logger.warn(`Failed to get system stats: ${response.status} - ${text.substring(0, 200)}`);
        return null;
      }

      let stats: {
        devices: Array<{
          name: string;
          vram_total: number;
          vram_free: number;
          torch_vram_total: number;
          torch_vram_free: number;
        }>;
      };

      try {
        stats = await response.json() as typeof stats;
      } catch (jsonError) {
        const text = await response.text().catch(() => 'unable to read response');
        logger.warn(`Failed to parse system stats JSON: ${text.substring(0, 200)}`);
        return null;
      }

      if (!stats.devices || stats.devices.length === 0) {
        return null;
      }

      const device = stats.devices[0];
      const vramUsed = device.vram_total - device.vram_free;
      const vramUsedPercent = (vramUsed / device.vram_total) * 100;

      return {
        vramTotal: device.vram_total,
        vramFree: device.vram_free,
        vramUsed,
        vramUsedPercent,
        torchVramTotal: device.torch_vram_total,
        torchVramFree: device.torch_vram_free,
        deviceName: device.name,
      };
    } catch (error) {
      logger.warn(`Failed to get GPU memory stats: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Check if CUDA health is degraded (e.g., pinned memory failure).
   * When degraded, the worker should restart to prevent cascading failures.
   * Returns null if unable to check (e.g., network error).
   */
  async checkCUDAHealth(): Promise<{
    healthy: boolean;
    degraded: boolean;
    cudaOperationsWorking: boolean | null;
    cudaError?: string;
  } | null> {
    try {
      await this.connect();
      const url = new URL(this.config.comfyUrl);
      const statsUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/system_stats`;

      const response = await this.fetchComfyApi(statsUrl, COMFY_STATUS_TIMEOUT_MS);
      if (!response.ok) {
        return null;
      }

      const stats = await response.json() as {
        cuda_health?: {
          healthy: boolean;
          degraded: boolean;
          cuda_operations_working: boolean | null;
          cuda_error?: string;
        };
      };

      if (!stats.cuda_health) {
        // Old ComfyUI version without CUDA health reporting
        return null;
      }

      return {
        healthy: stats.cuda_health.healthy,
        degraded: stats.cuda_health.degraded,
        cudaOperationsWorking: stats.cuda_health.cuda_operations_working,
        cudaError: stats.cuda_health.cuda_error,
      };
    } catch (error) {
      logger.warn(`Failed to check CUDA health: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Log current GPU memory state (useful for troubleshooting).
   */
  async logGPUMemoryState(context: string): Promise<void> {
    const stats = await this.getGPUMemoryStats();
    if (stats) {
      logger.info(`[GPU Memory @ ${context}] ${stats.deviceName}: ` +
        `${ComfySession.formatMemoryGB(stats.vramUsed)}/${ComfySession.formatMemoryGB(stats.vramTotal)} used ` +
        `(${stats.vramUsedPercent.toFixed(1)}%), ` +
        `${ComfySession.formatMemoryGB(stats.vramFree)} free, ` +
        `torch: ${ComfySession.formatMemoryGB(stats.torchVramFree)} free`);
    }
  }

  /**
   * Unload all models and free memory on the ComfyUI server.
   * This is useful after warmup jobs to prevent OOM when the first real job arrives.
   * Calls the /free endpoint with unload_models and free_memory flags.
   */
  async unloadModels(): Promise<void> {
    await this.connect();
    const url = new URL(this.config.comfyUrl);
    const freeUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/free`;

    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await this.fetchComfyApi(freeUrl, COMFY_FREE_TIMEOUT_MS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      });
    } catch (error) {
      // Best-effort, same as the non-OK branch below. This matters most on the
      // cancellation path, where the caller does not guard the call and the socket's
      // cancel handler has no catch of its own: a rejection here would surface as an
      // unhandled rejection rather than a failed cleanup. The drain check that
      // follows is what actually decides whether the GPU came back.
      logger.warn(`Failed to unload models: ${(error as Error).message}`);
      return;
    }

    if (!response.ok) {
      logger.warn(`Failed to unload models: ${response.status} ${response.statusText}`);
      // Don't throw - this is best-effort cleanup
      return;
    }

    logger.info('Models unloaded and memory freed on ComfyUI server');
  }

  /**
   * Clear all event listeners without closing the connection.
   * Call this after each job completes to prevent listener accumulation
   * when reusing a shared session across multiple jobs.
   */
  clearListeners() {
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];
  }

  close() {
    this.stopHealthMonitoring();
    this.clearListeners();
    this.client.close();
  }

  /**
   * Fetch all available model folder types from the ComfyUI server.
   * Returns an array of folder names (e.g., ["checkpoints", "vae", "loras"]).
   */
  async fetchModelFolders(): Promise<string[]> {
    await this.connect();
    const response = await this.client.fetchApi('/models');
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`ComfyUI API error (${response.status}): ${text.substring(0, 200)}`);
    }
    const folders: string[] = await response.json();
    return folders;
  }

  /**
   * Fetch all model filenames in a specific folder from the ComfyUI server.
   */
  async fetchModelsInFolder(folder: string): Promise<string[]> {
    await this.connect();
    const response = await this.client.fetchApi(`/models/${encodeURIComponent(folder)}`);
    if (!response.ok) {
      const text = await response.text();
      logger.warn(`Failed to fetch models in folder ${folder}: ${response.status} - ${text.substring(0, 200)}`);
      return [];
    }
    const models: string[] = await response.json();
    return models;
  }

  /**
   * Fetch all available models from the remote ComfyUI server.
   * Returns a map of folder -> model filenames.
   */
  async fetchAllRemoteModels(): Promise<RemoteModelInfo> {
    const folders = await this.fetchModelFolders();
    const result: RemoteModelInfo = { folders: new Map() };

    // Fetch models in parallel for each folder
    const folderPromises = folders.map(async (folder) => {
      const models = await this.fetchModelsInFolder(folder);
      return { folder, models };
    });

    const folderResults = await Promise.all(folderPromises);
    for (const { folder, models } of folderResults) {
      result.folders.set(folder, models);
    }

    return result;
  }

  /**
   * Check if a specific model file exists on the remote ComfyUI server.
   * @param folder The model folder (e.g., "checkpoints", "vae")
   * @param filename The model filename to check
   */
  async hasRemoteModel(folder: string, filename: string): Promise<boolean> {
    const models = await this.fetchModelsInFolder(folder);
    return models.some(m => m === filename || m.endsWith(`/${filename}`));
  }

}
