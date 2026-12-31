import React from "react";
import { PassThrough, Writable } from "node:stream";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImageAttachment } from "../src/shared/attachments.js";
import type { Config, QueuedOperation, Session } from "../src/shared/types.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { PromptQueue, applyQueueMutation } from "../src/core/prompt-queue.js";
import { parseSession } from "../src/core/session-record.js";
import { PaceStore, newSession, retryableTurn } from "../src/core/sessions.js";
import { operation } from "../src/core/operations.js";
import { FocusProvider } from "../src/ui/input/index.js";
import { createTranscriptViewportState } from "../src/ui/layouts/TranscriptViewport.js";
import type { AppController } from "../src/components/app/useAppController.js";

const mocks = vi.hoisted(() => ({
  store: undefined as PaceStore | undefined,
  project: "/tmp/p09-review-project",
  saveClipboardImageAttachment: vi.fn(),
  readClipboardText: vi.fn(),
}));

vi.mock("../src/components/app/runtime.js", () => ({
  get store() { return mocks.store!; },
  get project() { return mocks.project; },
  installedVersion: "0.0.0-test",
  vex: { start: async () => {}, close: async () => {} },
}));

vi.mock("../src/components/pasted-images.js", () => ({
  saveClipboardImageAttachment: mocks.saveClipboardImageAttachment,
  readClipboardText: mocks.readClipboardText,
}));

import { AppView } from "../src/components/app/AppView.js";
import { createSubmit } from "../src/components/app/submit.js";

class Output extends Writable {
  isTTY = true;
  columns = 90;
  rows = 24;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: Array<ReturnType<typeof render>> = [];
const roots: string[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) instance.unmount();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.clearAllMocks();
});

function mountApp(element: React.ReactElement) {
  const stdout = new Output();
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  const instance = render(element, {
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
  return {
    instance,
    async send(seq: string) {
      stdin.write(seq);
      await new Promise(resolve => setImmediate(resolve));
      await instance.waitUntilRenderFlush();
    },
  };
}

function makeConfig(): Config {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    routingMode: "manual",
    defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" },
    models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }],
  };
}

