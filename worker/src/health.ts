import http from 'node:http';
import { logger } from './logger.js';

export interface HealthStatus {
  sogniSocketConnected: boolean;
  isDownloadingModel: boolean | string;
  comfyConnected: boolean;
  activeJob: boolean;
  startupComplete: boolean;
}

export type HealthStatusGetter = () => HealthStatus;

const HEALTH_CHECK_PORT = Number(process.env.HEALTH_CHECK_PORT) || 8000;
const ENABLE_HEALTH_CHECK = process.env.ENABLE_HEALTH_CHECK_ENDPOINTS !== '0';

/**
 * Create and start the health check HTTP server.
 * Used by container orchestrators (Salad, Kubernetes) to verify worker health.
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
      const alive = status.sogniSocketConnected || status.isDownloadingModel;
      if (alive) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', ...status }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'unhealthy', ...status }));
      }
    } else if (req.url === '/health' || req.url === '/') {
      // Generic health endpoint
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', ...status }));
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

