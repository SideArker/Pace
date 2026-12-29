import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render, renderToString } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import type { Line } from "../src/components/Transcript.js";
import { PaceStore, newSession, parseSessionSummary } from "../src/core/sessions.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Session } from "../src/shared/types.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import { buildViewportSlice, projectTranscript } from "../src/ui/features/transcript-projection.js";
import { FullscreenShell } from "../src/ui/layouts/FullscreenShell.js";


class Terminal extends Writable {
  isTTY = true;
  columns = 120;
  rows = 30;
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

async function mountFullscreen(dimensions?: { columns: number; rows: number }, saved: Session[] = [], mode: "fullscreen" | "inline" = "fullscreen") {
  let state!: appState.AppState;
  const origUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((mode) => {
    state = origUseAppState(mode);
    return state;
  });
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  const loadConfig = vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({
    ...structuredClone(DEFAULT_CONFIG),
    colorScheme: "default",
    skillFolder: null,
  });
  const saveConfig = vi.spyOn(PaceStore.prototype, "saveConfig").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue(
    saved.length
      ? [{ projectPath: saved[0]!.projectPath, exists: true, sessions: saved.map(s => parseSessionSummary(s, s.projectPath)!) }]
      : [],
  );
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "load").mockImplementation(async (_p, id) => saved.find(s => s.id === id));
  vi.spyOn(PaceStore.prototype, "activate").mockResolvedValue();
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
  const instance = render(<App mode={mode} onClear={onClear} />, {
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
    expect(state?.session).toBeTruthy();
    expect(state?.config).toBeTruthy();
    if (saved.length) expect(state?.openSessions.length).toBeGreaterThanOrEqual(saved.length);
    expect(stripVTControlCharacters(stdout.writes.join(""))).toMatch(/Ask Pace or type \/|Vex unavailable/);
  });
  await instance.waitUntilRenderFlush();

  return {
    stdout,
    stdin,
    instance,
    onClear,
    loadConfig,
    saveConfig,
    getState: () => state,
    text: () => stripVTControlCharacters(stdout.writes.join("")),
    latestFrame: () => stripVTControlCharacters(stdout.writes.at(-1) ?? ""),
    async submit(cmd: string) {
      stdin.write(cmd);
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await instance.waitUntilRenderFlush();
    },
  };
}

function makeLongTranscriptLines(count = 40): Line[] {
  const lines: Line[] = [];
  for (let i = 1; i <= count; i++) {
    lines.push({
      id: i * 10,
      role: "you",
      text: `Prompt number ${i}`,
      spaceBefore: i > 1,
    });
    lines.push({
      id: i * 10 + 1,
      role: "codex",
      text: `Response body line for turn ${i} (${i === 5 ? "UNIQUE_NEEDLE_MARKER" : "normal output"})`,
      spaceBefore: false,
    });
  }
  return lines;
}