function makeAppModel(session: Session, queue: PromptQueue, overrides: Record<string, unknown> = {}) {
  const draftAttachmentsRef = { current: [] as ImageAttachment[] };
  const sessionAttachments = { current: new Map<string, ImageAttachment[]>() };
  const nextImageSeq = { current: new Map<string, number>() };
  const draftVersion = { current: 0 };
  const activeSessionId = { current: session.id as string | undefined };
  const sessionRef = { current: session as Session | undefined };
  const editingQueueItemRef = { current: undefined as { sessionId: string; operationId: string; originalDraft: string; originalAttachments?: ImageAttachment[] } | undefined };
  const notify = vi.fn();
  const add = vi.fn();
  const setDraftAttachments = vi.fn((action: React.SetStateAction<ImageAttachment[]>) => {
    const next = typeof action === "function" ? action(draftAttachmentsRef.current) : action;
    draftAttachmentsRef.current = next;
  });
  const model = {
    uiMode: "inline",
    inputConsumed: { current: false },
    inputForeground: { current: "passive" },
    config: makeConfig(),
    lines: [],
    lineRevision: 0,
    lineChangedFrom: 0,
    staticHistory: { current: { key: 0 } },
    session,
    transcriptRevision: 0,
    showHeader: false,
    vexState: "connected",
    terminalDimensions: { columns: 90, rows: 24 },
    busy: false,
    liveUsage: {},
    workingTip: undefined,
    diffOpen: false,
    setDiffOpen: vi.fn(),
    onClear: vi.fn(),
    setTranscriptRevision: vi.fn(),
    setSession: vi.fn(),
    rememberSession: vi.fn(),
    mcpOpen: false,
    setMcpOpen: vi.fn(),
    agentsOpen: false,
    setAgentsOpen: vi.fn(),
    outputsExpanded: false,
    modelMenu: undefined,
    menuModels: [],
    availableModels: [],
    menuEfforts: [],
    modelCatalogStatus: "idle",
    agentCatalogStatus: {},
    agentSetups: [],
    menuModel: undefined,
    menuIndex: 0,
    approvalMenu: false,
    approvalMenuStep: "scope",
    approvalMenuItems: [],
    approvalSummaryLines: [],
    approvalMenuMaxHeight: 10,
    usageMenu: false,
    manualMenu: false,
    manualWizard: { step: "workflow" },
    manualStage: "final",
    manualOptions: [],
    convoMenu: false,
    queueMenu: false,
    queued: [],
    status: "Ready",
    runningIds: [],
    shellJobs: 0,
    backgroundApprovals: [],
    backgroundQuestions: [],
    approval: undefined,
    approvalDetailsOffset: 0,
    approvalSelectedIndex: -1,
    question: undefined,
    pickerFocused: false,
    cancelArmed: false,
    shellMode: false,
    draft: "",
    setDraft: vi.fn(),
    setSelection: vi.fn(),
    submit: vi.fn(async () => {}),
    history: [],
    add,
    addFor: vi.fn(),
    historyChanging: false,
    resumeMenu: false,
    registeredCommands: [],
    matches: [],
    selection: 0,
    commandArgsWithSkills: {},
    token: undefined,
    selectedAutoSkill: () => undefined,
    changeAutoLaunch: vi.fn(),
    focusPicker: vi.fn(() => false),
    focusQueueMenu: vi.fn(() => false),
    handleQueueDelete: vi.fn(() => false),
    commandDescriptionsWithSkills: {},
    skillCommands: new Set<string>(),
    pickerChoices: [],
    missingProjectPaths: [],
    activeSessionId,
    sessionRef,
    pickerIndex: 0,
    pickerSearch: "",
    showConversationsTab: false,
    sortedSessions: [session],
    usageProviders: [],
    sessionLiveTasks: [],
    activeTaskCounts: { shells: 0, acpTools: 0, subagents: 0, total: 0 },
    activeConnection: undefined,
    layoutBudget: { frameHeight: 23, headerRows: 0, bodyHeight: 23, questionHeight: 0, statusMaxHeight: 0, liveStatusGapRows: 0, dockMaxHeight: 0, viewportHeight: 10 },
    approvalMaxHeight: 10,
    hasLiveStatus: false,
    composerChromeRows: 5,
    draftExtraRows: 0,
    maxComposerRows: 4,
    extraBannerRows: 0,
    menuOverlayRows: 0,
    dockPanel: "conversations",
    dockTaskIndex: 0,
    resolvedDockQueueIndex: 0,
    resolvedQueueMenuIndex: 0,
    foreground: "passive",
    hasVisibleActivity: false,
    helpOpen: false,
    inlineDetailsOpen: false,
    settingsOpen: false,
    themeOpen: false,
    memoryOpen: false,
    rulesOpen: false,
    pendingMcpConsent: [],
    setPendingMcpConsent: vi.fn(),
    dismissedMcpConsentKeys: { current: new Set() },
    transcriptFocused: false,
    inlineArtifactFocused: false,
    inlineArtifactIndex: 0,
    inlineArtifactActionIndex: 0,
    sessionArtifacts: [],
    draftAttachments: [],
    setDraftAttachments,
    draftAttachmentsRef,
    sessionAttachments,
    nextImageSeq,
    draftVersion,
    attachmentsFocused: false,
    setAttachmentsFocused: vi.fn(),
    attachmentIndex: 0,
    setAttachmentIndex: vi.fn(),
    previewAttachment: undefined,
    setPreviewAttachment: vi.fn(),
    attachmentStripLayout: { rows: 0, showThumbnails: false, thumbRows: 0 },
    editingQueueItem: undefined,
    editingQueueItemRef,
    setEditingQueueItem: vi.fn(),
    promptQueue: { current: queue },
    jobs: { current: new Map() },
    shellDirectories: { current: new Map() },
    memoryStatus: { enabled: false, unavailable: false },
    viewportState: createTranscriptViewportState(),
    updateViewportState: vi.fn(),
    setTranscriptFocused: vi.fn(),
    handleArtifactAction: vi.fn(),
    liveNotice: undefined,
    noticeQueueCount: 0,
    notify,
    composerCursorRef: { current: 0 },
    ...overrides,
  };
  return {
    model: model as unknown as AppController,
    draftAttachmentsRef,
    sessionAttachments,
    nextImageSeq,
    draftVersion,
    activeSessionId,
    sessionRef,
    editingQueueItemRef,
    notify,
    add,
  };
}

