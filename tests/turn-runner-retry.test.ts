import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { singleVex } from "./routing-fixture.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { PaceStore, newSession, retryableTurn } from "../src/core/sessions.js";
import { operation } from "../src/core/operations.js";
import { AgentRunError } from "../src/core/agent.js";
import type { AgentRunner } from "../src/core/agent.js";
import type { Config } from "../src/shared/types.js";

let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

it("saves a usage-limited request, holds queued prompts, and resumes safely", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-retry-"));
  const session = newSession("/example/project", "manual");
  session.title = "CSV export";
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  const queue = new PromptQueue();
  queue.add(session.id, "Follow-up request");
  const calls: string[] = [];
  const runner: AgentRunner = { async run(prompt) {
    calls.push(prompt);
    if (calls.length === 1) throw new Error("You've hit your usage limit. Try again at 8:21 PM.");
    return { threadId: "thread-1", result: "Finished", completed: true };
  } };
  const store = new PaceStore(dir);
  const lines: string[] = [];
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: (_id, _role, text) => lines.push(text), activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config, readLimits: async () => { throw new Error("Usage service unavailable"); },
  });

  await runTurn("Implement CSV export", session, config);
  expect(session.deferredTurn?.prompt).toBe("Implement CSV export");
  expect((await store.latest(session.projectPath))?.deferredTurn).toEqual(session.deferredTurn);
  expect(queue.list(session.id)).toEqual(["Follow-up request"]);
  expect(lines.join("\n")).toContain("Pace saved this request and will retry");

  queue.clear(session.id);
  await runTurn(session.deferredTurn!.prompt, session, config);
  expect(calls[1]).toContain("Inspect current files and prior conversation before editing");
  expect(session.deferredTurn).toBeUndefined();
  expect((await store.latest(session.projectPath))?.deferredTurn).toBeUndefined();
});

it("retries a failed turn after reload without losing its thread, history, or file changes", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-retry-"));
  const session = newSession(dir, "manual");
  session.title = "Feature";
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  session.threadId = "thread-1";
  session.turns.push({ prompt: "Earlier request", result: "Earlier result", at: new Date().toISOString() });
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  const calls: { prompt: string; threadId: string | undefined }[] = [];
  const queue = new PromptQueue();
  queue.add(session.id, "Queued follow-up");
  const file = join(dir, "feature.txt");
  const runner: AgentRunner = { async run(prompt, _project, _route, threadId) {
    calls.push({ prompt, threadId });
    if (calls.length === 1) {
      await writeFile(file, "partial work");
      throw new Error("model at capacity");
    }
    if (calls.length === 2) throw new Error("internet connection down");
    return { threadId: "thread-1", result: "Finished remaining work", completed: true };
  } };
  const store = new PaceStore(dir);
  const lines: string[] = [];
  const makeTurnRunner = () => createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: (_id, _role, text) => lines.push(text), activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config,
  });

  await makeTurnRunner()("Finish feature", session, config);
  expect(queue.list(session.id)).toEqual(["Queued follow-up"]);
  expect(session.deferredTurn?.reason).toBe("capacity");
  expect(lines.join("\n")).toContain("Model capacity reached");
  queue.clear(session.id);
  expect(retryableTurn(session)?.prompt).toBe("Finish feature");
  const reloaded = (await store.load(dir, session.id))!;
  expect(reloaded.threadId).toBe("thread-1");
  expect(reloaded.turns[0]?.result).toBe("Earlier result");
  expect(retryableTurn(reloaded)?.prompt).toBe("Finish feature");
  expect(reloaded.deferredTurn?.reason).toBe("capacity");

  await makeTurnRunner()(retryableTurn(reloaded)!.prompt, reloaded, config);
  expect(retryableTurn(reloaded)?.prompt).toBe("Finish feature");
  expect(reloaded.deferredTurn?.reason).toBe("network");
  expect(reloaded.turns).toHaveLength(2);
  await makeTurnRunner()(retryableTurn(reloaded)!.prompt, reloaded, config);
  expect(calls.map(call => call.threadId)).toEqual(["thread-1", "thread-1", "thread-1"]);
  expect(calls[1]?.prompt).toContain("Inspect current files and prior conversation before editing");
  expect(calls[2]?.prompt).toContain("Inspect current files and prior conversation before editing");
  expect(await readFile(file, "utf8")).toBe("partial work");
  expect(reloaded.turns.map(turn => turn.result)).toEqual([
    "Earlier result", "Error: internet connection down", "Finished remaining work",
  ]);
  expect(retryableTurn(reloaded)).toBeUndefined();
  expect(reloaded.deferredTurn).toBeUndefined();
  expect(retryableTurn((await store.load(dir, session.id))!)).toBeUndefined();
});

