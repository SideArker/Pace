import { randomUUID } from "node:crypto";
import type { AuthAccount } from "@agentclientprotocol/sdk/unstable";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AcpConnectionState, AgentAuthState } from "../shared/acp-contracts.js";
import type { McpSessionAttachment } from "../core/mcp/types.js";
import { nonExecutableQueuedOperationReason } from "./queue-steering.js";
import type { Config, DispatchedOperationRecord, ImageAttachment, NoticeDurability, Route, Session, SystemNoticeIntent, TurnActivity, OperationIntent, QueuedOperation } from "../shared/types.js";
import { AgentRunError } from "../core/agent.js";
import type { AgentRunner, Progress } from "../core/agent.js";
import { Orchestrator, VexUnavailableError } from "../core/orchestrator.js";
import { artifactLabel, inspectArtifactSync } from "../core/system/artifacts.js";
import { PaceStore, SessionConflictError } from "../core/sessions.js";
import { preparePlanExecution, retiredOperation } from "../core/operations.js";
import { sanitizeTerminalOutput } from "../core/prompt-trace.js";
import { publicText } from "../core/public-transcript.js";
import { durableRunner, TransitionSaveError } from "../core/task-execution.js";
import { PromptQueue } from "../core/prompt-queue.js";
import { checkpointDue, createCheckpointIfDue } from "../core/checkpoint.js";
import { captureCheckpoint } from '../core/memory/checkpoint.js';
import { formatAttachmentSummary, samePromptRequest } from "../shared/attachments.js";
import { formatLiveUsage, formatTurnFooter, formatTurnFooterDetails, modelName } from "./turn-format.js";
import { isRedundantSystemNotice } from "./session-transcript.js";
import type { Line } from "./Transcript.js";
import { formatCommandStatus } from "./shell-runner.js";
import { readUsageLimits, usageLimitsForRoute, type AgentUsage, type UsageLimits } from "../integrations/usage.js";
import { agentLabel } from "../shared/agents.js";
import type { AcpAgent } from "../integrations/acp-process.js";
import { classifyTurnRetry, transientRetryAt, usageRetryAt } from "../core/usage-retry.js";
import { formatConnectionStatus } from "../core/acp-resilience.js";
import type { RunningProcess } from "../ui/features/live-tasks.js";

type TurnJob = {
  session: Session; controller: AbortController; prompt: string; automaticRetry?: boolean;
  operationId?: string;
  turnKey?: string;
  steerAttemptId?: string;
  steerRole?: import("../shared/types.js").AgentRole;
  persistSteering?: () => Promise<void>;
  steer?: (prompt: string) => Promise<void>;
  pendingSteer?: Promise<void>;
  pendingSteerOperationId?: string;
  steeredPrompts?: string[];
};
type PendingApproval = Extract<Progress, { kind: "approval" }> & { owner?: AbortController };
type PendingQuestion = Omit<Extract<Progress, { kind: "question" }>, "respond"> & {
  respond: (answers: import("../core/agent.js").UserAnswers, notes?: Record<string, string>) => void;
  owner?: AbortController;
  draft?: import("./question-draft.js").QuestionDraft;
};
type AddLine = (sessionId: string, role: Line["role"], text: string, options?: Pick<Line, "sourceId" | "streaming" | "content" | "detail" | "artifact" | "attachments"> & {
  durability?: NoticeDurability;
  intent?: SystemNoticeIntent;
  noticeType?: "routing";
  dedupeKey?: string;
}) => void;
type Status = (sessionId: string, value: string) => void;

export type { TurnJob, PendingApproval, PendingQuestion };

