import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { render, renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import { UsageManager } from "../src/components/UsageManager.js";
import { PaceStore } from "../src/core/sessions.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { VexRouter } from "../src/core/vex/client.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import type { AgentUsage } from "../src/integrations/usage.js";

vi.mock("../src/benchmark/preferences.js", () => ({
  loadPreferences: async () => undefined,
  savePreferences: async () => {},
  baselineChoices: async () => [],
}));

class Terminal extends Writable {
  isTTY = true;
  columns = 100;
  rows = 30;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const sampleProviders: AgentUsage[] = [
  {
    agent: "codex",
    limits: {
      windows: [
        { usedPercent: 71, windowDurationMins: 300, resetText: "12:00" },
        { usedPercent: 73, windowDurationMins: 10080 },
      ],
    },
  },
  {
    agent: "agy",
    limits: {
      windows: [
        { usedPercent: 3, windowDurationMins: 300, resetsAt: Date.parse("2026-12-12T04:25:45Z") / 1000 },
        { usedPercent: 43, windowDurationMins: 10080, resetsAt: Date.parse("2026-12-15T22:51:10Z") / 1000 },
        { group: "Claude", usedPercent: 0, windowDurationMins: 300 },
        { group: "Claude", usedPercent: 0, windowDurationMins: 10080 },
      ],
    },
  },
];

const instances: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

it.each([[40, 12], [60, 18], [80, 23], [120, 30]])("renders UsageManager cleanly within %ix%i without overflowing", (width, height) => {
  const output = stripVTControlCharacters(
    renderToString(
      <UsageManager
        providers={sampleProviders}
        display={{ mode: "smart", maxBars: 4 }}
        activeRoute={{ agent: "codex", model: "gpt-6.2-sol" }}
        width={width!}
        height={height!}
        onRefresh={() => {}}
        onSave={async () => {}}
        onClose={() => {}}
      />,
      { columns: width! },
    ),
  );
  const rows = output.trimEnd().split("\n");
  expect(rows).toHaveLength(height!);
  expect(output).toContain("Usage");
  expect(output).toContain("[Smart]");
  expect(output).not.toContain("Reset time unavailable");
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width!);
});

it("supports pinning bars with Space, cycling modes with m, refreshing with r, and saving with Enter", async () => {
  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const onRefresh = vi.fn();
  const onSave = vi.fn(async () => {});
  const onClose = vi.fn();

  const instance = render(
    <UsageManager
      providers={sampleProviders}
      display={{ mode: "smart", maxBars: 4 }}
      activeRoute={{ agent: "codex", model: "gpt-6.2-sol" }}
      width={100}
      height={24}
      onRefresh={onRefresh}
      onSave={onSave}
      onClose={onClose}
    />,
    { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
  );
  instances.push(instance);
  await instance.waitUntilRenderFlush();

  // Trigger refresh
  stdin.write("r");
  await instance.waitUntilRenderFlush();
  expect(onRefresh).toHaveBeenCalledTimes(1);

  // Move to 5th bar (Agy Claude 5h) and press Space to pin it (auto-switches from Smart to Pinned with Smart seeds + Claude 5h)
  stdin.write("\x1b[B");
  stdin.write("\x1b[B");
  stdin.write("\x1b[B");
  stdin.write("\x1b[B");
  await instance.waitUntilRenderFlush();
  stdin.write(" ");
  await instance.waitUntilRenderFlush();

  // Save with Enter
  stdin.write("\r");
  await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  expect(onSave).toHaveBeenCalledWith({
    mode: "pinned",
    pinned: [
      "codex:default:300",
      "codex:default:10080",
      "agy:default:300",
      "agy:default:10080",
      "agy:Claude:300",
    ],
    maxBars: 4,
  });

  // Cycle mode to off with m and close with Esc
  stdin.write("m");
  await instance.waitUntilRenderFlush();
  stdin.write("\x1b");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it("handles /usage commands in App: /usage off, /usage smart, /usage refresh, and opening /usage manager", async () => {
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", skillFolder: null });
  const saveConfig = vi.spyOn(PaceStore.prototype, "saveConfig").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({ agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {} }));
  const readUsage = vi.spyOn(usage, "readInstalledUsage").mockResolvedValue(sampleProviders);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<App onClear={() => {}} />, {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Ask Pace or type /"));
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Codex Usage"));

  const submit = async (text: string) => {
    stdin.write(text);
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await instance.waitUntilRenderFlush();
  };

  // /usage off persists mode: 'off'
  await submit("/usage off");
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
    usageDisplay: expect.objectContaining({ mode: "off" }),
  })));

  // /usage smart restores smart mode
  await submit("/usage smart");
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
    usageDisplay: expect.objectContaining({ mode: "smart" }),
  })));

  // /usage refresh triggers a new usage fetch
  const beforeRefresh = readUsage.mock.calls.length;
  await submit("/usage refresh");
  await vi.waitFor(() => expect(readUsage.mock.calls.length).toBeGreaterThan(beforeRefresh));

  // /usage opens the interactive UsageManager, Esc closes it
  await submit("/usage");
  await vi.waitFor(() => expect(stripVTControlCharacters(stdout.writes.join(""))).toContain("Dock mode:"));
  stdin.write("\x1b");
  await instance.waitUntilRenderFlush();
});
