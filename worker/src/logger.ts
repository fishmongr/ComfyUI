const levels = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = (typeof levels)[number];

const envLevel = (process.env.COMFY_LOG_LEVEL || process.env.WAN_LOG_LEVEL || 'info').toLowerCase();
const minLevelIndex = Math.max(levels.indexOf(envLevel as LogLevel), 0);

// ANSI color codes for log levels
const colors = {
  debug: '\x1b[36m',   // Cyan
  info: '\x1b[32m',    // Green
  warn: '\x1b[33m',    // Yellow
  error: '\x1b[31m',   // Red
  reset: '\x1b[0m',    // Reset
  gray: '\x1b[90m',    // Gray for timestamp
  bold: '\x1b[1m',     // Bold
};

function log(level: LogLevel, message: string, meta?: Record<string, unknown>) {
  if (levels.indexOf(level) < minLevelIndex) {
    return;
  }
  const timestamp = new Date().toISOString();
  const levelColor = colors[level];
  const base = `${colors.gray}[comfy-worker][${timestamp}]${colors.reset}${levelColor}${colors.bold}[${level.toUpperCase()}]${colors.reset} ${message}`;
  if (meta && Object.keys(meta).length) {
    // JSON stringify without breaking logs if circular data sneaks in
    try {
      console.log(base, colors.gray + JSON.stringify(meta) + colors.reset);
    } catch {
      console.log(base, meta);
    }
  } else {
    console.log(base);
  }
}

/**
 * Flushes any pending log output to ensure logs are written before process exit.
 * This is critical for remote logging systems that may buffer output.
 * Returns a promise that resolves when logs are flushed.
 */
async function flushLogs(): Promise<void> {
  // For stdout/stderr, we need to wait for the write stream to drain
  return new Promise<void>((resolve) => {
    // If stdout is already drained, resolve immediately
    if (!process.stdout.writableNeedDrain) {
      resolve();
      return;
    }

    // Wait for the drain event with a timeout
    const drainHandler = () => {
      clearTimeout(timeout);
      resolve();
    };

    const timeout = setTimeout(() => {
      process.stdout.removeListener('drain', drainHandler);
      resolve();
    }, 2000); // 2 second timeout for flush

    process.stdout.once('drain', drainHandler);
  });
}

/**
 * Cleanup resources before process exit to ensure terminal is properly released.
 * This is especially important when using watch mode (tsx watch, nodemon, etc).
 */
async function cleanupBeforeExit(): Promise<void> {
  // Close stdin to release terminal
  // This ensures the terminal is properly released even when using tsx watch
  if (process.stdin.isTTY) {
    process.stdin.pause();
    process.stdin.destroy();
  }

  // Give a small delay to ensure cleanup completes
  await new Promise(resolve => setTimeout(resolve, 100));
}

/**
 * Helper to log an error message and then exit the process after ensuring logs are flushed.
 * This prevents the common issue of logs being lost when process.exit() is called immediately.
 */
export async function logErrorAndExit(message: string, exitCode: number, meta?: Record<string, unknown>): Promise<never> {
  logger.error(message, meta);
  await flushLogs();
  await cleanupBeforeExit();
  process.exit(exitCode);
}

/**
 * Helper to gracefully exit the process with proper cleanup.
 * Use this for normal shutdowns (e.g., SIGINT, SIGTERM).
 */
export async function gracefulExit(exitCode: number): Promise<never> {
  await flushLogs();
  await cleanupBeforeExit();
  process.exit(exitCode);
}

export const logger = {
  debug: (msg: string, meta?: Record<string, unknown>) => log('debug', msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => log('info', msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => log('warn', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => log('error', msg, meta),
  flush: flushLogs,
};

// Additional metadata that gets attached to all log entries
let additionalMeta: Record<string, unknown> = {};

export function registerAdditionalEventMetadata(meta: Record<string, unknown>) {
  additionalMeta = { ...additionalMeta, ...meta };
}

