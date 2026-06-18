import { defineConfig } from "vitest/config";

// The saga engine is written as a state machine over INJECTED clients (ledger,
// signer, gas-oracle, broadcaster, store), so the whole withdrawal lifecycle —
// happy path, duplicate-delivery idempotency, and compensation — is exercised
// here with in-memory fakes and zero network. See test/withdrawalSaga.test.ts.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
