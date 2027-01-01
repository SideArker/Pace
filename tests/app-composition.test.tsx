import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import * as conversations from "../src/components/app/useConversations.js";
import * as sessionActions from "../src/components/app/useSessionActions.js";
import * as transcriptActions from "../src/components/app/transcript-actions.js";
import { newSession, PaceStore, projectKey } from "../src/core/sessions.js";
import { parseLegacySession } from "../src/core/legacy-conversations.js";
import * as runtime from "../src/components/app/runtime.js";
import { operation } from "../src/core/operations.js";
import { parseSessionSummary } from "../src/core/session-record.js";
import type { Session } from "../src/shared/types.js";
import { FileEdits } from "../src/core/file-edits.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { COLOR_SCHEMES } from "../src/shared/colors.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import * as memoryConfig from '../src/core/memory/config.js';
import * as globalMemory from '../src/core/memory/global.js';
import { memorySetupService } from '../src/core/memory/setup.js';
import { rulesService } from '../src/core/rules.js';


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
  vi.unstubAllEnvs();
});

async function mount(dimensions?: { columns: number; rows: number }, saved: Session[] = [], mode: "inline" | "fullscreen" = "inline") {
  vi.spyOn(memoryConfig, 'loadMemory').mockResolvedValue({ state: 'unconfigured' });
  vi.spyOn(globalMemory, 'loadGlobalMemory').mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", skillFolder: null });
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue(saved.length ? [{ projectPath: saved[0]!.projectPath, exists: true, sessions: saved.map(session => parseSessionSummary(session, session.projectPath)!) }] : []);
  const save = vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  const saveFeedback = vi.spyOn(PaceStore.prototype, "saveFeedback").mockResolvedValue("/tmp/pace/feedback/inbox/feedback.json");
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({ agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {} }));
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([{ agent: "codex", limits: {} }]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);
  let mountedState: appState.AppState | undefined;
  const previousUseAppState = vi.isMockFunction(appState.useAppState)
    ? appState.useAppState.getMockImplementation()
    : undefined;
  const baseUseAppState = previousUseAppState ?? appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    mountedState = baseUseAppState(...args);
    return mountedState;
  });
  const stdout = Object.assign(new Terminal(), dimensions);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const onClear = vi.fn();
  const instance = render(<App onClear={onClear} mode={mode} />, {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false,
    alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(Boolean(mountedState?.session && mountedState?.config && mountedState?.status === "Ready")).toBe(true));
  await instance.waitUntilRenderFlush();
  return {
    stdout, stdin, instance, onClear, save, saveFeedback,
    async submit(text: string) {
      stdin.write(text);
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await instance.waitUntilRenderFlush();
    },
  };
}

it.each(["inline", "fullscreen"] as const)("keeps published transcript snapshots stable across switching and coalesced streaming (%s)", async mode => {
  let state!: appState.AppState;
  let activateSession!: ReturnType<typeof sessionActions.useSessionActions>["activateSession"];
  let transcript!: ReturnType<typeof transcriptActions.createTranscriptActions>;
  const useAppState = appState.useAppState;
  const useSessionActions = sessionActions.useSessionActions;
  const createTranscriptActions = transcriptActions.createTranscriptActions;
  vi.spyOn(appState, "useAppState").mockImplementation(uiMode => { state = useAppState(uiMode); return state; });
  vi.spyOn(sessionActions, "useSessionActions").mockImplementation(args => {
    const actions = useSessionActions(args); activateSession = actions.activateSession; return actions;
  });
  vi.spyOn(transcriptActions, "createTranscriptActions").mockImplementation(args => { transcript = createTranscriptActions(args); return transcript; });
  const saved = [newSession("/fixture", "manual"), newSession("/fixture", "manual")];
  vi.spyOn(PaceStore.prototype, "load").mockImplementation(async (_project, id) => saved.find(item => item.id === id));
  const ui = await mount(undefined, saved, mode);
  await activateSession(saved[0]!);
  await ui.instance.waitUntilRenderFlush();
  const initial = state.lines;
  const initialContents = [...initial];
  transcript.addFor(saved[0]!.id, "codex", "First chunk", { sourceId: "stream", streaming: true });
  await vi.waitFor(() => expect(state.lines.some(line => line.text === "First chunk")).toBe(true));
  expect(initial).toEqual(initialContents);
  const firstChunk = state.lines;
  transcript.addFor(saved[0]!.id, "codex", "Second chunk", { sourceId: "stream", streaming: true });
  await activateSession(saved[1]!);
  await ui.instance.waitUntilRenderFlush();
  const secondSession = state.lines;
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(firstChunk.some(line => line.text === "First chunk")).toBe(true);
  expect(secondSession.some(line => line.sourceId === "stream")).toBe(false);
  expect(state.lines).toBe(secondSession);
  await activateSession(saved[0]!);
  await vi.waitFor(() => expect(state.lines.some(line => line.text === "Second chunk")).toBe(true));
  const restored = state.lines;
  transcript.addFor(saved[0]!.id, "codex", "Finished", { sourceId: "stream", streaming: false });
  await vi.waitFor(() => expect(state.lines.some(line => line.text === "Finished")).toBe(true));
  expect(restored.some(line => line.text === "Second chunk")).toBe(true);
});

it("keeps saved histories unloaded, bounds This Pace, and reloads an evicted conversation", async () => {
  let state!: appState.AppState;
  const useAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  const saved = Array.from({ length: 12 }, (_, index) => {
    const session = newSession("/saved-project", "manual");
    session.title = `record-${String(index).padStart(2, "0")}-only`;
    session.turns = [{ prompt: session.title, result: `Full history ${index}`, at: "now" }];
    return session;
  });
  const load = vi.spyOn(PaceStore.prototype, "load").mockImplementation(async (_project, id) => saved.find(session => session.id === id));
  vi.spyOn(PaceStore.prototype, "activate").mockResolvedValue();
  const ui = await mount(undefined, saved);
  state.lineSourceIndexes.current.set(saved[0]!.id, { lines: [], indexes: new Map() });
  expect(state.sessionRecords.current.size).toBe(1);
  expect(state.openSessions.filter(session => session.metadataOnly)).toHaveLength(12);
  expect(load).not.toHaveBeenCalled();
  const select = async (target: Session) => {
    state.setPickerFocused(true); state.setPickerSearch(target.title!); state.setPickerIndex(0);
    await vi.waitFor(() => {
      expect(state.pickerFocused).toBe(true);
      expect(state.pickerSearch).toBe(target.title);
    });
    await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(state.session?.id).toBe(target.id));
  };
  for (const target of saved) await select(target);
  await vi.waitFor(() => expect(state.sessionRecords.current.size).toBe(10));
  expect(state.thisPaceIds.current).toEqual(new Set(state.sessionRecords.current.keys()));
  const evicted = saved[0]!;
  expect(state.thisPaceIds.current.has(evicted.id)).toBe(false);
  expect(state.sessionLines.current.has(evicted.id)).toBe(false);
  expect(state.lineSourceIndexes.current.has(evicted.id)).toBe(false);
  expect(state.openSessions.find(session => session.id === evicted.id)?.metadataOnly).toBe(true);
  await select(evicted);
  expect(load.mock.calls.filter(([, id]) => id === evicted.id)).toHaveLength(2);
  expect(state.thisPaceIds.current.has(evicted.id)).toBe(true);
  expect(state.sessionLines.current.get(evicted.id)?.some(line => line.text === "Full history 0")).toBe(true);
});

