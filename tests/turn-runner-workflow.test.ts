import { contextKey } from "../src/core/context.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { operation } from "../src/core/operations.js";
import { steerQueuedPrompt } from "../src/components/queue-steering.js";
import { retainedConversationPrompt } from "../src/core/orchestrator-helpers.js";
import { AgentRunError, type AgentRunner } from "../src/core/agent.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import type { Config, Session } from "../src/shared/types.js";
import { decision } from "./routing-fixture.js";
vi.mock("../src/core/routing/pricing.js", async original => {
  const module = await original<typeof import("../src/core/routing/pricing.js")>();
  return { ...module, refreshVersionManifest: async () => module.currentVersionManifest() };
});
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pace-ui-workflow-"))); roots.push(root);
  const store = new PaceStore(join(root, "storage")); const source = newSession(root, "manual", "planning");
  const config: Config = { schemaVersion: 2, routingMode: "manual", models: [{ agent: "codex", backend: "acp", model: "gpt-6.1-sol", efforts: ["medium"] }], defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "medium" }, skillFolder: null };
  source.route = config.defaultRoute; source.plan = "# Full current plan\nImplement all requirements."; source.title = "Plan";
  source.activeTask = { id: "task", originalRequest: "Plan full feature", instructions: [], assessment: "partial", workflow: { version: 1, generation: 1, shape: "plan", stage: "plan", mainRoute: config.defaultRoute, mainThreadId: "main-thread", source: "user" } };
  source.threadId = "main-thread"; source.threadTurnCount = 16;
  source.tasks = [{ id: "main-task", text: "Keep main task", completed: false, source: "agent" }];
  source.turns = [{ prompt: "Plan", result: "Full plan saved", at: "earlier" }];
  source.contextByThread = { [contextKey(config.defaultRoute, "main-thread")]: { tokens: 900, windowTokens: 1000, model: config.defaultRoute.model } };
  await store.save(source);
  const calls: Parameters<AgentRunner["run"]>[] = [];
  const runner: AgentRunner = { run: async (...args) => {
    calls.push(args); await args[4]({ kind: "tasks", items: [{ text: "Auxiliary task", completed: true }] });
    await args[4]({ kind: "thread", text: `thread-${calls.length}` });
    return { result: "Result", completed: true, threadId: `thread-${calls.length}`, context: { tokens: 200, windowTokens: 1000 } };
  } };
  const vex = { choose: async (request: import("../src/core/vex/requests.js").VexRequest) => decision(request, request.options.some(item => item.id === "closed") ? "unknown" : request.options.some(item => item.id === "reroute") ? "continue" : request.options[0]?.id === "single" ? "single" : "0:medium") };
  const orchestrator = new Orchestrator(store, runner, vex);
  const queue = new PromptQueue(); const sessions: Session[] = []; const statuses: string[] = []; const lines: { role: string; text: string; detail?: string }[] = [];
  const jobs = { current: new Map() }; const selected = { current: source.id };
  const completions: unknown[] = [];
  const restored = vi.fn();
  const runTurn = createTurnRunner({
    restoreTranscript: restored,
    turnSequence: { current: 0 }, activeSessionId: selected, jobs, promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() }, pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, sessionLines: { current: new Map() },
    runner, orchestrator, store, rememberSession: session => sessions.push(session), onTurnStart: () => {}, setRunningIds: () => {}, addFor: (_id, role, text, options) => lines.push({ role, text, detail: options?.detail }), activityFor: () => {}, recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: (_id, value) => { statuses.push(value); }, showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {}, setVexState: () => {}, refreshUsage: () => {}, readLimits: async () => undefined, setQueueVersion: () => {}, setProcesses: () => {}, setLiveUsage: () => {}, getConfig: () => config,
    onCompletion: event => completions.push(event),
  });
  return { store, root, source, config, runner, calls, orchestrator, queue, sessions, statuses, lines, runTurn, jobs, restored, selected, completions };
}

it("UI completes overlapping history saves without an error and accepts the next prompt", async () => {
  const env = await fixture();
  const display = (await env.store.load(env.root, env.source.id))!;
  const save = env.store.saveChanges.bind(env.store);
  let enriched = false;
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (!enriched && args[0] === env.source && env.source.turns.length > 1) {
      enriched = true;
      display.turns[0]!.activities = [{ category: "command", text: "npm test" }];
      await save(display, false);
    }
    await save(...args);
  });
  expect(await env.runTurn("Verify plan", env.source, env.config, "verify_plan")).toBe(true);
  expect(enriched).toBe(true);
  expect(env.lines.filter(line => line.role === "error")).toEqual([]);
  expect(env.source.turns[0]?.activities).toEqual(display.turns[0]?.activities);
  expect(await env.runTurn("Continue verification", env.source, env.config, "continue_verify")).toBe(true);
  const saved = (await env.store.load(env.root, env.source.id))!;
  expect(saved.turns).toHaveLength(3);
  expect(saved.attempts).toHaveLength(2);
  expect(env.jobs.current.size).toBe(0);
});

