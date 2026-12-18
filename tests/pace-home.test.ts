import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { mcpRegistryPath } from "../src/core/mcp/registry.js";
import { memoryRoot } from "../src/core/memory/config.js";
import { loadPlanningInstructions } from "../src/core/orchestrator-helpers.js";
import { currentVersionManifest, refreshVersionManifest } from "../src/core/routing/pricing.js";
import { loadRoutingPrompts } from "../src/core/routing/routing-prompts.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { agentsRootDir } from "../src/integrations/install/manifest.js";
import { resolvePaceHome } from "../src/shared/pace-home.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("resolvePaceHome honors explicit baseDir and PACE_HOME with ~/.pace fallback", () => {
  expect(resolvePaceHome(undefined, {})).toBe(join(homedir(), ".pace"));
  expect(resolvePaceHome(undefined, { PACE_HOME: "   " })).toBe(join(homedir(), ".pace"));
  expect(resolvePaceHome(undefined, { PACE_HOME: " /tmp/pace-alt " })).toBe("/tmp/pace-alt");
  expect(resolvePaceHome("/tmp/explicit", { PACE_HOME: "/tmp/pace-alt" })).toBe("/tmp/explicit");
});

test("PaceStore and Pace subsystems store files under PACE_HOME when set", async () => {
  const paceHome = makeTempDir("pace-home-iso-");
  const projectDir = makeTempDir("pace-home-project-");
  vi.stubEnv("PACE_HOME", paceHome);

  const store = new PaceStore();
  expect(store.baseDir).toBe(paceHome);
  expect(store.configPath).toBe(join(paceHome, "v2", "config.json"));
  expect(memoryRoot()).toBe(join(paceHome, "memory"));
  expect(mcpRegistryPath()).toBe(join(paceHome, "mcp.json"));
  expect(agentsRootDir()).toBe(join(paceHome, "agents"));

  const config = await store.loadConfig();
  await store.saveConfig({ ...config, theme: "arctic" });
  const session = newSession(projectDir, "manual");
  await store.save(session);

  loadRoutingPrompts();
  await loadPlanningInstructions();

  const manifest = currentVersionManifest();
  await refreshVersionManifest(
    async () => new Response(JSON.stringify(manifest), { status: 200 }),
    undefined,
    true,
  );

  expect(existsSync(join(paceHome, "v2", "config.json"))).toBe(true);
  expect(existsSync(store.key(session))).toBe(true);
  expect(existsSync(join(paceHome, "routing-prompts.v2.json"))).toBe(true);
  expect(existsSync(join(paceHome, "planning-instructions.md"))).toBe(true);
  expect(existsSync(join(paceHome, "versions-cache.json"))).toBe(true);
});
