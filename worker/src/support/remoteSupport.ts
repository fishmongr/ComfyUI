import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

import type { HardwareInfo } from '../hardware.js';
import type { WorkerActivitySnapshot } from './activityGate.js';
import {
  isManagedUpgradeTarget,
  type ManagedUpgradeTarget,
} from './managedUpgrade.js';

const execFileAsync = promisify(execFile);

export const REMOTE_SUPPORT_PROTOCOL_VERSION = 2;
export const REMOTE_SUPPORT_LOG_FILES = [
  '/data/support/runtime.log.1',
  '/data/support/runtime.log',
] as const;

const MAX_REQUEST_AGE_MS = 30_000;
const MAX_QUERY_LENGTH = 120;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 8 * 1024;
const MAX_LOG_RESPONSE_BYTES = 192 * 1024;
const MAX_LOG_SCAN_BYTES = 2 * 1024 * 1024;
const NVIDIA_SMI_TIMEOUT_MS = 5_000;
const MAX_REPLAY_RESPONSES = 256;
const REPLAY_RESPONSE_TTL_MS = 5 * 60_000;

export type RemoteSupportOperation = 'snapshot' | 'logs.query' | 'upgrade';

export interface RemoteSupportRequest {
  requestId: string;
  operation: RemoteSupportOperation;
  issuedAt: number;
  expiresAt: number;
  params?: Record<string, unknown>;
}

export interface RemoteSupportContext {
  workerId: string;
  workerVersion: string;
  hardwareInfo: HardwareInfo | null;
  health: Record<string, boolean | string>;
  activeJobIds: readonly string[];
  activeActivityCount: number;
  backgroundDownloadCount: number;
  workflowCount: number;
  loraCount: number;
  requestManagedUpgrade?: (target: ManagedUpgradeTarget) => boolean;
}

export interface RemoteSupportResponse {
  requestId: string;
  operation: RemoteSupportOperation;
  ok: boolean;
  timestamp: number;
  result?: Record<string, unknown>;
  error?: string;
}

let activeRequest = false;
const completedResponses = new Map<string, { completedAt: number; response: RemoteSupportResponse }>();

export function getRemoteSupportCapabilities(): Record<string, unknown> {
  return {
    enabled: true,
    protocolVersion: REMOTE_SUPPORT_PROTOCOL_VERSION,
    operations: ['snapshot', 'logs.query', 'upgrade'],
    maxLogLines: MAX_LOG_LINES,
    maxLogResponseBytes: MAX_LOG_RESPONSE_BYTES,
    onDemandOnly: true,
    logResponsesRedacted: true,
    managedUpgrade: true,
  };
}

