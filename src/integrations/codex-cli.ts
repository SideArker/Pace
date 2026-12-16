import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Resolves the bundled `@openai/codex` launcher path.
 * Remaining caller: `src/benchmark/isolation.ts` (scheduled for agent-independent sandbox replacement in P04).
 * All production MCP CRUD/OAuth paths migrated to Pace-owned `src/core/mcp/` + `src/integrations/mcp-service.ts` in P03.
 */
export function codexCommand(): string {
  const require = createRequire(createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp"));
  // Avoid Node's cached realpath when dependencies are reinstalled while Pace is running.
  for (const directory of require.resolve.paths("@openai/codex") ?? []) {
    const launcher = join(directory, "@openai", "codex", "bin", "codex.js");
    if (existsSync(launcher)) return launcher;
  }
  throw new Error("Codex launcher is missing. Reinstall Pace's dependencies.");
}
