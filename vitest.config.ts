import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Text and width assertions need plain output regardless of the invoking terminal.
    env: { FORCE_COLOR: "0" },
  },
});
