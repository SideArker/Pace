import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve, delimiter } from "node:path";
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

test.skipIf(process.platform === "win32")("legacy launcher shares normal storage and invokes the CLI once without importing history", () => {
  const home = makeTempDir("pace-launcher-home-");
  const binaries = join(home, "bin");
  mkdirSync(binaries);
  writeFileSync(join(binaries, "node"), '#!/bin/sh\nprintf "%s\\n" "${PACE_HOME-unset}" "$@"\n', { mode: 0o755 });
  for (const paceHome of [undefined, join(home, "explicit")]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: binaries + delimiter + process.env.PATH, PACE_OVERHAUL_HOME: join(home, "obsolete") };
    delete env.PACE_HOME;
    if (paceHome) env.PACE_HOME = paceHome;
    const output = execFileSync("bash", [resolve("bin/pace-overhaul"), "--version"], { env, encoding: "utf8" }).trim().split("\n");
    expect(output).toEqual([paceHome ?? "unset", resolve("dist/entrypoints/cli.js"), "--version"]);
    expect(existsSync(join(home, ".pace-overhaul"))).toBe(false);
  }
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
