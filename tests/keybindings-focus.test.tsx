import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { Box, Text, render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { PaceStore } from "../src/core/sessions.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { questionDraft } from "../src/components/question-draft.js";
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
  useIsModalTrapped,
  useScopedInput,
} from "../src/ui/input/index.js";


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

async function mountApp(
  dimensions?: { columns: number; rows: number },
  getState?: () => appState.AppState | undefined,
) {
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
  await vi.waitFor(() => {
    const out = stdout.writes.join("");
    if (getState) {
      const current = getState();
      expect(Boolean(current?.session && current?.config && current?.status === "Ready")).toBe(true);
    } else {
      expect(out).toMatch(/Ask Pace or type \/|Resize terminal/);
    }
  });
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
    expect(matchesKeybinding("focus.cycle", "", { ...({} as any), ...f6 })).toBe(false);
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

  it("opens F1 ShortcutHelpModal in mounted App, filters by query & scope, restores composer focus on Esc, and ignores removed F6 cycling", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });

    const ui = await mountApp({ columns: 100, rows: 30 }, () => state);

    // Type draft first, then open F1 help — modal typing must not leak into draft.
    ui.stdin.write("hello ");
    await vi.waitFor(() => expect(state.draft).toBe("hello "));

    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => {
      expect(state.helpOpen).toBe(true);
      expect(ui.output()).toContain("Commands & Shortcuts");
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

    // F6 focus cycling is removed; idle status stays collapsed and picker does not focus via F6
    ui.stdin.write("\x1b[17~");
    await ui.instance.waitUntilRenderFlush();
    expect(state.pickerFocused).toBe(false);
    expect(state.liveStatusExpanded).toBe(false);

    // Down arrow still focuses the conversation dock
    ui.stdin.write("\x1b[B");
    await vi.waitFor(() => expect(state.pickerFocused).toBe(true));
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.pickerFocused).toBe(false));

    // D08 ShortcutHelpModal shows horizontal scope tabs and switches via Right/Left arrow keys
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(true));
    await vi.waitFor(() => {
      const out = ui.output();
      expect(out).toContain("All");
      expect(out).toContain("Global");
      expect(out).toContain("Composer");
      expect(out).toContain("Dock");
    });
    ui.stdin.write("\x1b[C"); // Right -> Global
    await vi.waitFor(() => expect(ui.output()).not.toContain("Alt+L"));
    ui.stdin.write("\x1b[C"); // Right -> Composer
    await vi.waitFor(() => expect(ui.output()).toContain("Shift+Enter"));
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
  });

  it("renders F1 ShortcutHelpModal cleanly inside a compact 40x10 terminal", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });

    const ui = await mountApp({ columns: 40, rows: 10 }, () => state);
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => {
      expect(state.helpOpen).toBe(true);
      expect(ui.output()).toContain("Help");
    });
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
  });

  it("preserves Composer middle cursor, pasted-block metadata, and history navigation across F1 help", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });

    const ui = await mountApp({ columns: 100, rows: 30 }, () => state);
    const multilinePaste = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n");
    ui.stdin.write("prefix ");
    await vi.waitFor(() => expect(state.draft).toBe("prefix "));
    ui.stdin.write(`\x1b[200~${multilinePaste}\x1b[201~`);
    await vi.waitFor(() => expect(ui.output()).toContain("[Pasted 12 lines]"));
    ui.stdin.write(" suffix");
    await vi.waitFor(() => expect(state.draft).toContain("suffix"));
    for (let i = 0; i < 7; i++) {
      ui.stdin.write("\x1b[D");
      await ui.instance.waitUntilRenderFlush();
    }

    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(true));
    ui.stdin.write("\x1b[200~leaked-paste\x1b[201~");
    await new Promise(r => setTimeout(r, 40));
    expect(state.draft).not.toContain("leaked-paste");

    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
    ui.stdout.writes.length = 0;
    ui.stdin.write("_MID_");
    await vi.waitFor(() => expect(state.draft).toContain("_MID_ suffix"));
    await vi.waitFor(() => expect(ui.output()).toContain("[Pasted 12 lines]"));
  });

  it("preserves ThemeManager unsaved cursor and QuestionPanel pending answers across F1 help", async () => {
    let state!: appState.AppState;
    const useAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation(() => {
      state = useAppState();
      return state;
    });
    const saveConfig = vi.spyOn(PaceStore.prototype, "saveConfig").mockResolvedValue();

    const ui = await mountApp({ columns: 100, rows: 30 }, () => state);

    state.setThemeOpen(true);
    await vi.waitFor(() => expect(ui.output()).toContain("Live preview"));
    ui.stdin.write("\x1b[B");
    await vi.waitFor(() => expect(ui.output()).toContain("Live preview · ocean"));

    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(true));
    ui.stdin.write("\r");
    await new Promise(r => setTimeout(r, 40));
    expect(saveConfig).not.toHaveBeenCalled();

    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
    expect(state.themeOpen).toBe(true);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ colorScheme: "ocean" })));

    const respond = vi.fn();
    const questions = [
      {
        id: "choice",
        header: "Runtime",
        question: "Pick runtime?",
        options: [{ label: "Node" }, { label: "Deno" }],
        isOther: true,
      },
    ];
    state.setQuestion({
      kind: "question",
      id: "q-1",
      questions,
      draft: questionDraft(questions),
      respond,
    } as never);
    await vi.waitFor(() => expect(ui.output()).toContain("Pick runtime?"));
    ui.stdin.write("\x1b[B");
    ui.stdin.write("\x1bOP");
    await vi.waitFor(() => expect(state.helpOpen).toBe(true));
    ui.stdin.write("\r");
    expect(respond).not.toHaveBeenCalled();
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(state.helpOpen).toBe(false));
    expect(state.question?.id).toBe("q-1");
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ choice: { answers: ["Deno"] } }));
  });

  it("enforces region ownership, stable registrations across focus changes, fragmented F1/F6, and nested modal restoration", async () => {
    const events: string[] = [];
    let activeRegion = "";
    let focusActions!: NonNullable<ReturnType<typeof useFocusManager>>;

    function Harness({ modal, nested }: { modal: boolean; nested: boolean }) {
      const fm = useFocusManager();
      if (fm) {
        activeRegion = fm.activeRegion;
        focusActions = fm;
      }
      const trapped = useIsModalTrapped();
      useScopedInput((input) => {
        events.push(`composer:${input}:trapped=${trapped}`);
        return true;
      }, { scope: "composer" });
      useScopedInput((input) => {
        events.push(`dock:${input}`);
        return true;
      }, { scope: "dock" });
      useScopedInput((_input, key) => {
        if (key.f6) {
          events.push("global:f6");
          return true;
        }
        return false;
      }, { scope: "global", priority: 55 });
      return (
        <Box>
          {modal ? <TrapModal name="outer" priority={100} /> : null}
          {nested ? <TrapModal name="inner" priority={120} /> : null}
          <Text>{activeRegion}</Text>
        </Box>
      );
    }

    function TrapModal({ name, priority }: { name: string; priority: number }) {
      useFocusScope("modal", true);
      useScopedInput((input, key) => {
        events.push(`${name}:${key.f1 ? "F1" : input}`);
        return true;
      }, { scope: "modal", trap: true, priority });
      return <Text>{name}</Text>;
    }

    const stdout = new Terminal();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
    });
    const instance = render(
      <FocusProvider><Harness modal={false} nested={false} /></FocusProvider>,
      { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
    );
    instances.push(instance);
    await instance.waitUntilRenderFlush();

    stdin.write("a");
    await vi.waitFor(() => expect(events).toContain("composer:a:trapped=false"));
    expect(events).not.toContain("dock:a");

    focusActions.setActiveRegion("dock");
    await vi.waitFor(() => expect(activeRegion).toBe("dock"));
    stdin.write("b");
    await vi.waitFor(() => expect(events).toContain("dock:b"));
    expect(events).not.toContain("composer:b:trapped=false");

    stdin.write("\x1b[");
    await new Promise(r => setTimeout(r, 5));
    stdin.write("17~");
    await vi.waitFor(() => expect(events).toContain("global:f6"));

    instance.rerender(<FocusProvider><Harness modal={true} nested={true} /></FocusProvider>);
    await instance.waitUntilRenderFlush();
    stdin.write("\x1b");
    await new Promise(r => setTimeout(r, 5));
    stdin.write("OP");
    await vi.waitFor(() => expect(events).toContain("inner:F1"));
    expect(events).not.toContain("outer:F1");

    instance.rerender(<FocusProvider><Harness modal={true} nested={false} /></FocusProvider>);
    await instance.waitUntilRenderFlush();
    stdin.write("z");
    await vi.waitFor(() => expect(events).toContain("outer:z"));

    instance.rerender(<FocusProvider><Harness modal={false} nested={false} /></FocusProvider>);
    await instance.waitUntilRenderFlush();
    expect(activeRegion).toBe("dock");
  });

  it("aborts pending VexRouter and inspectAcp child processes immediately on close", async () => {
    const closeTransport = vi.fn();
    const pendingTransport: { start: () => Promise<void>; send: () => Promise<void>; close: () => Promise<void>; onclose?: () => void } = {
      start: async () => {},
      send: async () => {},
      close: async () => {
        closeTransport();
        pendingTransport.onclose?.();
      },
    };
    const router = new VexRouter(undefined, () => pendingTransport as never);
    const startPromise = router.start().catch(err => err);
    const t0 = Date.now();
    await router.close();
    const err = await startPromise;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(closeTransport).toHaveBeenCalled();
    expect(String(err)).toMatch(/Not connected|closed|timed out|failed|disconnect/i);

    const kill = vi.fn(() => true);
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 999999,
      spawnargs: [],
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn((sig?: NodeJS.Signals) => {
        kill(sig);
        fakeChild.exitCode = 0;
        fakeChild.emit("exit", 0);
        return true;
      }),
    });
    const ac = new AbortController();
    const t1 = Date.now();
    const p = models.inspectAcp("codex", process.cwd(), () => fakeChild as never, ac.signal).catch(e => e);
    setTimeout(() => ac.abort(), 20);
    const acpErr = await p;
    expect(Date.now() - t1).toBeLessThan(500);
    expect(kill).toHaveBeenCalled();
    expect(String(acpErr)).toMatch(/aborted/i);
  });

  it("does not auto-pop copy-into-Pace McpConsentDialog on startup and keeps explicit dialog interactive over hidden Composer", async () => {
    const mcpDiscovery = await import("../src/core/mcp/native-discovery.js");
    const candidate = {
      key: "figma#test",
      name: "Figma",
      kind: "new" as const,
      enabled: true,
      scope: "global" as const,
      agents: ["codex" as const],
      transport: { type: "http" as const, url: "https://mcp.figma.com/mcp" },
      fingerprint: "fp-figma-test",
      sources: [],
    };
    const spy = vi.spyOn(mcpDiscovery, "inspectNativeMcpDiscovery").mockResolvedValue({
      views: [],
      warnings: [],
      nativeCollisions: {},
      pendingConsent: [candidate],
    });
    let capturedState: appState.AppState | undefined;
    const realUseAppState = appState.useAppState;
    vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
      const value = realUseAppState(...args);
      capturedState = value;
      return value;
    });
    const ui = await mountApp({ columns: 100, rows: 30 }, () => capturedState);

    // Startup runs read-only discovery WITHOUT auto-popping the copy-into-Pace consent modal.
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await ui.instance.waitUntilRenderFlush();
    expect(ui.output()).not.toContain("Discovered MCP servers");

    // When explicitly opened over hidden Composer, Esc must dismiss it cleanly and restore Composer input.
    capturedState!.setPendingMcpConsent([candidate]);
    await vi.waitFor(() => expect(ui.output()).toContain("Discovered MCP servers"));
    expect(ui.output()).toContain("Figma");

    ui.stdout.writes.length = 0;
    ui.stdin.write("\x1b");
    await new Promise(r => setTimeout(r, 80));
    await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => {
      const text = ui.output();
      expect(text).toMatch(/Ask Pace or type \//);
      expect(text).not.toContain("Discovered MCP servers");
    });

    ui.stdout.writes.length = 0;
    ui.stdin.write("hello");
    await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(ui.output()).toContain("hello"));
  });
});
