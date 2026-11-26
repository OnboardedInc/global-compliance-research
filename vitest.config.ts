import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // node:sqlite prints an ExperimentalWarning on first import.
    env: { NODE_NO_WARNINGS: "1" },
    testTimeout: 20_000,
  },
});
