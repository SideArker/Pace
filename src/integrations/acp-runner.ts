import { Readable, Writable } from "node:stream";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { randomUUID } from "node:crypto";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import type { ClientConnection, PromptResponse, SessionConfigOption, SessionModeState, SessionConfigSelectOption, McpServer, PlanUpdateContent } from "@agentclientprotocol/sdk/unstable";
import { questionAnswer, questionSchema } from "../core/user-questions.js";
import type { AgentRunner, Execution, Progress, RunnerMode, UserAnswers, UserQuestion, ApprovalDecision, CompactionResult } from "../core/agent.js";
import { AgentRunError, SteeringNotInjectedError } from "../core/agent.js";
import type { AgentIdentity, Route, Usage } from "../shared/types.js";
import { isRecord } from "../shared/config.js";
import { artifactPrompt } from "../core/system/artifacts.js";
import { globalMemoryPrompt } from "../core/memory/global.js";
import { MemoryAccess } from "../core/memory/access.js";
import { MEMORY_POLICY } from "../core/memory/config.js";
import { servePaceMemory } from "./pace-memory-mcp.js";
import { reserveAcpWorker, spawnAcp, stopAcp, type AcpAgent, type AcpProcessFactory } from "./acp-process.js";
import { acpToolDetail } from "./acp-content.js";

export function configValues(option: SessionConfigOption): SessionConfigSelectOption[] {
  return option.type === "select" ? option.options.flatMap(item => "options" in item ? item.options : [item]) : [];
}

/** Pinned ACP prompt usage excludes cache from input. Thought tokens are already in output. */
export function acpUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return;
  const fields = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"] as const;
  if (fields.some(key => typeof value[key] !== "number" || !Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) return;
  const [input, output, read, write, thought] = fields.map(key => value[key] as number);
  return { input_tokens: input! + read! + write!, cached_input_tokens: read!, cache_write_input_tokens: write!, output_tokens: output!, reasoning_output_tokens: thought! };
}

export class AcpRunner implements AgentRunner {
  readonly identity: AgentIdentity;
  readonly capabilities: AgentRunner["capabilities"];
  constructor(agent: AcpAgent, private readonly processFactory: AcpProcessFactory = spawnAcp, private readonly requestTimeout = 20_000, private readonly promptTimeout = 30 * 60_000) {
    this.identity = { agent, backend: "acp" };
    this.capabilities = {
      resume: { status: "available" }, questions: { status: "available" },
      approvals: { status: "available" }, images: { status: "available" }, steering: { status: agent === "codex" ? "available" : "partial", detail: agent === "codex" ? "Pinned _session/steering extension" : "Concurrent native prompt; extra prompt accounting stays incomplete" },
      compaction: { status: agent === "codex" ? "available" : "unknown", detail: "Only an explicit completed lifecycle confirms native compaction" },
      memory: { status: "partial", detail: "Attempt-scoped MCP; availability depends on the configured Basic Memory backend" },
      usage: { status: "partial", detail: "Pinned prompt usage extension; missing or interrupted billing stays unknown" },
      quota: { status: agent === "codex" ? "partial" : "unknown" },
    };
  }

  async compact(threadId: string, project: string, route: Route, progress: (event: Progress) => void | Promise<void>, signal?: AbortSignal): Promise<CompactionResult> {
    if (this.identity.agent !== "codex") throw new Error("AGY native compaction completion is unconfirmed");
    const started = performance.now();
    let completed = false;
    try {
      const result = await this.execute("/compact", project, route, threadId, progress, signal, "main", undefined, undefined, undefined, { disabled: true }, () => { completed = true; });
      return { ...result, threadId, route, usageComplete: result.usageComplete ?? false, durationMs: Math.round(performance.now() - started), outcome: completed ? "completed" : "failed", ...(!completed ? { error: "ACP did not confirm compaction completion" } : {}) };
    } catch (error) {
      const failure = error instanceof AgentRunError ? error : undefined;
      return { threadId, route, agentSession: { ...this.identity, id: threadId }, durationMs: Math.round(performance.now() - started), outcome: signal?.aborted ? "cancelled" : "failed", error: String(error), knownUsage: failure?.accounting?.knownUsage, usageComplete: false };
    }
  }

  run(...args: Parameters<AgentRunner["run"]>): Promise<Execution> { return this.execute(...args); }