it("reorders conversations when opened and persists that recency for saved lists", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-conversation-recency-"));
  const isolated = new PaceStore(root);
  const saved = ["Older conversation", "Newer conversation"].map((title, index) => ({
    ...newSession(runtime.project, "manual"), title,
    createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    updatedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    turns: [{ prompt: title, result: `Saved answer ${index}`, at: `2026-01-0${index + 1}T00:00:00.000Z` }],
  }));
  await mkdir(isolated.sessionDir(runtime.project), { recursive: true });
  for (const session of saved)
    await writeFile(join(isolated.sessionDir(runtime.project), `${session.id}.json`), JSON.stringify(session));
  let state!: appState.AppState;
  let model!: ReturnType<typeof conversations.useConversations>;
  const useAppState = appState.useAppState, useConversations = conversations.useConversations;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  vi.spyOn(conversations, "useConversations").mockImplementation(state => { model = useConversations(state); return model; });
  const load = PaceStore.prototype.load, update = PaceStore.prototype.update, activate = PaceStore.prototype.activate;
  const ui = await mount(undefined, saved);
  vi.spyOn(PaceStore.prototype, "load").mockImplementation((path, id) => load.call(isolated, path, id));
  vi.spyOn(PaceStore.prototype, "update").mockImplementation((identity, mutate, shouldActivate) => update.call(isolated, identity, mutate, shouldActivate));
  vi.spyOn(PaceStore.prototype, "activate").mockImplementation(session => activate.call(isolated, session));
  try {
    expect(model.pickerChoices.filter(choice => choice.section === "saved").map(choice => choice.id))
      .toEqual([saved[1]!.id, saved[0]!.id]);
    for (const target of [saved[0]!, saved[1]!, saved[0]!]) {
      const openedAfter = new Date().toISOString();
      state.setPickerFocused(true); state.setPickerSearch(target.title!); state.setPickerIndex(0);
      await vi.waitFor(() => expect(state.pickerFocused && state.pickerSearch === target.title).toBe(true));
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
      await vi.waitFor(() => { expect(state.session?.id).toBe(target.id); expect(state.switchingSession.current).toBe(false); });
      await vi.waitFor(() => {
        expect(model.pickerChoices[0]!.id).toBe(target.id);
        expect(state.session!.updatedAt >= openedAfter).toBe(true);
      });
      await vi.waitFor(async () => {
        const summaries = await new PaceStore(root).listSummaries(runtime.project);
        expect(summaries[0]!.id).toBe(target.id);
      });
      const summaries = await new PaceStore(root).listSummaries(runtime.project);
      expect(summaries[0]!.updatedAt).toBe((await load.call(isolated, runtime.project, target.id))!.updatedAt);
      expect((await load.call(isolated, runtime.project, target.id))!.turns).toEqual(target.turns);
    }
  } finally { ui.instance.unmount(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it("keeps conversation navigation available when its optional recency write fails", async () => {
  let state!: appState.AppState;
  let activateSession!: ReturnType<typeof sessionActions.useSessionActions>["activateSession"];
  const useAppState = appState.useAppState, useSessionActions = sessionActions.useSessionActions;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  vi.spyOn(sessionActions, "useSessionActions").mockImplementation(args => {
    const actions = useSessionActions(args);
    activateSession = actions.activateSession;
    return actions;
  });
  const saved = { ...newSession("/fixture/project", "manual"), title: "Saved conversation" };
  vi.spyOn(PaceStore.prototype, "load").mockImplementation(async (_project, id) => id === saved.id ? saved : undefined);
  const update = vi.spyOn(PaceStore.prototype, "update").mockRejectedValue(new Error("recency write unavailable"));
  const ui = await mount(undefined, [saved]);
  try {
    await activateSession(saved);
    await vi.waitFor(() => expect(state.session?.id).toBe(saved.id));
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
  } finally { ui.instance.unmount(); }
});

it("opens an older saved conversation and sends new work through the normal composer", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-old-conversation-ui-"));
  const isolated = new PaceStore(root);
  const project = join(root, "project"); await mkdir(project);
  const raw = { ...newSession(project, "manual"), schemaVersion: undefined, title: "Older work", route: { model: "gpt-6.2-sol", effort: "high" },
    threadId: "old-native-session", turns: [{ prompt: "First request", result: "First answer", at: new Date().toISOString() }] };
  const original = JSON.stringify(raw), oldDirectory = join(root, "sessions", projectKey(project));
  await mkdir(oldDirectory, { recursive: true });
  const oldFile = join(oldDirectory, `${raw.id}.json`); await writeFile(oldFile, original);
  let state!: appState.AppState;
  const useAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  const load = PaceStore.prototype.load, saveChanges = PaceStore.prototype.saveChanges;
  const ui = await mount(undefined, [parseLegacySession(raw, project, true)!]);
  vi.spyOn(PaceStore.prototype, "load").mockImplementation((path, id) => load.call(isolated, path, id));
  vi.spyOn(PaceStore.prototype, "activate").mockResolvedValue();
  vi.spyOn(runtime.store, "sessionDir").mockImplementation(path => isolated.sessionDir(path));
  ui.save.mockImplementation(session => saveChanges.call(isolated, session, false));
  const turn = vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (prompt, session) => {
    expect(session.threadId).toBe(raw.threadId);
    session.turns.push({ prompt, result: "Continued older work", at: new Date().toISOString() });
    await isolated.saveChanges(session, false);
    return { session, result: "Continued older work", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    state.setPickerFocused(true); state.setPickerSearch(raw.title); state.setPickerIndex(0);
    await vi.waitFor(() => expect(state.pickerFocused && state.pickerSearch === raw.title).toBe(true));
    await ui.instance.waitUntilRenderFlush(); ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => { expect(state.session?.id).toBe(raw.id); expect(state.switchingSession.current).toBe(false); });
    expect(state.planReaderTarget).toBeUndefined();
    await ui.submit("Continue this task");
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Continued older work"));
    expect((await load.call(isolated, project, raw.id))!.turns.map(item => item.result)).toEqual(["First answer", "Continued older work"]);
    expect(await readFile(oldFile, "utf8")).toBe(original);
  } finally { ui.instance.unmount(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it("keeps the composer at 40 × 10 and requests resize below that boundary", async () => {
  const minimum = await mount({ columns: 40, rows: 10 });
  expect(minimum.stdout.writes.join("")).toContain("Ask Pace or type /");
  const tooSmall = await mount({ columns: 39, rows: 9 });
  expect(tooSmall.stdout.writes.join("")).toContain("Resize terminal to at least 40 × 10.");
});

it("dispatches Alt+C context inspector and the planning shortcut through the mounted application", async () => {
  const ui = await mount();
  ui.stdin.write("\x1bc");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Context Window"));
  ui.stdout.writes.length = 0;
  ui.stdin.write("\x1bc");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Ask Pace"));
  expect(ui.stdout.writes.join("")).not.toContain("Context Window");
  ui.stdin.write("\x1bp");
  await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({ kind: "planning" })));
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Planning mode active"));
});

for (const menu of [false, true]) it(`selects manual routing through ${menu ? "the menu" : "a command"} before sending any agent prompt`, async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-fresh-manual-ui-"));
  const isolated = new PaceStore(root);
  const saveChanges = PaceStore.prototype.saveChanges;
  const update = PaceStore.prototype.update;
  const ui = await mount();
  try {
    ui.save.mockImplementation(session => saveChanges.call(isolated, session, false));
    vi.spyOn(PaceStore.prototype, "update").mockImplementation((identity, mutate) => update.call(isolated, identity, mutate, false));
    const turn = vi.spyOn(Orchestrator.prototype, "turn");
    if (menu) {
      await ui.submit("/manual ");
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Manual workflow"));
      for (const moves of [1, 2, 2]) {
        for (let index = 0; index < moves; index++) { ui.stdin.write("\x1b[B"); await ui.instance.waitUntilRenderFlush(); }
        ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
      }
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Manual single workflow saved"));
    } else {
      await ui.submit("/manual gpt-6.2-sol high");
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Manual routing enabled:"));
    }
    const session = ui.save.mock.calls[0]![0];
    expect(await isolated.load(session.projectPath, session.id)).toMatchObject({ routingMode: "manual", turns: [],
      ...(menu ? { manualWorkflow: { shape: "single", routes: { final: { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" } } } } : { route: { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" } }),
    });
    expect(turn).not.toHaveBeenCalled();
  } finally { ui.instance.unmount(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it("does not dispatch a prompt while its displayed model selection is still saving", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-model-dispatch-race-"));
  const isolated = new PaceStore(root);
  const saveChanges = PaceStore.prototype.saveChanges;
  const updateIdle = PaceStore.prototype.updateIdle;
  const ui = await mount();
  let release!: () => void;
  let entered!: () => void;
  const enteredSave = new Promise<void>(resolve => { entered = resolve; });
  const saveGate = new Promise<void>(resolve => { release = resolve; });
  try {
    ui.save.mockImplementation((session, activate) => saveChanges.call(isolated, session, activate));
    vi.spyOn(PaceStore.prototype, "updateIdle").mockImplementation(async (identity, mutate, activate) => {
      entered();
      await saveGate;
      return updateIdle.call(isolated, identity, mutate, activate);
    });
    const select = ui.submit("/manual gpt-6.2-sol high");
    await enteredSave;
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Codex/Sol 6.2 High"));
    const turn = vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, session) => ({
      session, result: "Done", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [],
    }));
    ui.stdin.write("Work with the selected model"); await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
    expect(turn).not.toHaveBeenCalled();

    release();
    await select;
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Manual routing enabled"));
    ui.stdin.write("\r"); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    expect(turn.mock.calls[0]?.[1].route).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
  } finally { release?.(); ui.instance.unmount(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it("saves feedback with or without an optional comment", async () => {
  const ui = await mount();
  await ui.submit("/feedback");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toMatch(/Feedback saved locally|Could not save feedback|Unknown command/));
  expect(ui.saveFeedback).toHaveBeenCalledWith(expect.anything(), "");
  await ui.submit("/feedback The answer missed the requested constraint");
  await vi.waitFor(() => expect(ui.saveFeedback).toHaveBeenLastCalledWith(expect.anything(), "The answer missed the requested constraint"));
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Feedback saved locally: /tmp/pace/feedback/inbox/feedback.json"));
});

it('opens /rules and switches Rules → Memory → Rules without submitting an agent prompt', async () => {
  const ui = await mount();
  vi.spyOn(rulesService, 'load').mockResolvedValue([{ path: '/project/AGENTS.md', scope: 'Project', content: 'Keep rules' }]);
  const saveRules = vi.spyOn(rulesService, 'save');
  vi.spyOn(memorySetupService, 'load').mockResolvedValue({ state: 'unconfigured' });
  vi.spyOn(memorySetupService, 'loadGlobal').mockResolvedValue({});
  const turn = vi.spyOn(Orchestrator.prototype, 'turn');
  await ui.submit('/rules');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Project · AGENTS.md'));
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Set up project memory'));
  for (let index = 0; index < 3; index++) { ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush(); }
  ui.stdout.writes.length = 0; ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Project · AGENTS.md'));
  expect(turn).not.toHaveBeenCalled(); expect(saveRules).not.toHaveBeenCalled();
  ui.stdin.write('\x1b');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
});

it('rejects Rules arguments locally instead of running or queueing an agent', async () => {
  const ui = await mount(); const turn = vi.spyOn(Orchestrator.prototype, 'turn');
  await ui.submit('/rules unexpected');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Type /rules without arguments.'));
  expect(turn).not.toHaveBeenCalled();
});

it('opens Rules during a main job without queueing the command or cancelling work', async () => {
  const ui = await mount(); let complete: (() => void) | undefined; let activeSignal: AbortSignal | undefined;
  vi.spyOn(rulesService, 'load').mockResolvedValue([{ path: '/project/AGENTS.md', scope: 'Project', content: 'Keep rules' }]);
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, _progress, signal) => {
    activeSignal = signal;
    return await new Promise(resolve => { complete = () => resolve({ session, result: 'Finished active work', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] }); });
  });
  try {
    await ui.submit('Keep this job running'); await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    await ui.submit('/rules'); await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Project · AGENTS.md'));
    expect(turn).toHaveBeenCalledOnce(); expect(activeSignal?.aborted).toBe(false);
    expect(ui.stdout.writes.join('')).not.toContain('Queued prompt');
  } finally { complete?.(); await ui.instance.waitUntilRenderFlush(); }
});

it('creates a fresh conversation from Rules without editing the existing conversation', async () => {
  const ui = await mount(); await ui.submit('/new');
  await vi.waitFor(() => expect(ui.save).toHaveBeenCalled());
  const previous = ui.save.mock.calls.at(-1)![0]; ui.save.mockClear();
  vi.spyOn(rulesService, 'load').mockResolvedValue([{ path: '/project/AGENTS.md', scope: 'Project', content: 'Keep rules' }]);
  const turn = vi.spyOn(Orchestrator.prototype, 'turn');
  await ui.submit('/rules'); await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Project · AGENTS.md'));
  for (let index = 0; index < 2; index++) { ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush(); }
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.save.mock.calls.some(([session]) => session.id !== previous.id)).toBe(true));
  expect(ui.save.mock.calls.find(([session]) => session.id !== previous.id)![0].turns).toEqual([]);
  expect(previous.turns).toEqual([]); expect(turn).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
});

it("clears and remounts terminal history only when terminal dimensions change", async () => {
  const ui = await mount();
  ui.stdout.emit("resize");
  await ui.instance.waitUntilRenderFlush();
  expect(ui.onClear).not.toHaveBeenCalled();
  ui.stdout.columns = 80;
  ui.stdout.rows = 24;
  ui.stdout.emit("resize");
  await ui.instance.waitUntilRenderFlush();
  expect(ui.onClear).toHaveBeenCalledOnce();
  ui.stdout.emit("resize");
  await ui.instance.waitUntilRenderFlush();
  expect(ui.onClear).toHaveBeenCalledOnce();
});

it("starts a fresh conversation after planning through the composed session actions", async () => {
  const ui = await mount();
  ui.stdin.write("\x1bp");
  await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({ kind: "planning" })));
  const planning = ui.save.mock.calls.find(([session]) => session.kind === "planning")![0];

  await ui.submit("/new");
  await vi.waitFor(() => expect(ui.save.mock.calls.some(([session]) => session.id !== planning.id)).toBe(true));
  const fresh = ui.save.mock.calls.find(([session]) => session.id !== planning.id)![0];
  expect(fresh.kind).toBeUndefined();
  expect(fresh.id).not.toBe(planning.id);
  expect(fresh.turns).toEqual([]);
  expect(ui.onClear).toHaveBeenCalledOnce();

  ui.stdin.write("\x1bc");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Context Window"));
});

for (const command of ["/new", "/plan", "/execute"]) {
  for (const fail of [false, true]) it(`${command} preserves fresh-session activation and rollback (save failure: ${fail})`, async () => {
    const ui = await mount();
    ui.stdin.write("\x1bp");
    await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({ kind: "planning" })));
    const source = ui.save.mock.calls.find(([session]) => session.kind === "planning")![0];
    source.title = "Original plan";
    source.plan = "# Saved plan\nImplement all requirements.";
    source.turns.push({ prompt: "Plan request", result: "Saved plan", at: "now" });
    if (command === "/plan") source.kind = undefined;
    const turn = vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, session) => ({
      session, result: "Execution finished", note: "Test route", route: session.route,
      durationMs: 1, artifacts: [], stages: [], routing: [],
    }));
    let freshWrites = 0;
    ui.save.mockImplementation(async target => {
      if (target.id === source.id) {
        if (fail && command === "/plan") throw new Error("disk full");
        return;
      }
      freshWrites++;
      // /execute first persists the prepared execution, then activates it.
      if (fail && (command !== "/execute" || freshWrites > 1)) throw new Error("disk full");
    });
    await ui.submit(command);
    if (command !== "/new") {
      // Commands with optional arguments first accept completion's trailing space.
      ui.stdin.write("\r");
      await ui.instance.waitUntilRenderFlush();
    }
    if (fail) {
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("disk full"));
      expect(ui.onClear).not.toHaveBeenCalled();
      expect(turn).not.toHaveBeenCalled();
      ui.stdin.write("\x1bc");
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Context Window"));
    } else {
      if (command === "/plan") {
        await vi.waitFor(() => expect(ui.save.mock.calls.some(([session]) => session.id === source.id && session.kind === "planning")).toBe(true));
        const switched = ui.save.mock.calls.findLast(([session]) => session.id === source.id && session.kind === "planning")![0];
        expect(switched.turns).toMatchObject([{ prompt: "Plan request", result: "Saved plan" }]);
        expect(ui.onClear).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(ui.onClear).toHaveBeenCalledOnce());
        const fresh = ui.save.mock.calls.find(([session]) => session.id !== source.id)![0];
        expect(fresh.turns).toEqual([]);
        expect(fresh.kind).toBe(command === "/new" ? undefined : "normal");
      }
      if (command === "/execute") {
        const fresh = ui.save.mock.calls.find(([session]) => session.id !== source.id)![0];
        await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
        expect(turn.mock.calls[0]?.[0]).toContain(source.plan);
        expect(turn.mock.calls[0]?.[1].id).toBe(fresh.id);
        expect(turn.mock.calls[0]?.[6]).toBe("execute_plan");
      } else expect(turn).not.toHaveBeenCalled();
    }
  });
}