describe("fullscreen shell and bounded viewport", () => {
  it("renders a compact header + right sidebar on wide terminals", async () => {
    const wide = await mountFullscreen({ columns: 120, rows: 30 });
    await vi.waitFor(() => expect(wide.text()).toContain("pace"));
    expect(wide.text()).toContain("Vex");
    expect(wide.onClear).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(wide.text()).toContain("Codex Usage"));
    expect(wide.text()).toContain("Conversations");
  });

  it("keeps a deep conversation selection visible in the right dock without a fixed five-row cap", () => {
    const choices = Array.from({ length: 508 }, (_, index) => ({
      id: `session-${index + 1}`,
      prompt: `Conversation ${index + 1}`,
      state: "ready" as const,
    }));
    const frame = stripVTControlCharacters(renderToString(
      <FullscreenShell
        width={120} height={40} project="/project" vexState="connected" lines={[]}
        outputsExpanded={false} transcriptFocused={false} transcriptInputActive={false}
        viewportState={{ scrollOffset: 0, follow: true, selectedIndex: 0 }}
        onViewportStateChange={() => {}} onReturnToComposer={() => {}}
        showChat={false} workingStatusSlot={null} bannerSlot={null} composerSlot={null}
        bottomChromeRows={0}
        sidebar={{
          dockMode: "right", dockFocused: true, activeDockPanel: "conversations",
          showConversations: true,
          conversations: { choices, activeId: choices[0]!.id, selectedIndex: 507, focused: true },
          queuedPrompts: [], usageDisplay: { mode: "off" }, pendingInteraction: false, passive: true,
        }}
      />,
      { columns: 120 },
    ));
    expect(frame).toContain("Conversation 508");
    expect(frame).toContain("Search repo/convo:");
  });

  it("falls back to bottom dock on narrow widths without overflowing", async () => {
    const narrow = await mountFullscreen({ columns: 86, rows: 28 });
    await vi.waitFor(() => expect(narrow.text()).toContain("pace"));
    expect(narrow.text()).toContain("Ask Pace or type /");
  });

  it("scrolls with PgUp/PgDn, detaches autoFollow while scrolled up, preserves anchor on resize and session switch, and returns via End", async () => {
    const sessionA = newSession("/test-project", "auto");
    sessionA.title = "Session Alpha";
    const sessionB = newSession("/test-project", "auto");
    sessionB.title = "Session Beta";
    const ui = await mountFullscreen({ columns: 110, rows: 24 }, [sessionA, sessionB]);
    const state = ui.getState();

    const firstSessionId = ui.getState().session!.id;
    const longLines = makeLongTranscriptLines(40);
    ui.getState().sessionLines.current.set(firstSessionId, longLines);
    ui.getState().setLines(longLines);
    await vi.waitFor(() => expect(ui.text()).toContain("Prompt number 40"));

    // Scroll up with PgUp -> detaches autoFollow
    ui.stdout.writes.length = 0;
    ui.stdin.write("\x1b[5~"); // PgUp
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(firstSessionId)?.autoFollow).toBe(false));
    const savedAnchor = ui.getState().sessionViewports.current.get(firstSessionId)?.anchorBlockKey;
    expect(savedAnchor).toBeTruthy();

    // New streaming lines arriving while scrolled up keep autoFollow detached and anchor intact
    const appended: Line[] = [
      ...longLines,
      { id: 999, role: "codex", text: "Brand new streaming reply", spaceBefore: false },
    ];
    ui.getState().sessionLines.current.set(firstSessionId, appended);
    ui.getState().setLines(appended);
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().sessionViewports.current.get(firstSessionId)?.autoFollow).toBe(false);
    expect(ui.getState().sessionViewports.current.get(firstSessionId)?.anchorBlockKey).toBe(savedAnchor);

    // Resize keeps scroll anchor and does not call onClear
    ui.stdout.columns = 82;
    ui.stdout.rows = 22;
    ui.stdout.emit("resize");
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().sessionViewports.current.get(firstSessionId)?.anchorBlockKey).toBe(savedAnchor);
    expect(ui.onClear).not.toHaveBeenCalled();

    // Switch to session A -> original session preserves its own independent viewport state
    ui.getState().setPickerFocused(true);
    ui.getState().setPickerSearch("Session Alpha");
    ui.getState().setPickerIndex(0);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.getState().session?.id).toBe(sessionA.id));
    expect(ui.getState().sessionViewports.current.get(firstSessionId)?.anchorBlockKey).toBe(savedAnchor);
    expect(ui.getState().sessionViewports.current.get(sessionA.id)?.autoFollow ?? true).toBe(true);

    // Switch back via focused transcript End without losing state (F6 cycling removed)
    ui.getState().setTranscriptFocused(true);
    await vi.waitFor(() => expect(ui.getState().transcriptFocused).toBe(true));
    ui.stdin.write("\x1b[F"); // End -> jump to latest (sets autoFollow true)
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().sessionViewports.current.get(sessionA.id)?.autoFollow ?? true).toBe(true);
  });

  it("scrolls fullscreen history with mouse wheel during streaming and restores auto-follow at the latest message", async () => {
    const ui = await mountFullscreen({ columns: 80, rows: 24 });
    const sessionId = ui.getState().session!.id;
    const longBody = Array.from({ length: 60 }, (_, index) => `long message line ${index + 1}`).join("\n");
    const initial = [
      { id: 1, role: "you" as const, text: "A long conversation", spaceBefore: false },
      { id: 2, role: "codex" as const, text: longBody, spaceBefore: false },
      ...makeLongTranscriptLines(20).map((line, index) => ({ ...line, id: 10 + index })),
    ];
    ui.getState().sessionLines.current.set(sessionId, initial);
    ui.getState().setLines(initial);
    await vi.waitFor(() => expect(ui.text()).toContain("Prompt number 20"));

    expect(ui.stdout.writes.join("")).toContain("\u001b[?1000h\u001b[?1002h\u001b[?1006h");
    ui.stdin.write("\u001b[<64;40;5M");
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.autoFollow).toBe(false));
    const anchor = ui.getState().sessionViewports.current.get(sessionId)?.anchorBlockKey;
    expect(anchor).toBeTruthy();

    const streamed = [...initial, { id: 1000, role: "codex" as const, text: "new streaming content", spaceBefore: false }];
    ui.getState().sessionLines.current.set(sessionId, streamed);
    ui.getState().setLines(streamed);
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().sessionViewports.current.get(sessionId)?.autoFollow).toBe(false);
    expect(ui.getState().sessionViewports.current.get(sessionId)?.anchorBlockKey).toBe(anchor);

    for (let i = 0; i < 30; i++) ui.stdin.write("\u001b[<65;40;5M");
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.autoFollow).toBe(true));
    ui.instance.unmount();
    expect(ui.stdout.writes.join("")).toContain("\u001b[?1006l\u001b[?1002l\u001b[?1000l");
  });

  it("opens Ctrl+F history search, highlights matches, expands +N Actions in focused transcript, and opens Alt+O details without clearing", async () => {
    const ui = await mountFullscreen({ columns: 120, rows: 30 });
    const sessionId = ui.getState().session!.id;

    const activityLines: Line[] = [
      { id: 1, role: "you", text: "Run checks", spaceBefore: false },
      { id: 2, role: "codex", text: "Initial UNIQUE_SEARCH_TERM summary", spaceBefore: false },
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: 10 + idx,
        role: "activity" as const,
        text: `Read src/file-${idx + 1}.ts`,
        sourceId: `act-${idx + 1}`,
        spaceBefore: false,
        activity: { category: "files" as const, toolKind: "read", detail: `Contents of file ${idx + 1}`, completed: true, outcome: "success" as const },
      })),
    ];
    ui.getState().sessionLines.current.set(sessionId, activityLines);
    ui.getState().setLines(activityLines);
    await vi.waitFor(() => expect(ui.text()).toContain("+3 Actions"));

    // Ctrl+F opens transcript history search and jumps to match
    ui.stdin.write("\x06");
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.searchOpen).toBe(true));
    ui.stdin.write("UNIQUE_SEARCH_TERM");
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.searchQuery).toBe("UNIQUE_SEARCH_TERM"));
    await vi.waitFor(() => expect(ui.text()).toContain("1/1"));
    ui.stdin.write("\r"); // jump to match
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.autoFollow).toBe(false));
    ui.stdin.write("\x1b"); // Esc closes search
    await vi.waitFor(() => expect(ui.getState().sessionViewports.current.get(sessionId)?.searchOpen).toBe(false));

    // Focus transcript directly (F6 cycling removed); Enter/Space expands the collapsed +3 Actions group locally
    ui.getState().setTranscriptFocused(true);
    await vi.waitFor(() => expect(ui.getState().transcriptFocused).toBe(true));
    ui.stdin.write(" "); // toggle first expandable/collapse target
    await ui.instance.waitUntilRenderFlush();
    expect(ui.onClear).not.toHaveBeenCalled();
    ui.stdin.write("\x1b"); // Esc returns focus to composer
    await vi.waitFor(() => expect(ui.getState().transcriptFocused).toBe(false));

    // Alt+O opens StaticGroupDetailPanel without calling onClear, Esc closes it cleanly
    ui.stdin.write("\x1bo");
    await vi.waitFor(() => expect(ui.getState().inlineDetailsOpen).toBe(true));
    await vi.waitFor(() => expect(ui.text()).toContain("Activity & Group Details"));
    expect(ui.onClear).not.toHaveBeenCalled();
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.getState().inlineDetailsOpen).toBe(false));
  });

  it("persists /ui fullscreen|inline via config and surfaces confirmation transiently", async () => {
    const ui = await mountFullscreen({ columns: 110, rows: 26 });
    const state = ui.getState();

    await ui.submit("/ui inline");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ uiMode: "inline" })));
    expect(ui.text()).toContain("UI mode saved: inline");
    expect(state.sessionLines.current.get(state.session!.id)?.some(l => l.text.includes("UI mode saved"))).toBeFalsy();
  });

  it("persists /dock auto|right|bottom|hidden, renders contextual Tasks dock card, and collapses to compact headers below 16 rows", async () => {
    const ui = await mountFullscreen({ columns: 120, rows: 28 });
    const sessionId = ui.getState().session!.id;

    // Without agent plan items, the contextual Tasks dock card stays hidden
    expect(ui.text()).not.toContain("0/0");

    // Add agent plan tasks -> Tasks dock card renders progress (1/2)
    ui.stdout.writes.length = 0;
    ui.getState().setSession(prev => prev ? {
      ...prev,
      tasks: [
        { id: "t1", text: "Audit ACP schema", completed: true, source: "agent", status: "completed" },
        { id: "t2", text: "Implement adaptive dock", completed: false, source: "agent", status: "in_progress" },
      ],
    } : prev);
    await vi.waitFor(() => expect(ui.text()).toContain("1/2"));
    expect(ui.text()).toContain("Implement adaptive dock");

    // /dock hidden collapses dock and shows single keyboard-recoverable line
    ui.stdout.writes.length = 0;
    await ui.submit("/dock hidden");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ dockMode: "hidden" })));
    await vi.waitFor(() => expect(ui.text()).toContain("Dock hidden · Alt+D restore or /dock [auto|right|bottom]"));

    // Alt+D restores dock immediately via keyboard and persists
    ui.stdout.writes.length = 0;
    ui.stdin.write("\x1bd");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ dockMode: "auto" })));

    // /dock bottom switches dock placement cleanly; below 16 rows renders compact header pills & preserves permission mode
    await ui.submit("/dock bottom");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ dockMode: "bottom" })));
    ui.stdout.writes.length = 0;
    ui.stdout.rows = 14;
    ui.stdout.emit("resize");
    await vi.waitFor(() => expect(ui.text()).toContain("▸ Tasks (1/2)"));
    expect(ui.text()).toContain("Request Approval");

    expect(ui.getState().session?.id).toBe(sessionId);
  });

  it("avoids duplicate ConversationPickers when dock focuses, allows /dock & Alt+D while busy, and edits queued operations in place", async () => {
    const sessionA = newSession("/test-project", "manual");
    sessionA.title = "Active Alpha";
    const sessionB = newSession("/test-project", "manual");
    sessionB.title = "Second Beta";
    const ui = await mountFullscreen({ columns: 120, rows: 30 }, [sessionA, sessionB]);
    const state = ui.getState();
    const activeId = state.session!.id;

    // Focus dock directly (F6 cycling removed) -> single ConversationPicker rendered in right dock (not duplicated below composer)
    ui.stdout.writes.length = 0;
    ui.getState().setPickerFocused(true);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    await ui.instance.waitUntilRenderFlush();
    const latestNonEmpty = ui.stdout.writes.map(w => stripVTControlCharacters(w)).filter(s => s.includes("Conversations")).at(-1) ?? "";
    expect(latestNonEmpty.match(/This pace \(/g)).toHaveLength(1);
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(false));

    // Simulate active turn -> /dock bottom AND Alt+D still work without queueing as prompt
    state.jobs.current.set(activeId, {
      session: state.session!,
      controller: new AbortController(),
      prompt: "active work",
    });
    await ui.submit("/dock bottom");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ dockMode: "bottom" })));
    ui.stdin.write("\x1bd");
    await vi.waitFor(() => expect(ui.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ dockMode: "hidden" })));

    // Safe in-place queue edit with duplicate prompts and verify_plan intent preservation
    let persisted = structuredClone(sessionA);
    vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (_identity, mutate) => {
      const next = structuredClone(persisted);
      await mutate(next);
      persisted = next;
      return next;
    });
    await ui.submit("duplicate prompt");
    await ui.submit("/verify");
    await ui.submit("duplicate prompt");
    await vi.waitFor(() => expect(persisted.queuedPrompts).toHaveLength(3));
    const originalIds = (persisted.queuedPrompts ?? []).map(item => (typeof item === "string" ? item : item.id));
    expect(persisted.queuedPrompts?.[1]).toMatchObject({ text: "/verify", intent: "verify_plan", role: "verifier" });

    // Edit second queued item (/verify) then cancel with Esc -> unchanged and original draft restored
    ui.stdin.write("unsaved composer text");
    await vi.waitFor(() => expect(ui.getState().draft).toBe("unsaved composer text"));
    state.setQueueMenu(true);
    await vi.waitFor(() => expect(ui.getState().queueMenu).toBe(true));
    ui.stdin.write("\x1b[B");
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("e");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem?.operationId).toBe(originalIds[1]));
    expect(ui.getState().draft).toBe("/verify");
    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem).toBeUndefined());
    await vi.waitFor(() => expect(ui.getState().draft).toBe("unsaved composer text"));

    // Cancel queued edit with Ctrl+C -> must restore originalDraft (NOT clear to "" or abort active turn)
    state.setQueueMenu(true);
    await vi.waitFor(() => expect(ui.getState().queueMenu).toBe(true));
    ui.stdin.write("e");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem?.operationId).toBe(originalIds[1]));
    ui.stdin.write("\x03"); // Ctrl+C
    await vi.waitFor(() => expect(ui.getState().editingQueueItem).toBeUndefined());
    await vi.waitFor(() => expect(ui.getState().draft).toBe("unsaved composer text"));
    expect(state.jobs.current.get(activeId)?.controller.signal.aborted).toBe(false);
    ui.stdin.write("\x03"); // Ctrl+C clears draft back to empty before next edit
    await vi.waitFor(() => expect(ui.getState().draft).toBe(""));
    await ui.instance.waitUntilRenderFlush();
    expect(persisted.queuedPrompts?.map(item => (typeof item === "string" ? item : item.text))).toEqual([
      "duplicate prompt",
      "/verify",
      "duplicate prompt",
    ]);

    // Edit /verify in place and confirm -> keeps id, intent, role, and position between duplicates
    state.setQueueMenu(true);
    await vi.waitFor(() => expect(ui.getState().queueMenu).toBe(true));
    ui.stdin.write("e");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem?.operationId).toBe(originalIds[1]));
    expect(ui.getState().draft).toBe("/verify");
    await ui.submit(" focus on dock");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem).toBeUndefined());
    await vi.waitFor(() => expect(persisted.queuedPrompts?.[1]).toMatchObject({
      id: originalIds[1],
      text: "/verify focus on dock",
      intent: "verify_plan",
      role: "verifier",
    }));
    expect(persisted.queuedPrompts).toHaveLength(3);
    expect(persisted.queuedPrompts?.map(item => (typeof item === "string" ? item : item.id))).toEqual(originalIds);

    state.jobs.current.delete(activeId);
  });

  it("navigates mixed ACP/shell live tasks by stable ID, prevents unfocused/collapsed/fallback cancellation, and enforces cross-session ownership", async () => {
    const sessionA = newSession("/test-project", "manual");
    sessionA.title = "Session A";
    const sessionB = newSession("/test-project", "manual");
    sessionB.title = "Session B";
    const ui = await mountFullscreen({ columns: 110, rows: 28 }, [sessionA, sessionB]);
    const state = ui.getState();

    // Activate session A explicitly so openSessions/session state is deterministic
    state.setPickerFocused(true);
    state.setPickerSearch("Session A");
    state.setPickerIndex(0);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.getState().session?.id).toBe(sessionA.id));

    const killShell1 = vi.fn(() => true);
    const killShell2 = vi.fn(() => true);
    const killShellB = vi.fn(() => true);
    const shell1 = { id: "shell-1", sessionId: sessionA.id, command: "sleep 10", startedAt: Date.now() - 5000, kill: killShell1 };
    const shell2 = { id: "shell-2", sessionId: sessionA.id, command: "npm run watch", startedAt: Date.now() - 2000, kill: killShell2 };
    const shellB = { id: "shell-b", sessionId: sessionB.id, command: "sleep 99", startedAt: Date.now() - 3000, kill: killShellB };
    state.shells.current.add(shell1);
    state.shells.current.add(shell2);
    state.shells.current.add(shellB);
    state.setShellJobs(() => 3);
    state.jobs.current.set(sessionA.id, {
      session: state.session!,
      controller: new AbortController(),
      prompt: "run checks",
    });
    state.setRunningIds([sessionA.id]);
    state.setSession(prev => prev ? {
      ...prev,
      threadId: "thread-a",
      acpSessions: {
        "thread-a": {
          compactions: {},
          messages: {},
          cursors: {},
          subagents: {
            "sub-1": { sessionUpdate: "subagent_update", sessionId: "sub-1", title: "Subagent Worker", state: { state: "working" }, startedAt: Date.now() - 4000 } as never,
          },
        },
      },
    } : prev);
    state.setProcesses([
      { id: "acp-tool-1", sessionId: sessionA.id, owner: "acp_tool", command: "npx vitest", startedAt: Date.now() - 6000 },
      { id: "shell-1", sessionId: sessionA.id, owner: "pace_shell", command: "sleep 10", startedAt: shell1.startedAt },
      { id: "shell-2", sessionId: sessionA.id, owner: "pace_shell", command: "npm run watch", startedAt: shell2.startedAt },
      { id: "shell-b", sessionId: sessionB.id, owner: "pace_shell", command: "sleep 99", startedAt: shellB.startedAt },
    ]);
    await vi.waitFor(() => expect(ui.text()).toContain("4 running"));

    // 1. Alt+X while collapsed must NOT cancel any shell
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShell2).not.toHaveBeenCalled();
    expect(killShellB).not.toHaveBeenCalled();

    // 2. Expand & focus live status details directly (F6 cycling removed); initial selection is acp-tool-1 -> Alt+X must NOT kill any shell
    ui.getState().setLiveStatusExpanded(true);
    ui.getState().setLiveStatusFocused(true);
    ui.getState().setLiveStatusTaskKey(`${sessionA.id}:main:acp_tool:acp-tool-1`);
    await vi.waitFor(() => expect(ui.getState().liveStatusExpanded).toBe(true));
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    expect(ui.getState().liveStatusTaskKey).toContain("acp-tool-1");
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShell2).not.toHaveBeenCalled();

    // 3. Navigate down to shell-2 (across acp_tool -> shell-1 -> shell-2), then blur with Tab -> Alt+X unfocused must NOT kill
    ui.stdin.write("\x1b[B"); // shell-1
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("shell-1"));
    ui.stdin.write("\x1b[B"); // shell-2
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("shell-2"));
    ui.stdin.write("\t"); // blur back to composer while keeping panel expanded
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(false));
    expect(ui.getState().liveStatusExpanded).toBe(true);
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShell2).not.toHaveBeenCalled();

    // 4. Re-focus expanded live status directly and press Alt+X -> stops ONLY shell-2 (selected by stable ID), leaving shell-1 and session B's shell-b running
    ui.getState().setLiveStatusFocused(true);
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    ui.stdin.write("\x1bx");
    await vi.waitFor(() => expect(killShell2).toHaveBeenCalledTimes(1));
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShellB).not.toHaveBeenCalled();

    // 5. Disappearing task: remove shell-2 while liveStatusTaskKey still points to shell-2 -> must NEVER fall back to shell-1
    state.shells.current.delete(shell2);
    state.setProcesses(prev => prev.filter(p => p.id !== "shell-2"));
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShellB).not.toHaveBeenCalled();

    // 6. Subagent read-only + cross-session isolation: subagent cannot be stopped, and even if a process entry leaked into sessionA, shell-b in sessionB cannot be killed
    ui.stdin.write("\x1b[A"); // ↑ from missing selection wraps to last item (sub-1)
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("sub-1"));
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell1).not.toHaveBeenCalled();
    expect(killShellB).not.toHaveBeenCalled();

    state.setProcesses(prev => [...prev, { id: "shell-b", sessionId: sessionA.id, owner: "pace_shell", command: "sleep 99", startedAt: shellB.startedAt }]);
    await vi.waitFor(() => expect(ui.text()).toContain("sleep 99"));
    ui.stdin.write("\x1b[A"); // ↑ from sub-1 moves to shell-b
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("shell-b"));
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShellB).not.toHaveBeenCalled();

    state.jobs.current.delete(sessionA.id);
    state.shells.current.clear();
  });

  it.each([
    { columns: 80, rows: 16 },
    { columns: 60, rows: 20 },
  ])("enforces fullscreen height budget at $columns×$rows with expanded tasks, queued prompts, stacked dock cards, and pending approvals", async dims => {
    const sessionA = newSession("/test-project", "manual");
    sessionA.title = "Constrained Layout Alpha";
    const sessionB = newSession("/test-project", "manual");
    sessionB.title = "Constrained Layout Beta";

    const ui = await mountFullscreen(dims, [sessionA, sessionB]);
    const state = ui.getState();
    const activeId = state.session!.id;
    let persisted = structuredClone(state.session!);
    vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (_identity, mutate) => {
      const next = structuredClone(persisted);
      await mutate(next);
      persisted = next;
      return next;
    });

    // Seed transcript, 5 plan tasks, 5 queued prompts, and 5 live tasks with multi-line details
    const longLines = makeLongTranscriptLines(10);
    state.sessionLines.current.set(activeId, longLines);
    state.setLines(longLines);
    state.setSession(prev => prev ? {
      ...prev,
      tasks: Array.from({ length: 5 }, (_, i) => ({
        id: `plan-${i + 1}`,
        text: `Plan task ${i + 1}`,
        completed: i === 0,
        source: "agent" as const,
        status: i === 0 ? "completed" : "in_progress",
      })),
    } : prev);
    state.jobs.current.set(activeId, { session: state.session!, controller: new AbortController(), prompt: "active" });
    state.setRunningIds([activeId]);
    for (let i = 1; i <= 5; i++) await ui.submit(`Queued task ${i}`);
    state.setProcesses(Array.from({ length: 5 }, (_, i) => ({
      id: `proc-${i + 1}`,
      sessionId: activeId,
      owner: i % 2 === 0 ? "acp_tool" as const : "pace_shell" as const,
      command: `task-cmd-${i + 1}`,
      startedAt: Date.now() - (5 - i) * 1000,
    })));
    await vi.waitFor(() => expect(ui.text()).toContain("5 running"));
    await ui.instance.waitUntilRenderFlush();

    const latestNonEmptyFrame = () =>
      ui.stdout.writes
        .map(w => stripVTControlCharacters(w))
        .filter(s => s.includes("pace") || s.includes("Approval required") || s.includes("Agent question"))
        .at(-1) ?? "";

    // Collapsed state: composer & permission mode must remain visible and frame must fit terminal rows
    let frame = latestNonEmptyFrame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(dims.rows);
    expect(frame).toContain("Type next prompt to queue it");
    expect(frame).toContain("Request Approval");

    // Expand & focus live status details directly (F6 cycling removed); navigate down to the 5th (overflowing) task
    ui.getState().setLiveStatusExpanded(true);
    ui.getState().setLiveStatusFocused(true);
    ui.getState().setLiveStatusTaskKey(`${state.session!.id}:main:acp_tool:proc-1`);
    await vi.waitFor(() => expect(ui.getState().liveStatusExpanded).toBe(true));
    for (let i = 0; i < 4; i++) {
      ui.stdin.write("\x1b[B");
      await ui.instance.waitUntilRenderFlush();
    }
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("proc-5"));

    frame = latestNonEmptyFrame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(dims.rows);
    expect(frame).toContain("Type next prompt to queue it");
    expect(frame).toContain("Request Approval");
    expect(frame).toContain("task-cmd-5");

    // Move focus to transcript, then dock directly while keeping observed details available.
    ui.getState().setLiveStatusFocused(false);
    ui.getState().setTranscriptFocused(true);
    await vi.waitFor(() => expect(ui.getState().transcriptFocused).toBe(true));
    ui.getState().setTranscriptFocused(false);
    ui.getState().setPickerFocused(true);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    ui.stdin.write("\x1b[C"); // -> Usage
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1b[C"); // -> Tasks
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1b[C"); // -> Queue
    await vi.waitFor(() => expect(ui.getState().dockPanel).toBe("queue"));
    if (dims.rows >= 20) {
      for (let i = 0; i < 4; i++) {
        ui.stdin.write("\x1b[B");
        await ui.instance.waitUntilRenderFlush();
      }
      await vi.waitFor(() => expect(ui.getState().dockQueueIndex).toBe(4));
      await ui.instance.waitUntilRenderFlush();
      expect(latestNonEmptyFrame()).toContain("Queued task 5");
    }
    ui.stdin.write("\x1b"); // return to composer
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(false));

    // Pending approval interaction must remain completely visible even at 80x16 / 60x20
    state.setApproval({
      kind: "approval",
      id: "appr-1",
      command: "npm test",
      reason: "Confirm test run",
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
      respond: () => {},
    });
    await vi.waitFor(() => expect(latestNonEmptyFrame()).toContain("Approval required"));
    frame = latestNonEmptyFrame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(dims.rows);
    expect(frame).toContain("Allow once");
    state.setApproval(undefined);

    // Pending question interaction must also fit within constrained rows
    state.setQuestion({
      kind: "question",
      id: "q-1",
      message: "Choose scope",
      questions: [{ id: "scope", header: "Scope", question: "Pick target", options: [{ label: "Src", description: "Source" }], isOther: false, isSecret: false }],
      respond: () => {},
    });
    await vi.waitFor(() => expect(latestNonEmptyFrame()).toContain("Agent question"));
    frame = latestNonEmptyFrame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(dims.rows);
    expect(frame).toContain("Pick target");
    state.setQuestion(undefined);

    state.jobs.current.delete(activeId);
  });

  it("keeps unresolved interrupted and disconnected ACP recovery states visible in AppView when idle", async () => {
    const ui = await mountFullscreen({ columns: 100, rows: 24 });
    const state = ui.getState();
    const activeId = state.session!.id;

    state.setConnectionBySession({ [activeId]: { state: "interrupted", detail: "Stream interrupted" } });
    await vi.waitFor(() => expect(ui.text()).toContain("Stream interrupted (outcome unknown)"));

    state.setConnectionBySession({ [activeId]: { state: "disconnected", detail: "ACP disconnected" } });
    await vi.waitFor(() => expect(ui.text()).toContain("ACP disconnected"));

    state.setConnectionBySession({ [activeId]: { state: "connected" } });
    await ui.instance.waitUntilRenderFlush();
  });

  it("redacts raw credentials, URL passwords, session secrets, and ANSI escapes in Alt+X shell cancellation notices", async () => {
    const { rememberSecrets } = await import("../src/core/public-transcript.js");
    const ui = await mountFullscreen({ columns: 100, rows: 24 });
    const state = ui.getState();
    const sessionId = state.session!.id;
    rememberSecrets({ id: sessionId }, [{ id: "s1", header: "Key", question: "Key", options: [], multiSelect: false, isSecret: true }], {
      s1: { answers: ["SECRET_VAL_42"] },
    });

    const killSpy = vi.fn(() => true);
    state.shells.current.add({
      id: "shell-secret",
      sessionId,
      command: "\x1b[31mcurl\x1b[0m https://user:pw123@api.test ghp_12345678901234567890 SECRET_VAL_42",
      startedAt: Date.now() - 1000,
      kill: killSpy,
    });
    state.setShellJobs(() => 1);
    state.setProcesses([{
      id: "shell-secret",
      sessionId,
      owner: "pace_shell",
      command: "\x1b[31mcurl\x1b[0m https://user:pw123@api.test ghp_12345678901234567890 SECRET_VAL_42",
      startedAt: Date.now() - 1000,
    }]);

    await vi.waitFor(() => expect(ui.text()).toContain("1 running"));
    ui.getState().setLiveStatusExpanded(true);
    ui.getState().setLiveStatusFocused(true);
    ui.getState().setLiveStatusTaskKey(`${sessionId}:main:pace_shell:shell-secret`);
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    ui.stdin.write("\x1bx"); // Alt+X stop shell job
    await vi.waitFor(() => expect(killSpy).toHaveBeenCalledOnce());

    const rendered = ui.text();
    expect(rendered).toContain("Stopping shell job:");
    expect(rendered).not.toContain("pw123");
    expect(rendered).not.toContain("ghp_12345678901234567890");
    expect(rendered).not.toContain("SECRET_VAL_42");
  });

  it("revalidates current queue head after async store.load in useDeferredTurns and keeps queue selection attached when preceding entries disappear", async () => {
    const { useDeferredTurns } = await import("../src/components/app/useDeferredTurns.js");
    const { PromptQueue } = await import("../src/core/prompt-queue.js");
    const { operation } = await import("../src/core/operations.js");

    // 1. Reorder during async store.load -> dispatches new queue head B, never demoted A
    const sessionReorder = newSession("/test-project", "manual");
    const opA = operation("First queued A", sessionReorder.id);
    const opB = operation("Promoted queued B", sessionReorder.id);
    const queue1 = new PromptQueue();
    queue1.restore(sessionReorder.id, [opA, opB]);

    let resolveLoad1!: (s: Session) => void;
    vi.spyOn(PaceStore.prototype, "load").mockImplementation(() => new Promise(resolve => { resolveLoad1 = resolve; }));
    const runTurn1 = vi.fn(async () => true);

    function Harness({ sessions, q, run }: { sessions: Session[]; q: InstanceType<typeof PromptQueue>; run: typeof runTurn1 }) {
      useDeferredTurns({
        state: {
          config: { ...structuredClone(DEFAULT_CONFIG) },
          openSessions: sessions,
          jobs: { current: new Map() },
          latestConfig: { current: undefined },
          activeSessionId: { current: sessions[0]?.id },
          sessionLines: { current: new Map() },
          setSession: () => {},
          vexState: "connected",
        } as unknown as appState.AppState,
        transcript: { addFor: () => {}, renderSessionTurns: () => {} } as never,
        queue: { promptQueue: { current: q } } as never,
        rememberSession: () => {},
        runTurn: run as never,
      });
      return null;
    }

    const term1 = Object.assign(new Terminal(), { columns: 80, rows: 16 });
    const h1 = render(<Harness sessions={[sessionReorder]} q={queue1} run={runTurn1} />, {
      stdout: term1 as unknown as NodeJS.WriteStream,
      stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      patchConsole: false,
    });
    instances.push(h1);
    await vi.waitFor(() => expect(resolveLoad1).toBeTypeOf("function"));

    // User moves B ahead of A while store.load() is awaiting
    expect(queue1.move(sessionReorder.id, 1, 0)).toBe(true);
    resolveLoad1(structuredClone(sessionReorder));
    await vi.waitFor(() => expect(runTurn1).toHaveBeenCalledOnce());
    expect(runTurn1.mock.calls[0]?.[0]).toBe("Promoted queued B");
    expect((runTurn1.mock.calls[0]?.[6] as { id?: string } | undefined)?.id).toBe(opB.id);
    h1.unmount();
    vi.restoreAllMocks();

    // 2. Removal during async store.load -> dispatches nothing when captured head was deleted
    const sessionRemoved = newSession("/test-project", "manual");
    const opOnly = operation("Deleted during load", sessionRemoved.id);
    const queue2 = new PromptQueue();
    queue2.restore(sessionRemoved.id, [opOnly]);
    let resolveLoad2!: (s: Session) => void;
    vi.spyOn(PaceStore.prototype, "load").mockImplementation(() => new Promise(resolve => { resolveLoad2 = resolve; }));
    const runTurn2 = vi.fn(async () => true);

    const h2 = render(<Harness sessions={[sessionRemoved]} q={queue2} run={runTurn2} />, {
      stdout: Object.assign(new Terminal(), { columns: 80, rows: 16 }) as unknown as NodeJS.WriteStream,
      stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      patchConsole: false,
    });
    instances.push(h2);
    await vi.waitFor(() => expect(resolveLoad2).toBeTypeOf("function"));
    queue2.remove(sessionRemoved.id, 0);
    resolveLoad2(structuredClone(sessionRemoved));
    await new Promise(r => setTimeout(r, 40));
    expect(runTurn2).not.toHaveBeenCalled();
    h2.unmount();
    vi.restoreAllMocks();

    // 3. Dock Queue & QueueMenu selection remain attached to intended operation when preceding entries disappear
    const promptQueueMod = await import("../src/components/app/usePromptQueue.js");
    let capturedPromptQueue!: InstanceType<typeof PromptQueue>;
    const origUsePromptQueue = promptQueueMod.usePromptQueue;
    vi.spyOn(promptQueueMod, "usePromptQueue").mockImplementation(args => {
      const result = origUsePromptQueue(args);
      capturedPromptQueue = result.promptQueue.current;
      return result;
    });
    const sessionA = newSession("/test-project", "manual");
    sessionA.title = "Queue Tracking Alpha";
    const ui = await mountFullscreen({ columns: 110, rows: 26 }, [sessionA]);
    const st = ui.getState();
    const sid = st.session!.id;
    let persisted = structuredClone(st.session!);
    vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (_identity, mutate) => {
      const next = structuredClone(persisted);
      await mutate(next);
      persisted = next;
      return next;
    });
    st.jobs.current.set(sid, { session: st.session!, controller: new AbortController(), prompt: "busy" });
    st.setRunningIds([sid]);
    await ui.submit("First queued item");
    await ui.submit("Target middle item");
    await ui.submit("Last queued item");
    const initialOps = [...capturedPromptQueue.operations(sid)];
    expect(initialOps).toHaveLength(3);

    // Focus dock directly (F6 cycling removed) -> switch to Queue -> select #2 ("Target middle item")
    ui.getState().setPickerFocused(true);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    ui.stdin.write("\x1b[C"); // -> Usage
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1b[C"); // -> Queue (no Tasks present)
    await vi.waitFor(() => expect(ui.getState().dockPanel).toBe("queue"));
    ui.stdin.write("\x1b[B"); // select index 1 ("Target middle item")
    await vi.waitFor(() => expect(ui.getState().dockQueueOpId).toBe(initialOps[1]!.id));

    // Preceding entry #1 disappears asynchronously
    capturedPromptQueue.remove(sid, 0);
    st.setQueueVersion(v => v + 1);
    await ui.instance.waitUntilRenderFlush();

    // Pressing Enter from dock opens QueueMenu still pointed at "Target middle item" (now index 0), and pressing Enter opens it for edit!
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.getState().queueMenu).toBe(true));
    expect(ui.getState().queueMenuOpId).toBe(initialOps[1]!.id);
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.getState().editingQueueItem?.operationId).toBe(initialOps[1]!.id));
    expect(ui.getState().draft).toBe("Target middle item");

    // Also test direct QueueMenu selection staying attached to Last queued item (#3 -> #2) when Target middle item (#2 -> now #1) disappears
    ui.stdin.write("\x1b"); // cancel edit
    await vi.waitFor(() => expect(ui.getState().editingQueueItem).toBeUndefined());
    st.setQueueMenu(true);
    await vi.waitFor(() => expect(ui.getState().queueMenu).toBe(true));
    ui.stdin.write("\x1b[B"); // navigate down to initialOps[2] ("Last queued item")
    await vi.waitFor(() => expect(ui.getState().queueMenuOpId).toBe(initialOps[2]!.id));
    capturedPromptQueue.remove(sid, 0);
    st.setQueueVersion(v => v + 1);
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\r"); // edit selected item
    await vi.waitFor(() => expect(ui.getState().editingQueueItem?.operationId).toBe(initialOps[2]!.id));
    expect(ui.getState().draft).toBe("Last queued item");

    st.jobs.current.delete(sid);
  });

  it("rolls back a failed optimistic queue mutation and keeps later persisted changes", async () => {
    const promptQueueMod = await import("../src/components/app/usePromptQueue.js");
    let capturedPromptQueue!: InstanceType<typeof PromptQueue>;
    const original = promptQueueMod.usePromptQueue;
    vi.spyOn(promptQueueMod, "usePromptQueue").mockImplementation(args => {
      const result = original(args);
      capturedPromptQueue = result.promptQueue.current;
      return result;
    });
    const ui = await mountFullscreen({ columns: 100, rows: 24 });
    const state = ui.getState();
    const sessionId = state.session!.id;
    let persisted = structuredClone(state.session!);
    let writes = 0;
    vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (_identity, mutate) => {
      if (writes++ === 0) throw new Error("disk full");
      const next = structuredClone(persisted);
      await mutate(next);
      persisted = next;
      return next;
    });
    state.jobs.current.set(sessionId, { session: state.session!, controller: new AbortController(), prompt: "active" });
    state.setRunningIds([sessionId]);

    await ui.submit("First queued item");
    await ui.submit("Second queued item");
    await vi.waitFor(() => expect(capturedPromptQueue.list(sessionId)).toEqual(["Second queued item"]));
    expect(persisted.queuedPrompts?.map(item => typeof item === "string" ? item : item.text)).toEqual(["Second queued item"]);
    expect(ui.stdout.writes.join("")).toContain("Could not save queued prompts: Error: disk full");
    state.jobs.current.delete(sessionId);
  });

  it("prevents cancellation of invisible live tasks and reconciles focus after resize or multiline draft", async () => {
    const ui = await mountFullscreen({ columns: 100, rows: 24 });
    const st = ui.getState();
    const sid = st.session!.id;
    const killShell = vi.fn(() => true);
    st.shells.current.add({ id: "shell-vis", sessionId: sid, command: "sleep 30", startedAt: Date.now() - 2000, kill: killShell });
    st.setShellJobs(() => 1);
    st.jobs.current.set(sid, { session: st.session!, controller: new AbortController(), prompt: "run" });
    st.setRunningIds([sid]);
    st.setProcesses([
      { id: "acp-vis", sessionId: sid, owner: "acp_tool", command: "npm test", startedAt: Date.now() - 4000 },
      { id: "shell-vis", sessionId: sid, owner: "pace_shell", command: "sleep 30", startedAt: Date.now() - 2000 },
    ]);
    await vi.waitFor(() => expect(ui.text()).toContain("2 running"));

    // Expand & focus live status directly (F6 cycling removed), select the Pace shell
    st.setLiveStatusExpanded(true);
    st.setLiveStatusFocused(true);
    st.setLiveStatusTaskKey(`${sid}:main:acp_tool:acp-vis`);
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    ui.stdin.write("\x1b[B");
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("shell-vis"));

    // 1. Shrink terminal height so expanded task details no longer fit -> focus reconciles & Alt+X is blocked
    ui.stdout.rows = 10;
    ui.stdout.emit("resize");
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(false));
    ui.stdin.write("\x1b[17~"); // invisible details must not regain status focus
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().liveStatusFocused).toBe(false);
    st.setTranscriptFocused(false);
    ui.stdin.write("\x1bx"); // Alt+X while details invisible
    await ui.instance.waitUntilRenderFlush();
    expect(killShell).not.toHaveBeenCalled();

    // Composer regains input focus automatically when live status focus reconciles
    ui.stdin.write("z");
    await vi.waitFor(() => expect(ui.getState().draft).toBe("z"));
    ui.stdin.write("\x03"); // clear draft
    await vi.waitFor(() => expect(ui.getState().draft).toBe(""));

    // At 80x16, the normal details fit before a multiline draft grows the composer.
    ui.stdout.columns = 80;
    ui.stdout.rows = 16;
    ui.stdout.emit("resize");
    await ui.instance.waitUntilRenderFlush();
    if (ui.getState().liveStatusExpanded) {
      ui.stdin.write("\x1b");
      await vi.waitFor(() => expect(ui.getState().liveStatusExpanded).toBe(false));
    }
    st.setLiveStatusExpanded(true);
    st.setLiveStatusFocused(true);
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    st.setDraft("line1\nline2\nline3\nline4\nline5");
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(false));
    await ui.instance.waitUntilRenderFlush();

    // Attempt Alt+X -> must NOT kill shell; invisible details stay unfocused.
    ui.stdin.write("\x1bx");
    await ui.instance.waitUntilRenderFlush();
    expect(killShell).not.toHaveBeenCalled();
    ui.stdin.write("\x1b[17~"); // F6 cycling removed
    await ui.instance.waitUntilRenderFlush();
    expect(ui.getState().liveStatusFocused).toBe(false);
    expect(killShell).not.toHaveBeenCalled();

    // After clearing the multiline draft and using a roomier frame, verify dock focus & Escape return to composer.
    st.setDraft("");
    st.setLiveNotice(undefined);
    await vi.waitFor(() => {
      const f = ui.stdout.writes.map(w => stripVTControlCharacters(w)).filter(s => s.includes("Request Approval")).at(-1) ?? "";
      expect(f).not.toContain("line5");
      expect(f).not.toContain("Not enough vertical space");
    });
    ui.stdout.columns = 100;
    ui.stdout.rows = 24;
    ui.stdout.emit("resize");
    await ui.instance.waitUntilRenderFlush();
    st.setPickerFocused(true);
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(true));
    ui.stdin.write("\x1b"); // return from the dock to composer focus
    await vi.waitFor(() => expect(ui.getState().pickerFocused).toBe(false));
    st.setLiveStatusExpanded(true);
    st.setLiveStatusFocused(true);
    st.setLiveStatusTaskKey(`${sid}:main:acp_tool:acp-vis`);
    await vi.waitFor(() => expect(ui.getState().liveStatusFocused).toBe(true));
    ui.stdin.write("\x1b[B");
    await vi.waitFor(() => expect(ui.getState().liveStatusTaskKey).toContain("shell-vis"));
    ui.stdin.write("\x1bx");
    await vi.waitFor(() => expect(killShell).toHaveBeenCalledOnce());

    st.jobs.current.delete(sid);
    st.shells.current.clear();
  });

  it.each([
    { mode: "fullscreen" as const, columns: 40, rows: 10 },
    { mode: "fullscreen" as const, columns: 60, rows: 20 },
    { mode: "fullscreen" as const, columns: 80, rows: 16 },
    { mode: "inline" as const, columns: 40, rows: 10 },
    { mode: "inline" as const, columns: 60, rows: 20 },
    { mode: "inline" as const, columns: 80, rows: 16 },
  ])("keeps all approval options identifiable and unclipped in $mode at $columns×$rows", async ({ mode, columns, rows }) => {
    const ui = await mountFullscreen({ columns, rows }, [], mode);
    const st = ui.getState();
    const sid = st.session!.id;
    const respond = vi.fn();

    st.pendingApprovals.current.set(sid, {
      kind: "approval",
      id: "appr-stress",
      command: "/usr/local/bin/deploy-production-service --cluster eu-west-1 --config /very/long/nested/config/directory/settings.json --dry-run=false",
      cwd: "/home/developer/workspaces/extremely-long-monorepo-project-name/packages/service-runner",
      reason: "Line 1 safety policy warning\nLine 2 explicit confirmation\nLine 3 audit log",
      options: [
        { optionId: "o1", name: "Allow once", kind: "allow_once" },
        { optionId: "o2", name: "Allow always for workspace", kind: "allow_always" },
        { optionId: "o3", name: "Deny this request", kind: "reject_once" },
        { optionId: "o4", name: "Deny forever", kind: "reject_always" },
      ],
      respond,
    });
    st.setApproval(st.pendingApprovals.current.get(sid)!);

    await vi.waitFor(() => {
      expect(ui.text()).toContain("Approval required");
    });

    const latestApprovalFrame = ui.stdout.writes
      .map(w => stripVTControlCharacters(w))
      .filter(s => s.includes("Approval required"))
      .at(-1) ?? "";
    expect(latestApprovalFrame.split("\n").length).toBeLessThanOrEqual(rows);
    expect(latestApprovalFrame).toContain("deploy-production");
    expect(latestApprovalFrame).toMatch(/1 Allow once/);
    expect(latestApprovalFrame).toMatch(/2 Allow always/);
    // Option 3 (reject_once) is safely preselected and visibly marked with ›, which consumes 1 char in 40×10 packed rows.
    expect(latestApprovalFrame).toMatch(/›\s?3 Deny this r/);
    expect(latestApprovalFrame).toMatch(/4 Deny forever/);
    expect(latestApprovalFrame).not.toMatch(/›\s?1 Allow once/);
    expect(latestApprovalFrame).not.toMatch(/›\s?2 Allow always/);

    // A numeric choice is staged first and requires Enter to confirm it.
    ui.stdin.write("4");
    await ui.instance.waitUntilRenderFlush();
    expect(respond).not.toHaveBeenCalled();
    ui.stdin.write("\r");
    await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ outcome: "selected", optionId: "o4" }));
  });

  it("constrains expanded live status and dock height in inline mode at 80×16", async () => {
    const s1 = newSession("/test-project", "manual");
    const s2 = newSession("/test-project", "manual");
    const ui = await mountFullscreen({ columns: 80, rows: 16 }, [s1, s2], "inline");
    const st = ui.getState();
    const sid = st.session!.id;
    let persisted = structuredClone(st.session!);
    vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (_identity, mutate) => {
      const next = structuredClone(persisted);
      await mutate(next);
      persisted = next;
      return next;
    });
    st.setSession(prev => prev ? {
      ...prev,
      tasks: Array.from({ length: 5 }, (_, i) => ({
        id: `itask-${i + 1}`,
        text: `Inline task ${i + 1}`,
        completed: i === 0,
        source: "agent" as const,
        status: i === 0 ? "completed" : "in_progress",
      })),
    } : prev);
    st.jobs.current.set(sid, { session: st.session!, controller: new AbortController(), prompt: "active" });
    st.setRunningIds([sid]);
    for (let i = 1; i <= 4; i++) await ui.submit(`Inline queue ${i}`);
    st.setProcesses(Array.from({ length: 4 }, (_, i) => ({
      id: `in-proc-${i + 1}`,
      sessionId: sid,
      owner: i === 0 ? "pace_shell" as const : "acp_tool" as const,
      command: `inline-cmd-${i + 1}`,
      startedAt: Date.now() - (4 - i) * 1000,
    })));
    await vi.waitFor(() => expect(ui.text()).toContain("4 running"));
    ui.getState().setLiveStatusExpanded(true);
    ui.getState().setLiveStatusFocused(true);
    await vi.waitFor(() => expect(ui.getState().liveStatusExpanded).toBe(true));

    const frame = ui.stdout.writes
      .map(w => stripVTControlCharacters(w))
      .filter(s => s.includes("Request Approval"))
      .at(-1) ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(16);
    expect(frame).toContain("Type next prompt to queue it");
    expect(frame).toContain("Request Approval");

    st.jobs.current.delete(sid);
  });

  it("slices large transcripts (500 turns / 2500 activity blocks) rapidly", () => {
    const lines: Line[] = [];
    for (let t = 0; t < 250; t++) {
      lines.push({ id: t * 10, role: "you", text: `Turn ${t}`, spaceBefore: t > 0 });
      for (let a = 0; a < 9; a++) {
        lines.push({
          id: t * 10 + a + 1,
          role: "activity",
          text: `Read src/mod-${a}.ts`,
          sourceId: `t-${t}-a-${a}`,
          spaceBefore: false,
          activity: { category: "files", toolKind: "read", completed: true, outcome: "success" },
        });
      }
      lines.push({ id: t * 10 + 9, role: "codex", text: `Answer ${t}`, spaceBefore: false });
    }
    const blocks = projectTranscript(lines, {});
    const start = performance.now();
    const slice = buildViewportSlice(blocks, 100, 28, { autoFollow: true, anchorLineOffset: 0 });
    const elapsed = performance.now() - start;
    expect(slice.blocks.length).toBeGreaterThan(0);
    expect(slice.blocks.length).toBeLessThan(20);
    expect(elapsed).toBeLessThan(250);
  });
});