it("UI preserves a truly conflicting snapshot and continues from disk without restarting", async () => {
  const env = await fixture();
  const save = env.store.saveChanges.bind(env.store);
  let conflicted = false;
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (!conflicted && args[0] === env.source && env.source.turns.length > 1) {
      conflicted = true;
      const latest = (await env.store.load(env.root, env.source.id))!;
      latest.turns[0]!.result = "Saved elsewhere";
      await save(latest, false);
      env.source.turns[0]!.result = "Local divergent edit";
    }
    await save(...args);
  });
  const queued = operation("Queued verification", env.source.id, "task");
  env.queue.restore(env.source.id, [queued]);
  expect(await env.runTurn("Verify plan", env.source, env.config, "verify_plan")).toBe(false);
  expect(conflicted).toBe(true);
  expect(env.calls).toHaveLength(1);
  expect(env.jobs.current.size).toBe(0);
  expect(env.queue.peekOperation(env.source.id)).toEqual(queued);
  expect(env.lines.filter(line => line.role === "error")).toEqual([]);
  expect(env.lines.some(line => line.text.includes("Unresolved save conflict") && line.text.includes("base revision") && line.text.includes("latest"))).toBe(true);
  const recovered = env.sessions.at(-1)!;
  expect(env.restored).toHaveBeenCalledWith(recovered);
  expect(recovered.turns[0]?.result).toBe("Saved elsewhere");
  const recoveryDir = join(env.store.conversationDir(env.root, env.source.id), "recovery");
  const snapshots = await readdir(recoveryDir);
  expect(snapshots).toHaveLength(1);
  const snapshot = JSON.parse(await readFile(join(recoveryDir, snapshots[0]!), "utf8"));
  expect(snapshot.recoveryDiagnostics).toMatchObject({ field: expect.stringContaining("turns"), baseRevision: expect.any(Number), latestRevision: expect.any(Number) });
  expect(snapshot.recoveryDiagnostics.latestRevision).toBeGreaterThan(snapshot.recoveryDiagnostics.baseRevision);
  expect(snapshot.turns[0].result).toBe("Local divergent edit");
  expect(snapshot.turns.at(-1).result).toBe("Result");
  env.queue.clear(env.source.id);
  expect(await env.runTurn("Continue verification", recovered, env.config, "continue_verify")).toBe(true);
  expect(env.calls).toHaveLength(2);
});

it("UI pauses queue draining and recovers when a conflict occurs during the post-turn checkpoint", async () => {
  const env = await fixture();
  env.runner.run = async (...args) => {
    env.calls.push(args);
    await args[4]({ kind: "thread", text: "main-thread" });
    return { completed: true, result: "Result", threadId: "main-thread", context: { tokens: 900, windowTokens: 1000 } };
  };
  const save = env.store.saveChanges.bind(env.store);
  let conflicted = false;
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (!conflicted && args[0].attempts?.some(item => item.stage === "checkpoint")) {
      conflicted = true;
      const latest = (await env.store.load(env.root, env.source.id))!;
      latest.title = "Other title";
      await save(latest, false);
      env.source.title = "Local title";
    }
    await save(...args);
  });
  const current = operation("Continue planning", env.source.id, "task");
  const next = operation("Queued follow-up", env.source.id, "task");
  env.queue.restore(env.source.id, [current, next]);
  expect(await env.runTurn(current.text, env.source, env.config, undefined, undefined, false, current)).toBe(false);
  expect(conflicted).toBe(true);
  expect(env.calls).toHaveLength(1);
  expect(env.queue.peekOperation(env.source.id)).toEqual(current);
  expect(env.jobs.current.size).toBe(0);
  expect(env.sessions.at(-1)?.title).toBe("Other title");
  expect(env.lines.filter(line => line.role === "error")).toEqual([]);
});

it("UI keeps checkpoint status distinct from agent work and becomes idle after invalid notes", async () => {
  const env = await fixture();
  env.runner.run = async (...args) => {
    env.calls.push(args);
    await args[4]({ kind: "thread", text: "main-thread" });
    await args[4]({ kind: "status", text: "Working…" });
    return { completed: true, result: env.calls.length === 1 ? "Finished answer" : "{}", threadId: "main-thread", context: { tokens: 900, windowTokens: 1000 } };
  };
  expect(await env.runTurn("Continue planning", env.source, env.config)).toBe(true);
  const checkpointStart = env.statuses.indexOf("Creating context checkpoint…");
  expect(checkpointStart).toBeGreaterThan(-1);
  expect(env.statuses.slice(checkpointStart)).not.toContain("Working…");
  expect(env.source.turns.at(-1)?.result).toBe("Finished answer");
  expect(env.source.checkpointGenerations?.map(item => item.outcome)).toEqual(["invalid", "invalid"]);
  expect(env.jobs.current.size).toBe(0);
  expect(env.source.attempts?.some(item => item.status === "running")).toBe(false);
  expect(env.source.threadId).toBe("main-thread");
  expect(await env.runTurn("Next request", env.source, env.config)).toBe(true);
});

