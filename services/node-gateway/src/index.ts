import { defaultSetups } from "./config.js";
import { ProviderPool } from "./io/pool.js";
import { FetchRpcTransport } from "./io/rpcClient.js";
import { HealthChecker } from "./io/healthCheck.js";
import { createGateway } from "./io/server.js";
import { DEFAULT_CONSISTENCY } from "./core/consistency.js";
import { makeLogger } from "./io/logger.js";

// Re-export the pure, testable core from the package root.
export * from "./core/types.js";
export * from "./core/selection.js";
export * from "./core/consistency.js";
export * from "./core/circuitBreaker.js";
export * from "./core/tokenBucket.js";
export * from "./core/ewma.js";
export * from "./core/hedge.js";

const log = makeLogger("node-gateway");

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8081);
  const healthIntervalMs = Number(process.env.HEALTH_INTERVAL_MS ?? 5_000);
  const transport = new FetchRpcTransport();

  const pools = new Map<string, ProviderPool>();
  const checkers: HealthChecker[] = [];

  for (const setup of defaultSetups()) {
    const pool = new ProviderPool(setup.chain, setup.endpoints, transport, { hedgeDelayMs: 150, maxHedges: 2 }, log);
    pools.set(setup.chain, pool);
    checkers.push(
      new HealthChecker(pool, transport, setup.headProbe, setup.parseHeight, DEFAULT_CONSISTENCY, log),
    );
  }

  // Drive health checks continuously; selection always reads the freshest state.
  const healthTimer = setInterval(() => {
    for (const c of checkers) void c.runOnce().catch((err) => log.error("health pass failed", { err: String(err) }));
  }, healthIntervalMs);

  const server = createGateway(pools, log);
  server.listen(port, () => log.info("node-gateway listening", { port, chains: [...pools.keys()] }));

  const shutdown = (): void => {
    clearInterval(healthTimer);
    server.close(() => {
      log.info("shutdown complete");
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.env.NODE_ENV !== "test") {
  void main();
}
