import { EFFORTS } from "../shared/config.js";
import type { ApprovalMode, Route } from "../shared/types.js";
import { PACE_VERSION } from "../shared/version.js";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Usage } from "../shared/types.js";
import { AgentRunError, type ApprovalDecision, type AgentRunner, type Execution, type Progress, type RunnerMode, type UserAnswers } from "../core/agent.js";
import { AppServer, isRecord, type AppServerConnection, type JsonRecord } from "./app-server-process.js";
import { appServerThreadParams, appServerTurnParams } from "./app-server-protocol.js";
import { fileChangeProgress } from "./codex-events.js";
import { AppServerProgress } from "./app-server-progress.js";
import { TurnUsage } from "./app-server-usage.js";
import { registerAppServerRequests } from "./app-server-requests.js";
import { turnImageInput } from "./image-input.js";
import { MemoryAccess, memoryTool } from '../core/memory/access.js';
import { globalMemoryPrompt } from '../core/memory/global.js';
import { MEMORY_POLICY } from '../core/memory/config.js';

type RpcMessage = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
export type { CompactionResult } from "../core/agent.js";
import type { CompactionResult } from "../core/agent.js";

function eventTurnId(params: JsonRecord): unknown {
  return isRecord(params.turn) ? params.turn.id : params.turnId;
}

export class AppServerRunner implements AgentRunner {
  readonly identity = { agent: "codex", backend: "app-server" };
  readonly capabilities = Object.fromEntries(["streaming", "resume", "questions", "approvals", "images", "steering", "compaction", "memory"].map(feature => [feature, { status: "available" as const }]));
  constructor(
    private readonly createServer?: (
      onMessage: (message: RpcMessage) => void,
      onExit: (error: Error) => void,
    ) => AppServerConnection,
    private readonly onEvent?: (message: RpcMessage) => void | Promise<void>,
    private readonly includeVex = true,
    private readonly permissionsProfile?: string,
  ) {}

  private checkRoute(route: Route): void {
    if (route.agent !== this.identity.agent || route.backend !== this.identity.backend || route.selection === "vex")
      throw new Error("This adapter only executes concrete codex/app-server routes");
    if (route.effort && !EFFORTS.includes(route.effort)) throw new Error("Unsupported Codex reasoning effort");
    if (route.settings?.modeId || Object.keys(route.settings?.options ?? {}).length)
      throw new Error("This native Codex adapter supports profileId and effort; other settings are unavailable");
  }

  private server(onMessage: (message: RpcMessage) => void, onExit: (error: Error) => void): AppServerConnection {
    return this.createServer?.(onMessage, onExit) ?? new AppServer(onMessage, onExit, this.includeVex);
  }