function numberParam(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function stringParam(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function redactSupportLogLine(rawLine: string): string {
  return rawLine
    .replace(/\x1B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    // Authorization and cookie headers can contain spaces, commas, and several
    // credentials. Redact the rest of that log line instead of trying to
    // identify only the first token.
    .replace(/\b((?:proxy[-_ ]?)?authorization|set[-_ ]?cookie|cookie)\s*[:=]\s*.*$/gi, '$1=[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]')
    .replace(
      /((?:api[-_ ]?key|access[-_ ]?key(?:[-_ ]?id)?|private[-_ ]?key|authorization|cookie|password|secret|signature|credential|access[-_ ]?token|refresh[-_ ]?token)["']?\s*[:=]\s*["']?)([^&"'\s,}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/(\bhttps?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(
      /([?&][^=\s&]*(?:token|signature|credential|key|secret|password)[^=\s&]*=)[^&\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /("(?:prompt|negativePrompt|negative_prompt|positivePrompt|positive_prompt)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      '$1"[REDACTED]"',
    )
    .replace(
      /((?:prompt|negativePrompt|negative_prompt|positivePrompt|positive_prompt)\s*=\s*)"(?:\\.|[^"\\])*"/gi,
      '$1"[REDACTED]"',
    )
    .replace(
      /((?:prompt|negativePrompt|negative_prompt|positivePrompt|positive_prompt)\s*[:=]\s*)(?!["'])\S.*$/gi,
      '$1[REDACTED]',
    );
}

function readBoundedLogFile(filePath: string, maxBytes: number): string {
  let descriptor: number | undefined;
  try {
    const stats = fs.statSync(filePath);
    const bytesToRead = Math.min(stats.size, maxBytes);
    if (bytesToRead <= 0) return '';

    descriptor = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(bytesToRead);
    fs.readSync(descriptor, buffer, 0, bytesToRead, stats.size - bytesToRead);
    const text = buffer.toString('utf8');
    return stats.size > bytesToRead ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export function queryRuntimeLogs(
  params: Record<string, unknown> = {},
  logFiles: readonly string[] = REMOTE_SUPPORT_LOG_FILES,
): Record<string, unknown> {
  const query = stringParam(params.query, MAX_QUERY_LENGTH).toLowerCase();
  const level = stringParam(params.level, 16).toUpperCase();
  const offset = numberParam(params.offset, 0, 0, 1_000_000);
  const limit = numberParam(params.limit, 100, 1, MAX_LOG_LINES);
  const perFileBudget = Math.floor(MAX_LOG_SCAN_BYTES / Math.max(logFiles.length, 1));

  const allLines = logFiles
    .map((file) => readBoundedLogFile(file, perFileBudget))
    .filter(Boolean)
    .join('\n')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.length > MAX_LOG_LINE_CHARS
      ? `${line.slice(0, MAX_LOG_LINE_CHARS)} [TRUNCATED]`
      : line)
    .map(redactSupportLogLine)
    .filter((line) => !query || line.toLowerCase().includes(query))
    .filter((line) => !level || line.toUpperCase().includes(`[${level}]`));

  const newestFirst = allLines.reverse();
  const selected = newestFirst.slice(offset, offset + limit);
  const bounded: string[] = [];
  let responseBytes = 0;

  for (const line of selected) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (responseBytes + lineBytes > MAX_LOG_RESPONSE_BYTES) break;
    bounded.push(line);
    responseBytes += lineBytes;
  }

  return {
    lines: bounded.reverse(),
    offset,
    nextOffset: offset + bounded.length,
    hasMore: offset + bounded.length < newestFirst.length,
    matchedLines: newestFirst.length,
    query: query || null,
    level: level || null,
    truncatedByResponseLimit: bounded.length < selected.length,
  };
}

function collectDisk(path: string): Record<string, unknown> {
  try {
    const stats = fs.statfsSync(path);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    return {
      path,
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      usedPercent: totalBytes > 0 ? Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1)) : null,
    };
  } catch (error) {
    return { path, error: error instanceof Error ? error.message.slice(0, 200) : 'unavailable' };
  }
}

async function collectGpu(): Promise<Record<string, unknown>> {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=index,name,driver_version,temperature.gpu,utilization.gpu,memory.used,memory.free,memory.total,power.draw',
      '--format=csv,noheader,nounits',
    ], {
      encoding: 'utf8',
      timeout: NVIDIA_SMI_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });

    const gpus = stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [index, name, driverVersion, temperatureC, utilizationPercent, memoryUsedMiB, memoryFreeMiB, memoryTotalMiB, powerDrawW] = line.split(',').map((part) => part.trim());
      return {
        index: Number(index),
        name,
        driverVersion,
        temperatureC: Number(temperatureC),
        utilizationPercent: Number(utilizationPercent),
        memoryUsedMiB: Number(memoryUsedMiB),
        memoryFreeMiB: Number(memoryFreeMiB),
        memoryTotalMiB: Number(memoryTotalMiB),
        powerDrawW: Number(powerDrawW),
      };
    });
    return { available: true, gpus };
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message.slice(0, 200) : 'nvidia-smi unavailable',
    };
  }
}

export async function collectRemoteSupportHealth(
  health: Record<string, boolean | string>,
  activity: WorkerActivitySnapshot,
  managedUpgradeAvailable: boolean,
): Promise<Record<string, unknown>> {
  const memory = process.memoryUsage();
  return {
    protocolVersion: REMOTE_SUPPORT_PROTOCOL_VERSION,
    capturedAt: Date.now(),
    health,
    activeJob: activity.activeJobIds.length > 0,
    managedUpgradeAvailable: managedUpgradeAvailable && !activity.draining,
    processUptimeSeconds: Math.floor(process.uptime()),
    processRssBytes: memory.rss,
    systemTotalMemoryBytes: os.totalmem(),
    systemFreeMemoryBytes: os.freemem(),
    gpu: await collectGpu(),
    disks: ['/data', '/data-models'].map(collectDisk),
  };
}

const SAFE_ENV_KEYS = [
  'COMFY_ATTENTION',
  'COMFY_ENABLE_PREVIEWS',
  'COMFY_LOG_LEVEL',
  'CUDA_VISIBLE_DEVICES',
  'GPU_COUNT',
  'GPU_INDEX',
  'MAX_MODEL_FOLDER_SIZE_GB',
  'MIN_FREE_DISK_GB',
  'PYTORCH_CUDA_ALLOC_CONF',
  'SOGNI_ENV',
  'SOGNI_WORKER_TYPE',
  'TORCH_COMPILE',
  'WAN_LOG_LEVEL',
  'WAN_WORKFLOW_GROUP',
] as const;

function collectSafeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    SAFE_ENV_KEYS.flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value.slice(0, 512)]];
    }),
  );
}