it("restores completed conversation when a connection fails before a thread starts", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-retry-"));
  const session = newSession(dir, "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  session.turns.push({ prompt: "Earlier request", result: "Earlier result", at: new Date().toISOString() });
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  const calls: string[] = [];
  const runner: AgentRunner = { async run(prompt, _project, _route, threadId) {
    expect(threadId).toBeUndefined();
    calls.push(prompt);
    if (calls.length === 1) throw new Error("internet connection down");
    return { threadId: "new-thread", result: "Done", completed: true };
  } };
  const store = new PaceStore(dir);
  const orchestrator = new Orchestrator(store, runner, singleVex("0:high"));
  await expect(orchestrator.turn("Continue feature", session, config, () => {})).rejects.toThrow("internet connection down");
  const reloaded = (await store.load(dir, session.id))!;
  await orchestrator.turn(retryableTurn(reloaded)!.prompt, reloaded, config, () => {});
  expect(calls[1]).toContain('"user":"Earlier request","assistant":"Earlier result"');
  expect(calls[1]).toContain("Inspect current files and prior conversation before editing");
  expect(calls[1]).toContain("internet connection down");
  expect(reloaded.threadId).toBe("new-thread");
});

it("adds intermediate and final agent messages to the transcript in chronological order", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-turn-messages-"));
  const session = newSession(dir, "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  const runner: AgentRunner = { async run(_prompt, _project, _route, _threadId, onProgress) {
    await onProgress({ kind: "message", text: "Checking directory first." });
    await onProgress({ kind: "activity", id: "cmd-1", category: "command", title: "Ran: ls", completed: true });
    await onProgress({ kind: "message", text: "Finished analysis." });
    return { threadId: "thread-1", result: "Finished analysis.", completed: true };
  } };
  const store = new PaceStore(dir);
  const transcript: { role: string; text: string }[] = [];
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: new PromptQueue() }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: (_id, role, text) => transcript.push({ role, text }),
    activityFor: (_id, event) => transcript.push({ role: "activity", text: event.title }),
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config,
  });

  await runTurn("Inspect and fix", session, config);
  const codexMessages = transcript.filter(t => t.role === "codex");
  expect(codexMessages).toEqual([
    { role: "codex", text: "Checking directory first." },
    { role: "codex", text: "Finished analysis." },
  ]);
  const sequence = transcript.map(t => `${t.role}:${t.text}`);
  const msg1Idx = sequence.indexOf("codex:Checking directory first.");
  const actIdx = sequence.indexOf("activity:Ran: ls");
  const msg2Idx = sequence.indexOf("codex:Finished analysis.");
  expect(msg1Idx).toBeGreaterThanOrEqual(0);
  expect(actIdx).toBeGreaterThan(msg1Idx);
  expect(msg2Idx).toBeGreaterThan(actIdx);
});