it("UI releases a stalled checkpoint job after its deadline without losing the finished answer", async () => {
  const env = await fixture();
  let checkpointStarted = false;
  env.runner.run = async (...args) => {
    env.calls.push(args);
    if (env.calls.length === 1) return { completed: true, result: "Finished answer", threadId: "main-thread", context: { tokens: 900, windowTokens: 1000 } };
    checkpointStarted = true;
    return new Promise((_resolve, reject) => args[5]?.addEventListener("abort", () => reject(args[5]?.reason), { once: true }));
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = env.runTurn("Continue planning", env.source, env.config);
    await vi.waitFor(() => expect(checkpointStarted).toBe(true));
    expect(env.jobs.current.has(env.source.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBe(true);
    expect(env.jobs.current.size).toBe(0);
    expect(env.source.attempts?.some(item => item.status === "running")).toBe(false);
    const saved = (await env.store.load(env.root, env.source.id))!;
    expect(saved.turns.at(-1)?.result).toBe("Finished answer");
    expect(saved.threadId).toBe("main-thread");
    expect(saved.checkpointGenerations?.at(-1)?.error).toContain("timed out");
  } finally { vi.useRealTimers(); }
});

for (const failureAt of ["start", "result"]) it(`UI accepts the next prompt after a ${failureAt} persistence failure in the same process`, async () => {
  const env = await fixture();
  const save = env.store.saveChanges.bind(env.store);
  const failingSave = vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (args[0].attempts?.some(item => item.status === (failureAt === "start" ? "running" : "completed"))) throw new Error("disk full");
    return save(...args);
  });
  expect(await env.runTurn("Verify plan", env.source, env.config, "verify_plan")).toBe(false);
  expect(env.jobs.current.size).toBe(0);
  failingSave.mockRestore();
  expect(await env.runTurn("Continue verification", env.source, env.config, "continue_verify")).toBe(true);
  expect(env.source.attempts?.[0]?.status).toBe("failed");
  expect(env.source.attempts?.at(-1)?.status).toBe("completed");
});

it("UI verifier events preserve the entire main state and never generate an already-due checkpoint", async () => {
  const env = await fixture();
  const main = structuredClone({ task: env.source.activeTask, route: env.source.route, thread: env.source.threadId, count: env.source.threadTurnCount, context: env.source.contextByThread, checkpoint: env.source.checkpoint, tasks: env.source.tasks });
  expect(await env.runTurn("Verify plan", env.source, env.config, "verify_plan")).toBe(true);
  expect(env.calls).toHaveLength(1); expect(env.calls[0]?.[6]).toBe("side");
  expect({ task: env.source.activeTask, route: env.source.route, thread: env.source.threadId, count: env.source.threadTurnCount, context: env.source.contextByThread, checkpoint: env.source.checkpoint, tasks: env.source.tasks }).toEqual(main);
  expect(env.source.verifier?.threadTurnCount).toBe(1); expect(env.source.verifier?.tasks?.[0]?.text).toBe("Auxiliary task");
});

it("UI direct execute from manual planning creates a normal fresh task using the whole plan", async () => {
  const env = await fixture();
  expect(await env.runTurn("/execute", env.source, env.config, "execute_plan")).toBe(true);
  expect(env.calls[0]?.[6]).toBe("main"); expect(env.calls[0]?.[3]).toBeUndefined();
  const fresh = (await env.store.list(env.root)).find(item => item.executionSource)!;
  expect(fresh).toMatchObject({ kind: "normal", routingMode: "manual", route: env.source.route, executionSource: { sessionId: env.source.id, taskId: "task", plan: env.source.plan } });
  expect(env.source.kind).toBe("planning"); expect(env.jobs.current.size).toBe(0);
  expect(env.statuses).toContain("Turn complete");
});

it("UI drains restored verify and execute operations with original identity and role", async () => {
  const env = await fixture();
  const verify = { ...operation("/verify", env.source.id, "task"), role: "verifier" as const, intent: "verify_plan" as const };
  const execute = { ...operation("/execute", env.source.id, "task"), intent: "execute_plan" as const };
  env.queue.restore(env.source.id, [verify, execute]);
  expect(await env.runTurn(verify.text, env.source, env.config, verify.intent, undefined, false, verify)).toBe(true);
  await vi.waitFor(() => expect(env.queue.list(env.source.id)).toEqual([]));
  expect(env.calls.map(item => item[6])).toEqual(["side", "main"]);
  expect(env.source.turns.at(-1)?.operation).toEqual(verify);
  const fresh = (await env.store.list(env.root)).find(item => item.executionSource)!;
  expect(fresh.turns.at(-1)?.operation).toEqual(execute);
});

