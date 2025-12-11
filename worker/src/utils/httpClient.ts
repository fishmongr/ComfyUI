/**
 * Shared HTTP client configuration for the worker.
 *
 * Handles:
 * - Self-signed certificate acceptance in local environment
 * - Consistent timeout and retry behavior
 */

import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import https from 'node:https';

/**
 * HTTPS agent that accepts self-signed certificates.
 * Used only in local development environment.
 */
export const insecureHttpsAgent = new https.Agent({
  rejectUnauthorized: false,
});

/**
 * Check if we're running in local environment based on SOGNI_ENV.
 */
export function isLocalEnv(): boolean {
  return process.env.SOGNI_ENV === 'local';
}

/**
 * Get the appropriate HTTPS agent based on environment.
 * Returns an insecure agent for local env, undefined otherwise.
 */
export function getHttpsAgent(): https.Agent | undefined {
  return isLocalEnv() ? insecureHttpsAgent : undefined;
}

/**
 * Create an axios instance configured for the current environment.
 * Automatically handles self-signed certificates in local mode.
 */
export function createHttpClient(baseConfig: AxiosRequestConfig = {}): AxiosInstance {
  const instance = axios.create({
    ...baseConfig,
    timeout: baseConfig.timeout ?? 30000,
  });

  // Add request interceptor to set httpsAgent dynamically based on environment
  // This ensures the agent is checked at request time, not module load time
  instance.interceptors.request.use((config) => {
    const httpsAgent = getHttpsAgent();
    if (httpsAgent && !config.httpsAgent) {
      config.httpsAgent = httpsAgent;
    }
    return config;
  });

  return instance;
}

/**
 * Default HTTP client instance.
 * Use this for most HTTP requests in the worker.
 */
export const httpClient = createHttpClient();

/**
 * Merge axios config with the appropriate HTTPS agent for the environment.
 * Use this when you need to pass custom config to axios directly.
 */
export function withHttpsAgent<T extends AxiosRequestConfig>(config: T): T {
  const httpsAgent = getHttpsAgent();
  if (httpsAgent) {
    return { ...config, httpsAgent };
  }
  return config;
}

