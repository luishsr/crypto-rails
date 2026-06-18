import { defineConfig } from "vitest/config";

// The reorg / common-ancestor logic is the centerpiece and is written as pure
// functions over injected dependencies, so it is exercised here with zero
// network or Redis — a simulated fork is fed in directly. See test/reorg.test.ts.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