it("UI pauses every queued operation after mandatory persistence failure", async () => {
  const env = await fixture(); const queued = { ...operation("/verify", env.source.id, "task"), role: "verifier" as const, intent: "verify_plan" as const };
  env.queue.restore(env.source.id, [queued]);
  vi.spyOn(env.store, "saveChanges").mockRejectedValue(new Error("disk full"));
  expect(await env.runTurn("Review", env.source, env.config, "verify_plan")).toBe(false);
  expect(env.calls).toHaveLength(0); expect(env.queue.peekOperation(env.source.id)).toEqual(queued);
});

it("UI saves accepted steering in turn history and waits before finishing the job", async () => {
  const env = await fixture();
  let finishRun!: () => void;
  let acceptSteer!: () => void;
  const finishing = new Promise<void>(resolve => { finishRun = resolve; });
  const accepted = new Promise<void>(resolve => { acceptSteer = resolve; });
  vi.spyOn(env.runner, "run").mockImplementationOnce(async (...args) => {
    await args[4]({ kind: "steering", steer: () => accepted });
    await finishing;
    await args[4]({ kind: "steering" });
    return { completed: true, result: "Guided result", threadId: "main-thread" };
  });
  const running = env.runTurn("Revise the plan", env.source, env.config);
  await vi.waitFor(() => expect(env.jobs.current.get(env.source.id)?.steer).toBeTypeOf("function"));
  env.queue.add(env.source.id, "Prioritize the keyboard flow");
  const steering = steerQueuedPrompt(env.source.id, 0, env.jobs.current, env.queue);
  finishRun();
  await vi.waitFor(() => expect(env.source.turns.at(-1)?.result).toBe("Guided result"));
  expect(env.jobs.current.has(env.source.id)).toBe(true);
  acceptSteer(); await steering; expect(await running).toBe(true);
  expect(env.queue.list(env.source.id)).toEqual([]);
  expect(env.jobs.current.size).toBe(0);
  const saved = (await env.store.load(env.root, env.source.id))!;
  expect(saved.turns.at(-1)?.steeringPrompts).toEqual(["Prioritize the keyboard flow"]);
  saved.threadId = undefined;
  expect(retainedConversationPrompt("Continue", saved)).toContain('"steering":["Prioritize the keyboard flow"]');
});

for (const state of ["pending", "unknown"] as const) it(`restart keeps ${state} steering paused instead of draining it as a new task`, async () => {
  const env = await fixture();
  const queued = operation("Check persistence first", env.source.id, "task");
  env.source.queuedPrompts = [queued];
  env.source.steeringRecords = [{ version: 1, id: queued.id, sessionId: env.source.id, taskId: "task", turnKey: "before-restart", role: "main", text: queued.text, state, createdAt: "now" }];
  await env.store.saveChanges(env.source, false);
  const loaded = (await new PaceStore(env.store.baseDir).load(env.root, env.source.id))!;
  expect(loaded.queuedPrompts).toEqual([queued]);
  expect(await env.runTurn(queued.text, loaded, env.config, undefined, undefined, false, queued)).toBe(false);
  await expect(env.orchestrator.turn(queued.text, loaded, env.config, () => {}, undefined, false, undefined, undefined, queued)).rejects.toThrow("already recorded as steering");
  expect(env.calls).toHaveLength(0);
  expect(loaded.activeTask!.id).toBe("task");
});

it("records turn usage, cost, thread turn count, and measured context when a turn fails or is cancelled", async () => {
  const env = await fixture();
  const usage = { input_tokens: 200_000, cached_input_tokens: 180_000, cache_write_input_tokens: 0, output_tokens: 1_000, reasoning_output_tokens: 400 };
  const context = { tokens: 231_320, windowTokens: 475_000, model: "gpt-6.1-sol" };
  env.source.threadTurnCount = 3;
  env.runner.run = async (...args) => {
    await args[4]({ kind: "thread", text: "main-thread" });
    throw new AgentRunError("You’ve hit your usage limit.", usage, context, {
      threadId: "main-thread", turnId: "turn-4", route: env.config.defaultRoute, knownUsage: usage, usageComplete: true,
    });
  };
  expect(await env.runTurn("Continue", env.source, env.config)).toBe(false);
  const lastTurn = env.source.turns.at(-1)!;
  expect(lastTurn.failed).toBe(true);
  expect(lastTurn.usage).toEqual(usage);
  expect(lastTurn.estimatedCostUsd).toBeGreaterThan(0);
  expect(env.source.threadTurnCount).toBe(4);
  expect(env.source.contextByThread?.[contextKey(env.source.route, "main-thread")]).toEqual(context);
  expect(env.lines.some(line => line.role === "meta" && line.text.includes("tokens") && (line.detail?.includes("~$") ?? false))).toBe(true);
  const restored = linesFromSession(env.source, 1, x => x).lines;
  expect(restored.some(line => line.role === "meta" && line.text.includes("tokens") && (line.detail?.includes("~$") ?? false))).toBe(true);
});

