import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { render, renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { UsageMenu } from "../src/components/UsageMenu.js";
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
        { usedPercent: 71, windowDurationMins: 300, resetText: "04:18" },
        { usedPercent: 73, windowDurationMins: 10080, resetText: "13:53 on 17 Dec" },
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

it.each([40, 60, 80, 120])("renders inline UsageMenu dialog cleanly at width %i with uniform bar widths", width => {
  const output = stripVTControlCharacters(
    renderToString(
      <UsageMenu
        providers={sampleProviders}
        display={{ mode: "smart", maxBars: 4 }}
        activeRoute={{ agent: "codex", model: "gpt-6.2-sol" }}
        selectedIndex={0}
        width={width}
      />,
      { columns: width },
    ),
  );
  const rows = output.trimEnd().split("\n");
  expect(output).toContain("◈ Usage");
  expect(output).toContain("Smart");
  expect(output).toContain("Off");
  expect(output).toContain("Esc close");
  expect(output).not.toContain("up to 4 bars");
  expect(output).not.toContain("Reset time unavailable");
  for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
  const barWidths = [...output.matchAll(/[█░]+/g)].map(match => match[0].length);
  if (barWidths.length) expect(new Set(barWidths).size).toBe(1);
});

it("opens inline /usage dialog without clearing the screen, toggles pins with Enter, switches modes with Enter, and closes with Esc", async () => {
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({
    ...structuredClone(DEFAULT_CONFIG),
    colorScheme: "default",
    skillFolder: null,
    usageDisplay: { mode: "smart", maxBars: 4 },
  });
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

  let state: appState.AppState | undefined;
  const realUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    state = realUseAppState(...args);
    return state;
  });

  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const onClear = vi.fn();
  const instance = render(<App onClear={onClear} />, {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Codex Usage"));
  await instance.waitUntilRenderFlush();

  const submit = async (text: string) => {
    stdin.write(text);
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await instance.waitUntilRenderFlush();
  };

  // Opening /usage opens the inline dialog (no onClear) and triggers a background refresh
  const beforeOpen = readUsage.mock.calls.length;
  await submit("/usage");
  await vi.waitFor(() => expect(stripVTControlCharacters(stdout.writes.join(""))).toContain("↑/↓ move · Enter select/toggle · Tab accounting · Esc close"));
  expect(onClear).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(readUsage.mock.calls.length).toBeGreaterThan(beforeOpen));

  // Navigate to 7th item (index 6 = Agy Claude 5h: Smart=0, Off=1, Codex 5h=2, Codex 7d=3, Agy 5h=4, Agy 7d=5, Agy Claude 5h=6)
  for (let step = 0; step < 6; step += 1) {
    stdin.write("\x1b[B");
    await instance.waitUntilRenderFlush();
  }
  stdin.write("\r");
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
    usageDisplay: expect.objectContaining({
      mode: "pinned",
      pinned: expect.arrayContaining(["agy:Claude:10080"]),
    }),
  })));
  expect(saveConfig.mock.calls.at(-1)?.[0].usageDisplay?.pinned).not.toContain("agy:Claude:300");
  expect(saveConfig.mock.calls.at(-1)?.[0].usageDisplay).not.toHaveProperty("maxBars");

  // Press Esc to close dialog and wait for Ink's escape-sequence timeout to return focus to composer
  const beforeClose = stdout.writes.length;
  stdin.write("\x1b");
  await vi.waitFor(() => expect(stdout.writes.slice(beforeClose).join("")).toContain("Ask Pace or type /"));

  // Re-open /usage, move down to Off (index 1), press Enter to hide dock and close
  await submit("/usage");
  await vi.waitFor(() => expect(stdout.writes.slice(beforeClose).join("")).toContain("Close menu to type"));
  stdin.write("\x1b[B");
  await instance.waitUntilRenderFlush();
  stdin.write("\r");
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
    usageDisplay: expect.objectContaining({ mode: "off" }),
  })));

  // Direct subcommand /usage smart still works
  await submit("/usage smart");
  await vi.waitFor(() => expect(saveConfig.mock.calls.at(-1)?.[0].usageDisplay).toMatchObject({ mode: "smart" }));
  expect(saveConfig.mock.calls.at(-1)?.[0].usageDisplay).not.toHaveProperty("maxBars");
});