it('shows the execution plan preview and toggles the full handoff with Ctrl+O', async () => {
  const ui = await mount();
  ui.stdin.write('\x1bp'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({kind:'planning'})));
  const source = ui.save.mock.calls.find(([session]) => session.kind === 'planning')![0];
  source.plan = Array.from({length:15},(_,i)=>`Execution requirement ${i+1}`).join('\n');
  source.title = 'Plan'; source.turns.push({prompt:'Plan',result:'Saved',at:'now'});
  const turn = vi.spyOn(Orchestrator.prototype,'turn').mockImplementation(async(prompt,session)=>({session,result:'Done',route:session.route,note:'Mock',durationMs:1,stages:[],routing:[],artifacts:[]}));
  await ui.submit('/execute'); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(()=>expect(turn).toHaveBeenCalledOnce());
  await vi.waitFor(()=>expect(ui.stdout.writes.join('')).toContain('Execution requirement 9'));
  expect(ui.stdout.writes.join('')).not.toContain('Execution requirement 10');
  expect(turn.mock.calls[0]?.[0]).toContain(source.plan);
  ui.stdout.writes.length=0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
  // State 1 expands activity histories while keeping plans/outputs collapsed
  expect(ui.stdout.writes.join('')).not.toContain('Execution requirement 15');
  ui.stdout.writes.length=0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
  // State 2 expands activities AND plans/outputs
  await vi.waitFor(()=>expect(ui.stdout.writes.join('')).toContain('Execution requirement 15'));
  ui.stdout.writes.length=0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
  // State 0 returns to default collapsed view
  expect(ui.stdout.writes.join('')).not.toContain('Execution requirement 15');
});

