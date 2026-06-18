import { defineConfig } from "vitest/config";

// Both the EIP-1559 estimator and the UTXO coin selector are pure functions over
// plain inputs (no network, no Redis), so they are exercised directly here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
