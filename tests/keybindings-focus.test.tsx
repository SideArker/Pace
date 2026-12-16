import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { Box, Text, render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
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
import {
  DEFAULT_KEYBINDINGS,
  FocusProvider,
  detectKeybindingConflicts,
  matchesKeybinding,
  parseRawFunctionKey,
  searchKeybindings,
  useFocusManager,
  useFocusScope,
  useScopedInput,
} from "../src/ui/input/index.js";

vi.mock("../src/benchmark/preferences.js", () => ({
  loadPreferences: async () => undefined,
  savePreferences: async () => {},
  baselineChoices: async () => [],
}));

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
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

async function mountApp(dimensions?: { columns: number; rows: number }) {
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({
    ...structuredClone(DEFAULT_CONFIG),
    colorScheme: "default",
    skillFolder: null,
  });
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({
    agent,
    status: "ready",
    detail: "",
    login: `${agent} login`,
    models: [],
    modes: [],
    capabilities: {},
  }));
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([{ agent: "codex", limits: {} }]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  const stdout = Object.assign(new Terminal(), dimensions);
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  const onClear = vi.fn();
  const instance = render(<App onClear={onClear} />, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    exitOnCtrlC: false,
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(stdout.writes.join("")).toMatch(/Ask Pace or type \/|Resize terminal/));
  await instance.waitUntilRenderFlush();
  return {
    stdout,
    stdin,
    instance,
    onClear,
    output: () => stripVTControlCharacters(stdout.writes.join("")),
  };
}

describe("KeybindingRegistry", () => {
  it("keeps DEFAULT_KEYBINDINGS free of same-scope chord conflicts", () => {
    expect(detectKeybindingConflicts(DEFAULT_KEYBINDINGS)).toEqual([]);
  });

  it("detects duplicate chords within the same scope but allows cross-scope reuse", () => {
    const conflicts = detectKeybindingConflicts([
      ...DEFAULT_KEYBINDINGS,
      {
        id: "global.conflict",
        scope: "global",
        chords: [{ key: "f1" }],
        label: "F1",
        description: "Duplicate global F1",
        category: "Test",
      },
      {
        id: "review.uniqueReuse",
        scope: "review",
        chords: [{ key: "o", ctrl: true }],
        label: "Ctrl+O",
        description: "Reused in a distinct scope",
        category: "Test",
      },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      scope: "global",
      chord: "f1",
      bindingIds: ["help.toggle", "global.conflict"],
    });
  });

  it("parses raw terminal F1 and F6 escape sequences and matches bindings", () => {
    for (const f1Seq of ["\x1bOP", "\x1b[11~", "\x1b[[A"]) {
      const parsed = parseRawFunctionKey(f1Seq);
      expect(parsed).toMatchObject({ f1: true, fn: "f1" });
      expect(matchesKeybinding("help.toggle", "", { ...({} as any), ...parsed })).toBe(true);
    }
    const f6 = parseRawFunctionKey("\x1b[17~");
    expect(f6).toMatchObject({ f6: true, fn: "f6" });
    expect(matchesKeybinding("focus.cycle", "", { ...({} as any), ...f6 })).toBe(true);
    expect(searchKeybindings("planning", "global").some(item => item.id === "session.togglePlan")).toBe(true);
  });
});

describe("FocusProvider and ShortcutHelpModal", () => {
  it("traps keyboard input in active modal scopes and restores focus after unmount", async () => {
    const received: string[] = [];
    let currentRegion = "";

    function Probe({ modalOpen }: { modalOpen: boolean }) {
      const focus = useFocusManager();
      currentRegion = focus?.activeRegion ?? "";
      useScopedInput((input) => {
        received.push(`composer:${input}`);
      }, { scope: "composer" });
      return modalOpen ? <ModalProbe /> : <Box><Text>Base</Text></Box>;
    }

    function ModalProbe() {
      useFocusScope("modal", true);
      useScopedInput((input) => {
        received.push(`modal:${input}`);
        return true;
      }, { scope: "modal", trap: true });
      return <Text>Modal</Text>;
    }

    const stdout = new Terminal();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
    });
    const instance = render(
      <FocusProvider><Probe modalOpen={true} /></FocusProvider>,
      { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
    );
    instances.push(instance);
    await instance.waitUntilRenderFlush();
    expect(currentRegion).toBe("modal");

    stdin.write("x");
    await vi.waitFor(() => expect(received).toContain("modal:x"));
    expect(received).not.toContain("composer:x");

    instance.rerender(<FocusProvider><Probe modalOpen={false} /></FocusProvider>);
    await instance.waitUntilRenderFlush();
    expect(currentRegion).toBe("composer");

    stdin.write("y");
    await vi.waitFor(() => expect(received).toContain("composer:y"));
  });

  it("opens F1 ShortcutHelpModal in mounted App, filters by query & scope, restores composer focus on Esc, and cycles focus via F6", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });

    const ui = await mountApp({ columns: 100, rows: 30 });

    // Type draft first, then open F1 help — modal typing must not leak into draft.
    ui.stdin.write("hello ");
    await vi.waitFor(() => expect(state.draft).toBe("hello "));

    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => {
      expect(state.helpOpen).toBe(true);
      expect(ui.output()).toContain("Keyboard Shortcuts");
    });

    ui.stdin.write("newline");
    await vi.waitFor(() => expect(ui.output()).toContain("Filter: newline"));
    expect(ui.output()).toContain("Shift+Enter");
    expect(state.draft).toBe("hello ");

    // Cycle scope filter with Tab
    ui.stdin.write("\t");
    await vi.waitFor(() => expect(ui.output()).toContain("Global"));

    // Close help with Esc and restore composer focus cleanly
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
    ui.stdin.write("world");
    await vi.waitFor(() => expect(state.draft).toBe("hello world"));

    // Ctrl+C clears non-empty draft instead of discarding focus
    ui.stdin.write("\x03");
    await vi.waitFor(() => expect(state.draft).toBe(""));

    // F6 cycles focus between composer and dock
    ui.stdin.write("\x1b[17~");
    await vi.waitFor(() => expect(state.pickerFocused).toBe(true));
    ui.stdin.write("\x1b[17~");
    await vi.waitFor(() => expect(state.pickerFocused).toBe(false));
  });

  it("renders F1 ShortcutHelpModal cleanly inside a compact 40x10 terminal", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });

    const ui = await mountApp({ columns: 40, rows: 10 });
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => {
      expect(state.helpOpen).toBe(true);
      expect(ui.output()).toContain("Shortcuts");
    });
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
  });
});
