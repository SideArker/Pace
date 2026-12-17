import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { WorkingStatus } from "../src/components/WorkingStatus.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { finishPublic, upsertPublic } from "../src/core/public-transcript.js";
import { activityPage, sessionTitle } from "../src/remote/session-projection.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Config, Session } from "../src/shared/types.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import { createTranscriptActions } from "../src/components/app/transcript-actions.js";

vi.mock("../src/benchmark/preferences.js", () => ({
  loadPreferences: async () => undefined,
  savePreferences: async () => {},
  baselineChoices: async () => [],
}));

class Terminal extends Writable {
  isTTY = true;
  columns = 110;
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

async function mountApp(mode: "inline" | "fullscreen") {
  let state!: appState.AppState;
  const origUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((m) => {
    state = origUseAppState(m);
    return state;
  });
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({
    ...structuredClone(DEFAULT_CONFIG),
    colorScheme: "default",
    skillFolder: null,
  } as Config);
  vi.spyOn(PaceStore.prototype, "saveConfig").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "update").mockImplementation(async (identity, mutate) => {
    const base = state.sessionRef.current?.id === identity.id
      ? structuredClone(state.sessionRef.current)
      : newSession(identity.projectPath, "auto");
    mutate(base);
    return base;
  });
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

  const stdout = new Terminal();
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
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => {
    expect(state?.session).toBeTruthy();
    expect(state?.config).toBeTruthy();
    expect(stripVTControlCharacters(stdout.writes.join(""))).toMatch(/Ask Pace or type \/|Vex unavailable/);
  });
  await instance.waitUntilRenderFlush();

  return {
    stdout,
    stdin,
    instance,
    onClear,
    getState: () => state,
    text: () => stripVTControlCharacters(stdout.writes.join("")),
    async submit(cmd: string) {
      stdin.write(cmd);
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await instance.waitUntilRenderFlush();
    },
  };
}

