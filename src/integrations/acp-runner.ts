import { Readable, Writable } from "node:stream";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { randomUUID } from "node:crypto";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { ClientConnection, PromptResponse, SessionConfigOption, SessionModeState, SessionConfigSelectOption, McpServer, PlanUpdateContent, SessionNotification, ToolCallUpdate, ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { groupRelatedQuestionFields, questionAnswer, questionSchema } from "../core/user-questions.js";
import type { AgentRunner, Execution, Progress, RunnerMode, UserAnswers, UserQuestion, ApprovalDecision, CompactionResult } from "../core/agent.js";
import { AgentRunError, SteeringNotInjectedError } from "../core/agent.js";
import { buildAcpFailureMetadata, classifyAcpError, hasPositiveNotExecutedEvidence, recoveryDelayMs, resolveAcpResiliencePolicy, type AcpResiliencePolicy } from "../core/acp-resilience.js";
import { getSharedNetworkMonitor, type NetworkEventKind, type NetworkMonitorLike } from "../core/network/index.js";
import { mergeAcpState, settleAcpSubagents, type AcpConnectionState, type AcpFailureMetadata, type AcpReconciliationState, type AcpSessionState } from "../shared/acp-contracts.js";
import type { McpSessionServerEntry } from "../core/mcp/types.js";
import type { AgentIdentity, Route, Usage } from "../shared/types.js";
import { isRecord } from "../shared/config.js";
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  imageExtensionFromBytes,
  imageMimeFromExtension,
  imageMimeFromType,
  stripImageTokensForPrompt,
  type ImageAttachment,
} from "../shared/attachments.js";
import { artifactPrompt } from "../core/system/artifacts.js";
import { globalMemoryPrompt } from "../core/memory/global.js";
import { MemoryAccess } from "../core/memory/access.js";
import { MEMORY_POLICY } from "../core/memory/config.js";
import "./basic-memory.js";
import { buildSessionMcpServers } from "./mcp-service.js";
import { servePaceMemory } from "./pace-memory-mcp.js";
import { checkAcpInitCompatibility, reserveAcpWorker, spawnAcp, stopAcp, type AcpAgent, type AcpProcessFactory } from "./acp-process.js";
import { resolveAgentLaunchDescriptorSync } from "./install/descriptors.js";
import { acpContentText, acpPermissionPresentation, acpToolPresentation } from "./acp-content.js";
import { publicText } from "../core/public-transcript.js";
import { effectiveAcpPermission } from "./acp-permissions.js";
import { sanitizeTerminalOutput } from "../core/prompt-trace.js";

import { mergeTool, effectiveRoute, configValue, stopMessage } from "./acp-semantics.js";
import { applyAcpState, newAcpState, acpSummary } from "./acp-state.js";

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Agent turn cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Agent turn cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function contentHasPayload(content: ContentBlock): boolean {
  return content.type === "text" ? content.text.length > 0 : true;
}

const ROUTINE_ROUTING_NOTICES = new Set(["routing", "model routing", "route selected", "routing decision"]);
function acpNoticeType(title: string, severity: string): "routing" | undefined {
  return severity === "info" && ROUTINE_ROUTING_NOTICES.has(title.trim().toLowerCase()) ? "routing" : undefined;
}

export function configValues(option: SessionConfigOption): SessionConfigSelectOption[] {
  return option.type === "boolean" ? [{ value: "true", name: "On" }, { value: "false", name: "Off" }] : option.type === "select" ? option.options.flatMap(item => "options" in item ? item.options : [item]) : [];
}

/** Pinned ACP prompt usage excludes cache from input. Thought tokens are already in output. */
export function acpUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return;
  const fields = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"] as const;
  if (fields.some(key => typeof value[key] !== "number" || !Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) return;
  const [input, output, read, write, thought] = fields.map(key => value[key] as number);
  return { input_tokens: input! + read! + write!, cached_input_tokens: read!, cache_write_input_tokens: write!, output_tokens: output!, reasoning_output_tokens: thought! };
}

function appendContentBlock(existing: ContentBlock[] | undefined, next: ContentBlock): ContentBlock[] {
  const list = existing ?? [];
  const last = list.at(-1);
  if (
    last?.type === "text" &&
    next.type === "text" &&
    Object.keys(last).every(k => k === "type" || k === "text") &&
    Object.keys(next).every(k => k === "type" || k === "text")
  ) {
    const copy = list.slice();
    copy[copy.length - 1] = { type: "text", text: last.text + next.text };
    return copy;
  }
  return [...list, next];
}

export class AcpRunner implements AgentRunner {
  readonly identity: AgentIdentity;
  readonly capabilities: AgentRunner["capabilities"];
  private readonly policy: AcpResiliencePolicy;
  constructor(
    agent: AcpAgent,
    private readonly processFactory: AcpProcessFactory = spawnAcp,
    private readonly requestTimeout = 20_000,
    resilience?: Partial<AcpResiliencePolicy>,
    private readonly networkMonitor: NetworkMonitorLike = getSharedNetworkMonitor(),
  ) {
    this.identity = { agent, backend: "acp" };
    this.policy = resolveAcpResiliencePolicy(requestTimeout, resilience);
    this.capabilities = {
      resume: { status: "available" }, questions: { status: "available" },
      approvals: { status: "available" }, images: { status: "unknown" }, steering: { status: agent === "codex" ? "available" : "partial", detail: agent === "codex" ? "Pinned _session/steering extension" : "Concurrent native prompt; extra prompt accounting stays incomplete" },
      compaction: { status: agent === "codex" ? "available" : "unknown", detail: "Only an explicit completed lifecycle confirms native compaction" },
      memory: { status: "partial", detail: "Attempt-scoped MCP; availability depends on the configured Basic Memory backend" },
      usage: { status: "partial", detail: "Pinned prompt usage extension; missing or interrupted billing stays unknown" },
      quota: { status: agent === "codex" ? "partial" : "unknown" },
    };
  }

