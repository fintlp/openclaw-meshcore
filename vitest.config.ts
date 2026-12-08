import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "radio-tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
  },
});