it.each([false, true])('Ctrl+O expands entries inline and preserves composer input (running=%s)', async running => {
  const ui = await mount();
  let finish!: () => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, progress) => {
    progress({ kind: 'activity', id: 'tool', category: 'tool', title: 'Inspect fixture', detail: 'InlineDetailMarker', completed: !running });
    if (running) await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Inspection completed', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    await ui.submit('inspect');
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain(running ? 'Inspect fixture' : 'Inspection completed'));
    ui.stdin.write('KeepDraft'); await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join('')).not.toContain('InlineDetailMarker');
    ui.stdout.writes.length = 0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
    // State 1 expands activity groups while keeping tool outputs collapsed
    expect(ui.stdout.writes.join('')).not.toContain('InlineDetailMarker');
    expect(ui.stdout.writes.join('')).toContain('KeepDraft');
    ui.stdout.writes.length = 0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
    // State 2 expands both activities and tool outputs
    const expanded = ui.stdout.writes.join('');
    expect(expanded).toContain('InlineDetailMarker');
    expect(expanded).toContain('KeepDraft'); expect(expanded).toContain('Codex Usage');
    expect(expanded).not.toContain('Retained history');
    ui.stdin.write('x'); await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join('')).toContain('KeepDraftx');
    ui.stdout.writes.length = 0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
    // State 0 collapses both back to default
    expect(ui.stdout.writes.join('')).not.toContain('InlineDetailMarker');
    ui.stdin.write('y'); await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join('')).toContain('KeepDraftxy');
  } finally { finish?.(); ui.instance.unmount(); }
});

it('planning displays native tasks and interactive questions, and keeps output inspection available', async () => {
  const ui = await mount();
  ui.stdin.write('\x1bp'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(()=>expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({kind:'planning'})));
  const turn = vi.spyOn(Orchestrator.prototype,'turn').mockImplementation(async(_prompt,session,_config,progress)=>{
    session.tasks=[{id:'native-plan',text:'Inspect dependencies',completed:false,source:'agent'}];
    progress({kind:'tasks',items:[{text:'Inspect dependencies',completed:false}]});
    await new Promise<void>(resolve=>progress({kind:'question',id:'question',questions:[{id:'target',header:'Target',question:'Which platform?',options:[{label:'Android',description:'Android target'}],isSecret:false,isOther:true}],respond:()=>resolve()}));
    return {session,result:'Plan choice recorded',route:session.route,note:'Mock',durationMs:1,stages:[],routing:[],artifacts:[]};
  });
  await ui.submit('Plan platform work');
  await vi.waitFor(()=>expect(ui.stdout.writes.join('')).toContain('Which platform?'));
  expect(ui.stdout.writes.at(-1)).not.toContain('Codex Usage');
  ui.onClear.mockClear(); ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush(); expect(ui.onClear).not.toHaveBeenCalled();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(()=>expect(ui.stdout.writes.join('')).toContain('Plan choice recorded'));
  expect(turn).toHaveBeenCalledOnce();
});

it.each([
  { repo: true, global: false, enabled: true },
  { repo: false, global: true, enabled: true },
  { repo: true, global: true, enabled: true },
  { repo: false, global: false, enabled: false },
])('shows Memory Enabled beneath the composer for repo=$repo global=$global', async ({ repo, global, enabled }) => {
  const ui = await mount();
  vi.mocked(memoryConfig.loadMemory).mockResolvedValue({ state: repo ? 'ready' : 'disabled', config: { enabled: repo } as memoryConfig.MemoryConfig });
  vi.mocked(globalMemory.loadGlobalMemory).mockResolvedValue({ config: { version: 1, revision: '11111111-1111-4111-8111-111111111111', enabled: global, content: 'Prefer Polish.' } });
  vi.spyOn(memorySetupService, 'load').mockResolvedValue({ state: 'unconfigured' });
  vi.spyOn(memorySetupService, 'loadGlobal').mockResolvedValue({});
  ui.stdout.writes.length = 0;
  await ui.submit('/memory');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Set up project memory'));
  ui.stdout.writes.length = 0; ui.stdin.write('\x1b');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
  await ui.instance.waitUntilRenderFlush();
  const output = ui.stdout.writes.join('');
  expect(output.includes('Memory Enabled')).toBe(enabled);
  if (enabled) expect(output.indexOf('Memory Enabled')).toBeGreaterThan(output.indexOf('Ask Pace or type /'));
});

it.each([false, true])("opens review only after Left reaches the beginning of the input, multiline: %s", async multiline => {
  const ui = await mount();
  ui.stdin.write(multiline ? "first\nsecond" : "draft");
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\x1b[D");
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join("")).not.toContain("Review [Session]");
  ui.stdin.write("!");
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join("")).toContain(multiline ? "secon!d" : "draf!t");
  // Reaching the beginning of a later line still belongs to normal editing.
  ui.stdin.write("\x1b[H");
  await ui.instance.waitUntilRenderFlush();
  if (multiline) {
    ui.stdin.write("\x1b[D");
    await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join("")).not.toContain("Review [Session]");
    ui.stdin.write("\x1b[H");
    await ui.instance.waitUntilRenderFlush();
  }
  expect(ui.stdout.writes.join("")).not.toContain("Review [Session]");
  ui.stdin.write("\x1b[D");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review [Session]"));
});

it("opens review with Left from an empty chat input", async () => {
  const ui = await mount();
  ui.stdin.write("\x1b[D");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review [Session]"));
});

it.each([
  { running: false, closeKey: "\x1b" }, { running: true, closeKey: "\x1b" },
  { running: false, closeKey: "\x1b[C" }, { running: true, closeKey: "\x1b[C" },
])("preserves the chat draft and transcript through review with $closeKey while active: $running", async ({ running, closeKey }) => {
  const ui = await mount();
  const sourceText = "Keep this review turn running";
  const draft = "unfinished chat draft";
  let complete!: () => void;
  let signal: AbortSignal | undefined;
  const turn = vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, session, _config, _progress, activeSignal) => {
    signal = activeSignal;
    if (running) await new Promise<void>(resolve => { complete = resolve; });
    return { session, result: "Review turn finished", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit(sourceText);
  await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
  if (!running) await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review turn finished"));
  ui.stdin.write(draft); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\x1b[H"); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\x1b[D");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review [Session]"));
  expect(turn).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(false);
  ui.stdout.writes.length = 0; ui.stdin.write(closeKey);
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain(draft));
  expect(ui.stdout.writes.join("")).toContain(sourceText);
  expect(signal?.aborted).toBe(false);
  if (running) {
    complete();
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review turn finished"));
  }
  expect(turn).toHaveBeenCalledOnce();
});