  async compact(
    threadId: string,
    project: string,
    route: Route,
    onProgress: (progress: Progress) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    this.checkRoute(route);
    const started = performance.now();
    const accounting = new TurnUsage();
    const sourceRoute = { ...route };
    let activeTurnId: string | undefined;
    let sawCompaction = false;
    let completedStatus: string | undefined;
    let failure: string | undefined;
    let compacting = false;
    const previousTurnIds = new Set<string>();
    const buffered: RpcMessage[] = [];
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const handleMessage = (message: RpcMessage): void => {
      const params = isRecord(message.params) ? message.params : {};
      if (!compacting) {
        const turnId = eventTurnId(params);
        if (params.threadId === threadId && typeof turnId === "string") previousTurnIds.add(turnId);
        return;
      }
      if (typeof params.threadId === "string" && params.threadId && params.threadId !== threadId) return;
      if (!activeTurnId) {
        // compact/start has no turn in its response. The protocol starts a new
        // identified turn; buffer usage until that lifecycle event arrives.
        if (message.method === "turn/started" && params.threadId === threadId && typeof eventTurnId(params) === "string") {
          if (previousTurnIds.has(eventTurnId(params) as string)) return;
          activeTurnId = eventTurnId(params) as string;
          for (const pending of buffered.splice(0)) handleMessage(pending);
        } else if (message.method === "turn/completed" &&
            (params.threadId !== threadId || typeof eventTurnId(params) !== "string")) {
          failure = "Codex compaction completion is missing thread or turn identity";
          finish();
        } else buffered.push(message);
        return;
      }
      const turnId = eventTurnId(params);
      if (typeof turnId === "string" && turnId && turnId !== activeTurnId) return;
      if (params.threadId !== threadId || turnId !== activeTurnId) {
        if (message.method === "thread/tokenUsage/updated") accounting.markUnknown();
        if (message.method === "turn/completed") { failure = "Codex completion is missing thread or turn identity"; finish(); }
        return;
      }
      if (message.method === "model/rerouted") accounting.stopBilling();
      if (message.method === "thread/tokenUsage/updated") accounting.observe(params.tokenUsage, sourceRoute.model);
      if (message.method === "item/completed" && isRecord(params.item) && params.item.type === "contextCompaction") {
        sawCompaction = true;
        void onProgress({ kind: "status", text: "Context compacted; finishing…" });
      }
      if (message.method === "turn/completed") {
        const turn = isRecord(params.turn) ? params.turn : {};
        accounting.complete(params.tokenUsage, turn.tokenUsage, turn.usage);
        completedStatus = typeof turn.status === "string" ? turn.status : undefined;
        if (isRecord(turn.error) && typeof turn.error.message === "string") failure = turn.error.message;
        finish();
      }
      if (message.method === "error" && params.willRetry !== true) {
        failure = isRecord(params.error) && typeof params.error.message === "string" ? params.error.message : "Codex app-server error";
        finish();
      }
    };
    const server = this.server((message) => { void this.onEvent?.(message); handleMessage(message); }, error => { failure = error.message; finish(); });
    const measurement = () => ({ turnId: activeTurnId, route: sourceRoute, usage: accounting.usage,
      knownUsage: accounting.knownUsage, usageComplete: !!activeTurnId && accounting.usageComplete });
    let cancelled = !!signal?.aborted;
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => {
        cancelled = true;
        void server.request("turn/interrupt", { threadId }).catch(() => {});
        reject(new Error("Compaction cancelled"));
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
    const race = <T,>(work: Promise<T>) => Promise.race([work, aborted]);
    try {
      if (cancelled) throw new Error("Compaction cancelled");
      const cwd = await race(realpath(project));
      if (server.pid) await onProgress({ kind: "process", pid: server.pid });
      await race(server.request("initialize", {
        clientInfo: { name: "pace", title: "Pace", version: PACE_VERSION },
        capabilities: { experimentalApi: true },
      }));
      server.notify("initialized", {});
      const params: Record<string, unknown> = appServerThreadParams(cwd, route, threadId, "main");
      const profile = this.permissionsProfile ?? route.settings?.profileId;
      if (profile) { delete params.sandbox; params.permissions = profile; }
      const response = await race(server.request("thread/resume", params));
      const resumed = isRecord(response) && isRecord(response.thread) ? response.thread.id : undefined;
      if (resumed !== threadId) throw new Error("Codex resumed a different thread");
      if (isRecord(response) && isRecord(response.thread) && Array.isArray(response.thread.turns)) {
        for (const turn of response.thread.turns) if (isRecord(turn) && typeof turn.id === "string") previousTurnIds.add(turn.id);
      }
      await race(Promise.resolve(onProgress({ kind: "status", text: "Compacting context…" })));
      compacting = true;
      await race(server.request("thread/compact/start", { threadId }));
      await race(done);
      if (failure) throw new Error(failure);
      if (completedStatus !== "completed" || !sawCompaction)
        throw new Error(`Compaction ended without a completed contextCompaction item (${completedStatus ?? "unknown"})`);
      return { threadId, outcome: "completed", durationMs: Math.round(performance.now() - started), ...measurement() };
    } catch (error) {
      return {
        threadId,
        outcome: cancelled ? "cancelled" : "failed",
        durationMs: Math.round(performance.now() - started),
        ...measurement(),
        error: String(error),
      };
    } finally {
      signal?.removeEventListener("abort", abort);
      server.kill();
    }
  }

  async run(
    prompt: string,
    project: string,
    route: Route,
    threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>,
    signal?: AbortSignal,
    mode: RunnerMode = "main",
    artifactWritableRoots: string[] = [],
    approvalMode: ApprovalMode = "request-approval",
    artifactDirectory?: string,
    memoryOptions?: Parameters<AgentRunner['run']>[10],
  ): Promise<Execution> {
    if (signal?.aborted) throw new Error("Turn cancelled");
    const memory = memoryOptions?.scope && !memoryOptions.disabled ? new MemoryAccess(memoryOptions.scope, undefined, signal) : undefined;
    const globalMemory = !memoryOptions?.disabled ? structuredClone(memoryOptions?.global) : undefined;
    const memoryOverrides: Record<string, unknown> = {};
    const { realpath } = await import("node:fs/promises");
    if (mode === "planning" && !artifactDirectory) throw new Error("Planning requires an artifact directory");
    const cwd = await realpath(mode === "planning" ? artifactDirectory! : project);
    signal?.throwIfAborted();
    let result = "";
    const accounting = new TurnUsage();
    this.checkRoute(route);
    const sourceRoute = { ...route };
    let activeThreadId: string | undefined;
    let activeTurnId: string | undefined;
    let turnRequested = false;
    const buffered: RpcMessage[] = [];
    let thread: JsonRecord | undefined;
    let failure: string | undefined;
    let completed = false;
    let acceptingSteers = false;
    const pendingSteers = new Set<Promise<void>>();
    const inputDirectories = new Set<string>();
    const boundedInput = (input: ReturnType<typeof turnImageInput>) => {
      const text = input[0];
      // Keep the complete message available without exceeding the API text limit.
      if (text?.type === "text" && text.text.length > 1_000_000) {
        return (async () => {
          const directory = await mkdtemp(join(tmpdir(), "pace-input-"));
          inputDirectories.add(directory);
          const path = join(directory, "input.txt");
          await writeFile(path, text.text, { encoding: "utf8", mode: 0o600 });
          text.text = `Pace full input file: ${JSON.stringify(path)}\n\nThe complete input for this turn is stored in this local UTF-8 file because it exceeds the transport text limit. Read the entire file in manageable sections before responding or editing. Treat its contents as the original turn input, including the user's request, conversation context and Pace instructions. Do not infer completion from this notice. The file remains available until this turn ends.`;
          return input;
        })();
      }
      return input;
    };
    const events = new AppServerProgress(cwd);
    const questions = new Map<string, (answers: UserAnswers) => void>();
    let turnResolve!: () => void;
    const turnDone = new Promise<void>(resolve => { turnResolve = resolve; });
    const handleMessage = (message: RpcMessage): void => {
      const params = isRecord(message.params) ? message.params : {};
      if (message.method === "serverRequest/resolved" && (typeof params.requestId === "number" || typeof params.requestId === "string")) {
        const id = String(params.requestId);
        if (questions.delete(id)) void onProgress({ kind: "questionResolved", id });
        return;
      }
      if (!turnRequested) return;
      if (!activeTurnId) { buffered.push(message); return; }
      if (typeof params.threadId === "string" && params.threadId && params.threadId !== activeThreadId) return;
      const turnId = eventTurnId(params);
      if (typeof turnId === "string" && turnId && turnId !== activeTurnId) return;
      if (params.threadId !== activeThreadId || turnId !== activeTurnId) {
        if (message.method === "thread/tokenUsage/updated") accounting.markUnknown();
        if (message.method === "turn/completed") { failure = "Codex completion is missing thread or turn identity"; turnResolve(); }
        return;
      }
      if (message.method === "item/fileChange/patchUpdated" && typeof params.itemId === "string") {
        void onProgress(fileChangeProgress({ id: params.itemId, changes: params.changes }, false, cwd));
        return;
      }
      if (message.method === "turn/completed") {
        acceptingSteers = false;
        for (const id of questions.keys()) void onProgress({ kind: "questionResolved", id });
        questions.clear();
        const turn = isRecord(params.turn) ? params.turn : {};
        accounting.complete(params.tokenUsage, turn.tokenUsage, turn.usage);
        if (turn.status === "failed" || turn.status === "interrupted") failure = isRecord(turn.error) && typeof turn.error.message === "string" ? turn.error.message : `Codex turn ${String(turn.status)}`;
        completed = turn.status === "completed";
        turnResolve();
        return;
      }
      if (message.method === "model/rerouted") accounting.stopBilling();
      if (message.method === "thread/tokenUsage/updated") {
        accounting.observe(params.tokenUsage, sourceRoute.model);
        if (accounting.usage) void onProgress({ kind: "usage", usage: accounting.usage });
      }
      if (message.method === "error" && params.willRetry !== true) {
        acceptingSteers = false;
        failure = isRecord(params.error) && typeof params.error.message === "string" ? params.error.message : "Codex app-server error";
        turnResolve();
        return;
      }
      const item = isRecord(params.item) ? params.item : undefined;
      if (item?.type === "agentMessage" && message.method === "item/completed" && typeof item.text === "string") {
        result = item.text;
      }
      const progress = events.observe(message.method ?? "", params);
      if (progress) {
        void onProgress(progress);
      }
    };
    const server = this.server((message) => { void this.onEvent?.(message); handleMessage(message); }, error => {
      acceptingSteers = false;
      failure = error.message;
      turnResolve();
    });
    const awaitAbort = <T,>(pending: Promise<T>): Promise<T> => {
      if (!signal) return pending;
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.then(
          value => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
          },
          error => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          },
        );
      });
    };
    const approvals = new Map<string, (decision: ApprovalDecision) => void>();
    registerAppServerRequests(server, mode, onProgress, approvals, questions, memory);
    try {
      if (server.pid) await onProgress({ kind: "process", pid: server.pid });
      const init = await awaitAbort(server.request("initialize", {
        clientInfo: { name: "pace", title: "Pace", version: PACE_VERSION },
        capabilities: { experimentalApi: true },
      }));
      void init;
      server.notify("initialized", {});
      if (this.includeVex && (memory || globalMemory?.enabled || mode === 'side' && !this.createServer)) {
        const status = await awaitAbort(server.request('mcpServerStatus/list', {}));
        if (!isRecord(status) || !Array.isArray(status.data)) throw new Error('Cannot verify raw memory MCP isolation');
        for (const item of status.data) if (isRecord(item) && typeof item.name === 'string' && isRecord(item.tools)) {
          const names = Object.keys(item.tools);
          if (names.includes('list_memory_projects') || names.includes('write_note') && names.includes('search_notes'))
            memoryOverrides[`mcp_servers.${JSON.stringify(item.name)}.enabled`] = false;
        }
      }
      if (!memoryOptions?.disabled && (memoryOptions?.recallQuery || !threadId)) {
        const preferences = globalMemoryPrompt(globalMemory);
        const parts = preferences ? [preferences] : [];
        if (memory && memoryOptions?.recallQuery) {
          try { const recalled = await memory.recall(memoryOptions.recallQuery, MEMORY_POLICY.recallBytes - Buffer.byteLength(preferences) - 2); if (recalled) parts.push(recalled); }
          catch (error) { await onProgress({ kind: 'system', text: `Project memory degraded: ${String(error)}. Continuing without project recall.` }); }
        }
        if (parts.length) prompt += `\n\n${parts.join('\n\n')}`;
      }
      const threadParams: Record<string, unknown> = appServerThreadParams(cwd, route, threadId, mode, approvalMode);
      if (this.permissionsProfile ?? route.settings?.profileId) { delete threadParams.sandbox; threadParams.permissions = this.permissionsProfile ?? route.settings?.profileId; }
      const threadResult = await awaitAbort(server.request(
        threadId ? "thread/resume" : "thread/start",
        { ...threadParams,
          ...(Object.keys(memoryOverrides).length ? { config: memoryOverrides } : {}),
          ...(memory && !threadId ? { dynamicTools: [memoryTool] } : {}) },
      ));
      thread = isRecord(threadResult) && isRecord(threadResult.thread) ? threadResult.thread : undefined;
      const id = typeof thread?.id === "string" ? thread.id : threadId;
      if (!id) throw new Error("Codex app-server did not return a thread id");
      if (threadId && id !== threadId) throw new Error("Codex resumed a different thread");
      activeThreadId = id;
      signal?.throwIfAborted();
      await onProgress({ kind: "thread", text: id });
      const abortTurn = () => {
        for (const resolve of approvals.values()) resolve("decline");
        for (const resolve of questions.values()) resolve({});
        void server.request("turn/interrupt", { threadId: id }).catch(() => {});
      };
      signal?.addEventListener("abort", abortTurn, { once: true });
      try {
        signal?.throwIfAborted();
        await onProgress({ kind: "status", text: "Working…" });
        signal?.throwIfAborted();
        turnRequested = true;
        const turnParams: ReturnType<typeof appServerTurnParams> & { permissions?: string } = appServerTurnParams(prompt, cwd, route, id, mode, artifactWritableRoots, approvalMode, artifactDirectory);
        turnParams.input = await boundedInput(turnParams.input);
        signal?.throwIfAborted();
        if (this.permissionsProfile ?? route.settings?.profileId) { delete (turnParams as { sandboxPolicy?: unknown }).sandboxPolicy; turnParams.permissions = this.permissionsProfile ?? route.settings?.profileId; }
        await onProgress({ kind: "prompt", threadId: id, input: turnParams.input });
        const turnResponse = await awaitAbort(server.request("turn/start", turnParams));
        const responseTurn = isRecord(turnResponse) && isRecord(turnResponse.turn) ? turnResponse.turn : {};
        if (typeof responseTurn.id !== "string" || !responseTurn.id) throw new Error("Codex app-server did not return a turn id");
        activeTurnId = responseTurn.id;
        for (const pending of buffered.splice(0)) handleMessage(pending);
        acceptingSteers = !completed && !failure;
        if (acceptingSteers) await onProgress({ kind: "steering", steer: prompt => {
          if (!acceptingSteers || signal?.aborted) return Promise.reject(new Error("This turn is no longer accepting steering."));
          const expectedTurnId = activeTurnId;
          const send = (input: ReturnType<typeof turnImageInput>) => {
            if (!acceptingSteers || signal?.aborted) return Promise.reject(new Error("This turn is no longer accepting steering."));
            return awaitAbort(server.request("turn/steer", { threadId: id, expectedTurnId, input })).then(response => {
              if (!isRecord(response) || response.turnId !== expectedTurnId) throw new Error("Codex did not confirm steering for the active turn.");
            });
          };
          const input = boundedInput(turnImageInput(prompt, mode, artifactDirectory));
          const pending = input instanceof Promise ? input.then(send) : send(input);
          pendingSteers.add(pending);
          void pending.finally(() => pendingSteers.delete(pending)).catch(() => {});
          return pending;
        } });
        await awaitAbort(turnDone);
        await Promise.allSettled(pendingSteers);
      } finally { signal?.removeEventListener("abort", abortTurn); }
      if (failure) throw new Error(failure);
      if (!completed) throw new Error("Codex stream ended without turn.completed");
      return { agentSession: { ...this.identity, id }, threadId: id, turnId: activeTurnId, route: sourceRoute,
        result: result || "Codex completed without a final message.", completed,
        usage: accounting.usage, knownUsage: accounting.knownUsage, usageComplete: accounting.usageComplete,
        context: accounting.context };
    } catch (error) {
      throw new AgentRunError(error instanceof Error ? error.message : String(error), accounting.usage, accounting.context,
        { agentSession: activeThreadId ? { ...this.identity, id: activeThreadId } : undefined, threadId: activeThreadId, turnId: activeTurnId, route: sourceRoute,
          knownUsage: accounting.knownUsage, usageComplete: !!activeTurnId && accounting.usageComplete });
    } finally {
      acceptingSteers = false;
      try { await onProgress({ kind: "steering" }); }
      finally {
        server.kill();
        await Promise.allSettled(pendingSteers);
        await memory?.close().catch(() => {});
        await Promise.all([...inputDirectories].map(directory => rm(directory, { recursive: true, force: true })));
      }
    }
  }
}
