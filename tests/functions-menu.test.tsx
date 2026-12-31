import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import { PaceStore } from "../src/core/sessions.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";


class Terminal extends Writable {
  isTTY = true;
  columns = 120;
  rows = 40;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: ReturnType<typeof render>[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("removes Functions from /models while keeping native ACP modes accessible via /approval without mutating Bash approvalMode", async () => {
  const paceHome = await mkdtemp(join(tmpdir(), "pace-fn-home-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-fn-codex-"));
  const agyHome = await mkdtemp(join(tmpdir(), "pace-fn-agy-"));
  tempDirs.push(paceHome, codexHome, agyHome);
  vi.stubEnv("PACE_HOME", paceHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  vi.stubEnv("GEMINI_HOME", agyHome);
  const agyRoute = { agent: "agy", backend: "acp", model: "gemini-4-neon" };
  let savedConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    approvalMode: "request-approval" as const,
    routingMode: "manual" as const,
    defaultRoute: agyRoute,
    models: [{ ...agyRoute, efforts: [] }],
    skillFolder: null,
  };
  let latestSavedSession: import("../src/shared/types.js").Session | undefined;
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockImplementation(async () => structuredClone(savedConfig));
  const saveConfig = vi.spyOn(PaceStore.prototype, "saveConfig").mockImplementation(async next => { savedConfig = structuredClone(next); });
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockImplementation(async session => { session.revision = (session.revision ?? 0) + 1; latestSavedSession = structuredClone(session); });
  vi.spyOn(PaceStore.prototype, "updateIdle").mockImplementation(async (source, mutate) => {
    const copy = structuredClone(latestSavedSession ?? source);
    mutate(copy);
    copy.revision = (copy.revision ?? 0) + 1;
    latestSavedSession = structuredClone(copy);
    return copy;
  });
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({
    agent,
    status: "ready",
    detail: `${agent} ACP catalog ready`,
    login: `${agent} login`,
    models: agent === "agy" ? [{ agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: [] }] : [],
    modes: agent === "agy"
      ? [{ id: "request-review", name: "Request review", description: "Ask before external edits" }, { id: "accept-edits", name: "Accept edits", description: "Allow workspace edits" }]
      : [{ id: "workspace-write", name: "Workspace write", description: "Codex sandbox" }],
    capabilities: {
      streaming: { status: "available" },
      compaction: { status: agent === "codex" ? "available" : "unknown", detail: "Lifecycle check" },
      memory: { status: "partial", detail: "Attempt-scoped MCP" },
    },
  }));
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([{ agent: "codex", limits: {} }]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<App onClear={() => {}} />, {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Request Approval (requested)"));
  const submit = async (text: string) => {
    stdin.write(text); await instance.waitUntilRenderFlush();
    stdin.write("\r"); await instance.waitUntilRenderFlush();
  };

  // Switch active session manually to agy/gemini-4-neon using native defaults
  stdout.writes.length = 0;
  await submit("/models");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Agent Models"));
  expect(stdout.writes.join("")).toContain("All");
  expect(stdout.writes.join("")).toContain("Codex");
  expect(stdout.writes.join("")).toContain("AGY");
  expect(stdout.writes.join("")).not.toContain("F Functions");

  // Pressing `f` in /models no longer opens a Functions screen.
  stdout.writes.length = 0;
  stdin.write("f"); await instance.waitUntilRenderFlush();
  await new Promise(r => setTimeout(r, 30));
  expect(stdout.writes.join("")).not.toContain("Functions ·");

  // Tab cycles to Codex, then AGY (concise label without redundant Agy/ prefix).
  stdin.write("\t"); await instance.waitUntilRenderFlush();
  stdout.writes.length = 0;
  stdin.write("\t"); await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("gemini-4-neon"));
  expect(stdout.writes.join("")).not.toContain("Agy/gemini-4-neon");
  stdin.write("\r"); await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Use native defaults"));
  stdin.write("m"); await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("using native defaults"));

  await submit("/approval accept-edits");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("agy mode: accept-edits."));
  expect(latestSavedSession?.route).toMatchObject({ agent: "agy", backend: "acp", model: "gemini-4-neon", settings: { modeId: "accept-edits" } });
  expect(savedConfig.approvalMode).toBe("request-approval");

  await submit("/approval bash limited");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Approval mode: limited."));
  expect(saveConfig).toHaveBeenCalled();
  expect(savedConfig.approvalMode).toBe("limited");
  expect(latestSavedSession?.route.settings?.modeId).toBe("accept-edits");
});
