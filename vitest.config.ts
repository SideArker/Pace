import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Text and width assertions need plain output regardless of the invoking terminal.
    // Isolate native MCP discovery from developer-local Codex/AGY configs.
    env: {
      FORCE_COLOR: "0",
      CODEX_HOME: "/nonexistent/pace-test-codex-home",
      GEMINI_HOME: "/nonexistent/pace-test-gemini-home",
    },
  },
});