describe("P09 review fix 1: AppView image paste session isolation and sequential numbering", () => {
  it("reserves unique sequential image numbers for concurrent pastes and rolls back text-only pastes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-paste-"));
    roots.push(dir);
    mocks.store = new PaceStore(dir);
    mocks.project = dir;
    const session = newSession(dir, "manual");
    const queue = new PromptQueue();
    const env = makeAppModel(session, queue);

    const pending: Array<{ num: number; resolve: (value: ImageAttachment | undefined) => void }> = [];
    mocks.saveClipboardImageAttachment.mockImplementation((_targetDir: string, num: number) =>
      new Promise<ImageAttachment | undefined>(resolve => {
        pending.push({ num, resolve });
      }));
    mocks.readClipboardText.mockResolvedValue("plain text");

    const ui = mountApp(
      <FocusProvider initialRegion="composer">
        <AppView model={env.model} />
      </FocusProvider>,
    );

    // Fire two Ctrl+V pastes concurrently before either resolves
    await ui.send("\x16");
    await ui.send("\x16");
    expect(pending.map(p => p.num)).toEqual([1, 2]);

    // Resolve paste #2 first, then #1 — no duplicates allowed
    pending[1]!.resolve({ id: "att-2", kind: "image", number: 2, path: join(dir, "2.png"), mimeType: "image/png" });
    pending[0]!.resolve({ id: "att-1", kind: "image", number: 1, path: join(dir, "1.png"), mimeType: "image/png" });
    await vi.waitFor(() => expect(env.draftAttachmentsRef.current).toHaveLength(2));
    expect(env.draftAttachmentsRef.current.map(a => a.number).sort()).toEqual([1, 2]);
    expect(env.sessionAttachments.current.get(session.id)?.map(a => a.number).sort()).toEqual([1, 2]);

    // Next paste turns out to be text -> reserved #3 must roll back so subsequent image still gets #3
    await ui.send("\x16");
    expect(pending[2]!.num).toBe(3);
    pending[2]!.resolve(undefined);
    await vi.waitFor(() => expect(mocks.readClipboardText).toHaveBeenCalledOnce());
    expect(env.nextImageSeq.current.get(session.id)).toBe(2);
  });

  it("discards late image pastes after switching conversations (including A -> B -> A)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-switch-"));
    roots.push(dir);
    mocks.store = new PaceStore(dir);
    mocks.project = dir;
    const sessionA = newSession(dir, "manual");
    const sessionB = newSession(dir, "manual");
    const queue = new PromptQueue();
    const env = makeAppModel(sessionA, queue);
    const latePath = join(dir, "late.png");
    await writeFile(latePath, "fake-png");

    let resolvePaste!: (value: ImageAttachment | undefined) => void;
    mocks.saveClipboardImageAttachment.mockImplementation(() =>
      new Promise<ImageAttachment | undefined>(resolve => { resolvePaste = resolve; }));

    const ui = mountApp(
      <FocusProvider initialRegion="composer">
        <AppView model={env.model} />
      </FocusProvider>,
    );

    await ui.send("\x16");
    // Switch A -> B -> A while paste is still in flight
    env.activeSessionId.current = sessionB.id;
    env.sessionRef.current = sessionB;
    env.draftVersion.current += 1;
    env.activeSessionId.current = sessionA.id;
    env.sessionRef.current = sessionA;
    env.draftVersion.current += 1;

    resolvePaste({ id: "late-att", kind: "image", number: 1, path: latePath, mimeType: "image/png" });
    await vi.waitFor(() => expect(env.notify).toHaveBeenCalledWith("info", expect.stringContaining("Ignored pasted image"), sessionA.id));
    expect(env.draftAttachmentsRef.current).toEqual([]);
    expect(env.sessionAttachments.current.get(sessionA.id)).toBeUndefined();
    expect(env.sessionAttachments.current.get(sessionB.id)).toBeUndefined();
    await expect(access(latePath)).rejects.toThrow();
  });

  it("isolates attachments during prompt history navigation, restores original draft attachments, and rejects stale pastes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-history-"));
    roots.push(dir);
    mocks.store = new PaceStore(dir);
    mocks.project = dir;
    const session = newSession(dir, "manual");
    const queue = new PromptQueue();
    const img1: ImageAttachment = { id: "hist-img-1", kind: "image", number: 1, path: join(dir, "1.png"), mimeType: "image/png" };
    const stalePath = join(dir, "stale.png");
    await writeFile(stalePath, "fake-png");

    let resolvePaste!: (value: ImageAttachment | undefined) => void;
    mocks.saveClipboardImageAttachment.mockImplementation(() =>
      new Promise<ImageAttachment | undefined>(resolve => { resolvePaste = resolve; }));

    let currentDraft = "Current [Image #1]";
    let currentAttachments: ImageAttachment[] = [img1];
    const submitted: Array<{ text: string; attachments: ImageAttachment[] }> = [];
    const env = makeAppModel(session, queue, {
      history: ["Earlier text-only prompt"],
      draft: currentDraft,
      draftAttachments: currentAttachments,
      setDraft: (value: string) => { currentDraft = value; },
      submit: async (text: string) => { submitted.push({ text, attachments: [...env.draftAttachmentsRef.current] }); },
    });
    env.draftAttachmentsRef.current = [img1];
    env.sessionAttachments.current.set(session.id, [img1]);

    const ui = mountApp(
      <FocusProvider initialRegion="composer">
        <AppView model={env.model} />
      </FocusProvider>,
    );
    const rerenderModel = () => {
      Object.assign(env.model, { draft: currentDraft, draftAttachments: env.draftAttachmentsRef.current });
      ui.instance.rerender(
        <FocusProvider initialRegion="composer">
          <AppView model={env.model} />
        </FocusProvider>,
      );
    };

    // Start an async image paste on the current draft, then press Up to recall an earlier prompt
    await ui.send("\x16");
    await ui.send("\x1b[A");
    rerenderModel();
    expect(currentDraft).toBe("Earlier text-only prompt");
    expect(env.draftAttachmentsRef.current).toEqual([]);
    expect(env.sessionAttachments.current.get(session.id)).toBeUndefined();

    // Stale paste from original draft finishes while viewing recalled prompt -> discarded & unlinked
    resolvePaste({ id: "stale-att", kind: "image", number: 2, path: stalePath, mimeType: "image/png" });
    await vi.waitFor(() => expect(env.notify).toHaveBeenCalledWith("info", expect.stringContaining("Ignored pasted image"), session.id));
    expect(env.draftAttachmentsRef.current).toEqual([]);
    await expect(access(stalePath)).rejects.toThrow();

    // Press Down to restore original draft -> restores both text and img1
    await ui.send("\x1b[B");
    rerenderModel();
    expect(currentDraft).toBe("Current [Image #1]");
    expect(env.draftAttachmentsRef.current).toEqual([img1]);
    expect(env.sessionAttachments.current.get(session.id)).toEqual([img1]);

    // Press Up again and submit recalled prompt -> must NOT inherit img1
    await ui.send("\x1b[A");
    rerenderModel();
    await ui.send("\r");
    expect(submitted).toEqual([{ text: "Earlier text-only prompt", attachments: [] }]);
  });
});

