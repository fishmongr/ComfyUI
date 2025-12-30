import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@stable-canvas/comfyui-client';
import WebSocket from 'ws';
import fetch from 'node-fetch';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';

export interface PreviewData {
  buffer: Buffer;
  mimeType: string;
  step: number;
  maxSteps: number;
}

export interface PromptHandlers {
  onProgress?: (data: { value: number; max: number }) => void;
  onPreview?: (data: PreviewData) => void;
  onStatus?: (status: string) => void;
  onError?: (error: Error) => void;
  onSuccess?: () => void;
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

export class ComfySession {
  private readonly client: Client;
  private connected = false;
  private unsubscribers: Array<() => void> = [];

  // Track current progress for correlating preview images
  private currentStep = 0;
  private maxSteps = 0;

  constructor(private readonly config: WorkerConfig, private readonly clientId = randomUUID()) {
    const url = new URL(this.config.comfyUrl);
    this.client = new Client({
      api_host: url.host,
      api_base: url.pathname.replace(/\/$/, ''),
      clientId: this.clientId,
      ssl: url.protocol === 'https:',
      WebSocket,
      fetch,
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
        return;
      } catch (err) {
        lastError = err as Error;
        console.warn(`WebSocket connection attempt failed (timeout: ${timeout_ms}ms), retrying...`);
      }
    }
    throw lastError ?? new Error('WebSocket connection failed');
  }

  async queuePrompt(prompt: Record<string, unknown>) {
    await this.connect();

    // Use native fetch to capture full error response body
    // (client.fetchApi throws on non-2xx before we can read the body)
    const url = new URL(this.config.comfyUrl);
    const promptUrl = `${url.origin}${url.pathname.replace(/\/$/, '')}/prompt`;

    // Set preview_method to "none" to reduce memory usage and prevent OOM
    // This is especially important for RTX 5090s with large models
    const extraData = { preview_method: 'none' };

    console.log(`[DEBUG] Queueing ComfyUI prompt to ${promptUrl}`);
    console.log(`[DEBUG] Prompt keys: ${Object.keys(prompt).length}`);

    // Log the actual workflow dimensions being sent
    const workflowKeys = Object.keys(prompt);
    for (const key of workflowKeys.slice(0, 5)) { // Log first 5 nodes to avoid spam
      const node = prompt[key];
      if (node && typeof node === 'object' && 'class_type' in node && 'inputs' in node) {
        if (node.class_type === 'EmptySD3LatentImage') {
          console.log(`[DEBUG] EmptySD3LatentImage node ${key} inputs: ${JSON.stringify(node.inputs)}`);
        }
      }
    }

    const response = await fetch(promptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, client_id: this.clientId, extra_data: extraData }),
    });

    console.log(`[DEBUG] ComfyUI response status: ${response.status} ${response.statusText}`);

    if (!response.ok) {
      const text = await response.text();
      console.log(`[DEBUG] ComfyUI error response: ${text.substring(0, 1000)}`);
    } else {
      try {
        const data = await response.json() as any;
        console.log(`[DEBUG] ComfyUI success response: prompt_id=${data.prompt_id}`);
        if (data.error) {
          console.log(`[DEBUG] ComfyUI reported error: ${JSON.stringify(data.error)}`);
        }
      } catch (e) {
        console.log(`[DEBUG] Could not parse ComfyUI response JSON`);
      }
    }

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
      const text = await response.text().catch(() => 'unable to read response');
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

      const error = new Error(errorMessage);

      // Attach node_errors for detailed node-level error info
      if (data.node_errors && Object.keys(data.node_errors).length > 0) {
        (error as any).node_errors = data.node_errors;
      }

      // Attach the full error response for debugging
      if (data.error) {
        (error as any).comfyError = data.error;
      }

      throw error;
    }

    if (!data.prompt_id) {
      throw new Error('ComfyUI did not return a prompt_id');
    }

    return data.prompt_id;
  }

  watchPrompt(promptId: string, handlers: PromptHandlers) {
    // Reset step tracking for new prompt
    this.currentStep = 0;
    this.maxSteps = 0;

    if (handlers.onProgress) {
      const unsub = this.client.on('progress', (payload) => {
        if (payload.prompt_id === promptId) {
          this.currentStep = payload.value;
          this.maxSteps = payload.max;
          handlers.onProgress?.({ value: payload.value, max: payload.max });
        }
      });
      this.unsubscribers.push(unsub);
    }

    // Handle preview images from ComfyUI WebSocket
    if (handlers.onPreview && this.config.enablePreviewStreaming) {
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
  }

  async collectArtifacts(promptId: string): Promise<ComfyArtifact[]> {
    console.log(`[DEBUG] Collecting artifacts for prompt ${promptId}`);
    const response = await this.client.fetchApi(`/history/${promptId}`);
    if (!response.ok) {
      const text = await response.text();
      console.log(`[DEBUG] History API error: ${text.substring(0, 500)}`);
      throw new Error(`ComfyUI API error (${response.status}): ${text.substring(0, 200)}`);
    }
    const history = await response.json();
    console.log(`[DEBUG] History response keys: ${Object.keys(history).length}`);
    const record = history[promptId];
    if (!record) {
      console.log(`[DEBUG] Available history keys: ${Object.keys(history).slice(0, 5)}`);
      throw new Error(`No Comfy history found for prompt ${promptId}`);
    }
    console.log(`[DEBUG] Job record status: ${record.status}`);
    if (record.outputs) {
      console.log(`[DEBUG] Job outputs keys: ${Object.keys(record.outputs)}`);
    }
    const artifacts: ComfyArtifact[] = [];
    const outputs = record.outputs || {};
    Object.entries(outputs).forEach(([nodeId, output]) => {
      const payload = output as any;
      const buckets = ['videos', 'files', 'images'];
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
   * Supports images and videos for different workflow types.
   * Returns the filename that can be used in workflows.
   *
   * @param buffer - File content
   * @param filename - Original filename (used for extension detection)
   * @param type - 'image' or 'video' (determines which endpoint to use)
   */
  async uploadAsset(buffer: Buffer, filename: string, type: 'image' | 'video' = 'image'): Promise<string> {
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

      const response = await fetch(statsUrl);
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

    const response = await fetch(freeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    });

    if (!response.ok) {
      logger.warn(`Failed to unload models: ${response.status} ${response.statusText}`);
      // Don't throw - this is best-effort cleanup
      return;
    }

    logger.info('Models unloaded and memory freed on ComfyUI server');
  }

  close() {
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];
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