it.each([
  { mode: "idle", lineComment: false }, { mode: "steering", lineComment: false },
  { mode: "unavailable", lineComment: false }, { mode: "failed", lineComment: false },
  { mode: "idle", lineComment: true }, { mode: "steering", lineComment: true },
])("sends review comments through $mode with line context: $lineComment without consuming the chat draft", async ({ mode, lineComment }) => {
  const directory = await mkdtemp(join(tmpdir(), "pace-review-comment-"));
  const isolated = new PaceStore(directory);
  const saveChanges = PaceStore.prototype.saveChanges, update = PaceStore.prototype.update;
  const ui = await mount();
  const steer = vi.fn(async () => { if (mode === "failed") throw new Error("runner disconnected"); });
  let complete!: () => void;
  let session: Parameters<typeof saveChanges>[0] | undefined;
  try {
    ui.save.mockImplementation(target => saveChanges.call(isolated, target, false));
    vi.spyOn(PaceStore.prototype, "update").mockImplementation((identity, mutate) => update.call(isolated, identity, mutate, false));
    await ui.submit("/manual gpt-6.2-sol high");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Manual routing enabled:"));
    session = ui.save.mock.calls[0]![0];
    session.title = "Review conversation";
    if (lineComment) {
      vi.spyOn(FileEdits.prototype, "conversation").mockResolvedValue({ version: 1, project: session.projectPath, changes: [{
        path: "target.ts", before: { hash: "a".repeat(64), mode: 0o644, kind: "file" },
        after: { hash: "b".repeat(64), mode: 0o644, kind: "file" }, undone: false,
      }] });
      vi.spyOn(FileEdits.prototype, "diff").mockResolvedValue("--- a/target.ts\n+++ b/target.ts\n@@ -7 +9 @@\n-before\n+after");
    }
    let started = 0;
    const turn = vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, target, _config, progress) => {
      if (mode !== "idle" && started++ === 0) {
        if (mode !== "unavailable") progress({ kind: "steering", role: "main", steer });
        await new Promise<void>(resolve => { complete = resolve; });
      }
      return { session: target, result: "Comment task finished", route: target.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
    });
    if (mode !== "idle") {
      await ui.submit("Original active task");
      await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    }
    ui.stdin.write("preserved chat draft"); await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1b[H"); await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\x1b[D");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Review [Session]"));
    if (lineComment) await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("+after"));
    ui.stdin.write("c");
    if (lineComment) {
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Select a line"));
      ui.stdin.write("\x1b[B"); await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("c");
    }
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Batch comment"));
    ui.stdin.write("Please cover this edge case"); await ui.instance.waitUntilRenderFlush();
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("1 queued"));
    ui.stdin.write("S");
    const text = lineComment ? "Review comment for conversation, file target.ts, new line 9:\nCode: +after\n\nPlease cover this edge case" : "Review comment:\nPlease cover this edge case";
    if (mode === "idle") {
      await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
      expect(turn.mock.calls[0]![0]).toBe(text);
      expect(turn.mock.calls[0]![1].id).toBe(session.id);
      expect(steer).not.toHaveBeenCalled();
      expect((await isolated.load(session.projectPath, session.id))?.queuedPrompts ?? []).toEqual([]);
    } else if (mode === "steering") {
      await vi.waitFor(() => expect(steer).toHaveBeenCalledExactlyOnceWith(text));
      await vi.waitFor(async () => {
        const saved = await isolated.load(session!.projectPath, session!.id);
        expect(saved?.steeringRecords?.[0]).toMatchObject({ text, state: "delivered" });
        expect(saved?.queuedPrompts).toEqual([]);
      });
      expect(turn).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain(mode === "failed" ? "Steering delivery is unknown" : "Wait for an active agent turn"));
      const saved = await isolated.load(session.projectPath, session.id);
      expect(saved?.queuedPrompts).toEqual([expect.objectContaining({ text })]);
      expect(turn).toHaveBeenCalledOnce();
      if (mode === "unavailable") expect(steer).not.toHaveBeenCalled();
      else expect(saved?.steeringRecords?.[0]?.state).toBe("unknown");
      // Return to chat cleanly after failed/unavailable steering (batch remains queued in review).
      ui.stdout.writes.length = 0; ui.stdin.write("\x1b");
      await vi.waitFor(() => {
        expect(ui.stdout.writes.join("")).toContain("S send & close");
      });
      ui.stdin.write("k");
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("preserved chat draft"));
      if (mode !== "idle") {
        complete();
        await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Comment task finished"));
      }
      return;
    }
    if (mode === "idle" || mode === "steering") await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Sent 1 review comment"));
    ui.stdout.writes.length = 0; ui.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("preserved chat draft"));
    if (mode !== "idle") {
      complete();
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Comment task finished"));
    }
  } finally { ui.instance.unmount(); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it('changes themes through the mounted command route and keeps the previous scheme on save failure', async () => {
  const ui = await mount();
  const saveConfig = vi.spyOn(PaceStore.prototype, 'saveConfig').mockResolvedValue();
  await ui.submit('/theme ocean');
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ colorScheme: 'ocean' })));
  expect(ui.onClear).toHaveBeenCalledOnce();
  await ui.submit('/theme');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toMatch(/❯ Ocean\s+✓/));
  ui.stdin.write('\x1b'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.onClear).toHaveBeenCalledTimes(3));
  await ui.submit('/theme invalid');
  expect(saveConfig).toHaveBeenCalledOnce();
  saveConfig.mockRejectedValueOnce(new Error('disk full'));
  await ui.submit('/theme warm');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Could not save color scheme: Error: disk full'));
  ui.stdout.writes.length = 0;
  await ui.submit('/theme');
  expect(ui.stdout.writes.join('')).toMatch(/❯ Ocean\s+✓/);
  expect(ui.onClear).toHaveBeenCalledTimes(4);
});

it.each(['forest', 'rose', 'violet', 'amber', 'slate', 'christmas'])('saves %s through the command and opens its preview', async scheme => {
  const ui = await mount();
  const saveConfig = vi.spyOn(PaceStore.prototype, 'saveConfig').mockResolvedValue();
  await ui.submit(`/theme ${scheme}`);
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ colorScheme: scheme })));
  await ui.submit('/theme');
  const label = scheme[0]!.toUpperCase() + scheme.slice(1);
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toMatch(new RegExp(`❯ ${label}\\s+✓`)));
});

it('scrolls through every theme in a short terminal and saves a new palette from the picker', async () => {
  const ui = await mount({ columns: 40, rows: 13 });
  const saveConfig = vi.spyOn(PaceStore.prototype, 'saveConfig').mockResolvedValue();
  await ui.submit('/theme');
  for (const [index, scheme] of COLOR_SCHEMES.entries()) {
    if (index) {
      ui.stdout.writes.length = 0;
      ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
    }
    const label = scheme[0]!.toUpperCase() + scheme.slice(1);
    expect(ui.stdout.writes.join('')).toContain(`❯ ${label}`);
    expect(ui.stdout.writes.join('')).toContain('Enter save');
    expect(ui.stdout.writes.join('')).toContain('Esc cancel');
  }
  expect(saveConfig).not.toHaveBeenCalled();
  ui.stdin.write('\x1b[A'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ colorScheme: 'christmas' })));
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Color scheme: christmas.'));
});

it('previews themes without saving and applies the selected palette from the dedicated screen', async () => {
  const ui = await mount();
  const saveConfig = vi.spyOn(PaceStore.prototype, 'saveConfig').mockResolvedValue();
  await ui.submit('/theme');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('src/greet.ts · Modified'));
  expect(ui.stdout.writes.join('')).toContain('Read(greet.ts)');
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toContain('Live preview · ocean');
  expect(saveConfig).not.toHaveBeenCalled();
  ui.stdout.columns = 40; ui.stdout.rows = 19; ui.stdout.emit('resize');
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toContain('Read(greet.ts)');
  expect(ui.stdout.writes.join('')).toContain('Live preview · ocean');
  // Chat shortcuts must not change the conversation behind this screen.
  ui.stdin.write('\x1bp'); await ui.instance.waitUntilRenderFlush();
  expect(ui.save).not.toHaveBeenCalled();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ colorScheme: 'ocean' })));
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Color scheme: ocean.'));
  await ui.submit('/theme');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toMatch(/❯ Ocean\s+✓/));
});

it('cancels theme previews and retains the saved palette when saving fails, with retry available', async () => {
  const ui = await mount();
  const saveConfig = vi.spyOn(PaceStore.prototype, 'saveConfig').mockResolvedValue();
  await ui.submit('/theme');
  ui.stdin.write('\x1b[A'); await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toContain('Live preview · mono');
  ui.stdin.write('\x1b'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.onClear).toHaveBeenCalledTimes(2));
  expect(saveConfig).not.toHaveBeenCalled();
  ui.stdout.writes.length = 0;
  await ui.submit('/theme');
  expect(ui.stdout.writes.join('')).toMatch(/❯ Default\s+✓/);
  ui.stdin.write('\t'); await ui.instance.waitUntilRenderFlush();
  saveConfig.mockRejectedValueOnce(new Error('disk full'));
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Could not save color scheme: Error: disk full'));
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b[Z'); await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toMatch(/❯ Default\s+✓/);
  ui.stdin.write('\t'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(saveConfig).toHaveBeenLastCalledWith(expect.objectContaining({ colorScheme: 'ocean' })));
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Color scheme: ocean.'));
});

