import { defineConfig } from "vitest/config";

/** Two real copies talking over Iroh. Slow, needs the network, run one at a time. */
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.test.ts"],
    environment: "node",
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
