import http from 'node:http';
import { logger } from './logger.js';
import { CONTROL_TOKEN_HEADER, type WorkerControl } from './support/workerControl.js';

export interface HealthStatus {
  sogniSocketConnected: boolean;
  isDownloadingModel: boolean | string;
  comfyConnected: boolean;
  comfyHealthy: boolean;
  comfyCrashed: boolean;
  activeJob: boolean;
  startupComplete: boolean;
}

export type HealthStatusGetter = () => HealthStatus;

export const DEFAULT_HEALTH_CHECK_PORT = 8000;
const HEALTH_CHECK_PORT = Number(process.env.HEALTH_CHECK_PORT) || DEFAULT_HEALTH_CHECK_PORT;
const ENABLE_HEALTH_CHECK = process.env.ENABLE_HEALTH_CHECK_ENDPOINTS !== '0';

/**
 * Address the health/control server binds.
 *
 * Container orchestrators (Salad, Kubernetes) probe the Docker worker over the
 * pod network, so Linux keeps the historical bind-everything default. A native
 * macOS worker is probed only by a coordinator on the same machine and must not
 * expose its control endpoints on the LAN, so it binds loopback. HEALTH_BIND
 * overrides both.
 */
export function resolveHealthBindHost(
  raw: string | undefined = process.env.HEALTH_BIND,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const value = (raw ?? '').trim();
  if (value !== '') return value;
  return platform === 'darwin' ? '127.0.0.1' : undefined;
}

export interface HealthServerOptions {
  /** Defaults to HEALTH_CHECK_PORT (8000). 0 picks a free port (tests). */
  port?: number;
  /** Defaults to resolveHealthBindHost(). */
  host?: string;
  /** Mounts the local control API under /control when provided. */
  control?: WorkerControl;
  /** Defaults to ENABLE_HEALTH_CHECK_ENDPOINTS !== '0'. */
  enabled?: boolean;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Local control API for a host-side coordinator (Sogni Studio Pro).
 *
 *   GET  /control/status  -> current control status, unauthenticated
 *   POST /control/pause   -> hold job readiness; requires X-Sogni-Control-Token
 *   POST /control/resume  -> release the hold; requires X-Sogni-Control-Token
 *
 * Returns false when the path is not a control route.
 */
function handleControlRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  control: WorkerControl | undefined,
): boolean {
  if (pathname !== '/control/status' && pathname !== '/control/pause' && pathname !== '/control/resume') {
    return false;
  }
  if (!control) {
    sendJson(res, 404, { error: 'control API not available' });
    return true;
  }

  if (pathname === '/control/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return true;
    }
    sendJson(res, 200, control.status());
    return true;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return true;
  }

  const authorization = control.authorize(req.headers[CONTROL_TOKEN_HEADER]);
  if (authorization === 'unavailable') {
    sendJson(res, 503, { error: 'control token unavailable' });
    return true;
  }
  if (authorization === 'unauthorized') {
    sendJson(res, 401, { error: 'unauthorized' });
    return true;
  }

  sendJson(res, 200, pathname === '/control/pause' ? control.pause() : control.resume());
  return true;
}

/**
 * Create and start the health check HTTP server.
 * Used by container orchestrators (Salad, Kubernetes) to verify worker health.
 *
 * Health check logic:
 * - /startup: Passes once initial setup is complete (startupComplete && (connected || downloading))
 * - /liveness: Fails if ComfyUI has crashed (comfyCrashed), triggering container restart
 * - /readiness: Passes if ready to accept jobs (connected, comfy healthy, not downloading)
 * - /health: Always returns current status (for debugging)
 * - /control/*: Local control API (see handleControlRequest)
 */
export function startHealthServer(
  getStatus: HealthStatusGetter,
  options: HealthServerOptions = {},
): http.Server | null {
  const enabled = options.enabled ?? ENABLE_HEALTH_CHECK;
  if (!enabled) {
    logger.info('Health check endpoints disabled');
    return null;
  }

  const port = options.port ?? HEALTH_CHECK_PORT;
  const host = options.host ?? resolveHealthBindHost();
  const control = options.control;

  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (handleControlRequest(req, res, pathname, control)) {
      return;
    }

    const status = getStatus();

    if (req.url === '/startup') {
      // Startup probe - check if worker has completed initial setup
      const ready = status.startupComplete && (status.sogniSocketConnected || status.isDownloadingModel);
      if (ready) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', ...status }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'starting', ...status }));
      }
    } else if (req.url === '/liveness') {
      // Liveness probe - check if worker is still functioning
      // CRITICAL: If ComfyUI has crashed, fail the liveness check to trigger container restart
      // This ensures we don't sit idle waiting for timeouts when ComfyUI is dead
      if (status.comfyCrashed) {
        logger.error('Liveness check failed: ComfyUI has crashed');
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'crashed', reason: 'ComfyUI crashed', ...status }));
        return;
      }

      // Also fail if ComfyUI is not healthy and we're not downloading models
      // (during model downloads, ComfyUI may not be responsive)
      if (!status.comfyHealthy && !status.isDownloadingModel && status.startupComplete) {
        logger.warn('Liveness check degraded: ComfyUI not healthy');
        // Don't fail immediately - give some grace period (handled by health check retries)
      }

      const alive = status.sogniSocketConnected || status.isDownloadingModel;
      if (alive && !status.comfyCrashed) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', ...status }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'unhealthy', ...status }));
      }
    } else if (req.url === '/readiness') {
      // Readiness probe - check if worker is ready to accept new jobs
      // Must be connected to Sogni, ComfyUI must be healthy, and not downloading
      const ready = status.sogniSocketConnected &&
                    status.comfyHealthy &&
                    !status.comfyCrashed &&
                    !status.isDownloadingModel;
      if (ready) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready', ...status }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'not_ready', ...status }));
      }
    } else if (req.url === '/health' || req.url === '/') {
      // Generic health endpoint - always returns current status
      const overall = status.comfyCrashed ? 'crashed' :
                     !status.comfyHealthy ? 'degraded' : 'ok';
      res.writeHead(status.comfyCrashed ? 503 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: overall, ...status }));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  });

  const onListening = () => {
    const address = server.address();
    const boundPort = address && typeof address === 'object' ? address.port : port;
    const boundHost = address && typeof address === 'object' ? address.address : (host ?? 'all interfaces');
    logger.info(
      `Health check server running on ${boundHost}:${boundPort}` +
      (control ? ' (local control API mounted at /control)' : ''),
    );
  };
  if (host !== undefined) {
    server.listen(port, host, onListening);
  } else {
    server.listen(port, onListening);
  }

  server.on('error', (err) => {
    logger.warn('Health check server error', { error: err.message });
  });

  return server;
}