it("emits onCompletion with background flag on verified turn outcomes and suppresses unknown/interrupted turns", async () => {
  const env = await fixture();
  env.selected.current = "other-session";
  expect(await env.runTurn("Verify background turn", env.source, env.config)).toBe(true);
  expect(env.completions).toHaveLength(1);
  expect(env.completions[0]).toMatchObject({
    kind: "turn",
    sessionId: env.source.id,
    outcome: "success",
    background: true,
  });

  env.completions.length = 0;
  env.runner.run = async () => {
    throw new AgentRunError("Stream dropped", undefined, undefined, undefined, {
      kind: "stream_stall",
      message: "Stream dropped",
      retryable: true,
      safeAutoRetry: false,
      interrupted: true,
      hadPartialOutput: true,
      hadToolExecution: false,
      reconciled: false,
    });
  };
  expect(await env.runTurn("Interrupted work", env.source, env.config)).toBe(false);
  expect(env.completions).toEqual([]);
});

it("handles completion edge cases: pre-turn failure after prior turn, verified failure, cancellation, clarification, retry, concurrent sessions, and replay", async () => {
  const { CompletionNotifier } = await import("../src/core/completion-events.js");
  const env = await fixture();
  const notifier = new CompletionNotifier();
  const events: import("../src/core/completion-events.js").TaskCompletionEvent[] = [];
  notifier.subscribe(e => events.push(e));
  notifier.seedKeys([`${env.source.id}:attempt:prior-attempt-id`]);

  // Point onCompletion to notifier
  const envSession = env.source;
  envSession.turns = [{ prompt: "Previous", result: "Done", at: "prev", attemptIds: ["prior-attempt-id"] }];

  const runTurnWithNotifier = createTurnRunner({
    turnSequence: { current: 0 },
    activeSessionId: env.selected,
    jobs: env.jobs,
    promptQueue: { current: env.queue },
    titleAborts: { current: new Map() },
    pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() },
    unreadCompletions: { current: new Set() },
    sessionLines: { current: new Map() },
    runner: env.runner,
    orchestrator: env.orchestrator,
    store: env.store,
    rememberSession: () => {},
    onTurnStart: () => {},
    setRunningIds: () => {},
    addFor: () => {},
    activityFor: () => {},
    recordThoughtUsage: () => {},
    resetThoughtUsage: () => {},
    getTurnActivities: () => [],
    setStatusFor: () => {},
    showApproval: () => {},
    showQuestion: () => {},
    dismissQuestion: () => {},
    setSession: () => {},
    setVexState: () => {},
    refreshUsage: () => {},
    readLimits: async () => undefined,
    setQueueVersion: () => {},
    setProcesses: () => {},
    setLiveUsage: () => {},
    getConfig: () => env.config,
    onCompletion: input => notifier.recordOutcome(input),
  });

  // 1. Pre-turn failure right after an existing successful turn must NOT reuse "prior-attempt-id"
  const turnSpy = vi.spyOn(env.orchestrator, "turn").mockRejectedValueOnce(new Error("Pre-turn route error"));
  expect(await runTurnWithNotifier("Pre-turn fail", envSession, env.config)).toBe(false);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ outcome: "failure" });
  expect(events[0]!.attemptId).toBeUndefined();
  expect(events[0]!.dedupeKey).not.toContain("prior-attempt-id");
  turnSpy.mockRestore();

  // 2. Clarification request is neither completion nor failure
  events.length = 0;
  vi.spyOn(env.orchestrator, "turn").mockResolvedValueOnce({
    result: "Which file?",
    note: "Vex requested clarification",
    route: env.config.defaultRoute,
    session: envSession,
    stages: [],
    artifacts: [],
    durationMs: 10,
    usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 },
  });
  expect(await runTurnWithNotifier("Clarify me", envSession, env.config)).toBe(false);
  expect(events).toEqual([]);

  // 3. Verified turn failure (after writing failed turn record) MUST emit failure
  env.runner.run = async () => { throw new Error("Hard non-retryable API error"); };
  expect(await runTurnWithNotifier("Hard fail", envSession, env.config)).toBe(false);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ outcome: "failure" });

  // 4. Cancellation emits cancelled
  events.length = 0;
  env.runner.run = async (_prompt, _cwd, _route, _mode, _progress, signal) => {
    const controller = env.jobs.current.get(envSession.id)?.controller;
    controller?.abort();
    expect(signal.aborted).toBe(true);
    throw new AgentRunError("Cancelled", undefined, undefined, { threadId: "t", turnId: "t1", route: env.config.defaultRoute, stopReason: "cancelled", knownUsage: { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, usageComplete: false });
  };
  expect(await runTurnWithNotifier("Cancel me", envSession, env.config)).toBe(false);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ outcome: "cancelled" });

  // 5. Pending automatic retry (usage limit -> deferredTurn) does NOT emit terminal failure
  events.length = 0;
  env.runner.run = async () => { throw new Error("You've hit your usage limit"); };
  expect(await runTurnWithNotifier("Defer retry", envSession, env.config)).toBe(false);
  expect(events).toEqual([]);
  envSession.deferredTurn = undefined;

  // 6. Concurrent sessions emit with accurate background flags & replay deduplicates by seeded attemptId
  const second = newSession(env.root, "manual");
  await env.store.save(second);
  env.runner.run = async () => ({ result: "OK", completed: true, threadId: "t2" });
  env.selected.current = second.id;
  await Promise.all([
    runTurnWithNotifier("BG work", envSession, env.config),
    runTurnWithNotifier("FG work", second, env.config),
  ]);
  expect(events).toHaveLength(2);
  expect(events.find(e => e.sessionId === envSession.id)?.background).toBe(true);
  expect(events.find(e => e.sessionId === second.id)?.background).toBe(false);

  // Replay of already-recorded attempt key is deduplicated cleanly
  const replayKey = events[0]!.dedupeKey;
  expect(notifier.recordOutcome({ dedupeKey: replayKey, kind: "turn", sessionId: envSession.id, title: "Replay", outcome: "success", background: false })).toBeUndefined();
});