it('lets a running turn continue when a theme preview is cancelled', async () => {
  const ui = await mount();
  let finish!: () => void;
  let aborted = false;
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, _progress, signal) => {
    signal?.addEventListener('abort', () => { aborted = true; });
    await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Theme preview left the turn running', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    await ui.submit('Keep working during theme preview');
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    await ui.submit('/theme');
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('src/greet.ts · Modified'));
    ui.stdin.write('\x1b');
    await vi.waitFor(() => expect(ui.onClear).toHaveBeenCalledTimes(2));
    expect(aborted).toBe(false);
    finish();
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Theme preview left the turn running'));
  } finally { finish?.(); }
});

it.each(['completed', 'failed', 'cancelled'])('cleans up the work animation clock when a turn is %s', async outcome => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('FORCE_COLOR', '3');
  vi.stubEnv('TERM', 'xterm-256color');
  const ui = await mount();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  let finish!: () => void;
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, _progress, signal) => {
    await new Promise<void>((resolve, reject) => {
      finish = () => outcome === 'failed' ? reject(new Error('Fixture turn failed')) : resolve();
      signal?.addEventListener('abort', () => reject(new Error('Fixture cancelled')), { once: true });
    });
    return { session, result: 'Fixture completed', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit('Test work animation cleanup');
  await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(intervals.mock.calls.some(call => call[1] === 17)).toBe(true));
  const clockIndex = intervals.mock.calls.findIndex(call => call[1] === 17);
  const clock = intervals.mock.results[clockIndex]!.value;
  if (outcome === 'cancelled') ui.stdin.write('\x03'); else finish();
  await vi.waitFor(() => expect(clear).toHaveBeenCalledWith(clock));
});

it('refreshes active thinking at reduced cadence under NO_COLOR and stops its clock when thinking completes', async () => {
  vi.stubEnv('NO_COLOR', '1');
  const ui = await mount();
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  let finish!: () => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, progress) => {
    progress({ kind: 'activity', id: 'thought', category: 'thinking', title: 'Thinking', completed: false });
    await new Promise<void>(resolve => { finish = resolve; });
    progress({ kind: 'activity', id: 'thought', category: 'thinking', title: 'Thinking', completed: true });
    return { session, result: 'Done', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    await ui.submit('Test thinking clock');
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Thinking'));
    // Under NO_COLOR nothing subscribes to the animation clock, so no animation interval may run.
    expect(intervals.mock.calls.some(call => call[1] === 17 || call[1] === 40)).toBe(false);
    finish();
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Done'));
  } finally { finish?.(); }
});

it('lists an artifact and executes its ID from a normal conversation through the mounted UI', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { artifactId } = await import('../src/core/system/artifacts.js');
  const root = await mkdtemp(join(tmpdir(), 'pace-artifact-ui-'));
  const ui = await mount();
  vi.spyOn(PaceStore.prototype, 'conversationDir').mockImplementation((_project, id) => join(root, id));
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session) => {
    if (!session.executionSource) {
      const directory = join(root, session.id, 'artifacts');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'selected.md'), '# Execute this exact artifact\n');
    }
    return { session, result: session.executionSource ? 'Selected artifact executed' : 'Saved artifact', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: session.executionSource ? [] : ['artifacts/selected.md'] };
  });
  try {
    await ui.submit('Save an artifact for execution');
    await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    const source = turn.mock.calls[0]![1];
    expect(source.kind ?? 'normal').toBe('normal');
    const id = artifactId(source.id, 'selected.md');
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain(`[${id}]`));
    await ui.submit(`/execute ${id} Preserve tests`);
    await vi.waitFor(() => expect(turn).toHaveBeenCalledTimes(2));
    expect(turn.mock.calls[1]![0]).toContain('# Execute this exact artifact');
    expect(turn.mock.calls[1]![0]).toContain('Additional user instructions:\nPreserve tests');
    expect(turn.mock.calls[1]![1].id).not.toBe(source.id);
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Selected artifact executed'));
  } finally { ui.instance.unmount(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
});

it.each([40, 80, 140])('keeps the composer and queue usable in a mounted %i-column terminal', async columns => {
  const ui = await mount({ columns, rows: 24 });
  let finish!: () => void;
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Width fixture finished', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit('Keep this fixture active');
  await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
  await ui.submit('Queued width fixture');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain(columns === 40 ? 'Queue' : 'Queued messages (1)'));
  ui.stdout.writes.length = 0;
  ui.stdin.write('Editable draft');
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toContain('Editable draft');
  expect(ui.stdout.writes.join('')).toContain('Request Approval');
  ui.instance.unmount(); finish();
});

it('shows one command activity and advances its spinner and text color on the same tick', async () => {
  const { createRequire } = await import('node:module');
  const { stripVTControlCharacters } = await import('node:util');
  const chalk = (await import(createRequire(import.meta.resolve('ink')).resolve('chalk'))).default;
  const oldLevel = chalk.level;
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('FORCE_COLOR', '3');
  vi.stubEnv('TERM', 'xterm-256color');
  let fakeNow = 800;
  vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
  const ui = await mount();
  chalk.level = 3;
  const realInterval = globalThis.setInterval;
  const intervals = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) =>
    realInterval(callback, delay === 17 ? 60_000 : delay, ...args));
  let finish!: () => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, progress) => {
    progress({ kind: 'activity', id: 'command', category: 'command', title: 'Running: npm test', completed: false });
    await new Promise<void>(resolve => { finish = resolve; });
    progress({ kind: 'activity', id: 'command', category: 'command', title: 'Ran: npm test', completed: true });
    return { session, result: 'Command fixture finished', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  const frame = () => {
    const raw = ui.stdout.writes.join('');
    return raw.slice(raw.lastIndexOf('\x1b[?2026h'));
  };
  try {
    await ui.submit('Run the command fixture');
    await vi.waitFor(() => expect(stripVTControlCharacters(frame())).toContain('Running(npm test)'));
    const first = frame();
    expect(stripVTControlCharacters(first).match(/Running\(npm test\)/g)).toHaveLength(1);
    expect(stripVTControlCharacters(first)).not.toContain('Working');
    expect(stripVTControlCharacters(first)).toContain('◌ Running(npm test)');
    const braille = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
    const firstFrame = first.match(braille)![0];
    fakeNow += 80 * 3;
    const tick = intervals.mock.calls.find(call => call[1] === 17)![0] as () => void;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    await ui.instance.waitUntilRenderFlush();
    const next = frame();
    expect(next.match(braille)![0]).not.toBe(firstFrame);
    expect(stripVTControlCharacters(next)).toContain('◌ Running(npm test)');
    expect(stripVTControlCharacters(next)).not.toContain('Working');
    finish();
    await vi.waitFor(() => expect(stripVTControlCharacters(frame())).toContain('Command fixture finished'));
  } finally { ui.instance.unmount(); finish?.(); chalk.level = oldLevel; }
});

it.each([{ columns: 40, rows: 10 }, { columns: 80, rows: 16 }, { columns: 80, rows: 24 }, { columns: 120, rows: 40 }])('keeps chat and its draft visible when Down focuses conversations at $columns×$rows', async dimensions => {
  const ui = await mount(dimensions);
  let finish!: () => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (prompt, session, _config, progress) => {
    if (prompt === 'seed') return { session, result: 'Seed completed', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
    progress({ kind: 'activity', id: 'tool', category: 'tool', title: 'LiveChatMarker', completed: false });
    await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Completed', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    for (let index = 0; index < 6; index++) {
      await ui.submit('seed'); await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Seed completed'));
      await ui.submit('/new');
    }
    await ui.submit('work'); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    ui.stdin.write('DRAFT_MARKER'); await ui.instance.waitUntilRenderFlush();
    ui.stdout.writes.length = 0; ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
    const frame = ui.stdout.writes.join('');
    expect(frame).toContain('Conversations'); expect(frame).toContain('Search repo/convo:');
    expect(frame).toContain('LiveChatMarker'); expect(frame).toContain('DRAFT_MARKER');
    ui.stdout.writes.length = 0; ui.stdin.write('seed'); await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join('')).not.toContain('DRAFT_MARKERseed');
    ui.stdin.write('\t'); await ui.instance.waitUntilRenderFlush();
    ui.stdout.writes.length = 0; ui.stdin.write('x'); await ui.instance.waitUntilRenderFlush();
    expect(ui.stdout.writes.join('')).toContain('DRAFT_MARKERx');
  } finally { finish?.(); ui.instance.unmount(); }
});