describe("P09 review fixes 2, 3, and 4: submit queue edit, image steering, and /retry", () => {
  function makeSubmitHarness(session: Session, store: PaceStore, queue: PromptQueue, config: Config) {
    let draft = "";
    const draftAttachmentsRef = { current: [] as ImageAttachment[] };
    const sessionAttachments = { current: new Map<string, ImageAttachment[]>() };
    const draftVersion = { current: 0 };
    const runTurn = vi.fn(async () => true);
    const addFor = vi.fn();
    const notify = vi.fn();
    const state = {
      historyBusy: { current: false },
      switchingSession: { current: false },
      session,
      config,
      draft,
      setDraft: (value: string) => { draft = value; state.draft = value; },
      shellMode: false,
      setHistory: vi.fn(),
      setShellMode: vi.fn(),
      jobs: { current: new Map() },
      setQueueVersion: vi.fn(),
      skills: [],
      setSelection: vi.fn(),
      runTurnRef: { current: undefined },
      setMcpOpen: vi.fn(),
      setAgentsOpen: vi.fn(),
      setApprovalMenu: vi.fn(),
      setApprovalMenuStep: vi.fn(),
      setConfig: vi.fn(),
      latestConfig: { current: config },
      setConvoMenu: vi.fn(),
      vexState: "connected",
      setQueueMenu: vi.fn(),
      activeSessionId: { current: session.id },
      notify,
      editingQueueItem: undefined as { sessionId: string; operationId: string; originalDraft: string; originalAttachments?: ImageAttachment[] } | undefined,
      setEditingQueueItem: (next: typeof state.editingQueueItem) => { state.editingQueueItem = next; },
      draftAttachments: [] as ImageAttachment[],
      draftAttachmentsRef,
      setDraftAttachments: (next: ImageAttachment[]) => { state.draftAttachments = next; draftAttachmentsRef.current = next; },
      sessionAttachments,
      setAttachmentsFocused: vi.fn(),
      draftVersion,
    };
    const makeSubmit = () => createSubmit({
      state: state as never,
      transcript: { add: vi.fn(), addFor } as never,
      queue: { promptQueue: { current: queue } } as never,
      routing: {
        agentSetups: [],
        pendingRoutePreview: undefined,
        setKnownModels: vi.fn(),
        enabledModels: [],
        availableWorkflows: [],
        saveRouting: vi.fn(),
        saveWorkflow: vi.fn(),
        setWorkflowOnly: vi.fn(),
        setManualWizard: vi.fn(),
        setManualMenu: vi.fn(),
        setMenuIndex: vi.fn(),
        setModelMenu: vi.fn(),
        refreshModelCatalog: vi.fn(),
      } as never,
      completion: { registeredCommands: ["/retry", "/new", "/clear"], nativeCommands: [], changeAutoLaunch: vi.fn() } as never,
      sessions: { startNewConversation: vi.fn(), cancelRetry: vi.fn() } as never,
      planning: { continueVerifier: vi.fn(), startOrTogglePlanning: vi.fn(), handleExecutePlan: vi.fn(), handleVerifyPlan: vi.fn() } as never,
      execution: { runTurn, shell: vi.fn(), compact: vi.fn() } as never,
      openPlanReader: vi.fn(),
      exit: vi.fn(),
      onClear: vi.fn(),
      saveTheme: vi.fn(async () => {}),
      saveUsageDisplay: vi.fn(async () => {}),
      refreshUsage: vi.fn(),
    });
    const submit = (raw: string, opts?: { steer?: boolean }) => makeSubmit().submit(raw, opts);
    return { state, submit, runTurn, addFor, notify, draftAttachmentsRef, sessionAttachments };
  }

  it("updates, clears, and restores queued prompt attachment metadata across commit, cancel, and reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-qedit-"));
    roots.push(dir);
    const store = new PaceStore(dir);
    const config = makeConfig();
    const session = newSession(dir, "manual");
    await store.save(session);

    let chain = Promise.resolve();
    const saves: Promise<void>[] = [];
    const queue = new PromptQueue((_id, _prompts, change) => {
      chain = chain.then(async () => {
        await store.update(session, latest => {
          latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], change);
        });
      });
      saves.push(chain);
    });

    const img1: ImageAttachment = { id: "q-img-1", kind: "image", number: 1, path: join(dir, "1.png"), mimeType: "image/png" };
    const img2: ImageAttachment = { id: "q-img-2", kind: "image", number: 2, path: join(dir, "2.png"), mimeType: "image/png" };
    const origDraftImg: ImageAttachment = { id: "orig-img", kind: "image", number: 9, path: join(dir, "orig.png"), mimeType: "image/png" };
    const op = operation("Review [Image #1]", session.id, undefined, [img1]);
    queue.add(session.id, op);
    await Promise.all(saves);

    const h = makeSubmitHarness(session, store, queue, config);

    // Replace [Image #1] with [Image #2] while preserving original draft+attachments
    h.state.setEditingQueueItem({ sessionId: session.id, operationId: op.id, originalDraft: "orig text", originalAttachments: [origDraftImg] });
    h.state.setDraftAttachments([img2]);
    await h.submit("Review [Image #2]");
    await Promise.all(saves);

    expect(h.state.draft).toBe("orig text");
    expect(h.draftAttachmentsRef.current).toEqual([origDraftImg]);
    let reloaded = await new PaceStore(dir).load(session.projectPath, session.id);
    expect((reloaded?.queuedPrompts?.[0] as QueuedOperation).attachments).toEqual([img2]);

    // Cancel via empty submit restores original draft and attachments without touching queue
    h.state.setEditingQueueItem({ sessionId: session.id, operationId: op.id, originalDraft: "keep me", originalAttachments: [origDraftImg] });
    h.state.setDraftAttachments([]);
    await h.submit("   ");
    expect(h.state.draft).toBe("keep me");
    expect(h.draftAttachmentsRef.current).toEqual([origDraftImg]);
    expect((queue.getOperationById(session.id, op.id)?.attachments)).toEqual([img2]);

    // Remove the last attachment (token removed from text) and verify reload clears it
    h.state.setEditingQueueItem({ sessionId: session.id, operationId: op.id, originalDraft: "after", originalAttachments: [] });
    h.state.setDraftAttachments([img2]);
    await h.submit("Review text only");
    await Promise.all(saves);
    reloaded = await new PaceStore(dir).load(session.projectPath, session.id);
    expect((reloaded?.queuedPrompts?.[0] as QueuedOperation).text).toBe("Review text only");
    expect((reloaded?.queuedPrompts?.[0] as QueuedOperation).attachments).toBeUndefined();
  });

  it("keeps image prompts queued when steering is attempted during an active turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-steer-"));
    roots.push(dir);
    const store = new PaceStore(dir);
    const config = makeConfig();
    const session = newSession(dir, "manual");
    const queue = new PromptQueue();
    const h = makeSubmitHarness(session, store, queue, config);
    const steer = vi.fn(async () => {});
    h.state.jobs.current.set(session.id, {
      session,
      controller: new AbortController(),
      prompt: "active",
      steer,
      persistSteering: async () => {},
    });
    const img: ImageAttachment = { id: "s-img", kind: "image", number: 1, path: join(dir, "s.png"), mimeType: "image/png" };
    h.state.setDraftAttachments([img]);

    await h.submit("Focus on [Image #1]", { steer: true });
    await new Promise(resolve => setImmediate(resolve));

    expect(steer).not.toHaveBeenCalled();
    expect(queue.operations(session.id)).toHaveLength(1);
    expect(queue.operations(session.id)[0]?.attachments).toEqual([img]);
    expect(h.addFor).toHaveBeenCalledWith(session.id, "error", expect.stringContaining("image attachments"));
  });

  it("forwards original attachments on manual /retry from both deferredTurn and failed turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-manual-retry-"));
    roots.push(dir);
    const store = new PaceStore(dir);
    const config = makeConfig();
    const img: ImageAttachment = { id: "r-img", kind: "image", number: 1, path: join(dir, "r.png"), mimeType: "image/png" };

    const deferredSession = newSession(dir, "manual");
    deferredSession.deferredTurn = {
      prompt: "Retry deferred [Image #1]",
      retryAt: new Date(Date.now() + 60_000).toISOString(),
      attempt: 1,
      reason: "network",
      attachments: [img],
    };
    const h1 = makeSubmitHarness(deferredSession, store, new PromptQueue(), config);
    await h1.submit("/retry");
    expect(h1.runTurn).toHaveBeenCalledWith("Retry deferred [Image #1]", deferredSession, config, undefined, undefined, false, undefined, false, [img]);

    const failedSession = newSession(dir, "manual");
    failedSession.turns = [{
      prompt: "Retry failed [Image #1]",
      result: "Error: boom",
      at: new Date().toISOString(),
      failed: true,
      attachments: [img],
    }];
    const h2 = makeSubmitHarness(failedSession, store, new PromptQueue(), config);
    await h2.submit("/retry");
    expect(h2.runTurn).toHaveBeenCalledWith("Retry failed [Image #1]", failedSession, config, undefined, undefined, false, undefined, false, [img]);
  });

  it("handles attachment-only deferredTurn reload, queue edit, dedup, and retry identity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p10-att-only-"));
    roots.push(dir);
    const store = new PaceStore(dir);
    const config = makeConfig();
    const img1: ImageAttachment = { id: "a-1", kind: "image", number: 1, path: join(dir, "1.png"), mimeType: "image/png" };
    const img2: ImageAttachment = { id: "a-2", kind: "image", number: 2, path: join(dir, "2.png"), mimeType: "image/png" };

    const s = newSession(dir, "manual");
    s.deferredTurn = {
      prompt: "",
      retryAt: new Date(Date.now() + 60_000).toISOString(),
      attempt: 1,
      reason: "network",
      attachments: [img1],
    };
    const parsed = parseSession(JSON.parse(JSON.stringify(s)), s.projectPath);
    expect(parsed?.deferredTurn?.attachments).toEqual([img1]);

    // Different attachment-only prompt is queued rather than falsely deduplicated against deferredTurn.
    const queue = new PromptQueue();
    const h = makeSubmitHarness(s, store, queue, config);
    h.state.setDraftAttachments([img2]);
    await h.submit("");
    expect(queue.operations(s.id)).toHaveLength(1);
    expect(queue.operations(s.id)[0]?.attachments).toEqual([img2]);

    // Editing an attachment-only queued item commits instead of cancelling.
    const op = queue.operations(s.id)[0]!;
    h.state.setEditingQueueItem({ sessionId: s.id, operationId: op.id, originalDraft: "", originalAttachments: [img2] });
    h.state.setDraftAttachments([img1]);
    await h.submit("");
    expect(queue.operations(s.id)[0]?.attachments).toEqual([img1]);
    expect(h.notify).toHaveBeenCalledWith("success", expect.stringContaining("Updated queued prompt #1"), s.id);

    // A later successful attachment-only turn with a different image does not suppress retry of img1.
    s.turns = [
      { prompt: "", result: "Error: net", at: new Date().toISOString(), failed: true, attachments: [img1] },
      { prompt: "", result: "Ok", at: new Date().toISOString(), attachments: [img2] },
    ];
    expect(retryableTurn(s)?.attachments).toEqual([img1]);
  });
});