it("prevents mutating an already-dispatched queued operation during delayed execution, preserves edited text, and keeps submitReviewComment & verifier independent", async () => {
  const { createSubmit } = await import("../src/components/app/submit.js");
  const { queuedOperationBlockReason } = await import("../src/components/queue-steering.js");
  const env = await fixture();
  env.source.verifierThreadId = "verifier-thread";

  let resolveTurn1!: () => void;
  let resolveTurn2!: () => void;
  let turnCall = 0;
  const dispatchedPrompts: string[] = [];
  env.runner.run = async (prompt, _cwd, _route, _thread, progress) => {
    turnCall++;
    dispatchedPrompts.push(prompt);
    await progress({ kind: "thread", text: `thread-${turnCall}` });
    if (turnCall === 1) await new Promise<void>(resolve => { resolveTurn1 = resolve; });
    if (turnCall === 2) await new Promise<void>(resolve => { resolveTurn2 = resolve; });
    return { result: `Done ${turnCall}`, completed: true, threadId: `thread-${turnCall}`, context: { tokens: 100, windowTokens: 1000 } };
  };

  let draft = "unsaved original draft";
  let editingQueueItem: { sessionId: string; operationId: string; originalDraft: string } | undefined;
  const notices: string[] = [];
  const continueVerifier = vi.fn();
  const state = {
    historyBusy: { current: false },
    switchingSession: { current: false },
    session: env.source,
    config: env.config,
    setDraft: (next: string | ((prev: string) => string)) => { draft = typeof next === "function" ? next(draft) : next; },
    shellMode: false,
    setHistory: vi.fn(),
    setShellMode: vi.fn(),
    jobs: env.jobs,
    setQueueVersion: vi.fn(),
    skills: [],
    setSelection: vi.fn(),
    runTurnRef: { current: env.runTurn },
    setMcpOpen: vi.fn(),
    setBenchmarkOpen: vi.fn(),
    setApprovalMenu: vi.fn(),
    setConfig: vi.fn(),
    latestConfig: { current: env.config },
    setConvoMenu: vi.fn(),
    vexState: "connected" as const,
    setQueueMenu: vi.fn(),
    activeSessionId: env.selected,
    notify: (_sev: string, text: string) => notices.push(text),
    editingQueueItem,
    setEditingQueueItem: (next: typeof editingQueueItem) => { editingQueueItem = next; state.editingQueueItem = next; },
    queueSaves: { current: new Map() },
  };
  const makeSubmit = () => createSubmit({
    state: state as never,
    transcript: { add: vi.fn(), addFor: vi.fn() } as never,
    queue: { promptQueue: { current: env.queue } } as never,
    routing: { setKnownModels: vi.fn(), enabledModels: [], availableWorkflows: [], saveRouting: vi.fn(), saveWorkflow: vi.fn(), setWorkflowOnly: vi.fn(), setManualWizard: vi.fn(), setManualMenu: vi.fn(), setMenuIndex: vi.fn(), setModelMenu: vi.fn(), refreshModelCatalog: vi.fn() } as never,
    completion: { registeredCommands: ["/verify", "/dock", "/new"], nativeCommands: [], changeAutoLaunch: vi.fn() } as never,
    sessions: { startNewConversation: vi.fn(), cancelRetry: vi.fn() } as never,
    planning: { continueVerifier, startOrTogglePlanning: vi.fn(), handleExecutePlan: vi.fn(), handleVerifyPlan: vi.fn() } as never,
    auxiliary: { handleRemote: vi.fn() } as never,
    execution: { runTurn: env.runTurn, shell: vi.fn(), compact: vi.fn() } as never,
    openPlanReader: vi.fn(),
    exit: vi.fn(),
    onClear: vi.fn(),
    saveTheme: vi.fn(async () => {}),
    saveUsageDisplay: vi.fn(async () => {}),
    refreshUsage: vi.fn(),
  });
  const submit = (raw: string, opts?: { steer?: boolean }) => makeSubmit().submit(raw, opts);
  const submitReviewComment = (raw: string) => makeSubmit().submitReviewComment(raw);

  // Start Turn 1 (delayed), queue op1 and op2
  const turn1Promise = env.runTurn("Turn 1", env.source, env.config);
  await vi.waitFor(() => expect(resolveTurn1).toBeTypeOf("function"));

  const op1 = operation("first queued prompt", env.source.id, "task");
  const op2 = operation("second queued prompt", env.source.id, "task");
  env.queue.add(env.source.id, op1);
  env.queue.add(env.source.id, op2);

  // 1. Editing op2 with "v check edge cases" while verifierThreadId exists must NOT be intercepted by continueVerifier
  state.setEditingQueueItem({ sessionId: env.source.id, operationId: op2.id, originalDraft: draft });
  await submit("v check edge cases");
  expect(continueVerifier).not.toHaveBeenCalled();
  expect(env.queue.operations(env.source.id)[1]?.text).toBe("v check edge cases");
  expect(draft).toBe("unsaved original draft");

  // 2. While editing op1, submitReviewComment must remain independent (steer/run review comment, never mutate op1 or editingQueueItem)
  state.setEditingQueueItem({ sessionId: env.source.id, operationId: op1.id, originalDraft: "unsaved original draft" });
  const activeJob = env.jobs.current.get(env.source.id)!;
  const steered: string[] = [];
  activeJob.steer = async value => { steered.push(value); };
  activeJob.persistSteering = async () => {};
  await submitReviewComment("Review line 42: handle null");
  expect(steered).toEqual(["Review line 42: handle null"]);
  expect(env.queue.operations(env.source.id)[0]?.text).toBe("first queued prompt");
  expect(state.editingQueueItem?.operationId).toBe(op1.id);

  // 3. Turn 1 finishes -> Turn runner dispatches op1 (delayed Turn 2), so op1 is executing while still in promptQueue awaiting acknowledgement
  resolveTurn1();
  expect(await turn1Promise).toBe(true);
  await vi.waitFor(() => expect(env.jobs.current.get(env.source.id)?.operationId).toBe(op1.id));
  expect(env.queue.operations(env.source.id).some(op => op.id === op1.id)).toBe(true);
  expect(queuedOperationBlockReason(op1, env.source, env.jobs.current.get(env.source.id))).toContain("already executing");

  // Attempting to commit the edit of op1 while it is already dispatched must fail safely, preserve user's edited draft, and clear editingQueueItem
  await submit("edited text that must not be lost");
  expect(state.editingQueueItem).toBeUndefined();
  expect(draft).toBe("edited text that must not be lost");
  expect(notices.at(-1)).toContain("already executing");
  expect(env.queue.operations(env.source.id)[0]?.text).toBe("first queued prompt");

  // Complete Turn 2 -> op1 is acknowledged & removed cleanly, op2 drains with its edited text, and user's draft stays preserved
  await vi.waitFor(() => expect(resolveTurn2).toBeTypeOf("function"));
  resolveTurn2();
  // The job is removed before the final lifecycle write and completion event.
  await vi.waitFor(() => expect(env.completions).toHaveLength(3));
  expect(env.jobs.current.size).toBe(0);
  const saved = (await env.store.load(env.root, env.source.id))!;
  expect(saved.dispatchedOperations).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: op1.id, state: "completed", outcome: "succeeded" }),
    expect.objectContaining({ id: op2.id, state: "completed", outcome: "succeeded" }),
  ]));
  expect(env.queue.operations(env.source.id)).toEqual([]);
  expect(env.source.turns.slice(1).map(t => t.prompt)).toEqual([
    "Turn 1",
    "first queued prompt",
    "v check edge cases",
  ]);
  expect(draft).toBe("edited text that must not be lost");

  // 4. Retry-owned and steering-pending operations are also blocked from mutation
  env.source.deferredTurn = { prompt: op2.text, retryAt: new Date(Date.now() + 60_000).toISOString(), attempt: 1, operation: op2 };
  expect(queuedOperationBlockReason(op2, env.source, undefined)).toContain("automatic retry");
  env.source.deferredTurn = undefined;
  expect(queuedOperationBlockReason(op2, env.source, { operationId: undefined, pendingSteerOperationId: op2.id })).toContain("steering");
});

