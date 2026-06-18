/**
 * Structured JSON logging to stdout — the only thing a 12-factor container should
 * do. No dependency; a real deployment swaps this for pino/otel, but the call
 * sites stay identical because everything takes this narrow interface (the same
 * Logger contract used across every Crypto Rails TS service).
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

/** A no-op logger for tests that don't care about output. */
export const nullLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
