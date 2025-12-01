import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import axios from 'axios';
import { WorkerConfig } from '../config.js';
import { logger } from '../logger.js';
import { SogniJobPayload, WorkflowId } from '../types.js';

export interface SogniClientEvents {
  job: (payload: SogniJobPayload) => void;
  cancel: (payload: { jobID: string }) => void;
  config: (payload: Record<string, unknown>) => void;
  open: () => void;
  close: () => void;
}

type EventKeys = keyof SogniClientEvents;

export class SogniClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private readonly headers: Record<string, string>;
  private readonly workerId: string;

  constructor(private readonly config: WorkerConfig, workerId?: string) {
    super();
    this.workerId = workerId || randomUUID().toUpperCase();
    this.headers = {
      'app-id': this.workerId,
      'client-type': 'worker',
      'user-agent': `WanWorker/0.1 (${process.env.HOSTNAME || 'local'})`,
      'api-key': this.config.apiKey,
      'nft-token-id': this.config.nftTokenId,
      'worker-type': this.config.workerType,
    };
  }

  override on<T extends EventKeys>(event: T, listener: SogniClientEvents[T]): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  async start(): Promise<void> {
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
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  send(type: string, payload: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.warn(`Cannot send ${type}, socket not open`);
      return;
    }
    const envelope = {
      type,
      data: Buffer.from(JSON.stringify(payload)).toString('base64'),
    };
    this.ws.send(JSON.stringify(envelope));
  }

  jobStarted(jobId: string, imageId?: string) {
    this.send('jobState', { type: 'jobStarted', jobID: jobId, imgID: imageId });
  }

  jobProgress(jobId: string, progress: { value: number; max: number }) {
    this.send('jobProgress', {
      jobID: jobId,
      value: progress.value,
      max: progress.max,
    });
  }

  jobCompleted(jobId: string) {
    this.send('jobState', { type: 'jobCompleted', jobID: jobId });
  }

  jobResult(payload: Record<string, unknown>) {
    this.send('jobResult', payload);
  }

  jobError(payload: Record<string, unknown>) {
    this.send('jobError', payload);
  }

  /**
   * Send a job error with standard fields.
   */
  sendJobError(jobId: string, imageId: string | undefined, details: {
    error: string;
    error_message: string;
    isFromWorker: boolean;
  }) {
    this.send('jobError', {
      jobID: jobId,
      imgID: imageId || null,
      ...details,
    });
  }

  /**
   * Notify Sogni of workflow availability changes.
   * Similar to workerModelsChange in the Flux worker.
   */
  sendWorkerWorkflowsChange(payload: { added?: WorkflowId[]; removed?: WorkflowId[] }) {
    this.send('workerWorkflowsChange', payload);
  }

  private connect() {
    this.ws = new WebSocket(this.config.sogniHosts.socket, {
      headers: this.headers,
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
        // Outer envelope is base64 encoded
        const envelope = JSON.parse(Buffer.from(rawStr, 'base64').toString('utf-8'));
        // Inner data is also base64 encoded
        const payload = JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf-8'));
        this.dispatch(envelope.type, payload);
      } catch (error) {
        // Only log if it looks like it should be a valid message (starts with base64 chars)
        const rawStr = raw.toString();
        if (rawStr && /^[A-Za-z0-9+/=]/.test(rawStr)) {
          logger.debug('Failed to parse Sogni message', { error: (error as Error).message });
        }
      }
    });

    this.ws.on('error', (err) => {
      logger.warn('Sogni socket error', { error: err.message });
    });

    this.ws.on('close', () => {
      logger.warn('Sogni socket closed');
      this.emit('close');
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.scheduleReconnect();
    });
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
      case 'jobCancel':
        this.emit('cancel', payload as { jobID: string });
        break;
      case 'config':
        this.emit('config', payload);
        break;
      default:
        logger.debug(`Unhandled Sogni event: ${type}`);
    }
  }

  private async validateClientKey(retry = 0): Promise<void> {
    try {
      await axios.post(
        `${this.config.sogniHosts.socketApi}/v1/client/key`,
        this.config.apiKey,
        { headers: { 'Content-Type': 'text/plain' } },
      );
      logger.info('Validated Sogni client key');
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
}

