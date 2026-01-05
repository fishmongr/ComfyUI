import http from 'node:http';
import { logger } from './logger.js';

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

const HEALTH_CHECK_PORT = Number(process.env.HEALTH_CHECK_PORT) || 8000;
const ENABLE_HEALTH_CHECK = process.env.ENABLE_HEALTH_CHECK_ENDPOINTS !== '0';

/**
 * Create and start the health check HTTP server.
 * Used by container orchestrators (Salad, Kubernetes) to verify worker health.
 *
 * Health check logic:
 * - /startup: Passes once initial setup is complete (startupComplete && (connected || downloading))
 * - /liveness: Fails if ComfyUI has crashed (comfyCrashed), triggering container restart
 * - /readiness: Passes if ready to accept jobs (connected, comfy healthy, not downloading)
 * - /health: Always returns current status (for debugging)
 */
export function startHealthServer(getStatus: HealthStatusGetter): http.Server | null {
  if (!ENABLE_HEALTH_CHECK) {
    logger.info('Health check endpoints disabled');
    return null;
  }

  const server = http.createServer((req, res) => {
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

  server.listen(HEALTH_CHECK_PORT, () => {
    logger.info(`Health check server running on port ${HEALTH_CHECK_PORT}`);
  });

  server.on('error', (err) => {
    logger.warn('Health check server error', { error: err.message });
  });

  return server;
}