it("emits completion notification exactly once when switching to an active background conversation before completion", async () => {
  const { CompletionNotifier, historicalCompletionKeys } = await import("../src/core/completion-events.js");
  const env = await fixture();
  const bgSession = newSession(env.root, "manual");
  await env.store.save(bgSession);

  const notifier = new CompletionNotifier();
  const emitted: import("../src/core/completion-events.js").TaskCompletionEvent[] = [];
  notifier.subscribe(event => emitted.push(event));

  let resolveBg!: () => void;
  env.runner.run = async (_prompt, _cwd, _route, _thread, progress) => {
    await progress({ kind: "thread", text: "bg-thread" });
    await new Promise<void>(resolve => { resolveBg = resolve; });
    return { result: "BG done", completed: true, threadId: "bg-thread", context: { tokens: 50, windowTokens: 1000 } };
  };

  const runBg = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: env.selected, jobs: env.jobs, promptQueue: { current: env.queue },
    titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() }, pendingQuestions: { current: new Map() },
    unreadCompletions: { current: new Set() }, sessionLines: { current: new Map() },
    runner: env.runner, orchestrator: env.orchestrator, store: env.store,
    rememberSession: () => {}, onTurnStart: () => {}, setRunningIds: () => {}, addFor: () => {}, activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {}, setVexState: () => {},
    refreshUsage: () => {}, readLimits: async () => undefined, setQueueVersion: () => {}, setProcesses: () => {}, setLiveUsage: () => {},
    getConfig: () => env.config,
    onCompletion: event => notifier.recordOutcome(event),
  });

  // Start background turn while env.source is active
  const bgPromise = runBg("Background work", bgSession, env.config);
  await vi.waitFor(() => expect(resolveBg).toBeTypeOf("function"));
  expect(bgSession.attempts?.some(a => a.status === "running")).toBe(true);

  // Switch to bgSession BEFORE completion (simulating activateSession seeding)
  env.selected.current = bgSession.id;
  notifier.seedKeys(historicalCompletionKeys(bgSession, { activeJobSession: env.jobs.current.has(bgSession.id) }));
  // Even without activeJobSession guard, unfinished running attempts are not seeded
  notifier.seedKeys(historicalCompletionKeys(bgSession));

  resolveBg();
  expect(await bgPromise).toBe(true);
  expect(emitted).toHaveLength(1);
  expect(emitted[0]).toMatchObject({ sessionId: bgSession.id, outcome: "success" });

  // Duplicate attempt event cannot fire a second time
  expect(notifier.recordOutcome({ ...emitted[0]!, background: false })).toBeUndefined();
});