  private async execute(prompt: string, project: string, route: Route, threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal, mode: RunnerMode = "main",
    _artifactWritableRoots?: string[], _approvalMode?: import("../shared/types.js").ApprovalMode, artifactDirectory?: string,
    memoryOptions?: Parameters<AgentRunner["run"]>[10], onCompacted?: () => void): Promise<Execution> {
    if (route.agent !== this.identity.agent || route.backend !== "acp" || route.selection === "vex" || !route.model)
      throw new Error(`ACP requires a concrete ${this.identity.agent}/acp route`);
    signal?.throwIfAborted();
    const release = reserveAcpWorker();
    let child: ReturnType<AcpProcessFactory>;
    try { child = this.processFactory(this.identity.agent as AcpAgent, project); } catch (error) { release(); throw error; }
    const ref = (id: string) => ({ ...this.identity, id });
    let activeSessionId = threadId;
    let phase: "setup" | "load" | "live" | "done" = "setup";
    let usage: Usage | undefined;
    let context: Execution["context"];
    let failure: unknown;
    let promptEnded = false;
    let agySteered = false;
    const steering = new Set<Promise<void>>();
    let updateChain = Promise.resolve();
    const turnId = randomUUID();
    const messages = new Map<string, string>();
    const pending = new Set<() => void>();
    let anonymousMessage = 0;
    let lastMessageId: string | undefined;
    let openMessageId: string | undefined;
    const plans = new Map<string, PlanUpdateContent>();
    let hasPlanState = false;
    let legacyPlan: Extract<Progress, { kind: "tasks" }>["items"] | undefined;
    let thought: { id: string; text: string } | undefined;
    let thoughtIndex = 0;
    const settleThought = () => {
      if (thought) emit({ kind: "activity", id: thought.id, category: "thinking", title: "Thinking", detail: thought.text, completed: true });
      thought = undefined;
    };
    const publishPlans = () => {
      hasPlanState = true;
      emit({ kind: "tasks", items: [...(legacyPlan ?? []), ...[...plans.values()].flatMap(plan => plan.type === "items" ? plan.entries.map(entry => ({ text: entry.content, completed: entry.status === "completed" })) : [])] });
    };
    const publishMarkdown = (plan: PlanUpdateContent) => {
      if (plan.type === "markdown") emit({ kind: "activity", id: `plan:${plan.planId}`, category: "plan", title: "Plan", detail: plan.content, completed: false });
    };
    const tools = new Map<string, { completed?: boolean; outcome?: "success" | "failure"; detail?: string; title: string; toolKind?: string; category: "command" | "files" | "tool" | "search" }>();
    let connection: ClientConnection | undefined;
    let memory: MemoryAccess | undefined;
    let memoryServer: Awaited<ReturnType<typeof servePaceMemory>> | undefined;
    const emit = (event: Progress) => {
      if (phase !== "live") return;
      updateChain = updateChain.then(() => onProgress(event)).then(() => {}).catch(error => { failure ??= error; });
    };
    const settleMessage = () => {
      if (openMessageId === undefined) return;
      const text = messages.get(openMessageId) ?? "";
      if (text.trim()) emit({ kind: "message", id: openMessageId, text, completed: true });
      openMessageId = undefined;
    };
    const clientApp = client({ name: "pace" })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (phase === "done" || params.sessionId !== activeSessionId) return;
        const update = params.update;
        // Apply state even during replay. Only transcript events are gated by the live phase.
        if (update.sessionUpdate === "usage_update") {
          if (Number.isFinite(update.used) && Number.isFinite(update.size)) context = { tokens: update.used, windowTokens: update.size, model: route.model };
          return;
        }
        if (update.sessionUpdate === "plan") {
          legacyPlan = update.entries.map(entry => ({ text: entry.content, completed: entry.status === "completed" }));
          publishPlans();
          return;
        }
        if (update.sessionUpdate === "plan_update") {
          const prior = plans.get(update.plan.planId);
          plans.set(update.plan.planId, update.plan);
          if (prior?.type === "markdown" && update.plan.type !== "markdown") emit({ kind: "activity", id: `plan:${prior.planId}`, category: "plan", title: "Plan replaced", detail: "", completed: true });
          publishPlans();
          publishMarkdown(update.plan);
          return;
        }
        if (update.sessionUpdate === "plan_removed") {
          const prior = plans.get(update.planId);
          if (!plans.delete(update.planId)) return;
          publishPlans();
          if (prior?.type === "markdown") emit({ kind: "activity", id: `plan:${update.planId}`, category: "plan", title: "Plan removed", detail: "", completed: true });
          return;
        }
        if (update.sessionUpdate === "agent_message_chunk" && phase === "live" && update.content.type === "text") {
          settleThought();
          const id = update.messageId ?? `answer-${anonymousMessage}`;
          const started = openMessageId !== id;
          if (started) settleMessage();
          openMessageId = id;
          lastMessageId = id;
          messages.set(id, (messages.get(id) ?? "") + update.content.text);
          if (started) emit({ kind: "status", text: "Responding…" });
          emit({ kind: "message", id, text: messages.get(id)!, completed: false });
        } else if (update.sessionUpdate === "agent_thought_chunk" && phase === "live") {
          if (update.content.type !== "text") return;
          const id = update.messageId ? `thought:${update.messageId}` : thought?.id ?? `thought:${thoughtIndex++}`;
          if (thought?.id !== id) { settleThought(); settleMessage(); }
          thought = { id, text: (thought?.text ?? "") + update.content.text };
          emit({ kind: "activity", id, category: "thinking", title: "Thinking", detail: thought.text, completed: false });
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          settleThought();
          const prior = tools.get(update.toolCallId);
          const title = update.title ?? prior?.title ?? "Agent tool";
          const toolKind = update.kind ?? prior?.toolKind ?? "other";
          const hasDiff = update.content == null ? prior?.category === "files" : update.content.some(item => item.type === "diff");
          const category = hasDiff ? "files" : toolKind === "execute" ? "command" : ["edit", "delete", "move"].includes(toolKind) ? "files" : ["search", "fetch"].includes(toolKind) ? "search" : "tool";
          if (update.sessionUpdate === "tool_call") {
            // A tool starts after the preceding prose; commit it before printing tool output.
            settleMessage();
            anonymousMessage++;
          }
          const detail = update.content == null ? prior?.detail : acpToolDetail(update.content);
          const completed = update.status == null ? prior?.completed ?? false : update.status === "completed" || update.status === "failed";
          const outcome = update.status == null ? prior?.outcome : update.status === "failed" ? "failure" as const : update.status === "completed" ? "success" as const : undefined;
          tools.set(update.toolCallId, { title, toolKind, category, detail, completed, outcome });
          emit({ kind: "activity", id: update.toolCallId, category, title, toolKind, detail, completed, outcome });
        } else if (update.sessionUpdate === "compaction_update" && phase === "live") {
          if (update.status === "completed") onCompacted?.();
          emit({ kind: "status", text: `Agent context compaction: ${update.status ?? "unknown"}` });
        } else if (update.sessionUpdate === "notice") emit({ kind: "system", text: [update.title, update.description].filter(Boolean).join(" — ") });
      })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (phase !== "live" || params.sessionId !== activeSessionId || signal?.aborted) return { outcome: { outcome: "cancelled" } };
        settleThought();
        settleMessage();
        anonymousMessage++;
        return new Promise(resolve => {
          const finish = (decision: ApprovalDecision) => {
            if (!pending.delete(cancel)) return;
            const selected = typeof decision === "object" && decision.outcome === "selected" ? params.options.find(item => item.optionId === decision.optionId) : undefined;
            // ACP choices are explicit. Legacy accept/decline cannot choose an agent option.
            resolve({ outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } });
          };
          const cancel = () => finish({ outcome: "cancelled" }); pending.add(cancel);
          emit({ kind: "approval", id: `${turnId}:${params.toolCall.toolCallId}:${randomUUID()}`, command: params.toolCall.title || "Agent permission request", cwd: project, options: params.options.map(item => ({ ...item })), respond: finish });
        });
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
        if (phase !== "live" || params.mode !== "form" || (!("sessionId" in params) || params.sessionId !== activeSessionId) || signal?.aborted) return { action: "decline" };
        if (!isRecord(params.requestedSchema) || !isRecord(params.requestedSchema.properties)) return { action: "decline" };
        settleThought();
        settleMessage();
        anonymousMessage++;
        const properties: Record<string, Record<string, unknown>> = Object.fromEntries(Object.entries(params.requestedSchema.properties).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])));
        const required = Array.isArray(params.requestedSchema.required) ? params.requestedSchema.required : [];
        const questions: UserQuestion[] = Object.entries(properties).map(([id, field]) => {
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
        return new Promise(resolve => {
          const id = `${turnId}:question:${randomUUID()}`;
          const finish = (answers: UserAnswers) => {
            if (!pending.delete(cancel)) return;
            emit({ kind: "questionResolved", id });
            if (!Object.keys(answers).length) { resolve({ action: "cancel" }); return; }
            const content: Record<string, string | number | boolean | string[]> = {};
            for (const question of questions) {
              const answer = questionAnswer(question, answers[question.id]?.answers ?? []);
              if (answer.error) { resolve({ action: "decline" }); return; }
              if (answer.value !== undefined) content[question.id] = answer.value;
            }
            resolve({ action: "accept", content });
          };
          const cancel = () => finish({}); pending.add(cancel);
          emit({ kind: "question", id, message: params.message, questions, respond: finish });
        });
      });
    connection = clientApp.connect(ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>));
    const agent = connection.agent;
    const exited = new Promise<never>((_resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, sig) => reject(new Error(`ACP process exited (${code ?? sig ?? "unknown"})`)));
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
    const request = async <T>(value: Promise<T>, timeout = this.requestTimeout): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try { return await Promise.race([value, exited, aborted, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("ACP request timed out")), timeout); })]); }
      finally { if (timer) clearTimeout(timer); }
    };
    try {
      if (signal?.aborted) abort();
      if (child.pid) await onProgress({ kind: "process", pid: child.pid, worker: "acp" });
      const init = await request(agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false, plan: {}, elicitation: { form: {} }, session: { compaction: {}, notices: {} },
      } }));
      const mcpServers: McpServer[] = [];
      if (!memoryOptions?.disabled && memoryOptions?.scope) {
        if (init.agentCapabilities?.mcpCapabilities?.http) {
          memory = new MemoryAccess(memoryOptions.scope, undefined, signal);
          try { memoryServer = await servePaceMemory(memory); mcpServers.push(memoryServer.config); }
          catch (error) { await onProgress({ kind: "system", text: `Project memory unavailable: ${String(error)}` }); }
        } else await onProgress({ kind: "system", text: "This agent does not expose HTTP MCP; project memory is unavailable." });
      }
      let state: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null; sessionId?: string };
      if (threadId) {
        if (!init.agentCapabilities?.loadSession) throw new Error("This ACP agent cannot resume the selected session");
        phase = "load";
        state = await request(agent.request(methods.agent.session.load, { sessionId: threadId, cwd: project, mcpServers }));
        // Pinned adapters finish replay before resolving session/load; never use a settling sleep.
        phase = "setup";
      } else {
        state = await request(agent.request(methods.agent.session.new, { cwd: project, mcpServers }));
        activeSessionId = state.sessionId;
      }
      if (!activeSessionId) throw new Error("ACP agent did not return a session ID");
      const modeId = route.settings?.modeId ?? (route.settings?.profileId && this.identity.agent === "codex" ? `permission-profile:${route.settings.profileId}` : route.settings?.profileId);
      if (modeId) {
        if (!state.modes?.availableModes.some(item => item.id === modeId)) throw new Error(`ACP mode is unavailable: ${modeId}`);
        await request(agent.request(methods.agent.session.setMode, { sessionId: activeSessionId, modeId }));
      }
      let options = state.configOptions ?? [];
      const selected: Record<string, string> = { ...(route.settings?.options ?? {}), model: route.model! };
      if (route.effort) selected[this.identity.agent === "agy" ? "thought_level" : "reasoning_effort"] = route.effort;
      for (const [id, value] of Object.entries(selected)) {
        const option = options.find(item => item.id === id);
        if (!option || !configValues(option).some(item => item.value === value)) throw new Error(`ACP setting is unavailable: ${id}=${value}`);
        const updated = await request(agent.request(methods.agent.session.setConfigOption, { sessionId: activeSessionId, configId: id, value }));
        options = updated.configOptions;
      }
      if (!memoryOptions?.disabled && (memoryOptions?.recallQuery || !threadId)) {
        const preferences = globalMemoryPrompt(memoryOptions?.global);
        if (preferences) prompt += `\n\n${preferences}`;
        if (memory && memoryOptions?.recallQuery) {
          try { prompt += `\n\n${await memory.recall(memoryOptions.recallQuery, MEMORY_POLICY.recallBytes - Buffer.byteLength(preferences))}`; }
          catch (error) { await onProgress({ kind: "system", text: `Project memory degraded: ${String(error)}. Continuing without recall.` }); }
        }
      }
      const current = prompt.split("\n\nCurrent user request:\n").at(-1)!;
      const images = mode === "main" ? [...new Set([...current.matchAll(/\[Pace image: ([^\]\n]+\.(?:png|jpe?g|gif|webp))\]/g)].map(match => match[1]!))] : [];
      if (images.length && !init.agentCapabilities?.promptCapabilities?.image) throw new Error("This agent does not support image input");
      const content = [{ type: "text" as const, text: artifactPrompt(prompt, artifactDirectory) }, ...await Promise.all(images.map(async path => ({ type: "image" as const, data: (await readFile(path)).toString("base64"), mimeType: ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[extname(path).toLowerCase()] ?? "application/octet-stream") })))];
      await onProgress({ kind: "prompt", threadId: activeSessionId, input: content });
      phase = "live";
      if (hasPlanState) publishPlans();
      for (const plan of plans.values()) publishMarkdown(plan);
      emit({ kind: "thread", text: activeSessionId }); emit({ kind: "route", route });
      if (this.identity.agent === "codex") emit({ kind: "steering", steer: async value => {
        if (phase !== "live" || promptEnded) throw new SteeringNotInjectedError("Turn ended; instruction remains queued");
        const result = await request(agent.request("_session/steering", { sessionId: activeSessionId!, prompt: [{ type: "text", text: value }], _meta: { steering: { idleBehavior: "promptRequired" } } })) as { outcome?: string };
        if (result.outcome !== "injected") throw new SteeringNotInjectedError("Steering was not injected; instruction remains queued");
      } });
      if (this.identity.agent === "agy") emit({ kind: "steering", steer: async value => {
        if (phase !== "live" || promptEnded) throw new SteeringNotInjectedError("Turn ended; instruction remains queued");
        agySteered = true;
        const delivered = request(agent.request(methods.agent.session.prompt, { sessionId: activeSessionId!, prompt: [{ type: "text", text: value }] }), this.promptTimeout).then(response => {
          if (response.stopReason !== "end_turn") throw new Error("AGY did not confirm the steering prompt");
        });
        steering.add(delivered);
        try { await delivered; } finally { steering.delete(delivered); }
      } });
      const result = await request(agent.request(methods.agent.session.prompt, { sessionId: activeSessionId, prompt: content }), this.promptTimeout) as PromptResponse;
      promptEnded = true;
      await Promise.allSettled([...steering]);
      usage = acpUsage(result.usage);
      if (usage) emit({ kind: "usage", usage });
      await updateChain;
      if (signal?.aborted || result.stopReason === "cancelled") throw new Error("Agent turn cancelled");
      if (failure) throw failure;
      if (result.stopReason !== "end_turn") throw new Error(`ACP prompt stopped: ${result.stopReason}`);
      if (isRecord(result._meta) && result._meta.error) throw new Error("ACP agent reported a failed turn");
      settleThought();
      const final = lastMessageId ? messages.get(lastMessageId) ?? "" : "";
      settleMessage();
      await updateChain;
      return { result: final, completed: true, agentSession: ref(activeSessionId), threadId: activeSessionId, turnId, route, usage: agySteered ? undefined : usage, knownUsage: usage, usageComplete: !!usage && !agySteered, context };
    } catch (error) {
      if (phase === "live" && !failure) {
        settleThought();
        settleMessage();
        await updateChain;
      }
      throw new AgentRunError(String(error instanceof Error ? error.message : error), usage, context, { agentSession: activeSessionId ? ref(activeSessionId) : undefined, threadId: activeSessionId, turnId, route, knownUsage: usage, usageComplete: false });
    } finally {
      phase = "done";
      for (const cancel of [...pending]) cancel();
      signal?.removeEventListener("abort", abort);
      if (abortTimer) clearTimeout(abortTimer);
      connection.close();
      try { await stopAcp(child, signal?.aborted ?? false); }
      finally { await Promise.allSettled([memoryServer?.close(), memory?.close()]); release(); }
    }
  }
}