it("transitions a deferred queued operation through waiting -> dispatched -> interrupted on retry interruption", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-retry-"));
  const session = newSession(dir, "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const queued = operation("Do risky edit", session.id);
  session.queuedPrompts = [queued];
  const store = new PaceStore(dir);
  await store.saveChanges(session);
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  let call = 0;
  const runner: AgentRunner = {
    async run() {
      call++;
      if (call === 1) throw new Error("model at capacity");
      throw new AgentRunError("Stream broke after dispatch", undefined, undefined, undefined, {
        kind: "network",
        retryable: true,
        safeAutoRetry: false,
        confirmedNotExecuted: false,
        interrupted: true,
        hadPartialOutput: false,
        hadToolExecution: false,
        reconciled: false,
      });
    },
  };
  const queue = new PromptQueue();
  queue.restore(session.id, [queued]);
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: () => {}, activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config,
  });

  await runTurn(queued.text, session, config, queued.intent, undefined, false, queued, true);
  let saved = (await store.load(dir, session.id))!;
  expect(saved.deferredTurn?.operation?.id).toBe(queued.id);
  expect(saved.dispatchedOperations).toContainEqual(expect.objectContaining({ id: queued.id, state: "waiting", outcome: "deferred" }));

  await runTurn(saved.deferredTurn!.prompt, saved, config, saved.deferredTurn!.intent, undefined, true, saved.deferredTurn!.operation);
  saved = (await store.load(dir, session.id))!;
  expect(saved.deferredTurn).toBeUndefined();
  expect(saved.dispatchedOperations).toContainEqual(expect.objectContaining({ id: queued.id, state: "interrupted", outcome: "uncertain" }));
});

it("preserves image attachment references across usage-limit and network retries for ordinary and queued prompts", async () => {
  dir = await mkdtemp(join(tmpdir(), "pace-retry-img-"));
  const store = new PaceStore(dir);
  const { conversationMetadata } = await import("../src/core/session-record.js");
  const img = { id: "img-retry-1", kind: "image" as const, number: 1, path: join(dir, "sample.png"), mimeType: "image/png" as const };
  const session = newSession(dir, "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }] };
  const seenAttachments: (readonly unknown[] | undefined)[] = [];
  const runner: AgentRunner = {
    async run(_prompt, _project, _route, _threadId, _onProgress, _signal, _mode, _roots, _approvalMode, _artifactDir, _memory, _approvalPolicy, attachments) {
      seenAttachments.push(attachments);
      if (seenAttachments.length === 1) throw new Error("You've hit your usage limit. Try again at 8:21 PM.");
      if (seenAttachments.length === 2 || seenAttachments.length === 4) throw new Error("internet connection down");
      return { threadId: "t-img", result: "Saw image", completed: true };
    },
  };
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: new PromptQueue() }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: () => {}, activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config, readLimits: async () => { throw new Error("no usage"); },
  });

  // Ordinary (non-queued) image prompt hits usage limit -> network error -> success
  await runTurn("Inspect [Image #1]", session, config, undefined, undefined, false, undefined, false, [img]);
  let reloaded = (await store.load(dir, session.id))!;
  expect(reloaded.deferredTurn?.attachments).toEqual([img]);
  expect(conversationMetadata(reloaded).deferredTurn?.attachments).toEqual([img]);

  await runTurn(reloaded.deferredTurn!.prompt, reloaded, config, reloaded.deferredTurn!.intent, reloaded.deferredTurn!.displayPrompt, true, reloaded.deferredTurn!.operation, false, reloaded.deferredTurn!.attachments);
  reloaded = (await store.load(dir, session.id))!;
  expect(reloaded.deferredTurn?.reason).toBe("network");
  expect(reloaded.deferredTurn?.attachments).toEqual([img]);

  await runTurn(retryableTurn(reloaded)!.prompt, reloaded, config, undefined, undefined, false, undefined, false, retryableTurn(reloaded)!.attachments);
  expect(seenAttachments).toEqual([[img], [img], [img]]);
  expect(reloaded.turns.at(-1)?.attachments).toEqual([img]);

  // Queued image prompt hits network retry -> preserves original attachment refs
  const queued = operation("Queued [Image #1]", session.id, undefined, [img]);
  await runTurn(queued.text, reloaded, config, queued.intent, undefined, false, queued, true, queued.attachments);
  const afterQueued = (await store.load(dir, session.id))!;
  expect(afterQueued.deferredTurn?.attachments).toEqual([img]);
  expect(afterQueued.deferredTurn?.operation?.attachments).toEqual([img]);
});
