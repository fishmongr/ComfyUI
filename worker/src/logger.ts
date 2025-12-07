const levels = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = (typeof levels)[number];

const envLevel = (process.env.COMFY_LOG_LEVEL || process.env.WAN_LOG_LEVEL || 'info').toLowerCase();
const minLevelIndex = Math.max(levels.indexOf(envLevel as LogLevel), 0);

function log(level: LogLevel, message: string, meta?: Record<string, unknown>) {
  if (levels.indexOf(level) < minLevelIndex) {
    return;
  }
  const base = `[comfy-worker][${new Date().toISOString()}][${level.toUpperCase()}] ${message}`;
  if (meta && Object.keys(meta).length) {
    // JSON stringify without breaking logs if circular data sneaks in
    try {
      console.log(base, JSON.stringify(meta));
    } catch {
      console.log(base, meta);
    }
  } else {
    console.log(base);
  }
}

export const logger = {
  debug: (msg: string, meta?: Record<string, unknown>) => log('debug', msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => log('info', msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => log('warn', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => log('error', msg, meta),
};

// Additional metadata that gets attached to all log entries
let additionalMeta: Record<string, unknown> = {};

export function registerAdditionalEventMetadata(meta: Record<string, unknown>) {
  additionalMeta = { ...additionalMeta, ...meta };
}