it("settles subagent state when a turn fails/interrupted so stale subagents cannot reappear during a subsequent turn", async () => {
  const { buildSessionLiveTasks } = await import("../src/ui/features/live-tasks.js");
  const env = await fixture();
  const s = newSession(env.root, "manual");
  await env.store.save(s);

  let call = 0;
  let resolveTurn2!: () => void;
  env.runner.run = async (_prompt, _cwd, _route, _thread, progress) => {
    call++;
    if (call === 1) {
      await progress({ kind: "thread", text: "t-sub" });
      await progress({
        kind: "acpState",
        sessionId: "t-sub",
        state: {
          compactions: {},
          messages: {},
          cursors: {},
          subagents: {
            "sub-1": { sessionUpdate: "subagent_update", sessionId: "sub-1", title: "Worker Subagent", state: { state: "working" }, startedAt: 1000 } as never,
          },
        },
      });
      throw new Error("Stream failed mid-subagent");
    }
    await new Promise<void>(resolve => { resolveTurn2 = resolve; });
    return { result: "Turn 2 ok", completed: true, threadId: "t-sub", context: { tokens: 10, windowTokens: 1000 } };
  };

  expect(await env.runTurn("Turn 1", s, env.config)).toBe(false);
  expect(s.acpSessions?.["t-sub"]?.subagents["sub-1"]?.title).toBe("Worker Subagent");
  expect(s.acpSessions?.["t-sub"]?.subagents["sub-1"]?.state?.state).toBe("idle");

  // Start Turn 2 -> stale subagent from Turn 1 must NOT reappear in live tasks
  const turn2 = env.runTurn("Turn 2", s, env.config);
  await vi.waitFor(() => expect(resolveTurn2).toBeTypeOf("function"));
  expect(buildSessionLiveTasks({ session: s, processes: [], lines: [], turnActive: true, connectionState: "connected" })).toEqual([]);
  resolveTurn2();
  expect(await turn2).toBe(true);
});

it("redacts secrets, session Q&A values, and ANSI escapes in turn completion event titles", async () => {
  const { rememberSecrets } = await import("../src/core/public-transcript.js");
  const env = await fixture();
  const s = newSession(env.root, "manual");
  s.title = "\x1b[32mDeploy\x1b[0m https://bob:topsecret@git.test sk-secretkey123456 MY_HIDDEN_VAL";
  rememberSecrets(s, [{ id: "q1", header: "Secret", question: "Token?", options: [], multiSelect: false, isSecret: true }], { q1: { answers: ["MY_HIDDEN_VAL"] } });
  await env.store.save(s);

  expect(await env.runTurn("Deploy", s, env.config)).toBe(true);
  const lastCompletion = env.completions.at(-1) as { title?: string } | undefined;
  expect(lastCompletion?.title).toBeDefined();
  expect(lastCompletion?.title).not.toContain("topsecret");
  expect(lastCompletion?.title).not.toContain("sk-secretkey123456");
  expect(lastCompletion?.title).not.toContain("MY_HIDDEN_VAL");
  expect(lastCompletion?.title).not.toContain("\x1b");
  expect(lastCompletion?.title).toContain("https://[redacted]@git.test");
  expect(lastCompletion?.title).toContain("[REDACTED]");
  expect(lastCompletion?.title).toContain("[hidden]");
});
