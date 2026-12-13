import { defineConfig } from "vitest/config";

/** End-to-end: the real Worker in workerd (via `wrangler dev`), talking to a mock Garmin over HTTP. */
export default defineConfig({
  test: { include: ["e2e/**/*.e2e.ts"], testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false },
});