export function createTurnRunner({
  turnSequence, activeSessionId, jobs, promptQueue, titleAborts, pendingApprovals, pendingQuestions, unreadCompletions,
  sessionLines,
  runner, orchestrator, store, rememberSession, onTurnStart, setRunningIds, addFor, activityFor, recordThoughtUsage, resetThoughtUsage, getTurnActivities, setStatusFor,
  finishTurnActivities = () => {}, restoreTranscript, claimNextQueuedOperation,
  showApproval, showQuestion, dismissQuestion, setSession, setVexState, refreshUsage, setQueueVersion, setProcesses, setLiveUsage, getConfig, getUsage,
  readLimits = readUsageLimits, onAuthUpdate, onConnectionUpdate, onMcpSessionUpdate, onCompletion,
}: {
  turnSequence: MutableRefObject<number>;
  activeSessionId: MutableRefObject<string | undefined>;
  jobs: MutableRefObject<Map<string, TurnJob>>;
  promptQueue: MutableRefObject<PromptQueue>;
  titleAborts: MutableRefObject<Map<string, AbortController>>;
  pendingApprovals: MutableRefObject<Map<string, PendingApproval>>;
  pendingQuestions: MutableRefObject<Map<string, PendingQuestion>>;
  unreadCompletions: MutableRefObject<Set<string>>;
  sessionLines: MutableRefObject<Map<string, Line[]>>;
  runner: AgentRunner;
  orchestrator: Orchestrator;
  store: PaceStore;
  rememberSession: (session: Session) => void;
  onTurnStart: (sessionId: string) => void;
  setRunningIds: Dispatch<SetStateAction<string[]>>;
  addFor: AddLine;
  activityFor: (sessionId: string, event: Extract<Progress, { kind: "activity" }>) => void;
  recordThoughtUsage: (sessionId: string, turnId: number, total: number) => void;
  resetThoughtUsage: (sessionId: string) => void;
  getTurnActivities: (sessionId: string, turnId: number) => TurnActivity[];
  finishTurnActivities?: (sessionId: string, turnId: number) => void;
  restoreTranscript?: (session: Session, options?: { initialize?: boolean }) => void;
  claimNextQueuedOperation?: (
    sessionId: string,
    turnSession: Session,
    options?: { targetId?: string },
    dispatch?: (operation: QueuedOperation, session: Session) => Promise<unknown>,
  ) => Promise<QueuedOperation | undefined>;
  setStatusFor: Status;
  showApproval: (request: Extract<Progress, { kind: "approval" }>, sessionId?: string, owner?: AbortController) => void;
  showQuestion: (request: Extract<Progress, { kind: "question" }>, sessionId?: string, owner?: AbortController) => void;
  dismissQuestion: (id: string, sessionId: string) => void;
  setSession: Dispatch<SetStateAction<Session | undefined>>;
  setVexState: Dispatch<SetStateAction<"connecting" | "connected" | "failed">>;
  refreshUsage: () => void;
  setQueueVersion: Dispatch<SetStateAction<number>>;
  setProcesses: Dispatch<SetStateAction<RunningProcess[]>>;
  setLiveUsage: Dispatch<SetStateAction<Record<string, string>>>;
  getConfig: () => Config;
  getUsage?: () => readonly AgentUsage[] | undefined;
  readLimits?: (agent?: AcpAgent, project?: string) => Promise<UsageLimits | undefined>;
  onAuthUpdate?: (sessionId: string, auth: { state: AgentAuthState; accounts: AuthAccount[] }) => void;
  onConnectionUpdate?: (sessionId: string, connection: { state: AcpConnectionState; detail?: string }) => void;
  onMcpSessionUpdate?: (sessionId: string, agent: "codex" | "agy", attachment: McpSessionAttachment) => void;
  onCompletion?: (input: {
    dedupeKey: string;
    kind: "turn";
    sessionId: string;
    attemptId?: string;
    title: string;
    outcome: "success" | "failure" | "cancelled";
    background: boolean;
  }) => void;
}) {
  const lastAuthByAgent = new Map<string, { state: AgentAuthState; accountKey: string }>();
  const runTurn = async (text: string, turnSession: Session, turnConfig: Config, intent?: OperationIntent, displayPrompt?: string, automaticRetry = false, queuedOperation?: QueuedOperation, alreadyClaimed = false, attachments?: readonly ImageAttachment[]): Promise<boolean> => {
    const effectiveAttachments = attachments?.length ? attachments : queuedOperation?.attachments;
    const retired = retiredOperation(queuedOperation) ?? retiredOperation({ prompt: text, intent });
    if (retired) { addFor(turnSession.id, "error", retired); return false; }
    const steering = turnSession.steeringRecords?.find(record => record.id === queuedOperation?.id);
    if (steering) {
      addFor(turnSession.id, "error", `Queued operation is recorded as ${steering.state} steering. Review its delivery before explicitly submitting a new message.`);
      return false;
    }
    if (queuedOperation && !alreadyClaimed && !automaticRetry) {
      const priorDispatched = turnSession.dispatchedOperations?.find(record => record.id === queuedOperation.id && record.state !== "waiting");
      if (priorDispatched) {
        addFor(turnSession.id, "error", `Queued operation is already ${priorDispatched.state}${priorDispatched.outcome ? ` (${priorDispatched.outcome})` : ""} and will not run again automatically.`);
        return false;
      }
      if (claimNextQueuedOperation && promptQueue.current.getOperationById(turnSession.id, queuedOperation.id)) {
        let dispatched = false;
        const claimed = await claimNextQueuedOperation(turnSession.id, turnSession, { targetId: queuedOperation.id }, async (operation, saved) => {
          dispatched = await runTurn(operation.text, saved, turnConfig, operation.intent, displayPrompt, automaticRetry, operation, true, operation.attachments);
          return dispatched;
        });
        if (!claimed) {
          addFor(turnSession.id, "error", "Queued operation is no longer available to dispatch.");
        }
        return !!claimed && dispatched;
      }
    }
    let lifecycleSave: Promise<void> = Promise.resolve();
    const lifecycleRank: Record<DispatchedOperationRecord["state"], number> = {
      waiting: 0,
      dispatched: 1,
      delivered: 2,
      completed: 3,
      interrupted: 3,
    };
    const updateDispatchedRecord = (patch: Partial<DispatchedOperationRecord>): Promise<void> => {
      if (!queuedOperation) return Promise.resolve();
      const operationSnapshot = structuredClone(queuedOperation);
      const run = async () => {
        const merge = (prior: DispatchedOperationRecord | undefined): DispatchedOperationRecord | undefined => {
          const nextState = patch.state ?? prior?.state ?? "dispatched";
          const allowDeferReset = prior?.state === "dispatched" && nextState === "waiting" && patch.outcome === "deferred";
          if (prior && !allowDeferReset && lifecycleRank[nextState] < lifecycleRank[prior.state]) {
            return undefined;
          }
          if (prior && (prior.state === "completed" || prior.state === "interrupted") && nextState !== prior.state) {
            return undefined;
          }
          return {
            id: operationSnapshot.id,
            operation: prior?.operation ?? operationSnapshot,
            claimedAt: prior?.claimedAt ?? patch.claimedAt ?? new Date().toISOString(),
            ...(prior?.dispatchedAt ?? patch.dispatchedAt ? { dispatchedAt: prior?.dispatchedAt ?? patch.dispatchedAt } : {}),
            ...(prior?.deliveredAt ?? patch.deliveredAt ? { deliveredAt: prior?.deliveredAt ?? patch.deliveredAt } : {}),
            ...(prior?.completedAt ?? patch.completedAt ? { completedAt: prior?.completedAt ?? patch.completedAt } : {}),
            ...(patch.attemptId ?? prior?.attemptId ? { attemptId: patch.attemptId ?? prior?.attemptId } : {}),
            ...(patch.outcome ?? prior?.outcome ? { outcome: patch.outcome ?? prior?.outcome } : {}),
            ...(patch.error ?? prior?.error ? { error: patch.error ?? prior?.error } : {}),
            state: nextState,
          };
        };
        const localNext = merge(turnSession.dispatchedOperations?.find(entry => entry.id === operationSnapshot.id));
        if (localNext) {
          turnSession.dispatchedOperations = [...(turnSession.dispatchedOperations ?? []).filter(entry => entry.id !== operationSnapshot.id), localNext];
        }
        if (!turnSession.revision) return;
        try {
          const saved = await store.update(turnSession, latest => {
            const persistedNext = merge(latest.dispatchedOperations?.find(entry => entry.id === operationSnapshot.id));
            if (!persistedNext) return;
            latest.queuedPrompts = (latest.queuedPrompts ?? []).filter(item => typeof item === "string" || item.id !== operationSnapshot.id);
            latest.dispatchedOperations = [...(latest.dispatchedOperations ?? []).filter(entry => entry.id !== operationSnapshot.id), persistedNext];
          }, () => activeSessionId.current === turnSession.id);
          store.refreshQueue(turnSession, saved.queuedPrompts, saved.dispatchedOperations, true);
        } catch {
          // Keep the in-memory lifecycle transition; caller handles final state save.
        }
      };
      const chained = lifecycleSave.then(run, run);
      lifecycleSave = chained;
      return chained;
    };
    const drainNext = (targetSession: Session) => {
      if (claimNextQueuedOperation) {
        void claimNextQueuedOperation(targetSession.id, targetSession, undefined, async (next, saved) => {
          return runTurn(next.text, saved, getConfig(), next.intent, undefined, false, next, true, next.attachments);
        }).catch(error => addFor(targetSession.id, "error", `Could not dispatch next queued operation: ${String(error)}`));
        return;
      }
      const next = promptQueue.current.operations(targetSession.id).find(item => !nonExecutableQueuedOperationReason(item, targetSession));
      if (next !== undefined) {
        setQueueVersion(value => value + 1);
        void runTurn(next.text, targetSession, getConfig(), next.intent, undefined, false, next, false, next.attachments);
      }
    };
    if (intent === "execute_plan" && !turnSession.executionSource && (turnSession.kind === "planning" || turnSession.plan || turnSession.planArtifact)) {
      const owner = new AbortController();
      jobs.current.set(turnSession.id, { session: turnSession, controller: owner, prompt: text, operationId: queuedOperation?.id });
      setRunningIds([...jobs.current.keys()]);
      try {
      const argument = (queuedOperation?.text ?? "").replace(/^\/(?:execute|run-plan)(?:\s+|$)/, "").trim();
      const execution = await preparePlanExecution(store, turnSession, turnConfig, argument || undefined, queuedOperation?.id);
      if (activeSessionId.current === turnSession.id) { activeSessionId.current = execution.session.id; setSession(execution.session); }
      rememberSession(execution.session);
      const success = execution.completed || await runTurn(execution.prompt, execution.session, turnConfig, intent, displayPrompt, automaticRetry, queuedOperation, alreadyClaimed, effectiveAttachments);
      if (queuedOperation) {
        promptQueue.current.acknowledge(turnSession.id, queuedOperation.id);
        if (success) {
          await updateDispatchedRecord({ state: "completed", outcome: "succeeded", completedAt: new Date().toISOString() });
        } else {
          const inner = execution.session.dispatchedOperations?.find(entry => entry.id === queuedOperation.id);
          await updateDispatchedRecord(
            inner && (inner.state === "interrupted" || inner.state === "completed" || inner.state === "waiting")
              ? { state: inner.state, outcome: inner.outcome, ...(inner.completedAt ? { completedAt: inner.completedAt } : {}), ...(inner.error ? { error: inner.error } : {}) }
              : { state: "completed", outcome: "failed", completedAt: new Date().toISOString() },
          );
        }
      }
      if (success && !alreadyClaimed) drainNext(turnSession);
      return success;
      } catch (error) {
        if (queuedOperation) {
          await updateDispatchedRecord({ state: "completed", outcome: "failed", completedAt: new Date().toISOString(), error: String(error) });
        }
        addFor(turnSession.id, "error", String(error));
        onCompletion?.({
          dedupeKey: `${turnSession.id}:turn:${randomUUID()}`,
          kind: "turn",
          sessionId: turnSession.id,
          title: sanitizeTerminalOutput(publicText(turnSession, turnSession.title || text)).replace(/\s+/g, " ").trim().slice(0, 60) || "Turn",
          outcome: "failure",
          background: activeSessionId.current !== turnSession.id,
        });
        return false;
      }
      finally { if (jobs.current.get(turnSession.id)?.controller === owner) jobs.current.delete(turnSession.id); setRunningIds([...jobs.current.keys()]); }
    }
    let succeeded = false;
    let clarificationRequested = false;
    let cancelledTurn = false;
    let ambiguousInterrupt = false;
    let deferredForRetry = false;
    let conflictRecovered = false;
    let failedForRetry = false;
    let deliveredRecorded = false;
    let recoveredSession: Session | undefined;
    let activeRoute: Route = turnSession.route;
    const completedMessages = new Set<string>();
    const pendingMessages = new Map<string, string>();
    const controller = new AbortController();
    const turnId = ++turnSequence.current;
    const sessionId = turnSession.id;
    const previousTurn = turnSession.turns.at(-1);
    const markDelivered = () => {
      if (!queuedOperation || deliveredRecorded) return;
      deliveredRecorded = true;
      void updateDispatchedRecord({ state: "delivered", deliveredAt: new Date().toISOString() });
    };
    if (queuedOperation) {
      void updateDispatchedRecord({ state: "dispatched", dispatchedAt: new Date().toISOString() });
    }
    // Queued work can start before this conversation has ever been opened.
    // Seed its display from saved history before appending the new turn.
    restoreTranscript?.(turnSession, { initialize: true });
    resetThoughtUsage(sessionId);
    onTurnStart(sessionId);
    rememberSession(turnSession);
    const runTurnKey = randomUUID();
    jobs.current.set(sessionId, { session: turnSession, controller, prompt: text, automaticRetry, operationId: queuedOperation?.id, turnKey: runTurnKey,
      persistSteering: () => store.saveChanges(turnSession, () => activeSessionId.current === sessionId) });
    setRunningIds([...jobs.current.keys()]);
    if (!turnSession.turns.length && turnSession.executionSource && !sessionLines.current.get(sessionId)?.some(line => line.role === "plan" && line.text === turnSession.executionSource!.plan))
      addFor(sessionId, "plan", turnSession.executionSource.plan);
    if (intent === "execute_plan" && turnSession.executionSource) displayPrompt ??= "Executing saved plan in a fresh agent session.";
    addFor(sessionId, displayPrompt ? "system" : "you", displayPrompt ?? text, effectiveAttachments?.length ? { attachments: effectiveAttachments.map(item => ({ ...item })) } : undefined);
    setStatusFor(sessionId, "Starting…");
    onConnectionUpdate?.(sessionId, { state: "connected" });
    const startTitle = () => {
    if (!turnSession.turns.length && !turnSession.title && !titleAborts.current.has(sessionId)) {
      const luna = turnConfig.models.find(model => model.enabled !== false && model.model === "gpt-6-luna");
      if (luna) {
        const titleController = new AbortController();
        titleAborts.current.set(sessionId, titleController);
        const titleRoute = { agent: luna.agent, backend: luna.backend, model: luna.model, effort: luna.efforts.includes("low") ? "low" as const : luna.defaultEffort ?? luna.efforts[0] };
        void durableRunner(runner, store, turnSession, "status", "title", () => activeSessionId.current === sessionId).run(
          `Create a short conversation title from this initial user prompt. Return only the title, at most 8 words. Do not answer the prompt.\n\n${text.slice(0, 4000)}`,
          turnSession.projectPath,
          titleRoute,
          undefined,
          () => {},
          titleController.signal,
          "side",
        ).then(async result => {
          const title = result.result.replace(/^['"#]+|['"#]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
          if (!title || turnSession.title || titleController.signal.aborted) return;
          turnSession.title = title;
          await store.saveChanges(turnSession, () => activeSessionId.current === sessionId);
          if (titleController.signal.aborted) return;
          rememberSession(turnSession);
          if (activeSessionId.current === sessionId) setSession({ ...turnSession });
        }).catch(() => {}).finally(() => {
          if (titleAborts.current.get(sessionId) === titleController) titleAborts.current.delete(sessionId);
        });
      }
    }
    };
    try {
      const onProgress = Object.assign(
        (progress: Progress) => {
          if (progress.kind === "steering" && progress.role !== "status") {
            const job = jobs.current.get(sessionId);
            if (job?.controller === controller) {
              job.steer = progress.steer;
              job.steerAttemptId = progress.attemptId;
              job.steerRole = progress.role;
            }
          }
          if (progress.kind === "acpState") {
            rememberSession(turnSession);
            if (activeSessionId.current === sessionId) setSession({ ...turnSession });
          }
          if (progress.kind === "auth") {
            const authState: AgentAuthState = progress.state === "authenticated" || progress.state === "unauthenticated" || progress.state === "not_required" ? progress.state : "unknown";
            onAuthUpdate?.(sessionId, { state: authState, accounts: progress.accounts });
            const agentKey = progress.agent ?? activeRoute.agent;
            const accountKey = progress.accounts.map(account => `${account.label}${account.active ? " (active)" : ""}`).join(", ");
            const prev = lastAuthByAgent.get(agentKey);
            lastAuthByAgent.set(agentKey, { state: authState, accountKey });
            const recovered = prev?.state === "unauthenticated" && authState === "authenticated";
            const accountChanged = !!prev && prev.accountKey !== accountKey && !!accountKey;
            if (authState === "unauthenticated" || recovered || accountChanged) {
              setStatusFor(sessionId, `Agent authentication: ${authState}${accountKey ? ` — ${accountKey}` : ""}`);
            }
          }
          if (progress.kind === "mcpSession") {
            onMcpSessionUpdate?.(sessionId, progress.agent, {
              sessionId,
              agent: progress.agent,
              lifecycle: progress.lifecycle,
              servers: progress.servers,
              updatedAt: new Date().toISOString(),
            });
          }
          if (progress.kind === "connection") {
            const label = formatConnectionStatus(progress.state, progress.detail, progress.attempt, progress.maxAttempts);
            onConnectionUpdate?.(sessionId, { state: progress.state, detail: label });
            setStatusFor(sessionId, label);
            if (progress.state === "stalled" || progress.state === "reconnecting") {
              addFor(sessionId, "system", label, { durability: "transient", intent: "transient" });
            }
          }
          if (progress.kind === "userMessage") addFor(sessionId, "you", progress.text, { sourceId: `turn-${turnId}-${progress.attemptId ?? "main"}-user-${progress.id}`, content: progress.content });
          if (progress.kind === "status") {
            setStatusFor(sessionId, progress.text);
            if (activeSessionId.current === sessionId) setSession({ ...turnSession });
          }
          if (progress.kind === "route") {
            if (progress.role === "main") startTitle();
            activeRoute = progress.route;
            resetThoughtUsage(sessionId);
            setLiveUsage(old => ({ ...old, [sessionId]: "" }));
            setStatusFor(sessionId, `Using ${modelName(progress.route)}…`);
          }
          if (progress.kind === "usage") {
            setLiveUsage(old => ({ ...old, [sessionId]: formatLiveUsage(progress.usage, activeRoute) }));
            recordThoughtUsage(sessionId, turnId, progress.usage.reasoning_output_tokens);
          }
          if (progress.kind === "handoff") addFor(sessionId, "handoff", progress.text);
          if (progress.kind === "system") {
            if (!isRedundantSystemNotice(progress.text, progress.intent, progress.severity, progress.noticeType)) {
              addFor(sessionId, "system", progress.text, {
                durability: progress.durability,
                intent: progress.intent,
                noticeType: progress.noticeType,
                dedupeKey: progress.dedupeKey,
              });
            }
          }
          if (progress.kind === "activity") {
            markDelivered();
            activityFor(sessionId, { ...progress, id: `turn-${turnId}-${progress.attemptId ?? "main"}-${progress.id}`, owner: "acp_tool" });
            setStatusFor(sessionId, progress.category === "command" ? formatCommandStatus(progress.title) : progress.title);
          }
          if (progress.kind === "tasks") {
            rememberSession(turnSession);
            if (activeSessionId.current === sessionId) setSession({ ...turnSession });
          }
          if (progress.kind === "approval") showApproval(progress, sessionId, controller);
          if (progress.kind === "question") showQuestion(progress, sessionId, controller);
          if (progress.kind === "questionResolved") dismissQuestion(progress.id, sessionId);
          if (progress.kind === "error") addFor(sessionId, "error", progress.text);
          if (progress.kind === "message") {
            markDelivered();
            const sourceId = `turn-${turnId}-${progress.attemptId ?? "main"}-${progress.id ?? "response"}`;
            if (progress.completed === false) {
              setStatusFor(sessionId, "Responding…");
              pendingMessages.set(sourceId, progress.text);
              if (progress.text.trim()) addFor(sessionId, "codex", progress.text, { sourceId, content: progress.content, streaming: true });
            } else if (progress.text.trim()) {
              setStatusFor(sessionId, "Finishing response…");
              addFor(sessionId, "codex", progress.text, { sourceId, content: progress.content, streaming: false });
              completedMessages.add(progress.text);
              pendingMessages.delete(sourceId);
            }
          }
        },
        { interactive: true },
      );
      const outcome = await orchestrator.turn(
        text,
        turnSession,
        turnConfig,
        onProgress,
        controller.signal,
        () => activeSessionId.current === sessionId,
        intent,
        displayPrompt,
        queuedOperation,
        getUsage?.(),
        effectiveAttachments,
      );
      clarificationRequested = outcome.note === "Vex requested clarification";
      succeeded = !clarificationRequested;
      onConnectionUpdate?.(sessionId, { state: "connected" });
      const matchesDeferred = (deferred: Session["deferredTurn"]) => !!deferred && (
        (!!queuedOperation?.id && deferred.operation?.id === queuedOperation.id)
        || samePromptRequest(
          { prompt: deferred.prompt, intent: deferred.intent, attachments: deferred.attachments ?? deferred.operation?.attachments },
          { prompt: text, intent, attachments: effectiveAttachments },
        )
      );
      if (matchesDeferred(turnSession.deferredTurn)) {
        turnSession.deferredTurn = undefined;
        await store.saveChanges(turnSession, () => activeSessionId.current === sessionId);
      }
      if (activeSessionId.current === sessionId) setSession({ ...outcome.session });
      pendingMessages.clear();
      if (!completedMessages.has(outcome.result) && outcome.result.trim()) {
        addFor(sessionId, "codex", outcome.result);
      }
      if (intent === "verify_plan") {
        const old = sessionLines.current.get(sessionId) ?? [];
        const action: Line = { id: Date.now(), role: "verify-actions", text: "Planner: `/plan <zmiany>` · verifier: użyj `v <wiadomość>`", action: "revise-plan", spaceBefore: false };
        const updated = [...old, action];
        sessionLines.current.set(sessionId, updated);
        if (activeSessionId.current === sessionId) setSession({ ...outcome.session });
        addFor(sessionId, "divider", "");
      }
      if (outcome.stages.length) addFor(sessionId,
        "meta",
        formatTurnFooter(
          outcome.route,
          outcome.note,
          outcome.usage,
          outcome.durationMs,
          outcome.estimatedCostUsd,
        ),
        {
          detail: formatTurnFooterDetails(
            outcome.route,
            outcome.note,
            outcome.usage,
            outcome.durationMs,
            outcome.estimatedCostUsd,
          ),
        },
      );
      for (const artifact of new Set(outcome.artifacts)) addFor(
        sessionId,
        "artifact",
        artifactLabel(store, outcome.session, artifact),
        { artifact: inspectArtifactSync(store, outcome.session, artifact) },
      );
      addFor(sessionId, "divider", "");
      if (!turnSession.deferredTurn && outcome.role !== "verifier" && intent !== "verify_plan" && intent !== "continue_verify" && outcome.session.id === sessionId && checkpointDue(turnSession)) {
        try {
          await store.withExecution(turnSession, async () => {
          const checkpoint = await createCheckpointIfDue(turnSession, durableRunner(runner, store, turnSession, "status", "checkpoint", () => activeSessionId.current === sessionId), progress => {
            if (progress.kind === "status") setStatusFor(sessionId, progress.text);
            if (progress.kind === "approval") showApproval(progress, sessionId, controller);
            if (progress.kind === "question") showQuestion(progress, sessionId, controller);
            if (progress.kind === "questionResolved") dismissQuestion(progress.id, sessionId);
            if (progress.kind === "error") addFor(sessionId, "error", progress.text);
          }, controller.signal, turnConfig.approvalMode);
          await store.saveChanges(turnSession, () => activeSessionId.current === sessionId);
          if (checkpoint) await captureCheckpoint(store, turnSession, controller.signal).catch(error => addFor(sessionId, 'error', `Memory capture degraded: ${String(error)}`));
          if (activeSessionId.current === sessionId) setSession({ ...turnSession });
          if (checkpoint) addFor(sessionId, "meta", "Context checkpoint saved. The next turn starts a fresh thread.");
          else addFor(sessionId, "meta", "Context checkpoint could not be validated; the existing thread remains available.");
          });
        } catch (error) {
          if (error instanceof SessionConflictError || error instanceof TransitionSaveError && error.cause instanceof SessionConflictError) throw error;
          if (error instanceof TransitionSaveError) succeeded = false;
          addFor(sessionId, "error", `Could not save context checkpoint: ${String(error)}`);
        }
      }
      const assessment = outcome.session.activeTask?.assessment;
      setStatusFor(sessionId, outcome.note === "Vex requested clarification" ? "Waiting for clarification"
        : !succeeded ? "Workflow paused after persistence failure"
        : outcome.role === "verifier" ? "Verification complete; planner retained"
        : assessment === "partial" ? "Task has remaining work"
        : assessment === "unknown" ? "Turn complete" : "Done");
      if (turnSession.routingMode === "auto") setVexState(outcome.note.startsWith("Vex unavailable") ? "failed" : "connected");
      refreshUsage();
    } catch (error) {
      succeeded = false;
      const conflictError = error instanceof SessionConflictError || error instanceof TransitionSaveError && error.cause instanceof SessionConflictError;
      if (conflictError) pendingMessages.clear();
      else {
        for (const [sourceId, partial] of pendingMessages) if (partial.trim()) addFor(sessionId, "codex", partial, { sourceId, streaming: false });
        pendingMessages.clear();
      }
      const retryClassification = error instanceof VexUnavailableError
        ? classifyTurnRetry(error, error.source === "connection" ? "network" : undefined)
        : classifyTurnRetry(error);
      const interruptedUncertain = retryClassification.interrupted && !retryClassification.safeAutoRetry;
      const retryReason = retryClassification.safeAutoRetry ? retryClassification.reason : undefined;
      if (retryClassification.failure?.kind === "auth_required") {
        onAuthUpdate?.(sessionId, { state: "unauthenticated", accounts: [] });
      }
      if (interruptedUncertain) {
        ambiguousInterrupt = true;
        onConnectionUpdate?.(sessionId, { state: "interrupted", detail: "Interrupted — review state and use /retry to continue" });
      }
      const matchesDeferred = (deferred: Session["deferredTurn"]) => !!deferred && (
        (!!queuedOperation?.id && deferred.operation?.id === queuedOperation.id)
        || samePromptRequest(
          { prompt: deferred.prompt, intent: deferred.intent, attachments: deferred.attachments ?? deferred.operation?.attachments },
          { prompt: text, intent, attachments: effectiveAttachments },
        )
      );
      if (controller.signal.aborted || error instanceof AgentRunError && error.accounting?.stopReason === "cancelled") {
        cancelledTurn = true;
        onConnectionUpdate?.(sessionId, { state: "connected" });
        if (matchesDeferred(turnSession.deferredTurn)) {
          turnSession.deferredTurn = undefined;
          await store.saveChanges(turnSession, () => activeSessionId.current === sessionId).catch(() => {});
        }
        addFor(sessionId, "meta", "Turn cancelled by user");
        setStatusFor(sessionId, "Cancelled");
      } else if (retryReason) {
        const reason = retryReason;
        const attempt = (matchesDeferred(turnSession.deferredTurn) ? turnSession.deferredTurn!.attempt : 0) + 1;
        const limits = reason === "usage" && (activeRoute.agent === "codex" || activeRoute.agent === "agy")
          ? usageLimitsForRoute(await readLimits(activeRoute.agent, turnSession.projectPath).catch(() => undefined), activeRoute)
          : undefined;
        const retryAt = reason === "usage"
          ? usageRetryAt(error, limits)
          : transientRetryAt(reason, attempt);
        turnSession.deferredTurn = {
          prompt: text,
          retryAt: retryAt.toISOString(),
          attempt,
          reason,
          intent,
          displayPrompt,
          ...(effectiveAttachments?.length ? { attachments: effectiveAttachments.map(item => ({ ...item })) } : {}),
          ...(queuedOperation ? { operation: queuedOperation } : {}),
        };
        try {
          await store.saveChanges(turnSession, () => activeSessionId.current === sessionId);
          deferredForRetry = true;
          rememberSession(turnSession);
          if (activeSessionId.current === sessionId) setSession({ ...turnSession });
          addFor(sessionId, "error", String(error));
          const label = reason === "usage" ? "Usage limit reached" : reason === "network" ? "Connection unavailable" : "Model capacity reached";
          addFor(sessionId, "meta", `${label}. Pace saved this request and will retry ${reason === "network" ? "when the connection returns" : `after ${retryAt.toLocaleString()}`} while open, or on next launch. Press Esc to cancel. Existing changes remain; the resumed agent will inspect them before continuing.`);
          setStatusFor(sessionId, reason === "usage" ? `Waiting for ${agentLabel(activeRoute.agent)} usage reset` : reason === "network" ? "Waiting for connection" : "Waiting for model capacity");
        } catch (saveError) {
          addFor(sessionId, "error", `Could not save automatic retry: ${String(saveError)}`);
          setStatusFor(sessionId, "Failed");
        }
      } else if (conflictError) {
        titleAborts.current.get(sessionId)?.abort();
        try {
          const recovery = await store.recoverConflict(turnSession, error instanceof SessionConflictError ? error : error.cause as SessionConflictError);
          conflictRecovered = true;
          recoveredSession = recovery.session;
          restoreTranscript?.(recoveredSession);
          if (activeSessionId.current === sessionId) setSession({ ...recoveredSession });
          addFor(sessionId, "meta", `Unresolved save conflict (${error instanceof SessionConflictError ? error.field : (error.cause as SessionConflictError).field}; base revision ${turnSession.revision ?? 0}, latest ${recoveredSession.revision ?? 0}). Conversation refreshed; review the rejected changes at ${recovery.snapshotPath}. The agent invocation was not rerun.`);
          setStatusFor(sessionId, "Ready after conversation recovery");
        } catch (recoveryError) {
          addFor(sessionId, "error", `Could not recover conversation: ${String(recoveryError)}`);
          setStatusFor(sessionId, "Conversation recovery failed");
        }
      } else {
        const failedTurn = turnSession.turns.at(-1);
        failedForRetry = !!failedTurn?.failed && !failedTurn.cancelled && samePromptRequest(failedTurn, { prompt: text, attachments: effectiveAttachments });
        if (matchesDeferred(turnSession.deferredTurn)) {
          turnSession.deferredTurn = undefined;
          await store.saveChanges(turnSession, () => activeSessionId.current === sessionId).catch(() => {});
        }
        addFor(sessionId, "error", String(error));
        if (interruptedUncertain) {
          const failureMeta = retryClassification.failure!;
          const progressNote = failureMeta.hadToolExecution
            ? "Partial output and tool changes were preserved; automatic replay was skipped to avoid repeating tool side effects."
            : failureMeta.hadPartialOutput
              ? "Partial response was preserved; automatic replay was skipped because the agent already started answering."
              : "Automatic replay was skipped because the prompt was already dispatched and remote execution cannot be ruled out.";
          const reconcileNote = failureMeta.reconciliation === "session_reloaded" || failureMeta.reconciled
            ? " ACP session reloaded (session/load); remote turn outcome remains unconfirmed."
            : failureMeta.reconciliation === "failed"
              ? " ACP session reload after interruption failed."
              : "";
          addFor(sessionId, "meta", `Stream interrupted.${reconcileNote} ${progressNote} Use /retry to inspect and continue.`);
        } else if (failedForRetry) {
          addFor(sessionId, "meta", "Use /retry to run this request again. Existing file changes remain in place.");
        }
        if ((failedForRetry || interruptedUncertain) && promptQueue.current.list(sessionId).length)
          addFor(sessionId, "meta", "Queued prompts are paused until a turn succeeds.");
        if (error instanceof VexUnavailableError && error.source === "connection") setVexState("failed");
        setStatusFor(sessionId, interruptedUncertain ? "Interrupted — use /retry to continue" : "Failed");
      }
      const failedTurn = !recoveredSession && turnSession.turns.at(-1) !== previousTurn ? turnSession.turns.at(-1) : undefined;
      if (failedTurn?.usage) addFor(
        sessionId,
        "meta",
        formatTurnFooter(failedTurn.route ?? activeRoute, failedTurn.routeNote ?? "", failedTurn.usage, failedTurn.durationMs ?? 0, failedTurn.estimatedCostUsd),
        {
          detail: formatTurnFooterDetails(failedTurn.route ?? activeRoute, failedTurn.routeNote ?? "", failedTurn.usage, failedTurn.durationMs ?? 0, failedTurn.estimatedCostUsd),
        },
      );
    } finally {
      finishTurnActivities(sessionId, turnId);
      const job = jobs.current.get(sessionId);
      await job?.pendingSteer?.catch(() => {});
      const lastTurn = turnSession.turns.at(-1);
      if (!recoveredSession && lastTurn && lastTurn !== previousTurn && job?.steeredPrompts?.length) {
        lastTurn.steeringRecordIds = turnSession.steeringRecords?.filter(record => record.turnKey === job.turnKey && record.state === "delivered").map(record => record.id);
        lastTurn.steeringPrompts = [...(lastTurn.steeringPrompts ?? []), ...job.steeredPrompts];
        await store.saveChanges(turnSession, () => activeSessionId.current === sessionId).catch(error => {
          addFor(sessionId, "error", `Could not save steering history: ${String(error)}`);
        });
      }
      if (!recoveredSession && lastTurn && lastTurn !== previousTurn) {
        const activities = getTurnActivities(sessionId, turnId);
        if (activities.length && !lastTurn.publicTranscript) lastTurn.activities = activities;
      }
      setLiveUsage(old => {
        const updated = { ...old };
        delete updated[sessionId];
        return updated;
      });
      if (!recoveredSession && lastTurn?.activities?.length) {
        await store.saveChanges(turnSession, () => activeSessionId.current === sessionId).catch(() => {});
      }
      setProcesses(old => old.filter(item => !item.id.startsWith(`turn-${turnId}-`)));
      const pending = pendingApprovals.current.get(sessionId);
      if (pending?.owner === controller) pending.respond("decline");
      const question = pendingQuestions.current.get(sessionId);
      if (question?.owner === controller) question.respond({});
      jobs.current.delete(sessionId);
      if (activeSessionId.current !== sessionId) unreadCompletions.current.add(sessionId);
      rememberSession(recoveredSession ?? turnSession);
      setRunningIds([...jobs.current.keys()]);
      if (typeof performance !== "undefined" && typeof performance.clearMeasures === "function") {
        try { performance.clearMeasures(); } catch {}
      }
      if (queuedOperation && !conflictRecovered && !recoveredSession) {
        promptQueue.current.acknowledge(sessionId, queuedOperation.id);
        await updateDispatchedRecord({
          state: ambiguousInterrupt ? "interrupted" : deferredForRetry ? "waiting" : "completed",
          outcome: succeeded ? "succeeded" : deferredForRetry ? "deferred" : ambiguousInterrupt ? "uncertain" : cancelledTurn ? "cancelled" : "failed",
          ...(deferredForRetry ? {} : { completedAt: new Date().toISOString() }),
        });
      }
      if (!deferredForRetry && !ambiguousInterrupt && !clarificationRequested && !conflictRecovered) {
        const addedTurn = !recoveredSession && turnSession.turns.at(-1) !== previousTurn ? turnSession.turns.at(-1) : undefined;
        const latestAttemptId = addedTurn?.attemptIds?.at(-1);
        onCompletion?.({
          dedupeKey: latestAttemptId ? `${sessionId}:attempt:${latestAttemptId}` : `${sessionId}:turn:${runTurnKey}`,
          kind: "turn",
          sessionId,
          ...(latestAttemptId ? { attemptId: latestAttemptId } : {}),
          title: sanitizeTerminalOutput(publicText(turnSession, turnSession.title || text)).replace(/\s+/g, " ").trim().slice(0, 60) || "Turn",
          outcome: succeeded ? "success" : cancelledTurn ? "cancelled" : "failure",
          background: activeSessionId.current !== sessionId,
        });
      }
      if (succeeded && !deferredForRetry && !failedForRetry && !turnSession.deferredTurn) {
        if (!alreadyClaimed) drainNext(turnSession);
      }
    }
    return succeeded;
  };
  return runTurn;
}