it('suspends an explicit menu for a new question and restores it after the answer', async () => {
  const ui = await mount();
  let ask!: () => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, callback) => {
    await new Promise<void>(resolve => {
      ask = () => { callback({ kind: 'question', id: 'menu-question', questions: [{ id: 'q', header: 'Scope', question: 'Choose fixture scope', options: [{ label: 'Confirm', description: '' }], isSecret: false, isOther: false }], respond: () => resolve() }); };
    });
    return { session, result: 'Menu fixture done', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit('work'); await vi.waitFor(() => expect(ask).toBeTypeOf('function'));
  await ui.submit('/models'); await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Agent Models'));
  ui.stdout.writes.length = 0; ask(); await ui.instance.waitUntilRenderFlush();
  await new Promise(resolve => setImmediate(resolve));
  expect(ui.stdout.writes.join('')).toContain('Choose fixture scope'); expect(ui.stdout.writes.at(-1)).not.toContain('Agent Models');
  ui.stdout.writes.length = 0; ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Agent Models'));
});

it('retains pending question drafts and confirmations across conversation switches and a foreground approval', async () => {
  let state!: appState.AppState;
  const useAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  const ui = await mount();
  vi.spyOn(PaceStore.prototype, 'activate').mockResolvedValue();
  const callbacks = new Map<string, (event: import("../src/core/agent.js").Progress) => void>();
  const answers: Record<string, unknown> = {};
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (prompt, session, _config, progress) => {
    if (prompt === 'seed') { session.turns.push({ prompt, result: 'Seed completed', at: new Date().toISOString() }); return { session, result: 'Seed completed', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] }; }
    callbacks.set(prompt, progress);
    await new Promise<void>(resolve => progress({ kind: 'question', id: 'same-request-id', questions: [
      { id: 'choice', header: 'Choice', question: 'Choose scope', options: [{ label: 'Selected', description: '' }], isOther: true, isSecret: false },
      { id: 'text', header: 'Text', question: 'Describe scope', options: [], isOther: false, isSecret: false },
    ], respond: value => { answers[prompt] = value; resolve(); } }));
    return { session, result: `Answered ${prompt}`, route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit('seed'); await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Seed completed'));
  await ui.submit('/new');
  await ui.submit('first'); await vi.waitFor(() => expect(callbacks.has('first')).toBe(true));
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('first-draft'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\x1b[Z'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => { expect(state.session?.turns[0]?.prompt).toBe('seed'); expect(state.switchingSession.current).toBe(false); });
  await ui.submit('second'); await vi.waitFor(() => expect(callbacks.has('second')).toBe(true));
  ui.stdin.write('second-other'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\x1b[Z'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  ui.stdout.writes.length = 0;
  callbacks.get('first')!({ kind: 'approval', id: 'temporary-approval', command: 'echo fixture', respond: () => {} });
  await ui.instance.waitUntilRenderFlush(); expect(ui.stdout.writes.join('')).toContain('echo fixture');
  ui.stdout.writes.length = 0; ui.stdin.write('y'); await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join('')).toContain('first-draft'); expect(ui.stdout.writes.join('')).not.toContain('second-other');
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(answers.first).toEqual({ choice: { answers: ['Selected'] }, text: { answers: ['first-draft'] } }));
  expect(answers.second).toBeUndefined();
});

it("rebinds approval input to the displayed conversation while optional recency is pending", async () => {
  let state!: appState.AppState;
  const useAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation(() => { state = useAppState(); return state; });
  let activateSession!: ReturnType<typeof sessionActions.useSessionActions>["activateSession"];
  const useSessionActions = sessionActions.useSessionActions;
  vi.spyOn(sessionActions, "useSessionActions").mockImplementation(args => {
    const actions = useSessionActions(args);
    activateSession = actions.activateSession;
    return actions;
  });
  const saved = { ...newSession("/fixture/project", "manual"), title: "Second pending conversation" };
  vi.spyOn(PaceStore.prototype, "load").mockImplementation(async (_project, id) => id === saved.id ? saved : undefined);
  let gateSessionId: string | undefined;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const enteredSave = new Promise<void>(resolve => { entered = resolve; });
  const answers = new Map<string, unknown>();
  const settle = new Map<string, () => void>();
  vi.spyOn(PaceStore.prototype, "update").mockImplementation(async identity => {
    if (identity.id === gateSessionId) { entered(); await gate; }
    throw new Error("recency write unavailable");
  });
  vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (prompt, session, _config, progress) =>
    new Promise(resolve => {
      const finish = () => resolve({ session, result: `Approved ${prompt}`, route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] });
      settle.set(prompt, finish);
      progress({ kind: "approval", id: "same-request-id", command: `COMMAND:${prompt}`, respond: value => {
        answers.set(prompt, value);
        finish();
      } });
    }));
  const ui = await mount(undefined, [saved]);
  try {
    await ui.submit("First pending prompt");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("COMMAND:First pending prompt"));
    const firstSession = state.session!;
    const firstId = firstSession.id;
    await activateSession(saved);
    await vi.waitFor(() => expect(state.session?.id).toBe(saved.id));
    await ui.submit("Second pending prompt");
    await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("COMMAND:Second pending prompt"));
    await activateSession(firstSession);
    await vi.waitFor(() => expect(state.session?.id).toBe(firstId));
    expect(ui.stdout.writes.join("")).toContain("COMMAND:First pending prompt");

    gateSessionId = saved.id;
    const switching = activateSession(saved);
    await enteredSave;
    await switching;
    expect(state.activeSessionId.current).toBe(saved.id);
    expect(ui.stdout.writes.join(" ")).toContain("COMMAND:Second pending prompt");
    ui.stdin.write("y"); await ui.instance.waitUntilRenderFlush();
    expect(answers.get("Second pending prompt")).toBe("accept");
    expect(answers.has("First pending prompt")).toBe(false);
    release();
  } finally {
    release?.();
    for (const finish of settle.values()) finish();
    ui.instance.unmount();
  }
});

it.each([{ columns: 40, rows: 10 }, { columns: 80, rows: 24 }])('prints every message to native scrollback behind a running tool at $columns × $rows', async dimensions => {
  const ui = await mount(dimensions);
  let finish!: () => void;
  let progress!: (event: import("../src/core/agent.js").Progress) => void;
  vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, output) => {
    progress = output;
    output({ kind: 'activity', id: 'tool', category: 'tool', title: 'Long-running fixture tool', completed: false });
    await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Final fixture response', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  try {
    await ui.submit('inspect');
    await vi.waitFor(() => expect(progress).toBeDefined());
    ui.stdout.writes.length = 0;
    for (let index = 0; index < 35; index++) {
      progress({ kind: 'message', id: `message-${index}`, text: `RETAIN-MESSAGE-${index}-END`, completed: true });
      await ui.instance.waitUntilRenderFlush();
    }
    const output = ui.stdout.writes.join('');
    for (let index = 0; index < 35; index++) expect(output.match(new RegExp(`RETAIN-MESSAGE-${index}-END`, 'g'))).toHaveLength(1);
    expect(output).not.toContain('earlier entries retained');
    expect(output).not.toContain('\x1b[2J');
    ui.stdin.write('KeepDraft'); await ui.instance.waitUntilRenderFlush();
    ui.stdout.writes.length = 0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
    const expanded = ui.stdout.writes.join('');
    for (let index = 0; index < 35; index++) expect(expanded).toContain(`RETAIN-MESSAGE-${index}-END`);
    expect(expanded).toContain('KeepDraft'); expect(expanded).not.toContain('Retained history');
  } finally { finish?.(); ui.instance.unmount(); }
});