async function collectSnapshot(context: RemoteSupportContext): Promise<Record<string, unknown>> {
  const memory = process.memoryUsage();
  return {
    protocolVersion: REMOTE_SUPPORT_PROTOCOL_VERSION,
    capturedAt: Date.now(),
    worker: {
      id: context.workerId,
      version: context.workerVersion,
      hardware: context.hardwareInfo ? {
        gpuBrand: context.hardwareInfo.gpuBrand,
        vram: context.hardwareInfo.vram,
        ram: context.hardwareInfo.ram,
        nvidiaDriverVersion: context.hardwareInfo.nvidiaDriverVersion,
        nvidiaCudaVersion: context.hardwareInfo.nvidiaCudaVersion,
        platform: context.hardwareInfo.useragent,
      } : null,
      health: context.health,
      activeJobIds: [...context.activeJobIds],
      activeActivityCount: context.activeActivityCount,
      backgroundDownloadCount: context.backgroundDownloadCount,
      workflowCount: context.workflowCount,
      loraCount: context.loraCount,
    },
    process: {
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
      },
    },
    system: {
      platform: process.platform,
      release: os.release(),
      uptimeSeconds: Math.floor(os.uptime()),
      loadAverage: os.loadavg(),
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
    },
    gpu: await collectGpu(),
    disks: ['/data', '/data-models', '/tmp'].map(collectDisk),
    environment: collectSafeEnvironment(),
  };
}

type RequestValidationError = 'invalid' | 'unsupported' | 'unavailable';

function validateRequest(request: RemoteSupportRequest): RequestValidationError | null {
  const now = Date.now();
  if (!request || typeof request !== 'object') return 'invalid';
  if (!/^[A-Za-z0-9-]{16,80}$/.test(request.requestId || '')) return 'invalid';
  if (!['snapshot', 'logs.query', 'upgrade'].includes(request.operation)) return 'unsupported';
  if (!Number.isFinite(request.issuedAt) || !Number.isFinite(request.expiresAt)) return 'invalid';
  if (request.issuedAt > now + 5_000 || now - request.issuedAt > MAX_REQUEST_AGE_MS) return 'invalid';
  if (request.expiresAt < now || request.expiresAt - request.issuedAt > MAX_REQUEST_AGE_MS) return 'invalid';
  if (activeRequest) return 'unavailable';
  return null;
}

function recognizedOperation(request: RemoteSupportRequest): RemoteSupportOperation {
  return request?.operation === 'logs.query' || request?.operation === 'upgrade'
    ? request.operation
    : 'snapshot';
}

function publicError(error: RequestValidationError | 'failed'): string {
  if (error === 'unsupported') return 'Unsupported support operation';
  if (error === 'unavailable') return 'Support operation temporarily unavailable';
  if (error === 'failed') return 'Support operation failed';
  return 'Invalid support request';
}

function cachedResponse(requestId: string | undefined): RemoteSupportResponse | null {
  const now = Date.now();
  for (const [id, cached] of completedResponses) {
    if (now - cached.completedAt > REPLAY_RESPONSE_TTL_MS) completedResponses.delete(id);
  }
  if (!requestId) return null;
  return completedResponses.get(requestId)?.response || null;
}

function rememberResponse(response: RemoteSupportResponse): RemoteSupportResponse {
  completedResponses.set(response.requestId, { completedAt: Date.now(), response });
  while (completedResponses.size > MAX_REPLAY_RESPONSES) {
    const oldest = completedResponses.keys().next().value as string | undefined;
    if (!oldest) break;
    completedResponses.delete(oldest);
  }
  return response;
}

export async function handleRemoteSupportRequest(
  request: RemoteSupportRequest,
  context: RemoteSupportContext,
): Promise<RemoteSupportResponse> {
  const replay = cachedResponse(request?.requestId);
  if (replay) return replay;

  const error = validateRequest(request);
  if (error) {
    const response = {
      requestId: typeof request?.requestId === 'string' ? request.requestId.slice(0, 80) : 'invalid',
      operation: recognizedOperation(request),
      ok: false,
      timestamp: Date.now(),
      error: publicError(error),
    };
    return error === 'unavailable' ? response : rememberResponse(response);
  }

  activeRequest = true;
  try {
    let result: Record<string, unknown>;
    if (request.operation === 'snapshot') {
      result = await collectSnapshot(context);
    } else if (request.operation === 'logs.query') {
      result = queryRuntimeLogs(request.params);
    } else {
      const target = {
        requestId: request.requestId,
        targetVersion: request.params?.targetVersion,
        targetDigest: request.params?.targetDigest,
      };
      if (!isManagedUpgradeTarget(target)) throw new Error('invalid-target');
      if (!context.requestManagedUpgrade?.(target)) throw new Error('unavailable');
      result = {
        accepted: true,
        state: 'requested',
      };
    }
    return rememberResponse({
      requestId: request.requestId,
      operation: request.operation,
      ok: true,
      timestamp: Date.now(),
      result,
    });
  } catch (caught) {
    return rememberResponse({
      requestId: request.requestId,
      operation: request.operation,
      ok: false,
      timestamp: Date.now(),
      error: caught instanceof Error && caught.message === 'invalid-target'
        ? publicError('invalid')
        : caught instanceof Error && caught.message === 'unavailable'
          ? publicError('unavailable')
          : publicError('failed'),
    });
  } finally {
    activeRequest = false;
  }
}
