import { Redis } from "ioredis";
import { FeeOracle } from "./io/feeOracle.js";
import { HttpGatewayClient } from "./io/gateway.js";
import { RedisCache } from "./io/cache.js";
import { createGasOracleServer } from "./io/server.js";
import { makeLogger } from "./io/logger.js";

// Re-export the pure core + ports from the package root for tests/other services.
export * from "./core/eip1559.js";
export * from "./core/coinSelect.js";
export * from "./io/feeOracle.js";
export * from "./io/gateway.js";
export * from "./io/cache.js";
export * from "./io/server.js";
export * from "./io/logger.js";

const log = makeLogger("gas-oracle");

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8082);
  const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
  const gatewayUrl = process.env.NODE_GATEWAY_URL ?? "http://node-gateway:8081";

  const redis = new Redis(redisUrl);
  const feeOracle = new FeeOracle(new HttpGatewayClient(gatewayUrl), new RedisCache(redis));
  const server = createGasOracleServer(feeOracle, log);

  server.listen(port, () => log.info("gas-oracle listening", { port }));

  const shutdown = (): void => {
    server.close(() => {
      void redis.quit().finally(() => {
        log.info("shutdown complete");
        process.exit(0);
      });
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.env.NODE_ENV !== "test") {
  void main();
}