it.each([false, true])('restores every saved entry when switching to and from a long conversation (background queue=%s)', async background => {
  const saved = newSession('/fixture/project', 'manual'); saved.title = 'Retained fixture';
  saved.turns = Array.from({ length: 30 }, (_, index) => ({
    prompt: `REQUEST-${index}-END`, result: `FINAL-${index}-END`, at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
    publicTranscript: [{ id: `comment-${index}`, kind: 'message' as const, role: 'main' as const, text: `COMMENT-${index}-END`, at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString() }],
  }));
  if (background) saved.queuedPrompts = [operation('Background work', saved.id)];
  vi.spyOn(PaceStore.prototype, 'load').mockImplementation(async (_project, id) => id === saved.id ? saved : undefined);
  vi.spyOn(PaceStore.prototype, 'update').mockImplementation(async (_identity, mutate) => { await mutate(saved); return saved; });
  vi.spyOn(PaceStore.prototype, 'withQueuedOperation').mockImplementation(async (_identity, item, work) => {
    saved.queuedPrompts = (saved.queuedPrompts ?? []).filter(entry => typeof entry === 'string' || entry.id !== item.id);
    saved.dispatchedOperations = [...(saved.dispatchedOperations ?? []), { id: item.id, operation: item, state: 'dispatched', claimedAt: new Date().toISOString() }];
    return work(saved, item);
  });
  vi.spyOn(PaceStore.prototype, 'activate').mockResolvedValue();
  let finish!: () => void;
  const turn = vi.spyOn(Orchestrator.prototype, 'turn').mockImplementation(async (_prompt, session, _config, output) => {
    output({ kind: 'message', id: 'new-message', text: 'BACKGROUND-ENTRY-END', completed: true });
    await new Promise<void>(resolve => { finish = resolve; });
    return { session, result: 'Background complete', route: session.route, note: 'Mock', durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  const ui = await mount({ columns: 80, rows: 24 }, [saved]);
  const expectFullHistory = () => {
    const output = ui.stdout.writes.join('');
    for (let index = 0; index < 30; index++) for (const kind of ['REQUEST', 'COMMENT', 'FINAL']) expect(output).toContain(`${kind}-${index}-END`);
    if (background) expect(output).toContain('BACKGROUND-ENTRY-END');
  };
  try {
    if (background) await vi.waitFor(() => expect(turn).toHaveBeenCalledOnce());
    ui.stdin.write('FreshDraft'); await ui.instance.waitUntilRenderFlush();
    ui.stdout.writes.length = 0;
    ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(expectFullHistory);
    // Switch away, then back through the already populated display cache.
    ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('FreshDraft'));
    ui.stdout.writes.length = 0;
    ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush(); ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(expectFullHistory);
    ui.stdout.writes.length = 0; ui.stdin.write('\x0f'); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(expectFullHistory);
    // A resize also rebuilds every entry rather than a terminal-sized tail.
    ui.stdout.writes.length = 0; ui.stdout.columns = 120; ui.stdout.rows = 40; ui.stdout.emit('resize'); await ui.instance.waitUntilRenderFlush();
    await vi.waitFor(expectFullHistory);
  } finally { finish?.(); ui.instance.unmount(); }
});

it.each(["inline", "fullscreen"] as const)("keeps existing transcript and sidebar visible during native-note question flow (%s)", async mode => {
  const ui = await mount({ columns: 120, rows: 32 }, [], mode);
  let submitted: unknown;
  vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (prompt, session, _config, progress) => {
    if (prompt === "seed") {
      progress({ kind: "message", id: "seed-msg", text: "Existing transcript anchor", completed: true });
      session.turns.push({ prompt, result: "Existing transcript anchor", at: new Date().toISOString() });
      return { session, result: "Existing transcript anchor", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
    }
    await new Promise<void>(resolve => progress({
      kind: "question",
      id: "agy-q",
      message: "The agent has a question.",
      questions: [{
        id: "layout",
        header: "Layout",
        question: "Which layout?",
        required: true,
        options: [
          { label: "Adaptive", value: "adaptive", description: "" },
          { label: "Sidebar", value: "sidebar", description: "" },
        ],
        isOther: false,
        isSecret: false,
        noteField: {
          id: "other",
          header: "Other",
          question: "Other",
          description: "Optional free-form answer to: Which layout?",
          required: false,
          schema: { type: "string" },
          options: [],
          isOther: true,
          isSecret: false,
        },
      }],
      respond: answers => { submitted = answers; resolve(); },
    }));
    return { session, result: "Applied layout", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
  });

  await ui.submit("seed");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Existing transcript anchor"));
  ui.onClear.mockClear();
  if (mode === "fullscreen") ui.stdout.writes.length = 0;
  await ui.submit("ask");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Which layout?"));
  const questionFrame = ui.stdout.writes.filter(chunk => chunk.includes("Which layout?")).at(-1) ?? "";
  expect(questionFrame).toContain("Optional comment:");
  expect(questionFrame).not.toContain("The agent has a question.");
  expect(questionFrame).toContain("Enter Continue · Esc Cancel");
  if (mode === "fullscreen") {
    expect(questionFrame).toContain("Existing transcript anchor");
    expect(questionFrame).toContain("Conversations");
  } else {
    expect(ui.onClear).not.toHaveBeenCalled();
    expect(ui.stdout.writes.join("")).toContain("Existing transcript anchor");
  }

  ui.stdout.writes.length = 0;
  ui.stdin.write("\r"); // confirm Adaptive -> auto-focus Optional comment
  await new Promise(resolve => setTimeout(resolve, 20));
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join("")).toContain("  ▌");
  expect(ui.stdout.writes.join("")).toContain("Enter Submit · Esc Back");

  ui.stdin.write("Keep it compact");
  await ui.instance.waitUntilRenderFlush();
  ui.stdout.writes.length = 0;
  ui.stdin.write("\x1b"); // Esc inside Optional comment returns to options without arming cancel
  await new Promise(resolve => setTimeout(resolve, 70));
  await ui.instance.waitUntilRenderFlush();
  expect(ui.stdout.writes.join("")).not.toContain("Press Esc again to cancel the turn");
  expect(ui.stdout.writes.join("")).toContain("Keep it compact");
  expect(submitted).toBeUndefined();

  ui.stdin.write("\r"); // re-enter Optional comment
  await new Promise(resolve => setTimeout(resolve, 20));
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\r"); // submit answer + note together
  await vi.waitFor(() => expect(submitted).toEqual({
    layout: { answers: ["adaptive"] },
    other: { answers: ["Keep it compact"] },
  }));
  await vi.waitFor(() => {
    const out = ui.stdout.writes.join("");
    expect(out).toContain("✓ Adaptive");
    expect(out).toContain("Keep it compact");
  });
  expect(ui.stdout.writes.join("")).not.toContain("Clarification:");
  expect(ui.stdout.writes.join("")).not.toContain("not in elicitation schema");
});

it("cycles Ctrl+O across default, expanded activities, expanded outputs, and back in fullscreen", async () => {
  const ui = await mount({ columns: 100, rows: 28 }, [], "fullscreen");
  vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, session, _config, progress) => {
    for (let i = 1; i <= 7; i++) {
      progress({ kind: "activity", id: `act-${i}`, category: "tool", toolKind: "read", title: `step-${i}.ts`, detail: i === 7 ? "OutputSecretLine" : undefined, completed: true });
    }
    return { session, result: "Cycle complete", route: session.route, note: "Mock", durationMs: 1, stages: [], routing: [], artifacts: [] };
  });
  await ui.submit("go");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("+2 Actions · Expand"));
  expect(ui.stdout.writes.join("")).not.toContain("step-1.ts");
  expect(ui.stdout.writes.join("")).not.toContain("OutputSecretLine");

  // State 0 -> 1: expands activity histories, keeps outputs collapsed
  ui.stdout.writes.length = 0;
  ui.stdin.write("\x0f");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("step-1.ts"));
  expect(ui.stdout.writes.join("")).not.toContain("OutputSecretLine");

  // State 1 -> 2: expands activity histories AND outputs
  ui.stdout.writes.length = 0;
  ui.stdin.write("\x0f");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("OutputSecretLine"));

  // State 2 -> 0: returns to default collapsed view
  ui.stdout.writes.length = 0;
  ui.stdin.write("\x0f");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("+2 Actions · Expand"));
  expect(ui.stdout.writes.join("")).not.toContain("OutputSecretLine");
});

it("rejects /models manager and redirects Settings model management to the compact picker", async () => {
  const ui = await mount({ columns: 110, rows: 30 }, [], "fullscreen");
  const sendKey = async (key: string) => {
    ui.stdin.write(key);
    await ui.instance.waitUntilRenderFlush();
    await new Promise(resolve => setTimeout(resolve, 15));
  };
  await ui.submit("/models manager");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Type /models to open the model picker."));
  expect(ui.stdout.writes.join("")).not.toContain("Routing overview");

  await ui.submit("/settings");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Settings"));
  await sendKey("/");
  await sendKey("agents");
  await sendKey("\r");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Open model picker"));
  expect(ui.stdout.writes.join("")).not.toContain("Open Models & Routing manager");
  await sendKey("\t");
  await sendKey("\x1b[B");
  await sendKey("\x1b[B");
  await sendKey("\x1b[B");
  await sendKey("\x1b[B");
  await sendKey("\r");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Agent Models"));
  expect(ui.stdout.writes.join("")).not.toContain("Routing overview");

  ui.stdout.writes.length = 0;
  await sendKey("\x1b");
  await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Settings"));
});
