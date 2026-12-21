import { contextKey } from "./context.js";
import { effectiveAgentRoute, prepareAgentSession, rememberAgentSession } from "./agent-context.js";
import { sameAgent, migrateCodexRoute } from "../shared/config.js";
import { recordPublicProgress, publicText, publicFailure, finishPublic } from "./public-transcript.js";
import { taskCriteria } from "./task-assessment.js";
import { randomUUID } from "node:crypto";
import { mergeAcpState, settleAcpSubagents } from "../shared/acp-contracts.js";
import type { AgentRole, Session, StageAttempt, WorkflowShape } from "../shared/types.js";
import type { AgentRunner, Execution, Progress } from "./agent.js";
import { AgentRunError } from "./agent.js";
import { registerActiveAttempt, type PaceStore } from "./sessions.js";
import { costForUsage, PRICE_SNAPSHOT } from "./routing/pricing.js";
import { updateAgentTasks } from "./tasks.js";
import { resolveMemory, type ResolvedMemory } from './memory/resolved.js';
import { finishMemoryAttempt, type MemoryScope } from './memory/access.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export class TransitionSaveError extends Error {
  constructor(cause: unknown) { super(`Required workflow save failed; execution stopped: ${String(cause)}`, { cause }); }
}
export async function requiredSave(store: PaceStore, session: Session, activate: boolean | (() => boolean) = true) {
  try { await store.saveChanges(session, activate); }
  catch (error) { throw new TransitionSaveError(error); }
}
export function ensureTask(session: Session, shape: WorkflowShape, source: "vex" | "user" | "policy", replace = false) {
  if (replace || !session.activeTask) throw new Error("Create the task brief before selecting its workflow");
  session.activeTask.id ??= randomUUID();
  session.activeTask.assessment ??= "unknown";
  session.activeTask.workflow ??= {
    version: 1, generation: 1, shape, stage: shape === "scout" || shape === "scout_plan" ? "scout" : shape === "plan" ? "plan" : "final", status: "pending", source,
  };
}
/** Every model invocation has a durable start and terminal record, independent of visible history. */
export function durableRunner(
  runner: AgentRunner, store: PaceStore, session: Session, role: AgentRole, stage: string,
  activate: boolean | (() => boolean), after?: (attemptId: string) => Promise<void>,
  created?: (attemptId: string) => void,
  resolvedMemory?: ResolvedMemory,
  publicRequest?: StageAttempt["publicRequest"],
  publicBefore?: import("../shared/types.js").PublicEntry[],
): AgentRunner {
  return { async run(...args) {
    const [, , selectedRoute, requestedId, output, signal] = args;
    const route = effectiveAgentRoute(session, role, migrateCodexRoute(selectedRoute));
    args[2] = route;
    if (runner.identity && !sameAgent(runner.identity, route)) throw new Error("Selected route belongs to another agent/backend");
    if (route.selection === "vex") throw new Error("Resolve delegated settings before starting an attempt");
    if (role === "status" && requestedId && session.agentSession?.id === requestedId && !sameAgent(session.agentSession, route))
      throw new Error("Native session belongs to another agent/backend");
    const currentRef = role === "verifier" ? session.verifier?.agentSession : role === "main" ? session.agentSession : undefined;
    const bridge = currentRef && runner.resumeReference?.(currentRef, route);
    if (bridge && !session.agentSessions?.[role]?.some(state => sameAgent(state.ref, route))) rememberAgentSession(session, role, route, bridge.id, true);
    const prepared = role === "status" ? { threadId: requestedId, handoff: "" } : prepareAgentSession(session, role, route, requestedId);
    const threadId = prepared.threadId;
    args[3] = threadId;
    if (prepared.handoff) args[0] = `${prepared.handoff}${args[0]}`;
    if (role === "main") {
      session.route = structuredClone(route);
      session.threadId = threadId;
      session.agentSession = threadId ? { agent: route.agent, backend: route.backend, id: threadId } : undefined;
    }
    if (role === "verifier" && session.verifier) {
      session.verifier.threadId = threadId;
      session.verifier.agentSession = threadId ? { agent: route.agent, backend: route.backend, id: threadId } : undefined;
    }
    const started = performance.now();
    const id = randomUUID();
    let memoryScope: MemoryScope | undefined;
    const taskId = session.activeTask?.id ?? session.id;
    const lease = await store.ownAttempt(session, id);
    const record: StageAttempt = {
      owner: lease.owner, publicRequest, publicTranscript: publicBefore?.splice(0),
      taskCriteria: structuredClone(taskCriteria(session.activeTask)),
      pricing: structuredClone(PRICE_SNAPSHOT),
      id, taskId, generation: session.activeTask?.workflow?.generation ?? 0, role, stage,
      agentSession: threadId ? { agent: route.agent, backend: route.backend, id: threadId } : undefined,
      status: "running", route: structuredClone(route), threadId, startedAt: new Date().toISOString(), observations: [],
    };
    session.attempts = [...(session.attempts ?? []), record];
    const releaseAttempt = registerActiveAttempt(session, id);
    created?.(id);
    const setStageStatus = (status: StageAttempt["status"]) => {
      if ((role === "main" || role === "scout") && session.activeTask?.workflow) session.activeTask.workflow.status = status;
    };
    setStageStatus("running");
    try { await requiredSave(store, session, activate); }
    catch (error) { releaseAttempt(); await lease.release(); throw error; }
    const current = () => session.attempts!.find(item => item.id === id)!;
    let progressSave: Promise<void> | undefined;
    let saveAgain = false;
    let autosaveTimer: ReturnType<typeof setInterval> | undefined;
    const observationIndexes = new Map<string, number>();
    let indexedObservations: StageAttempt["observations"] | undefined;
    let lastMessageObservation: string | undefined;
    const observationIndex = (eventId: string) => {
      const observations = current().observations;
      // Reconciliation can insert another writer's observations before ours.
      if (indexedObservations !== observations) {
        observationIndexes.clear();
        observations.forEach((item, index) => {
          if (item.eventId) observationIndexes.set(item.eventId, index);
        });
        indexedObservations = observations;
      }
      const index = observationIndexes.get(eventId) ?? observations.length;
      observationIndexes.set(eventId, index);
      return index;
    };
    const saveProgress = () => {
      if (progressSave) { saveAgain = true; return progressSave; }
      progressSave = (async () => {
        try {
          do {
            saveAgain = false;
            await requiredSave(store, session, activate);
          } while (saveAgain);
        } finally { progressSave = undefined; }
      })();
      return progressSave;
    };
    autosaveTimer = setInterval(() => { void saveProgress().catch(() => {}); }, 2_000);
    const persistResult = async () => {
      if (autosaveTimer) clearInterval(autosaveTimer);
      await progressSave?.catch(() => {});
      try { await requiredSave(store, session, activate); }
      catch (error) {
        // Also stop retries in this process, whose object already contains the
        // unsaved result. Disk still records a running, uncertain invocation.
        current().status = "awaiting_user";
        setStageStatus("awaiting_user");
        throw error;
      }
    };
    let acceptingProgress = true;
    const progress = (raw: Progress) => {
      if (!acceptingProgress) return;
      const event = recordPublicProgress(session, current(), raw);
      const attempt = current();
      if (event.kind === "route") {
        attempt.route = structuredClone(event.route);
        if (role === "main") session.route = structuredClone(event.route);
        if (role === "verifier" && session.verifier) session.verifier.route = structuredClone(event.route);
      }
      if (event.kind === "process") return lease.registerChild(event.pid, event.worker).then(async () => { attempt.owner = structuredClone(lease.owner); await saveProgress(); });
      if (event.kind === "acpState") {
        const map = (session.acpSessions ??= Object.create(null));
        map[event.sessionId] = mergeAcpState(map[event.sessionId], event.state, { removedPlanIds: event.removedPlanIds });
        if (role === "main" && event.sessionId === attempt.threadId && event.state.info?.title !== undefined) session.title = event.state.info.title?.slice(0, 120) ?? undefined;
      }
      if (event.kind === "thread") {
        attempt.threadId = event.text;
        attempt.agentSession = rememberAgentSession(session, role, route, event.text, false);
        if (role === "main") { session.agentSession = attempt.agentSession; session.threadId = event.text; }
        if (role === "verifier" && session.verifier) { session.verifier.agentSession = attempt.agentSession; session.verifier.threadId = event.text; }
      }
      if (event.kind === "activity") {
        const index = observationIndex(`activity:${event.id}`);
        attempt.observations[index] = { kind: "activity", eventId: `activity:${event.id}`, text: `${event.category}: ${event.title}${event.detail ? `\n${event.detail}` : ""}${event.outcome ? `\nOutcome: ${event.outcome}` : ""}` };
      }
      if (event.kind === "message" && event.id) {
        const index = observationIndex(`answer:${event.id}`);
        attempt.observations[index] = { kind: "answer", eventId: `answer:${event.id}`, text: event.text };
        lastMessageObservation = `answer:${event.id}`;
      }
      if (event.kind === "tasks") {
        attempt.observations[observationIndex("tasks")] = { kind: "tasks", eventId: "tasks", items: event.items };
        if (role === "main") session.tasks = updateAgentTasks(session.tasks, event.items);
        if (role === "verifier") {
          session.verifier ??= { route: { ...route } };
          session.verifier.tasks = updateAgentTasks(session.verifier.tasks, event.items);
        }
      }
      const forwarded = output({ ...event, taskId, role, attemptId: id });
      if (event.kind === "thread") return Promise.resolve(forwarded).then(() => saveProgress());
      return forwarded;
    };
    const settleTurnSubagents = (stopReason?: string) => {
      if (role === "status" || !session.acpSessions) return;
      const attemptThread = current()?.threadId;
      if (attemptThread && session.acpSessions[attemptThread]) {
        settleAcpSubagents(session.acpSessions[attemptThread], stopReason);
      }
      if (role === "main") {
        for (const acpState of Object.values(session.acpSessions)) {
          settleAcpSubagents(acpState, stopReason);
        }
      }
    };
    settleTurnSubagents();
    let execution: Execution;
    try {
      if (role !== 'status' && !args[10]?.disabled) {
        const memory = args[10]?.resolved ?? resolvedMemory ?? await resolveMemory(session.projectPath, store.baseDir);
        if (memory.global?.enabled) args[10] = { ...args[10], global: structuredClone(memory.global) };
        for (const text of memory.messages) await progress({ kind: 'system', text });
        const state = { config: memory.project };
        if (state.config?.enabled) {
          const git = async (...command: string[]) => (await promisify(execFile)('git', command, { cwd: session.projectPath, timeout: 3000 })).stdout.trim();
          memoryScope = { config: state.config, baseDir: store.baseDir, sessionId: session.id, taskId, attemptId: id, role, startedAt: record.startedAt,
            projectPath: session.projectPath,
            branch: await git('branch', '--show-current').catch(() => undefined), commit: await git('rev-parse', 'HEAD').catch(() => undefined) };
          current().memoryProvenance = { projectId: state.config.id, branch: memoryScope.branch, commit: memoryScope.commit };
          args[10] = { ...args[10], scope: memoryScope };
        }
      }
      try {
        execution = await runner.run(...[...args.slice(0, 4), progress, ...args.slice(5)] as Parameters<AgentRunner["run"]>);
        if (!execution.completed) throw new AgentRunError("Agent invocation did not complete", execution.usage, execution.context,
          { threadId: execution.threadId, turnId: execution.turnId, route: execution.route ?? route, knownUsage: execution.knownUsage, usageComplete: execution.usageComplete ?? !!execution.usage });
      } catch (error) {
        acceptingProgress = false;
        error = publicFailure(session, error);
        const attempt = current();
        attempt.status = signal?.aborted || error instanceof AgentRunError && error.accounting?.stopReason === "cancelled" ? "cancelled" : "failed";
        attempt.error = publicText(session, String(error));
        finishPublic(attempt);
        if (error instanceof AgentRunError) {
          if (error.failure) {
            if (error.failure.diagnostics) error.failure.diagnostics.attemptId = id;
            attempt.acpFailure = structuredClone(error.failure);
          }
          attempt.usage = error.usage; attempt.knownUsage = error.accounting?.knownUsage ?? error.usage;
          attempt.usageComplete = error.accounting?.usageComplete ?? !!error.usage;
          attempt.stopReason = error.accounting?.stopReason;
          attempt.threadId = error.accounting?.threadId ?? attempt.threadId; attempt.turnId = error.accounting?.turnId;
        }
        attempt.agentSession = rememberAgentSession(session, role, route, attempt.threadId, false);
        if (role === "main") {
          session.agentSession = attempt.agentSession; session.threadId = attempt.threadId;
          if (session.activeTask?.workflow) { session.activeTask.workflow.mainAgentSession = attempt.agentSession; session.activeTask.workflow.mainThreadId = attempt.threadId; }
        }
        if (role === "verifier" && session.verifier) { session.verifier.agentSession = attempt.agentSession; session.verifier.threadId = attempt.threadId; }
        finish(attempt, started);
        setStageStatus(attempt.status);
        settleTurnSubagents(attempt.status === "cancelled" ? "cancelled" : "error");
        await persistResult();
        if (memoryScope) await finishMemoryAttempt(memoryScope, false).catch(error => output({ kind: "system", text: `Memory capture degraded: ${publicText(session, String(error))}`, taskId, role, attemptId: id }));
        throw error;
      }
      acceptingProgress = false;
      const attempt = current();
      attempt.status = signal?.aborted ? "cancelled" : execution.completed ? "completed" : "failed";
      execution = { ...execution, route: execution.route ?? route, result: publicText(session, execution.result) };
      finishPublic(attempt, execution.result);
      attempt.result = execution.result; attempt.threadId = execution.threadId ?? attempt.threadId; attempt.turnId = execution.turnId;
      attempt.stopReason = execution.stopReason;
      attempt.usage = execution.usage; attempt.knownUsage = execution.knownUsage ?? execution.usage;
      attempt.usageComplete = execution.usageComplete ?? !!execution.usage;
      if (lastMessageObservation === undefined || attempt.observations[observationIndex(lastMessageObservation)]?.text !== execution.result)
        attempt.observations.push({ kind: "answer", eventId: "final-answer", text: execution.result });
      attempt.agentSession = rememberAgentSession(session, role, route, attempt.threadId, true);
      execution.agentSession = attempt.agentSession;
      if (role === "main") { session.agentSession = attempt.agentSession; session.threadId = attempt.threadId; }
      if (role === "verifier" && session.verifier) { session.verifier.agentSession = attempt.agentSession; session.verifier.threadId = attempt.threadId; }
      if (role === "main" && session.activeTask?.workflow) { session.activeTask.workflow.mainAgentSession = attempt.agentSession; session.activeTask.workflow.mainThreadId = attempt.threadId; }
      finish(attempt, started);
      setStageStatus(attempt.status);
      settleTurnSubagents(attempt.status === "cancelled" ? "cancelled" : attempt.stopReason ?? "end_turn");
      await persistResult();
      if (memoryScope) await finishMemoryAttempt(memoryScope, true).catch(error => output({ kind: "system", text: `Memory capture degraded: ${publicText(session, String(error))}`, taskId, role, attemptId: id }));
      await after?.(id);
      return execution;
    } finally {
      if (autosaveTimer) clearInterval(autosaveTimer);
      await progressSave?.catch(() => {});
      releaseAttempt();
      await lease.release();
    }
  } };
}
function finish(attempt: StageAttempt, started: number) {
  attempt.finishedAt = new Date().toISOString(); attempt.durationMs = Math.round(performance.now() - started);
  attempt.estimatedCostUsd = attempt.usageComplete ? costForUsage(attempt.route, attempt.usage, attempt.pricing) : undefined;
  attempt.knownCostUsd = costForUsage(attempt.route, attempt.knownUsage, attempt.pricing);
}
export function taskAccounting(session: Session, taskId?: string) {
  const attempts = (session.attempts ?? []).filter(item => !taskId || item.taskId === taskId);
  const knownSubtotalUsd = attempts.reduce((sum, item) => sum + (item.knownCostUsd ?? item.estimatedCostUsd ?? 0), 0);
  const complete = !session.accountingIncomplete && attempts.length > 0 && attempts.every(item => item.usageComplete && item.estimatedCostUsd !== undefined && !["pending", "running", "awaiting_user"].includes(item.status));
  return { attempts: attempts.length, knownSubtotalUsd, complete, totalUsd: complete ? knownSubtotalUsd : undefined, durationMs: attempts.reduce((sum, item) => sum + (item.durationMs ?? 0), 0) };
}

