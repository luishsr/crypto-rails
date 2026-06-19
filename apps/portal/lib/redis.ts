import { Redis } from "ioredis";
import { config } from "./config";

const g = globalThis as unknown as { __portalRedis?: Redis };

export function redis(): Redis {
  if (!g.__portalRedis) {
    g.__portalRedis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
    g.__portalRedis.on("error", () => { /* transient; ioredis reconnects */ });
  }
  return g.__portalRedis;
}
