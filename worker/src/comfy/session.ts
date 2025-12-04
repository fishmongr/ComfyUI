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
  path: string;
  mimeType?: string;
  nodeId: string;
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
    const response = await this.client.queuePrompt(0, { prompt, workflow: null });
    if ('error' in response) {
      const error = new Error(response.error ?? 'Comfy queue error');
      // Attach node_errors if present
      if ('node_errors' in response) {
        (error as any).node_errors = (response as any).node_errors;
      }
      throw error;
    }
    return response.prompt_id;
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
    const response = await this.client.fetchApi(`/history/${promptId}`);
    const history = await response.json();
    const record = history[promptId];
    if (!record) {
      throw new Error(`No Comfy history found for prompt ${promptId}`);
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
          const resolved = this.resolveOutputPath(item);
          if (resolved) {
            artifacts.push({ path: resolved, nodeId, mimeType: item?.mime });
          }
        }
      });
    });
    return artifacts;
  }

  async interrupt() {
    await this.client.interrupt();
  }

  close() {
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];
    this.client.close();
  }

  private resolveOutputPath(item: any) {
    const filename = item?.filename;
    const type = item?.type || 'output';
    if (!filename) {
      return null;
    }
    const subfolder = item?.subfolder || type;
    return path.resolve(process.cwd(), 'output', subfolder, filename);
  }
}