/** Manual compaction changes context, but its inference cost belongs to the same ledger. */
async function compactSessionUnlocked(
  store: PaceStore, session: Session,
  runner: { compact: NonNullable<AgentRunner["compact"]> },
  progress: (event: Progress) => void | Promise<void>, signal?: AbortSignal,
  activate: boolean | (() => boolean) = true,
) {
  if (!session.threadId) throw new Error("No agent session to compact");
  const threadId = session.threadId;
  const route = { ...session.route };
  let result: Awaited<ReturnType<typeof runner.compact>> | undefined;
  let attemptId: string | undefined;
  const adapter: AgentRunner = { run: async (_prompt, project, selected, _thread, callback) => {
    result = await runner.compact(threadId, project, selected, callback, signal);
    return { ...result, result: result.error ?? `Compaction ${result.outcome}`, completed: result.outcome === "completed" };
  } };
  try {
    await durableRunner(adapter, store, session, "status", "native_compaction", activate, undefined, id => { attemptId = id; }).run("Manual native compaction", session.projectPath, route, threadId, progress, signal);
  } catch (error) {
    if (error instanceof TransitionSaveError || !result) throw error;
  }
  const attempt = session.attempts!.find(item => item.id === attemptId)!;
  session.compactions = [...(session.compactions ?? []), {
    at: attempt.finishedAt!, attemptId, threadId, agentSession: attempt.agentSession, route, durationMs: result!.durationMs, outcome: result!.outcome,
    usage: attempt.usage, knownUsage: attempt.knownUsage, usageComplete: attempt.usageComplete,
    estimatedCostUsd: attempt.estimatedCostUsd, knownCostUsd: attempt.knownCostUsd, error: result!.error,
  }].slice(-50);
  if (session.contextByThread) delete session.contextByThread[contextKey(route, threadId)];
  await requiredSave(store, session, activate);
  return result!;
}

export async function compactSession(...args: Parameters<typeof compactSessionUnlocked>) {
  return args[0].withExecution(args[1], () => compactSessionUnlocked(...args));
}
