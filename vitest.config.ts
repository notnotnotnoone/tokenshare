import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["backend/**/*.test.ts", "electron/**/*.test.ts", "src/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    // 16 GB laptop: two workers are enough and leave room for everything else.
    maxWorkers: 2,
  },
});
