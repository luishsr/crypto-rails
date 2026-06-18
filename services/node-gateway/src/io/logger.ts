/** Structured JSON logging to stdout (12-factor). Swap for pino/otel in prod. */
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