  /**
   * Bounded read-only session/load reload after a mid-stream interruption. Never sends session/prompt.
   * Merges replayed updates into previously known session state without wiping omitted fields,
   * and does not claim full reconciliation merely because session/load resolved.
   */
  private async reconcileSession(
    sessionId: string,
    project: string,
    onProgress: (progress: Progress) => void | Promise<void>,
    signal?: AbortSignal,
    priorState?: AcpSessionState,
  ): Promise<{ status: AcpReconciliationState; replayedUpdates: number }> {
    if (signal?.aborted) return { status: "failed", replayedUpdates: 0 };
    let release: (() => void) | undefined;
    try { release = reserveAcpWorker(); } catch { return { status: "failed", replayedUpdates: 0 }; }
    let child: ReturnType<AcpProcessFactory>;
    try { child = this.processFactory(this.identity.agent as AcpAgent, project); } catch { release(); return { status: "failed", replayedUpdates: 0 }; }
    child.stderr?.resume();
    const replayDelta = newAcpState();
    const removedPlanIds = new Set<string>();
    const replayChunkIds = new Map<string, string>();
    let replayChunkSeq = 0;
    let changed = false;
    let replayedUpdates = 0;
    let active = true;
    const connection = client({ name: "pace-reconcile" })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (!active || params.sessionId !== sessionId) return;
        const update = params.update;
        if (update.sessionUpdate === "plan_removed") {
          removedPlanIds.add(update.planId);
          if (replayDelta.plans) delete replayDelta.plans[update.planId];
          changed = true;
          replayedUpdates++;
          return;
        }
        if (update.sessionUpdate === "user_message_chunk") {
          const id = update.messageId ?? (replayChunkIds.get("user") ?? (() => { const next = `reconcile:user:${replayChunkSeq++}`; replayChunkIds.set("user", next); return next; })());
          const prior = (replayDelta.userMessages ??= Object.create(null))[id];
          replayDelta.userMessages![id] = { ...update, content: [...(prior?.content ?? []), update.content] };
          changed = true;
          replayedUpdates++;
          return;
        }
        if (applyAcpState(replayDelta, update)) {
          changed = true;
          replayedUpdates++;
        }
      })
      .onRequest(methods.client.session.requestPermission, async () => ({ outcome: { outcome: "cancelled" as const } }))
      .onRequest(methods.client.elicitation.create, async () => ({ action: "cancel" as const }))
      .connect(ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
      ));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("ACP reconcile timed out")), this.policy.reconcileTimeoutMs);
    });
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new Error("Agent turn cancelled"));
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;
    const exited = new Promise<never>((_resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error("ACP reconcile process exited")));
    });
    void exited.catch(() => {});
    void aborted?.catch(() => {});
    const req = <T>(promise: Promise<T>) => Promise.race(aborted ? [promise, timeout, exited, aborted] : [promise, timeout, exited]);
    try {
      const init = await req(connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, plan: {}, subagents: {}, session: { compaction: {}, notices: {}, cursors: {} } },
      }));
      const compat = checkAcpInitCompatibility(
        this.identity.agent,
        init.protocolVersion,
        init.agentInfo?.version || undefined,
        { fallbackVersion: this.processFactory === spawnAcp ? resolveAgentLaunchDescriptorSync(this.identity.agent as AcpAgent).packageVersion : undefined },
      );
      if (!compat.ok) return { status: "failed", replayedUpdates: 0 };
      if (!init.agentCapabilities?.loadSession) return { status: "failed", replayedUpdates: 0 };
      const externalMcp = await buildSessionMcpServers({
        agent: this.identity.agent as AcpAgent,
        capabilities: init.agentCapabilities?.mcpCapabilities,
        project,
        signal,
      });
      for (const notice of externalMcp.notices) {
        await onProgress({ kind: "system", intent: "mcp", durability: "durable", dedupeKey: `mcp:${notice}`, text: notice });
      }
      const loaded = await req(connection.agent.request(methods.agent.session.load, { sessionId, cwd: project, mcpServers: externalMcp.servers }));
      active = false;
      if (loaded.configOptions?.length) { replayDelta.configOptions = loaded.configOptions; changed = true; }
      if (loaded.modes?.currentModeId) { replayDelta.currentModeId = loaded.modes.currentModeId; changed = true; }
      if (changed || removedPlanIds.size > 0) {
        const removed = removedPlanIds.size ? [...removedPlanIds] : undefined;
        const merged = mergeAcpState(priorState, replayDelta, { removedPlanIds: removed });
        await onProgress({ kind: "acpState", sessionId, state: merged, ...(removed ? { removedPlanIds: removed } : {}), merge: true });
      }
      await onProgress({ kind: "mcpSession", sessionId, agent: this.identity.agent as AcpAgent, lifecycle: "reloaded", servers: externalMcp.entries });
      if (init.agentCapabilities?.sessionCapabilities?.close) {
        await req(connection.agent.request(methods.agent.session.close, { sessionId })).catch(() => {});
      }
      return { status: "session_reloaded", replayedUpdates };
    } catch {
      return { status: "failed", replayedUpdates };
    } finally {
      active = false;
      if (timer) clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      connection.close();
      try { await stopAcp(child, true); } finally { release(); }
    }
  }

  async compact(threadId: string, project: string, route: Route, progress: (event: Progress) => void | Promise<void>, signal?: AbortSignal): Promise<CompactionResult> {
    if (this.identity.agent !== "codex") throw new Error("AGY native compaction completion is unconfirmed");
    const started = performance.now();
    let status = "unknown";
    let compactionError: string | null | undefined;
    try {
      const result = await this.execute("/compact", project, route, threadId, progress, signal, "main", undefined, undefined, undefined, { disabled: true }, undefined, undefined, (value, error) => { status = value; compactionError = error; });
      return { ...result, threadId, route, usageComplete: result.usageComplete ?? false, durationMs: Math.round(performance.now() - started), outcome: status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed", ...(status !== "completed" ? { error: compactionError ?? "ACP did not confirm compaction completion" } : {}) };
    } catch (error) {
      const failure = error instanceof AgentRunError ? error : undefined;
      return { threadId, route, agentSession: { ...this.identity, id: threadId }, durationMs: Math.round(performance.now() - started), outcome: signal?.aborted ? "cancelled" : "failed", error: String(error), knownUsage: failure?.accounting?.knownUsage, usageComplete: false };
    }
  }

  run(...args: Parameters<AgentRunner["run"]>): Promise<Execution> { return this.execute(...args); }

  private async execute(prompt: string, project: string, route: Route, threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal, mode: RunnerMode = "main",
    _artifactWritableRoots?: string[], approvalMode?: import("../shared/types.js").ApprovalMode, artifactDirectory?: string,
    memoryOptions?: Parameters<AgentRunner["run"]>[10], approvalPolicy?: Parameters<AgentRunner["run"]>[11],
    attachments?: readonly ImageAttachment[],
    onCompacted?: (status: string, error?: string | null) => void): Promise<Execution> {
    if (route.agent !== this.identity.agent || route.backend !== "acp" || route.selection === "vex" || !route.model)
      throw new Error(`ACP requires a concrete ${this.identity.agent}/acp route`);
    signal?.throwIfAborted();

    let resumeId = threadId;
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.executeAttempt(
        attempt, prompt, project, route, resumeId, onProgress, signal, mode, artifactDirectory, memoryOptions, approvalMode, approvalPolicy, attachments, onCompacted,
      );
      if (outcome.ok) return outcome.execution;
      if (outcome.retry) {
        if (outcome.activeSessionId) resumeId = outcome.activeSessionId;
        await onProgress({
          kind: "connection",
          state: "reconnecting",
          detail: "Reconnecting to ACP agent before prompt dispatch…",
          attempt,
          maxAttempts: this.policy.maxPrePromptRecoveries,
        });
        try {
          await sleepAbortable(recoveryDelayMs(this.policy, attempt), signal);
        } catch (cancelError) {
          throw new AgentRunError(
            String(cancelError instanceof Error ? cancelError.message : cancelError),
            outcome.usage,
            outcome.context,
            outcome.accounting,
            buildAcpFailureMetadata("cancelled", { promptDispatched: false, hadPartialOutput: false, hadToolExecution: false, attempt }),
          );
        }
        continue;
      }
      const meta = outcome.failure;
      if (outcome.activeSessionId && (meta.interrupted || outcome.attachedMcp?.length)) {
        await onProgress({
          kind: "mcpSession",
          sessionId: outcome.activeSessionId,
          agent: this.identity.agent as AcpAgent,
          lifecycle: "interrupted",
          servers: outcome.attachedMcp ?? [],
        });
      }
      if (meta.interrupted && outcome.activeSessionId && outcome.supportsLoadSession && !signal?.aborted && meta.kind !== "auth_required") {
        await onProgress({ kind: "connection", state: "reconnecting", detail: "Reloading ACP session state after interruption…" });
        const rec = await this.reconcileSession(outcome.activeSessionId, project, onProgress, signal, outcome.priorSessionState);
        meta.reconciliation = rec.status;
        meta.reconciled = rec.status === "session_reloaded";
        meta.replayedUpdates = rec.replayedUpdates;
      } else {
        meta.reconciliation = "none";
      }
      if (meta.diagnostics) meta.diagnostics.recoveryOutcome = meta.reconciliation;
      if (meta.kind !== "cancelled") {
        await onProgress({
          kind: "connection",
          state: meta.interrupted ? "interrupted" : "disconnected",
          detail: meta.interrupted
            ? meta.reconciliation === "session_reloaded"
              ? "Stream interrupted; ACP session reloaded (remote turn outcome unconfirmed). Use /retry to continue."
              : "Stream interrupted; partial output preserved. Use /retry to continue."
            : outcome.message,
        });
      }
      throw new AgentRunError(outcome.message, outcome.usage, outcome.context, outcome.accounting, meta);
    }
  }

  private async executeAttempt(
    attempt: number,
    rawPrompt: string,
    project: string,
    route: Route,
    threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>,
    signal?: AbortSignal,
    mode: RunnerMode = "main",
    artifactDirectory?: string,
    memoryOptions?: Parameters<AgentRunner["run"]>[10],
    approvalMode?: import("../shared/types.js").ApprovalMode,
    approvalPolicy?: Parameters<AgentRunner["run"]>[11],
    attachments?: readonly ImageAttachment[],
    onCompacted?: (status: string, error?: string | null) => void,
  ): Promise<
    | { ok: true; execution: Execution }
    | {
        ok: false;
        retry: boolean;
        message: string;
        usage?: Usage;
        context?: Execution["context"];
        accounting: NonNullable<AgentRunError["accounting"]>;
        failure: AcpFailureMetadata;
        activeSessionId?: string;
        supportsLoadSession: boolean;
        priorSessionState?: AcpSessionState;
        attachedMcp?: McpSessionServerEntry[];
      }
  > {
    let prompt = rawPrompt;
    signal?.throwIfAborted();
    let release: (() => void) | undefined;
    let child: ReturnType<AcpProcessFactory>;
    try {
      release = reserveAcpWorker();
      child = this.processFactory(this.identity.agent as AcpAgent, project);
    } catch (error) {
      release?.();
      const message = String(error instanceof Error ? error.message : error);
      if (/worker limit reached/i.test(message)) {
        return {
          ok: false,
          retry: false,
          message,
          accounting: { route: { ...route }, usageComplete: false },
          failure: buildAcpFailureMetadata("capacity", {
            promptDispatched: false,
            confirmedNotExecuted: true,
            hadPartialOutput: false,
            hadToolExecution: false,
            attempt,
          }),
          supportsLoadSession: false,
        };
      }
      throw error;
    }
    const turnStartedAt = performance.now();
    let adapterVersion: string | undefined;
    let lastRequestMethod = "initialize";
    let maxEventLoopDelayMs = 0;
    const ref = (id: string) => ({ ...this.identity, id });
    let activeSessionId = threadId;
    let phase: "setup" | "load" | "live" | "done" = "setup";
    let attemptActive = true;
    let usage: Usage | undefined;
    let actualRoute = { ...route };
    let stopReason: PromptResponse["stopReason"] | undefined;
    let context: Execution["context"];
    let failure: unknown;
    let promptDispatched = false;
    let promptEnded = false;
    let hadPartialOutput = false;
    let hadToolExecution = false;
    let supportsLoadSession = false;
    let requestTimedOut = false;
    let processExited = false;
    let authRequired = false;
    let agySteered = false;
    let attachedMcp: McpSessionServerEntry[] = [];
    let connectionState: AcpConnectionState = "connected";
    let lastProgressAt = Date.now();
    let networkAlert: { kind: NetworkEventKind; confirmed: boolean; at: number } | undefined;
    let pendingNetworkAfterTool: { kind: NetworkEventKind; confirmed: boolean } | undefined;
    const activeTools = new Set<string>();
    const steering = new Set<Promise<void>>();
    let updateChain = Promise.resolve();
    const turnId = randomUUID();
    const messages = new Map<string, string>();
    const messageContent = new Map<string, ContentBlock[]>();
    const initialUpdates: SessionNotification[] = [];
    const setupEvents: Progress[] = [];
    const sessionStates = new Map<string, ReturnType<typeof newAcpState>>();
    const removedPlansBySession = new Map<string, Set<string>>();
    const childOwners = new Map<string, string>();

    const childText = new Map<string, string>();
    const childContent = new Map<string, ContentBlock[]>();
    const childWork = new Map<string, number>();
    const childWasIdle = new Map<string, boolean>();
    const lastChunkType = new Map<string, string>();
    const chunkHeads = new Map<string, { id: string; explicit?: string | null }>();
    let chunkIndex = 0;
    const chunkId = (session: string, type: string, explicit?: string | null) => {
      if (lastChunkType.get(session) !== type) { chunkHeads.delete(JSON.stringify([session, type])); lastChunkType.set(session, type); }
      const key = JSON.stringify([session, type]);
      const head = chunkHeads.get(key);
      if (explicit !== undefined && explicit !== null) { chunkHeads.set(key, { id: explicit, explicit }); return explicit; }
      if (head && head.explicit === undefined) return head.id;
      const id = `anonymous:${turnId}:${chunkIndex++}`; chunkHeads.set(key, { id }); return id;
    };
    const chunkBoundary = (session: string) => {
      for (const type of ["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"]) chunkHeads.delete(JSON.stringify([session, type]));
    };
    const sessionState = (id: string) => {
      if (!sessionStates.has(id)) sessionStates.set(id, newAcpState());
      return sessionStates.get(id)!;
    };
    const diagnostics: string[] = [];
    const sessionDirectory = (id: string): string => {
      const parent = childOwners.get(id);
      if (!parent) return project;
      return sessionStates.get(parent)?.subagents[id]?.cwd ?? sessionDirectory(parent);
    };
    const diagnostic = (method: string, reason = "unsupported") => {
      // Log method names only: payloads may contain credentials or binary data.
      const text = `ACP ${reason}: ${method}`;
      if (phase === "live") emit({ kind: "system", intent: "diagnostic", durability: "durable", dedupeKey: `diagnostic:${reason}:${method}`, text });
      else if (phase !== "done") diagnostics.push(text);
    };
    const elicitations = new Map<string, { id: string; url: string; completed: boolean; cancel?: () => void }>();
    const pending = new Set<() => void>();
    let lastMessageId: string | undefined;
    let openMessageId: string | undefined;
    const plans = new Map<string, PlanUpdateContent>();
    let hasPlanState = false;
    let legacyPlan: Extract<Progress, { kind: "tasks" }>["items"] | undefined;
    let thought: { id: string; text: string; content: ContentBlock[] } | undefined;
    let thoughtIndex = 0;
    const settleThought = () => {
      if (thought) emit({ kind: "activity", id: thought.id, category: "thinking", title: "Thinking", detail: thought.text, data: { content: thought.content }, completed: true });
      thought = undefined;
    };
    const publishPlans = () => {
      hasPlanState = true;
      emit({ kind: "tasks", items: [...(legacyPlan ?? []), ...[...plans.values()].flatMap(plan => plan.type === "items" ? plan.entries.map(entry => ({ text: entry.content, status: entry.status, priority: entry.priority, completed: entry.status === "completed" })) : [])] });
    };
    const publishMarkdown = (plan: PlanUpdateContent) => {
      if (plan.type === "markdown") emit({ kind: "activity", id: `plan:${plan.planId}`, category: "plan", title: "Plan", detail: plan.content, completed: false });
    };
    const toolData = new Map<string, ToolCallUpdate>();

    let connection: ClientConnection | undefined;
    let memory: MemoryAccess | undefined;
    let memoryServer: Awaited<ReturnType<typeof servePaceMemory>> | undefined;
    const emit = (event: Progress) => {
      if (!attemptActive) return;
      if (phase !== "live") { if (phase === "setup" && !threadId && event.kind !== "acpState") setupEvents.push(event); return; }
      updateChain = updateChain.then(() => onProgress(event)).then(() => {}).catch(error => { failure ??= error; });
    };
    const emitConnection = (event: Progress) => {
      if (!attemptActive) return;
      if (phase === "live") emit(event);
      else if (phase !== "done") setupEvents.push(event);
    };
    const emitElicitation = (event: Progress) => {
      if (!attemptActive) return;
      if (phase === "live") emit(event);
      else if (phase !== "done") updateChain = updateChain.then(() => onProgress(event)).then(() => {}).catch(error => { failure ??= error; });
    };
    const noteProgress = () => {
      if (!attemptActive || phase !== "live") return;
      lastProgressAt = Date.now();
      if (activeTools.size === 0) networkAlert = undefined;
      if (connectionState === "stalled") {
        connectionState = "connected";
        emit({ kind: "connection", state: "connected", detail: "Stream activity resumed" });
      }
    };
    const addPending = (cancel: () => void) => {
      pending.add(cancel);
      if (pending.size === 1 && phase === "live" && connectionState !== "waiting_for_user") {
        connectionState = "waiting_for_user";
        emit({ kind: "connection", state: "waiting_for_user", detail: "Waiting for user response" });
      }
    };
    const removePending = (cancel: () => void): boolean => {
      if (!pending.delete(cancel)) return false;
      if (pending.size === 0 && phase === "live") {
        const now = Date.now();
        lastProgressAt = now;
        if (networkAlert) networkAlert = { ...networkAlert, at: now };
        if (connectionState === "waiting_for_user") {
          connectionState = "connected";
          emit({ kind: "connection", state: "connected", detail: "Resumed after user response" });
        }
      }
      return true;
    };
    const settleMessage = () => {
      if (openMessageId === undefined) return;
      const text = messages.get(openMessageId) ?? "";
      if (text.trim()) emit({ kind: "message", id: openMessageId, text, content: messageContent.get(openMessageId), completed: true });
      openMessageId = undefined;
    };
    const handleUpdate = (params: SessionNotification) => {
        if (!attemptActive || phase === "done") return;
        if (!activeSessionId) { initialUpdates.push(params); return; }
        if (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId)) { diagnostic("session/update", "unknown session"); return; }
        const update = params.update;
        const state = sessionState(params.sessionId);
        if (update.sessionUpdate === "subagent_update") {
          const owner = childOwners.get(update.sessionId);
          if (update.sessionId === activeSessionId || (owner && owner !== params.sessionId)) { diagnostic("subagent_update", "invalid ownership"); return; }
          childOwners.set(update.sessionId, params.sessionId);
        }
        if (update.sessionUpdate === "plan_removed") {
          let removed = removedPlansBySession.get(params.sessionId);
          if (!removed) { removed = new Set(); removedPlansBySession.set(params.sessionId, removed); }
          removed.add(update.planId);
        } else if (update.sessionUpdate === "plan_update") {
          removedPlansBySession.get(params.sessionId)?.delete(update.plan.planId);
        }
        const changed = applyAcpState(state, update);
        if (changed) {
          const liveRemoved = phase === "live" && update.sessionUpdate === "plan_removed" ? [update.planId] : undefined;
          if (liveRemoved) removedPlansBySession.get(params.sessionId)?.delete(liveRemoved[0]!);
          emit({
            kind: "acpState",
            sessionId: params.sessionId,
            state: structuredClone(state),
            ...(liveRemoved ? { removedPlanIds: liveRemoved } : {}),
          });
        }
        if (changed && !["plan", "plan_update", "plan_removed", "usage_update"].includes(update.sessionUpdate)) {
          if (phase === "live" && ["compaction_update", "compaction_summary_chunk", "session_message", "session_message_chunk", "subagent_update", "config_option_update", "current_mode_update"].includes(update.sessionUpdate)) {
            noteProgress();
          }
          if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
            const item = state.compactions[update.compactionId]!;
            if (params.sessionId === activeSessionId && phase === "live" && update.sessionUpdate === "compaction_update") onCompacted?.(item.status, item.error);
            emit({ kind: "activity", id: `${params.sessionId}:compaction:${item.compactionId}`, category: "tool", title: `Context compaction: ${item.status}`, detail: [acpSummary(item.summary), item.error].filter(Boolean).join("\n"), data: item, completed: ["completed", "failed", "cancelled"].includes(item.status), outcome: item.status === "completed" ? "success" : ["failed", "cancelled"].includes(item.status) ? "failure" : undefined });
          } else if (update.sessionUpdate === "session_message" || update.sessionUpdate === "session_message_chunk") {
            const item = state.messages[update.messageId]!;
            emit({ kind: "activity", id: `${params.sessionId}:communication:${item.messageId}`, category: "tool", title: `${item.senderSessionId ?? "Session"} → ${item.recipientSessionId ?? "Session"}`, detail: acpSummary(item.content), data: item, completed: false });
          } else if (update.sessionUpdate === "subagent_update") {
            const item = state.subagents[update.sessionId]!;
            if (childWasIdle.get(item.sessionId) && item.state?.state !== "idle") childWork.set(item.sessionId, (childWork.get(item.sessionId) ?? 0) + 1);
            childWasIdle.set(item.sessionId, item.state?.state === "idle");
            emit({ kind: "activity", id: `subagent:${item.sessionId}:${childWork.get(item.sessionId) ?? 0}`, category: "tool", title: item.title ?? `Subagent ${item.sessionId}`, detail: [item.description, item.state ? JSON.stringify(item.state) : undefined].filter(Boolean).join("\n"), data: item, completed: item.state?.state === "idle", outcome: item.state?.state === "idle" && "stopReason" in item.state && ["error", "max_tokens", "max_turn_requests", "cancelled", "refusal"].includes(String(item.state.stopReason ?? "")) ? "failure" : undefined });
          }
          if (params.sessionId === activeSessionId && (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update")) {
            actualRoute = effectiveRoute(actualRoute, state.configOptions);
            if (context) context = { ...context, model: actualRoute.model };
            emit({ kind: "route", route: actualRoute });
          }
          return;
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const main = params.sessionId === activeSessionId;
          const key = JSON.stringify([params.sessionId, update.toolCallId]);
          const data = mergeTool(toolData.get(key), update); toolData.set(key, data);
          if (phase === "live") {
            hadToolExecution = true;
            const hadActiveTools = activeTools.size > 0;
            if (data.status === "completed" || data.status === "failed") activeTools.delete(key);
            else activeTools.add(key);
            noteProgress();
            // If a network event occurred while a local tool ran, arm fast post-tool stream verification
            // once the last tool finishes so we never interrupt a healthy local tool mid-execution.
            if (hadActiveTools && activeTools.size === 0 && pendingNetworkAfterTool) {
              networkAlert = { ...pendingNetworkAfterTool, at: Date.now() };
              pendingNetworkAfterTool = undefined;
            }
          }
          const toolKind = data.kind ?? "other";
          const category = data.content?.some(item => item.type === "diff") || ["edit", "delete", "move"].includes(toolKind) ? "files" : toolKind === "execute" ? "command" : ["search", "fetch"].includes(toolKind) ? "search" : "tool";
          if (update.sessionUpdate === "tool_call") chunkBoundary(params.sessionId);
          if (main) {
            settleThought();
            if (update.sessionUpdate === "tool_call") { settleMessage(); }
          }
          emit({ kind: "activity", id: main ? update.toolCallId : `${params.sessionId}:tool:${update.toolCallId}`, category, title: main ? data.title ?? "Agent tool" : `[${params.sessionId}] ${data.title ?? "Agent tool"}`, toolKind, detail: acpToolPresentation(data), data,
            completed: data.status === "completed" || data.status === "failed", outcome: data.status === "failed" ? "failure" : data.status === "completed" ? "success" : undefined });
          return;
        }
        if (update.sessionUpdate === "user_message_chunk") {
          const id = chunkId(params.sessionId, "user_message_chunk", update.messageId);
          const prior = (state.userMessages ??= Object.create(null))[id];
          const content = [...prior?.content ?? [], update.content];
          state.userMessages![id] = { ...update, content };
          emit({ kind: "acpState", sessionId: params.sessionId, state: structuredClone(state) });
          if (params.sessionId === activeSessionId) emit({ kind: "userMessage", id, text: acpSummary(content), content });
          else emit({ kind: "activity", id: `${params.sessionId}:user:${id}`, category: "tool", title: `[${params.sessionId}] User message`, detail: acpSummary(content), data: { content }, completed: false });
          return;
        }

        if (params.sessionId !== activeSessionId) {
          const key = `${params.sessionId}:${"toolCallId" in update ? "tool" : update.sessionUpdate}:${"toolCallId" in update ? update.toolCallId : "messageId" in update ? chunkId(params.sessionId, update.sessionUpdate, update.messageId) : update.sessionUpdate}`;
          if (["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"].includes(update.sessionUpdate) && "content" in update) {
            if (phase === "load") return;
            if (phase === "live" && contentHasPayload(update.content as ContentBlock)) noteProgress();
            const text = (childText.get(key) ?? "") + acpContentText(update.content as ContentBlock); childText.set(key, text);
            childContent.set(key, [...childContent.get(key) ?? [], update.content as ContentBlock]);
            emit({ kind: "activity", id: key, category: update.sessionUpdate === "agent_thought_chunk" ? "thinking" : "tool", title: `[${params.sessionId}] ${update.sessionUpdate}`, detail: text, data: { ...update, content: childContent.get(key) }, completed: false });
          } else if (["plan", "plan_update", "plan_removed", "usage_update"].includes(update.sessionUpdate)) {
            emit({ kind: "activity", id: `${params.sessionId}:${"planId" in update ? update.planId : "plan" in update ? update.plan.planId : update.sessionUpdate}`, category: update.sessionUpdate === "usage_update" ? "tool" : "plan", title: `[${params.sessionId}] ${update.sessionUpdate}`, detail: JSON.stringify(update, null, 2), data: update, completed: update.sessionUpdate === "plan_removed" || update.sessionUpdate === "usage_update" });
          } else if (update.sessionUpdate === "notice") emit({
            kind: "system",
            severity: update.severity,
            intent: "notice",
            ...(acpNoticeType(update.title, update.severity) ? { noticeType: "routing" as const } : {}),
            durability: update.severity === "debug" || update.severity === "trace" ? "transient" : "durable",
            dedupeKey: `notice:${params.sessionId}:${update.severity ?? "unknown"}:${update.title}:${update.description ?? ""}`,
            text: `[${update.severity}] [${params.sessionId}] ${update.title} ${update.description ?? ""}`,
          });
          else diagnostic(update.sessionUpdate);
          return;
        }
        // Apply state even during replay. Only transcript events are gated by the live phase.
        if (update.sessionUpdate === "usage_update") {
          if (phase === "live") noteProgress();
          if (Number.isFinite(update.used) && Number.isFinite(update.size)) context = { tokens: update.used, windowTokens: update.size, model: actualRoute.model, cost: state.usage?.cost };
          return;
        }
        if (update.sessionUpdate === "plan") {
          if (phase === "live") noteProgress();
          legacyPlan = update.entries.map(entry => ({ text: entry.content, status: entry.status, priority: entry.priority, completed: entry.status === "completed" }));
          publishPlans();
          return;
        }
        if (update.sessionUpdate === "plan_update") {
          if (phase === "live") noteProgress();
          const prior = plans.get(update.plan.planId);
          plans.set(update.plan.planId, update.plan);
          if (prior?.type === "markdown" && update.plan.type !== "markdown") emit({ kind: "activity", id: `plan:${prior.planId}`, category: "plan", title: "Plan replaced", detail: "", completed: true });
          publishPlans();
          publishMarkdown(update.plan);
          return;
        }
        if (update.sessionUpdate === "plan_removed") {
          if (phase === "live") noteProgress();
          const prior = plans.get(update.planId);
          if (!plans.delete(update.planId)) return;
          publishPlans();
          if (prior?.type === "markdown") emit({ kind: "activity", id: `plan:${update.planId}`, category: "plan", title: "Plan removed", detail: "", completed: true });
          return;
        }
        if (update.sessionUpdate === "agent_message_chunk" && (phase === "live" || (phase === "setup" && !threadId))) {
          if (phase === "live" && contentHasPayload(update.content)) {
            hadPartialOutput = true;
            noteProgress();
          }
          settleThought();
          const id = chunkId(params.sessionId, "agent_message_chunk", update.messageId);
          const started = openMessageId !== id;
          if (started) settleMessage();
          openMessageId = id;
          lastMessageId = id;
          messageContent.set(id, appendContentBlock(messageContent.get(id), update.content));
          messages.set(id, (messages.get(id) ?? "") + acpContentText(update.content));
          if (started) emit({ kind: "status", text: "Responding…" });
          emit({ kind: "message", id, text: messages.get(id)!, content: messageContent.get(id), completed: false });
        } else if (update.sessionUpdate === "agent_thought_chunk" && (phase === "live" || (phase === "setup" && !threadId))) {
          if (phase === "live" && contentHasPayload(update.content)) {
            hadPartialOutput = true;
            noteProgress();
          }
          const id = update.messageId ? `thought:${update.messageId}` : thought?.id ?? `thought:${thoughtIndex++}`;
          if (thought?.id !== id) { settleThought(); settleMessage(); }
          thought = { id, text: (thought?.text ?? "") + acpContentText(update.content), content: appendContentBlock(thought?.content, update.content) };
          emit({ kind: "activity", id, category: "thinking", title: "Thinking", detail: thought.text, data: { content: thought.content }, completed: false });
        } else if (update.sessionUpdate === "notice") emit({
          kind: "system",
          severity: update.severity,
          intent: "notice",
          ...(acpNoticeType(update.title, update.severity) ? { noticeType: "routing" as const } : {}),
          durability: update.severity === "debug" || update.severity === "trace" ? "transient" : "durable",
          dedupeKey: `notice:${params.sessionId}:${update.severity ?? "unknown"}:${update.title}:${update.description ?? ""}`,
          text: [`[${update.severity}] ${update.title}`, update.description].filter(Boolean).join(" — "),
        });
        else if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") diagnostic(update.sessionUpdate);
      };
    const clientApp = client({ name: "pace" })
      .onNotification(methods.client.session.update, ({ params }) => handleUpdate(params))
      .onNotification(methods.client.elicitation.complete, ({ params }) => {
        const item = elicitations.get(params.elicitationId);
        if (!item) { diagnostic("elicitation/complete", "unknown elicitation"); return; }
        if (item.completed) return;
        item.completed = true;
        emitElicitation({ kind: "questionResolved", id: item.id });
        emitElicitation({ kind: "activity", id: item.id, category: "tool", title: "Elicitation completed", detail: item.url, completed: true, outcome: "success" });
        item.cancel?.();
      })
      .onNotification(methods.client.auth.statusUpdate, ({ params }) => {
        const known = ["authenticated", "unauthenticated", "not_required"].includes(params.state) ? params.state : "unknown";
        emitConnection({ kind: "auth", state: known, accounts: params.accounts ?? [], agent: this.identity.agent });
        if (known === "unauthenticated") {
          emitConnection({
            kind: "system",
            intent: "auth",
            durability: "durable",
            dedupeKey: `auth:${this.identity.agent}:unauthenticated`,
            text: "Agent authentication: unauthenticated. Open /agents to sign in.",
          });
        }
      })
      .onNotification("*", ({ method }) => { diagnostic(method); })
      .onRequest("*", ({ method }) => { diagnostic(method); throw RequestError.methodNotFound(method); })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (phase !== "live" || (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId)) || signal?.aborted) return { outcome: { outcome: "cancelled" } };
        chunkBoundary(params.sessionId);
        handleUpdate({ sessionId: params.sessionId, update: { ...params.toolCall, sessionUpdate: "tool_call_update" } });
        settleThought();
        settleMessage();

        return new Promise(resolve => {
          const finish = (decision: ApprovalDecision) => {
            if (!removePending(cancel)) return;
            const selected = typeof decision === "object" && decision.outcome === "selected" ? params.options.find(item => item.optionId === decision.optionId) : undefined;
            // ACP choices are explicit. Legacy accept/decline cannot choose an agent option.
            resolve({ outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } });
          };
          const cancel = () => finish({ outcome: "cancelled" }); addPending(cancel);
          const safeText = (value: string) => sanitizeTerminalOutput(publicText({ id: params.sessionId }, value));
          emit({
            kind: "approval",
            id: `${turnId}:${params.toolCall.toolCallId}:${randomUUID()}`,
            command: safeText(params.toolCall.title || "Agent permission request"),
            toolCall: params.toolCall,
            reason: publicText({ id: params.sessionId }, acpPermissionPresentation(params.toolCall)),
            cwd: safeText(sessionDirectory(params.sessionId)),
            options: params.options.map(item => ({ ...item, name: safeText(item.name), kind: safeText(item.kind) })),
            respond: finish,
          });
        });
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
        if (params.mode === "url" && typeof params.elicitationId === "string" && typeof params.url === "string") {
          if (signal?.aborted || (!("requestId" in params) && (phase !== "live" || !("sessionId" in params) || typeof params.sessionId !== "string" || (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId))))) return { action: "decline" };
          const elicitationId = params.elicitationId;
          if (elicitations.has(elicitationId)) return { action: "decline" };
          const item = { id: `${turnId}:elicitation:${elicitationId}`, url: params.url, completed: false, cancel: undefined as (() => void) | undefined };
          elicitations.set(elicitationId, item);
          emitElicitation({ kind: "activity", id: item.id, category: "tool", title: "Elicitation awaiting user", detail: item.url, completed: false });
          return new Promise(resolve => {
            const finish = (accept: boolean) => {
              if (!removePending(cancel)) return;
              emitElicitation({ kind: "questionResolved", id: item.id });
              if (!accept && !item.completed) { item.completed = true; emitElicitation({ kind: "activity", id: item.id, category: "tool", title: "Elicitation cancelled", detail: item.url, completed: true, outcome: "failure" }); }
              resolve({ action: accept ? "accept" : "cancel" });
            };
            const cancel = () => finish(item.completed && phase !== "done");
            item.cancel = cancel; addPending(cancel);
            emitElicitation({ kind: "question", id: item.id, message: `${params.message}\n${item.url}`, questions: [{ id: "open", header: "Agent URL", question: `Continue with ${item.url}?`, options: [{ label: "Continue", description: "Open the URL to complete the agent request" }], isOther: false, isSecret: false }], respond: answers => finish(answers.open?.answers.includes("Continue") ?? false) });
          });
        }
        if (phase !== "live" || params.mode !== "form" || (!("sessionId" in params) || typeof params.sessionId !== "string" || (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId))) || signal?.aborted) return { action: "decline" };
        if (!isRecord(params.requestedSchema) || !isRecord(params.requestedSchema.properties)) return { action: "decline" };
        settleThought();
        settleMessage();

        const properties: Record<string, Record<string, unknown>> = Object.fromEntries(Object.entries(params.requestedSchema.properties).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])));
        const required = Array.isArray(params.requestedSchema.required) ? params.requestedSchema.required : [];
        const rawQuestions: UserQuestion[] = Object.entries(properties).map(([id, field]) => {
          const multiple = field.type === "array";
          const choices = multiple && isRecord(field.items) ? field.items : field;
          const titled = Array.isArray(choices.oneOf) ? choices.oneOf : Array.isArray(choices.anyOf) ? choices.anyOf : [];
          const options = titled.filter(isRecord).flatMap(item => {
            const raw = "const" in item ? item.const : Array.isArray(item.enum) ? item.enum[0] : undefined;
            if (raw === undefined) return [];
            const value = String(raw);
            return [{ label: typeof item.title === "string" && item.title ? item.title : value, value, description: typeof item.description === "string" ? item.description : "" }];
          });
          if (Array.isArray(choices.enum)) {
            const names = Array.isArray(choices.enumNames) ? choices.enumNames : [];
            options.push(...choices.enum.map((value, index) => ({
              label: typeof names[index] === "string" && names[index] ? names[index] : String(value),
              value: String(value),
              description: "",
            })));
          }
          if (field.type === "boolean") options.push(...["true", "false"].map(value => ({ label: value, value, description: "" })));
          const codexMeta = isRecord(field._meta) && isRecord(field._meta.codex) ? field._meta.codex : undefined;
          const title = typeof field.title === "string" && field.title.trim() ? field.title.trim() : undefined;
          const rawDescription = typeof field.description === "string" && field.description.trim() ? field.description.trim() : undefined;
          // Codex ACP puts the short header in description and the full question in title.
          const question = title ?? rawDescription ?? id;
          const header = codexMeta && rawDescription ? rawDescription : question;
          const description = codexMeta ? undefined : title && rawDescription && rawDescription !== title ? rawDescription : undefined;
          return { id, header, question, description,
            required: required.includes(id), multiple,
            schema: questionSchema(field) as Record<string, unknown>, options,
            isOther: !options.length && !multiple, isSecret: field.format === "password" || codexMeta?.isSecret === true };
        });
        const questions = groupRelatedQuestionFields(rawQuestions);
        return new Promise(resolve => {
          const id = `${turnId}:question:${randomUUID()}`;
          const finish = (answers: UserAnswers) => {
            if (!removePending(cancel)) return;
            emit({ kind: "questionResolved", id });
            if (!Object.keys(answers).length) { resolve({ action: "cancel" }); return; }
            const content: Record<string, string | number | boolean | string[]> = {};
            for (const question of rawQuestions) {
              const answer = questionAnswer(question, answers[question.id]?.answers ?? []);
              if (answer.error) { resolve({ action: "decline" }); return; }
              if (answer.value !== undefined) content[question.id] = answer.value;
            }
            resolve({ action: "accept", content });
          };
          const cancel = () => finish({}); addPending(cancel);
          emit({ kind: "question", id, message: params.message, questions, respond: finish });
        });
      });
    const transport = ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>);
    connection = clientApp.connect({ ...transport, readable: transport.readable.pipeThrough(new TransformStream({
      transform(message, controller) {
        if ("method" in message && message.method === "session/update" && isRecord(message.params) && isRecord(message.params.update)) {
          const kind = message.params.update.sessionUpdate;
          if (typeof kind === "string" && !["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan", "plan_update", "plan_removed", "available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update", "notice", "compaction_update", "compaction_summary_chunk", "cursor_update", "subagent_update", "session_message", "session_message_chunk"].includes(kind)) { diagnostic(kind); return; }
        }
        controller.enqueue(message);
      },
    })) });
    const agent = connection.agent;
    const exited = new Promise<never>((_resolve, reject) => {
      child.once("error", error => { processExited = true; reject(error); });
      child.once("exit", (code, sig) => { processExited = true; reject(new Error(`ACP process exited (${code ?? sig ?? "unknown"})`)); });
    });
    // Attach before initialization, even a synchronous spawn error must not be unhandled.
    void exited.catch(() => {});
    let abortTimer: NodeJS.Timeout | undefined;
    let rejectAbort: (error: Error) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    const abort = () => {
      for (const cancel of [...pending]) cancel();
      if (phase === "live" && activeSessionId) {
        void agent.notify(methods.agent.session.cancel, { sessionId: activeSessionId }).catch(() => {});
        abortTimer = setTimeout(() => rejectAbort(new Error("Agent turn cancelled")), 1500);
      } else rejectAbort(new Error("Agent turn cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stderr?.resume();
    const request = async <T>(method: string, value: Promise<T>, timeout = this.policy.requestTimeoutMs): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      lastRequestMethod = method;
      try {
        return await Promise.race([
          value,
          exited,
          aborted,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { requestTimedOut = true; reject(new Error("ACP request timed out")); }, timeout);
          }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    };
    const promptRequest = async <T>(method: string, value: Promise<T>): Promise<T> => {
      lastRequestMethod = method;
      lastProgressAt = Date.now();
      let supervisor: NodeJS.Timeout | undefined;
      let secondaryProbeTriggered = false;
      let supervisorTickAt = performance.now();
      const minThreshold = Math.min(
        this.policy.streamIdleTimeoutMs,
        this.policy.networkChangeIdleTimeoutMs,
      );
      const tickMs = Math.min(500, Math.max(20, Math.floor(minThreshold / 4)));
      const unsubscribeNetwork = this.networkMonitor.subscribe(event => {
        if (!attemptActive || phase !== "live") return;
        // Never kill or restart a worker solely because interfaces changed or a public probe failed;
        // protect active tools and pending user approvals, and distinguish suspected vs confirmed loss.
        if (activeTools.size > 0) {
          pendingNetworkAfterTool = { kind: event.kind, confirmed: event.confirmed };
          return;
        }
        networkAlert = { kind: event.kind, confirmed: event.confirmed, at: Date.now() };
        if (pending.size > 0) return;
        if (event.kind === "connectivity_lost" && event.confirmed && connectionState !== "stalled") {
          connectionState = "stalled";
          emit({
            kind: "connection",
            state: "stalled",
            detail: "Host network reports no route; ACP provider status is uncertain. Cancellation remains available.",
          });
        } else if (event.kind === "connectivity_degraded" && connectionState !== "stalled") {
          connectionState = "stalled";
          emit({
            kind: "connection",
            state: "stalled",
            detail: "Host connectivity check is inconclusive; ACP provider status is uncertain. Cancellation remains available.",
          });
        } else if (event.kind === "connectivity_restored" && connectionState === "stalled") {
          emit({
            kind: "connection",
            state: "stalled",
            detail: "Host network restored; ACP stream status remains under observation.",
          });
        }
      });
      try {
        return await Promise.race([
          value,
          exited,
          aborted,
          new Promise<never>((_resolve, reject) => {
            supervisor = setInterval(() => {
              const tickAt = performance.now();
              maxEventLoopDelayMs = Math.max(maxEventLoopDelayMs, Math.max(0, tickAt - supervisorTickAt - tickMs));
              supervisorTickAt = tickAt;
              const now = Date.now();
              if (pending.size > 0) return; // Pause supervision while waiting for user approval/question.
              const idleMs = now - lastProgressAt;
              if (activeTools.size > 0) {
                const toolWarnMs = this.policy.toolIdleTimeoutMs;
                if (idleMs >= toolWarnMs && connectionState !== "stalled") {
                  connectionState = "stalled";
                  emit({ kind: "connection", state: "stalled", detail: "No recent tool update; agent status is uncertain. Cancellation remains available." });
                }
                return;
              }

              // Adaptive post-network-event supervision:
              // - Network observations are host evidence only; they cannot prove the adapter/provider stream is dead.
              if (networkAlert) {
                const sinceAlertMs = now - networkAlert.at;
                const isConfirmedLinkLoss = networkAlert.kind === "connectivity_lost" && networkAlert.confirmed;
                const adaptiveWarnMs = isConfirmedLinkLoss || networkAlert.kind === "connectivity_degraded"
                  ? 0
                  : this.policy.networkChangeIdleTimeoutMs;
                if (sinceAlertMs >= adaptiveWarnMs && connectionState !== "stalled") {
                  connectionState = "stalled";
                  emit({
                    kind: "connection",
                    state: "stalled",
                    detail: isConfirmedLinkLoss
                      ? "Host network reports no route; ACP provider status is uncertain. Cancellation remains available."
                      : networkAlert.kind === "connectivity_degraded"
                        ? "Host connectivity check is inconclusive; ACP provider status is uncertain. Cancellation remains available."
                        : networkAlert.kind === "connectivity_restored"
                          ? "Host network restored; ACP stream status remains under observation."
                          : "Host network changed; ACP provider status is uncertain. Cancellation remains available.",
                  });
                }
              }

              // Secondary fixed inactivity safeguards (independent of OS network events).
              if (idleMs >= this.policy.streamIdleTimeoutMs && connectionState !== "stalled") {
                connectionState = "stalled";
                const hostAvailability = this.networkMonitor.getSnapshot().availability;
                emit({
                  kind: "connection",
                  state: "stalled",
                  detail: hostAvailability === "online"
                    ? "No recent ACP progress; connection status is uncertain. Cancellation remains available."
                    : hostAvailability === "inconclusive"
                      ? "Connectivity evidence is inconclusive; agent status is uncertain. Cancellation remains available."
                      : "No recent ACP progress; agent status is uncertain. Cancellation remains available.",
                });
                if (!secondaryProbeTriggered && this.policy.streamIdleTimeoutMs >= 1_000) {
                  secondaryProbeTriggered = true;
                  void this.networkMonitor.checkAvailability();
                }
              }
            }, tickMs);
          }),
        ]);
      } finally {
        unsubscribeNetwork();
        if (supervisor) clearInterval(supervisor);
      }
    };
    let forceKillOnExit = false;
    try {
      if (signal?.aborted) abort();
      if (child.pid) await onProgress({ kind: "process", pid: child.pid, worker: "acp" });
      const init = await request(methods.agent.initialize, agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false, plan: {}, subagents: {}, elicitation: { form: {}, url: {} }, session: { compaction: {}, notices: {}, cursors: {} },
      } }));
      adapterVersion = init.agentInfo?.version || undefined;
      const compat = checkAcpInitCompatibility(
        this.identity.agent,
        init.protocolVersion,
        init.agentInfo?.version || undefined,
        { fallbackVersion: this.processFactory === spawnAcp ? resolveAgentLaunchDescriptorSync(this.identity.agent as AcpAgent).packageVersion : undefined },
      );
      if (!compat.ok) {
        throw new Error(compat.error ?? `${this.identity.agent} ACP compatibility check failed.`);
      }
      supportsLoadSession = Boolean(init.agentCapabilities?.loadSession);
      if (init.agentCapabilities?.auth?.status) {
        const auth = await request(methods.agent.auth.status, agent.request(methods.agent.auth.status, {}));
        emitConnection({ kind: "auth", state: ["authenticated", "unauthenticated", "not_required"].includes(auth.state) ? auth.state : "unknown", accounts: auth.accounts ?? [], agent: this.identity.agent });
        if (auth.state === "unauthenticated") {
          authRequired = true;
          throw new Error("Agent authentication required. Open /agents to sign in.");
        }
      }
      const mcpServers: McpServer[] = [];
      const reservedNames = new Set<string>(["pace_memory"]);
      if (!memoryOptions?.disabled && memoryOptions?.scope) {
        if (init.agentCapabilities?.mcpCapabilities?.http) {
          memory = new MemoryAccess(memoryOptions.scope, undefined, signal);
          try { memoryServer = await servePaceMemory(memory); mcpServers.push(memoryServer.config); }
          catch (error) { await onProgress({ kind: "system", intent: "memory", durability: "durable", dedupeKey: "memory:unavailable", text: `Project memory unavailable: ${String(error)}` }); }
        } else await onProgress({ kind: "system", intent: "memory", durability: "durable", dedupeKey: "memory:no-http-mcp", text: "This agent does not expose HTTP MCP; project memory is unavailable." });
      }
      const externalMcp = await buildSessionMcpServers({
        agent: this.identity.agent as AcpAgent,
        capabilities: init.agentCapabilities?.mcpCapabilities,
        project,
        reservedNames,
        signal,
      });
      mcpServers.push(...externalMcp.servers);
      for (const notice of externalMcp.notices) await onProgress({ kind: "system", intent: "mcp", durability: "durable", dedupeKey: `mcp:${notice}`, text: notice });
      let state: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null; sessionId?: string };
      if (threadId) {
        if (!init.agentCapabilities?.loadSession) throw new Error("This ACP agent cannot resume the selected session");
        phase = "load";
        state = await request(methods.agent.session.load, agent.request(methods.agent.session.load, { sessionId: threadId, cwd: project, mcpServers }));
        // Pinned adapters finish replay before resolving session/load; never use a settling sleep.
        for (const loadedState of sessionStates.values()) {
          settleAcpSubagents(loadedState);
        }
        phase = "setup";
      } else {
        state = await request(methods.agent.session.new, agent.request(methods.agent.session.new, { cwd: project, mcpServers }));
        activeSessionId = state.sessionId;
      }
      if (!activeSessionId) throw new Error("ACP agent did not return a session ID");
      attachedMcp = externalMcp.entries;
      await onProgress({ kind: "mcpSession", sessionId: activeSessionId, agent: this.identity.agent as AcpAgent, lifecycle: "active", servers: attachedMcp });
      for (const initial of initialUpdates.splice(0)) handleUpdate(initial);
      const initialState = sessionState(activeSessionId);
      initialState.configOptions ??= state.configOptions ?? [];
      initialState.currentModeId ??= state.modes?.currentModeId;
      const permissionRoute = route.settings?.profileId && !route.settings.modeId
        ? { ...route, settings: { ...route.settings, modeId: this.identity.agent === "codex" ? `permission-profile:${route.settings.profileId}` : route.settings.profileId } }
        : route;
      const permission = effectiveAcpPermission(
        permissionRoute,
        approvalMode ?? "request-approval",
        approvalPolicy,
        (state.modes?.availableModes ?? []).map(({ id, name, description }) => ({ id, name, ...(description ? { description } : {}) })),
      );
      const modeId = permission.modeId;
      if (modeId) {
        if (!state.modes?.availableModes.some(item => item.id === modeId)) throw new Error(`ACP mode is unavailable: ${modeId}`);
        await request(methods.agent.session.setMode, agent.request(methods.agent.session.setMode, { sessionId: activeSessionId, modeId }));
        initialState.currentModeId = modeId;
      }

      const selected: Record<string, string | boolean> = { ...(route.settings?.options ?? {}), model: route.model! };
      if (route.effort) selected[this.identity.agent === "agy" ? "thought_level" : "reasoning_effort"] = route.effort;
      for (const [id, value] of Object.entries(selected)) {
        const option: SessionConfigOption | undefined = initialState.configOptions?.find(item => item.id === id);
        if (!option) throw new Error(`ACP setting is unavailable: ${id}=${value}`);
        const updated: { configOptions: SessionConfigOption[] } = await request(methods.agent.session.setConfigOption, agent.request(methods.agent.session.setConfigOption, { sessionId: activeSessionId, configId: id, value: configValue(option, value) }));
        initialState.configOptions = updated.configOptions;
      }
      if (!memoryOptions?.disabled && (memoryOptions?.recallQuery || !threadId)) {
        const preferences = globalMemoryPrompt(memoryOptions?.global);
        if (preferences) prompt += `\n\n${preferences}`;
        if (memory && memoryOptions?.recallQuery) {
          try { prompt += `\n\n${await memory.recall(memoryOptions.recallQuery, MEMORY_POLICY.recallBytes - Buffer.byteLength(preferences))}`; }
          catch (error) { await onProgress({ kind: "system", intent: "memory", durability: "durable", dedupeKey: "memory:degraded", text: `Project memory degraded: ${String(error)}. Continuing without recall.` }); }
        }
      }
      const current = prompt.split("\n\nCurrent user request:\n").at(-1)!;
      const legacyImagePaths = mode === "main"
        ? [...new Set([...current.matchAll(/\[Pace image: ([^\]\n]+\.(?:png|jpe?g|gif|webp))\]/gi)].map(match => match[1]!))]
        : [];
      const imageEntries: Array<{ path: string; label: string; mimeType?: ImageAttachment["mimeType"] }> = [];
      const seenImagePaths = new Set<string>();
      if (mode === "main") {
        for (const att of attachments ?? []) {
          if (seenImagePaths.has(att.path)) continue;
          seenImagePaths.add(att.path);
          imageEntries.push({ path: att.path, label: `Image #${att.number}`, mimeType: att.mimeType });
        }
        for (const path of legacyImagePaths) {
          if (seenImagePaths.has(path)) continue;
          seenImagePaths.add(path);
          imageEntries.push({ path, label: `Image #${imageEntries.length + 1}`, mimeType: imageMimeFromExtension(path) });
        }
      }
      if (imageEntries.length && !init.agentCapabilities?.promptCapabilities?.image) {
        throw new Error("This agent does not support image input");
      }
      const imageBlocks: ContentBlock[] = await Promise.all(imageEntries.map(async entry => {
        let bytes: Buffer;
        try {
          bytes = await readFile(entry.path);
        } catch (error) {
          throw new Error(`${entry.label} file is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!bytes.length) throw new Error(`${entry.label} file is empty.`);
        if (bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) throw new Error(`${entry.label} exceeds 15 MB.`);
        const detectedExt = imageExtensionFromBytes(bytes);
        const isShortPngStub = bytes.length >= 4 && bytes.length < 8
          && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
        if (!detectedExt && !isShortPngStub) {
          throw new Error(`${entry.label} has an unsupported or corrupt image format.`);
        }
        const mimeType = detectedExt ? imageMimeFromType(detectedExt) : (entry.mimeType ?? imageMimeFromExtension(entry.path) ?? "image/png");
        return { type: "image" as const, data: bytes.toString("base64"), mimeType };
      }));
      const audio = mode === "main" ? [...new Set([...current.matchAll(/\[Pace audio: ([^\]\n]+)\]/g)].map(match => match[1]!))] : [];
      if (audio.length && !init.agentCapabilities?.promptCapabilities?.audio) throw new Error("This agent does not support audio input");
      const resources = mode === "main" ? [...new Set([...current.matchAll(/\[Pace resource: ([^\]\n]+)\]/g)].map(match => match[1]!))] : [];
      const cleanedPrompt = mode === "main"
        ? stripImageTokensForPrompt(prompt, attachments ?? [])
        : prompt;
      const promptText = artifactPrompt(cleanedPrompt, artifactDirectory);
      const content: ContentBlock[] = [
        ...(promptText ? [{ type: "text" as const, text: promptText }] : []),
        ...imageBlocks,
        ...await Promise.all(audio.map(async path => ({ type: "audio" as const, data: (await readFile(path)).toString("base64"), mimeType: ({ ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".flac": "audio/flac", ".m4a": "audio/mp4" }[extname(path).toLowerCase()] ?? "application/octet-stream") }))),
        ...resources.map(uri => ({ type: "resource_link" as const, uri: new URL(uri).href, name: uri })),
      ];
      await onProgress({ kind: "prompt", threadId: activeSessionId, input: content });
      actualRoute = effectiveRoute(route, initialState.configOptions);
      phase = "live";
      emit({ kind: "thread", text: activeSessionId }); emit({ kind: "route", route: actualRoute });
      for (const text of diagnostics.splice(0)) emit({ kind: "system", intent: "diagnostic", durability: "durable", dedupeKey: `diagnostic:${text}`, text });
      for (const event of setupEvents.splice(0)) emit(event);
      for (const sessionId of new Set([...sessionStates.keys(), ...removedPlansBySession.keys()])) {
        const snapshot = sessionStates.get(sessionId) ?? newAcpState();
        const removed = removedPlansBySession.get(sessionId);
        const removedPlanIds = removed?.size ? [...removed] : undefined;
        emit({ kind: "acpState", sessionId, state: structuredClone(snapshot), ...(removedPlanIds ? { removedPlanIds } : {}) });
      }
      removedPlansBySession.clear();
      if (threadId && hasPlanState) publishPlans();
      if (threadId) for (const plan of plans.values()) publishMarkdown(plan);
      const steeringSupported = isRecord(init.agentCapabilities?._meta) && isRecord(init.agentCapabilities._meta.steering)
        ? init.agentCapabilities._meta.steering.supported !== false
        : this.identity.agent === "codex";
      if (this.identity.agent === "codex" && steeringSupported) emit({ kind: "steering", steer: async value => {
        if (phase !== "live" || promptEnded) throw new SteeringNotInjectedError("Turn ended; instruction remains queued");
        const result = await request("_session/steering", agent.request("_session/steering", { sessionId: activeSessionId!, prompt: [{ type: "text", text: value }], _meta: { steering: { idleBehavior: "promptRequired" } } })) as { outcome?: string };
        if (result.outcome !== "injected") throw new SteeringNotInjectedError("Steering was not injected; instruction remains queued");
      } });
      if (this.identity.agent === "agy") emit({ kind: "steering", steer: async value => {
        if (phase !== "live" || promptEnded) throw new SteeringNotInjectedError("Turn ended; instruction remains queued");
        agySteered = true;
        lastRequestMethod = methods.agent.session.prompt;
        const delivered = Promise.race([
          agent.request(methods.agent.session.prompt, { sessionId: activeSessionId!, prompt: [{ type: "text", text: value }] }),
          exited,
          aborted,
        ]).then(response => {
          if (response.stopReason !== "end_turn") throw new Error("AGY did not confirm the steering prompt");
        });
        steering.add(delivered);
        try { await delivered; } finally { steering.delete(delivered); }
      } });
      promptDispatched = true;
      const result = await promptRequest(methods.agent.session.prompt, agent.request(methods.agent.session.prompt, { sessionId: activeSessionId, prompt: content })) as PromptResponse;
      stopReason = result.stopReason;
      promptEnded = true;
      await Promise.allSettled([...steering]);
      usage = acpUsage(result.usage);
      if (usage) emit({ kind: "usage", usage });
      await updateChain;
      if (signal?.aborted || result.stopReason === "cancelled") throw new Error(stopMessage.cancelled);
      if (failure) throw failure;
      if (result.stopReason !== "end_turn") throw new Error(stopMessage[result.stopReason]);
      if (isRecord(result._meta) && result._meta.error) throw new Error("ACP agent reported a failed turn");
      settleThought();
      const final = lastMessageId !== undefined ? messages.get(lastMessageId) ?? "" : "";
      settleMessage();
      await updateChain;
      await onProgress({ kind: "mcpSession", sessionId: activeSessionId, agent: this.identity.agent as AcpAgent, lifecycle: "completed", servers: attachedMcp });
      return {
        ok: true,
        execution: { result: final, completed: true, agentSession: ref(activeSessionId), threadId: activeSessionId, turnId, stopReason, route: actualRoute, usage: agySteered ? undefined : usage, knownUsage: usage, usageComplete: !!usage && !agySteered, context },
      };
    } catch (error) {
      forceKillOnExit = true;
      const kind = classifyAcpError(error, {
        aborted: Boolean(signal?.aborted),
        processExited,
        requestTimedOut,
        authRequired,
        stopReason,
      });
      const failureMeta = buildAcpFailureMetadata(kind, {
        promptDispatched,
        confirmedNotExecuted: !promptDispatched || hasPositiveNotExecutedEvidence(error),
        hadPartialOutput,
        hadToolExecution,
        attempt,
      });
      const hostAvailability = this.networkMonitor.getSnapshot().availability;
      const runningSubagents = Object.values(activeSessionId ? sessionStates.get(activeSessionId)?.subagents ?? {} : {})
        .filter(item => item.state?.state !== "idle").length;
      failureMeta.diagnostics = {
        adapter: this.identity.agent,
        ...(adapterVersion ? { adapterVersion } : {}),
        requestMethod: lastRequestMethod,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        turnId,
        classification: kind,
        elapsedMs: Math.max(0, Math.round(performance.now() - turnStartedAt)),
        lastMeaningfulProgressAgoMs: Math.max(0, Date.now() - lastProgressAt),
        activeTools: [...new Set([...activeTools].map(key => toolData.get(key)?.kind ?? "other"))],
        activeSubagents: runningSubagents,
        pendingUserInteractions: pending.size,
        hostNetwork: hostAvailability,
        ...(networkAlert ? { networkEvent: { kind: networkAlert.kind, confirmed: networkAlert.confirmed, ageMs: Math.max(0, Date.now() - networkAlert.at) } } : {}),
        eventLoopDelayMs: Math.round(maxEventLoopDelayMs),
        recoveryOutcome: "none",
      };
      const canPrePromptRetry =
        !promptDispatched &&
        failureMeta.safeAutoRetry &&
        !signal?.aborted &&
        attempt <= this.policy.maxPrePromptRecoveries;
      if (!canPrePromptRetry) {
        if (phase !== "live") for (const event of setupEvents.splice(0)) if (event.kind === "auth") await onProgress(event);
        if (phase === "live" && !failure) {
          settleThought();
          settleMessage();
          await updateChain;
        }
      }
      return {
        ok: false,
        retry: canPrePromptRetry,
        message: String(error instanceof Error ? error.message : error),
        usage,
        context,
        accounting: {
          agentSession: activeSessionId ? ref(activeSessionId) : undefined,
          threadId: activeSessionId,
          turnId,
          route: actualRoute,
          stopReason,
          knownUsage: usage,
          usageComplete: false,
        },
        failure: failureMeta,
        activeSessionId,
        supportsLoadSession,
        priorSessionState: activeSessionId && sessionStates.has(activeSessionId) ? structuredClone(sessionStates.get(activeSessionId)!) : undefined,
        attachedMcp,
      };
    } finally {
      for (const item of elicitations.values()) if (!item.completed) {
        item.completed = true;
        emitElicitation({ kind: "activity", id: item.id, category: "tool", title: "Elicitation ended without completion", detail: item.url, completed: true, outcome: "failure" });
      }
      await updateChain;
      attemptActive = false;
      phase = "done";
      for (const cancel of [...pending]) cancel();
      signal?.removeEventListener("abort", abort);
      if (abortTimer) clearTimeout(abortTimer);
      connection.close();
      try { await stopAcp(child, forceKillOnExit || (signal?.aborted ?? false)); }
      finally { await Promise.allSettled([memoryServer?.close(), memory?.close()]); release(); }
    }
  }
}
