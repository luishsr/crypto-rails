import { defineConfig } from "vitest/config";

// The signing service is built around a PURE policy core and INJECTED ports
// (signers, velocity/idempotency/kill-switch stores, approval log, publisher,
// clock). Every security control — caps, allowlist, velocity, fat-finger,
// dual-control quorum, idempotent replay, kill-switch — is therefore exercised
// here with in-memory fakes and zero network. See test/*.test.ts.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
