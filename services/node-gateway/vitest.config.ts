import { defineConfig } from "vitest/config";

// Failover, circuit-breaker and selection logic are pure functions over injected
// clocks, so they are tested deterministically with no sockets. See
// test/selection.test.ts.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