describe("durable transcript vs transient live UI separation", () => {
  it("routes UI confirmations, mode changes, refreshes, and Bash toggles to TransientNoticeBar without polluting sessionLines", async () => {
    const ui = await mountApp("fullscreen");
    const state = ui.getState();
    const sessionId = state.session!.id;

    await ui.submit("!");
    await vi.waitFor(() => expect(ui.text()).toContain("Bash mode on"));
    await ui.submit("!");
    await vi.waitFor(() => expect(ui.text()).toContain("Bash mode off"));

    await ui.submit("/theme ocean");
    await vi.waitFor(() => expect(ui.text()).toContain("Color scheme: ocean."));

    await ui.submit("/approval bash limited");
    await vi.waitFor(() => expect(ui.text()).toContain("Approval mode: limited."));

    await ui.submit("/auto");
    await vi.waitFor(() => expect(ui.text()).toContain("Auto routing enabled"));

    await ui.submit("/usage refresh");
    await vi.waitFor(() => expect(ui.text()).toContain("Refreshing usage quotas"));

    const lines = ui.getState().sessionLines.current.get(sessionId) ?? [];
    expect(lines).toEqual([]);
  });

  it("opens Alt+O group detail panel in inline mode without clearing scrollback", async () => {
    const ui = await mountApp("inline");
    const sessionId = ui.getState().session!.id;
    const lines = [
      { id: 1, role: "you" as const, text: "Check files", spaceBefore: false },
      { id: 2, role: "activity" as const, text: "Read src/app.ts", sourceId: "a1", spaceBefore: false, activity: { category: "files" as const, toolKind: "read", detail: "line 1\nline 2", completed: true, outcome: "success" as const } },
    ];
    ui.getState().sessionLines.current.set(sessionId, lines);
    ui.getState().setLines(lines);
    await vi.waitFor(() => expect(ui.text()).toContain("Check files"));

    ui.stdin.write("\x1bo"); // Alt+O
    await vi.waitFor(() => expect(ui.getState().inlineDetailsOpen).toBe(true));
    await vi.waitFor(() => expect(ui.text()).toContain("Activity & Group Details"));
    expect(ui.onClear).not.toHaveBeenCalled();

    ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.getState().inlineDetailsOpen).toBe(false));
  });

  it("excludes transient ACP notices and deduplicates replayable notices across publicTranscript, linesFromSession, live addFor, and remote projection", () => {
    const session = newSession("/test", "auto");
    const attempt = {
      id: "a1",
      taskId: session.id,
      stage: "final" as const,
      role: "main" as const,
      route: session.route,
      status: "running" as const,
      startedAt: new Date().toISOString(),
      instructions: [],
      observations: [],
    };
    upsertPublic(attempt, {
      id: "sys-transient",
      kind: "system",
      text: "Agent authentication: unknown",
      intent: "auth",
      durability: "transient",
      dedupeKey: "auth:unknown",
    });
    upsertPublic(attempt, {
      id: "sys-dup-1",
      kind: "system",
      text: "ACP unsupported: _future_event",
      intent: "diagnostic",
      durability: "durable",
      dedupeKey: "diagnostic:unsupported:_future_event",
    });
    upsertPublic(attempt, {
      id: "sys-dup-2",
      kind: "system",
      text: "ACP unsupported: _future_event",
      intent: "diagnostic",
      durability: "durable",
      dedupeKey: "diagnostic:unsupported:_future_event",
    });
    upsertPublic(attempt, {
      id: "q1",
      kind: "question",
      text: "Which branch?\nYou: main",
    });
    session.attempts = [attempt];
    finishPublic(attempt, "Done.");
    const pub = attempt.publicTranscript ?? [];
    expect(pub.some(e => e.id === "sys-dup-1")).toBe(true);
    expect(pub.some(e => e.id === "q1")).toBe(true);

    session.turns.push({
      prompt: "Check repo",
      result: "Done.",
      at: new Date().toISOString(),
      publicTranscript: [
        ...pub,
        { id: "sys-transient-legacy", kind: "system", at: new Date().toISOString(), text: "Reconnecting", durability: "transient" },
        { id: "sys-dup-replay", kind: "system", at: new Date().toISOString(), text: "ACP unsupported: _future_event", durability: "durable", dedupeKey: "diagnostic:unsupported:_future_event" },
        { id: "q-legacy", kind: "info", at: new Date().toISOString(), text: "Confirm target?\nYou: staging" },
      ],
    });

    const reconstructed = linesFromSession(session, 1, ref => ref);
    const texts = reconstructed.lines.map(l => l.text);
    expect(texts.filter(t => t === "ACP unsupported: _future_event")).toHaveLength(1);
    expect(texts).not.toContain("Reconnecting");
    expect(texts).toContain("Which branch?\nYou: main");
    expect(texts).toContain("Confirm target?\nYou: staging");

    const page = activityPage(session);
    expect(page.items.map(i => i.text)).not.toContain("Reconnecting");
    expect(page.items.filter(i => i.text === "ACP unsupported: _future_event")).toHaveLength(1);

    // Live addFor dedupes by dedupeKey and forwards transient notices only to notify
    const sessionLines = { current: new Map<string, ReturnType<typeof linesFromSession>["lines"]>() };
    const notify = vi.fn();
    let liveLines: ReturnType<typeof linesFromSession>["lines"] = [];
    const actions = createTranscriptActions({
      store: new PaceStore("/tmp"),
      nextId: { current: 1 },
      activeSessionId: { current: session.id },
      sessionLines,
      systemDedupeKeys: { current: new Map() },
      preSessionLines: { current: [] },
      lastReasoningTokens: { current: new Map() },
      setLines: next => { liveLines = typeof next === "function" ? next(liveLines) : next; },
      setProcesses: vi.fn(),
      notify,
    });
    actions.addFor(session.id, "system", "Stalled waiting", { durability: "transient", intent: "transient" });
    expect(notify).toHaveBeenCalledWith("info", "Stalled waiting", session.id);
    expect(sessionLines.current.get(session.id) ?? []).toHaveLength(0);

    actions.addFor(session.id, "system", "Notice once", { durability: "durable", dedupeKey: "k1" });
    actions.addFor(session.id, "system", "Notice once", { durability: "durable", dedupeKey: "k1" });
    expect(sessionLines.current.get(session.id)).toHaveLength(1);
  });

  it("suppresses unrequested command output in collapsed WorkingStatus", () => {
    const out = new Terminal();
    const inst = render(
      <WorkingStatus
        busy
        status="Running: npm test"
        runningCount={1}
        shellJobs={0}
        tick={0}
        expanded={false}
        liveTasks={[{ key: "s1:main:acp_tool:cmd-1", id: "cmd-1", sessionId: "s1", entityKind: "acp_tool", title: "npm test", startedAt: Date.now(), status: "running", capabilities: { canStopTask: false, canSendInput: false }, detailLines: ["UNIQUE_DUP_LINE"] }]}
      />,
      { stdout: out, interactive: false, patchConsole: false },
    );
    inst.unmount();
    const rendered = stripVTControlCharacters(out.writes.join(""));
    expect(rendered).toContain("npm test");
    expect(rendered).not.toContain("UNIQUE_DUP_LINE");
  });

  it("surfaces session_info_update title in remote projection and fullscreen header unless explicitly renamed", async () => {
    const s = newSession("/repo", "auto");
    s.threadId = "acp-t1";
    s.acpSessions = {
      "acp-t1": {
        info: { sessionUpdate: "session_info_update", title: "Live ACP Session Title", updatedAt: new Date().toISOString() },
        compactions: {},
        subagents: {},
        messages: {},
        cursors: {},
      },
    } as unknown as Session["acpSessions"];
    expect(sessionTitle(s)).toBe("Live ACP Session Title");

    s.title = "Explicit User Title";
    expect(sessionTitle(s)).toBe("Explicit User Title");

    const ui = await mountApp("fullscreen");
    const state = ui.getState();
    const liveSession: Session = {
      ...state.session!,
      title: undefined,
      threadId: "acp-live",
      acpSessions: s.acpSessions,
    };
    ui.getState().setSession({
      ...liveSession,
      acpSessions: {
        "acp-live": s.acpSessions!["acp-t1"]!,
      },
    });
    await vi.waitFor(() => expect(ui.text()).toContain("Live ACP Session Title"));
  });
});
