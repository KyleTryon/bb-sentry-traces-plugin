import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "bb-plugin-sentry-traces",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    testTimeout: process.platform === "win32" ? 20_000 : 5_000,
    exclude: ["node_modules/**", "dist/**"],
  },
});
