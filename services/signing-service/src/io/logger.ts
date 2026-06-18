/**
 * Structured JSON logging to stdout — the identical narrow Logger contract used
 * across every Crypto Rails TS service. Swap for pino/otel in prod without
 * touching call sites. The signer logs DECISIONS (allow/reject/queue) but never
 * key material or raw signatures at info level.
 */
export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function makeLogger(service: string): Logger {
  const emit = (level: string, msg: string, fields?: Record<string, unknown>): void => {
    const line = JSON.stringify({ level, ts: new Date().toISOString(), service, msg, ...fields });
    if (level === "error") process.stderr.write(line + "\n");
    else process.stdout.write(line + "\n");
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

export const nullLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
