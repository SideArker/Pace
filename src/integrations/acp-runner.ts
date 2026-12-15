import { Readable, Writable } from "node:stream";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { randomUUID } from "node:crypto";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk/unstable";
import type { ClientConnection, PromptResponse, SessionConfigOption, SessionModeState, SessionConfigSelectOption, McpServer, PlanUpdateContent, SessionNotification, ToolCallUpdate, ContentBlock } from "@agentclientprotocol/sdk/unstable";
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
import { acpContentText, acpToolPresentation } from "./acp-content.js";

import { applyAcpState, newAcpState, patchAcp, acpSummary } from "./acp-state.js";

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
    let status = "unknown";
    let compactionError: string | null | undefined;
    try {
      const result = await this.execute("/compact", project, route, threadId, progress, signal, "main", undefined, undefined, undefined, { disabled: true }, (value, error) => { status = value; compactionError = error; });
      return { ...result, threadId, route, usageComplete: result.usageComplete ?? false, durationMs: Math.round(performance.now() - started), outcome: status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed", ...(status !== "completed" ? { error: compactionError ?? "ACP did not confirm compaction completion" } : {}) };
    } catch (error) {
      const failure = error instanceof AgentRunError ? error : undefined;
      return { threadId, route, agentSession: { ...this.identity, id: threadId }, durationMs: Math.round(performance.now() - started), outcome: signal?.aborted ? "cancelled" : "failed", error: String(error), knownUsage: failure?.accounting?.knownUsage, usageComplete: false };
    }
  }

  run(...args: Parameters<AgentRunner["run"]>): Promise<Execution> { return this.execute(...args); }

  private async execute(prompt: string, project: string, route: Route, threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal, mode: RunnerMode = "main",
    _artifactWritableRoots?: string[], _approvalMode?: import("../shared/types.js").ApprovalMode, artifactDirectory?: string,
    memoryOptions?: Parameters<AgentRunner["run"]>[10], onCompacted?: (status: string, error?: string | null) => void): Promise<Execution> {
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
    const messageContent = new Map<string, ContentBlock[]>();
    const initialUpdates: SessionNotification[] = [];
    const setupEvents: Progress[] = [];
    const sessionStates = new Map<string, ReturnType<typeof newAcpState>>();
    const childOwners = new Map<string, string>();
    const childTools = new Map<string, ToolCallUpdate>();
    const childText = new Map<string, string>();
    const childContent = new Map<string, ContentBlock[]>();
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
      if (phase === "live") emit({ kind: "system", text });
      else if (phase !== "done") diagnostics.push(text);
    };
    const pending = new Set<() => void>();
    let anonymousMessage = 0;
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
      emit({ kind: "tasks", items: [...(legacyPlan ?? []), ...[...plans.values()].flatMap(plan => plan.type === "items" ? plan.entries.map(entry => ({ text: entry.content, completed: entry.status === "completed" })) : [])] });
    };
    const publishMarkdown = (plan: PlanUpdateContent) => {
      if (plan.type === "markdown") emit({ kind: "activity", id: `plan:${plan.planId}`, category: "plan", title: "Plan", detail: plan.content, completed: false });
    };
    const toolData = new Map<string, ToolCallUpdate>();
    const tools = new Map<string, { completed?: boolean; outcome?: "success" | "failure"; detail?: string; title: string; toolKind?: string; category: "command" | "files" | "tool" | "search" }>();
    let connection: ClientConnection | undefined;
    let memory: MemoryAccess | undefined;
    let memoryServer: Awaited<ReturnType<typeof servePaceMemory>> | undefined;
    const emit = (event: Progress) => {
      if (phase !== "live") { if (phase === "setup" && !threadId && event.kind !== "acpState") setupEvents.push(event); return; }
      updateChain = updateChain.then(() => onProgress(event)).then(() => {}).catch(error => { failure ??= error; });
    };
    const emitConnection = (event: Progress) => {
      if (phase === "live") emit(event);
      else if (phase !== "done") setupEvents.push(event);
    };
    const settleMessage = () => {
      if (openMessageId === undefined) return;
      const text = messages.get(openMessageId) ?? "";
      if (text.trim()) emit({ kind: "message", id: openMessageId, text, content: messageContent.get(openMessageId), completed: true });
      openMessageId = undefined;
    };
    const handleUpdate = (params: SessionNotification) => {
        if (phase === "done") return;
        if (!activeSessionId) { initialUpdates.push(params); return; }
        if (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId)) { diagnostic("session/update", "unknown session"); return; }
        const update = params.update;
        const state = sessionState(params.sessionId);
        if (update.sessionUpdate === "subagent_update") {
          const owner = childOwners.get(update.sessionId);
          if (update.sessionId === activeSessionId || (owner && owner !== params.sessionId)) { diagnostic("subagent_update", "invalid ownership"); return; }
          childOwners.set(update.sessionId, params.sessionId);
        }
        if (applyAcpState(state, update)) {
          emit({ kind: "acpState", sessionId: params.sessionId, state: structuredClone(state) });
          if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
            const item = state.compactions[update.compactionId]!;
            if (params.sessionId === activeSessionId && phase === "live" && update.sessionUpdate === "compaction_update") onCompacted?.(item.status, item.error);
            emit({ kind: "activity", id: `${params.sessionId}:compaction:${item.compactionId}`, category: "tool", title: `Context compaction: ${item.status}`, detail: [acpSummary(item.summary), item.error].filter(Boolean).join("\n"), data: item, completed: ["completed", "failed", "cancelled"].includes(item.status), outcome: item.status === "completed" ? "success" : ["failed", "cancelled"].includes(item.status) ? "failure" : undefined });
          } else if (update.sessionUpdate === "session_message" || update.sessionUpdate === "session_message_chunk") {
            const item = state.messages[update.messageId]!;
            emit({ kind: "activity", id: `${params.sessionId}:communication:${item.messageId}`, category: "tool", title: `${item.senderSessionId ?? "Session"} → ${item.recipientSessionId ?? "Session"}`, detail: acpSummary(item.content), data: item, completed: false });
          } else if (update.sessionUpdate === "subagent_update") {
            const item = state.subagents[update.sessionId]!;
            emit({ kind: "activity", id: `subagent:${item.sessionId}`, category: "tool", title: item.title ?? `Subagent ${item.sessionId}`, detail: [item.description, item.state ? JSON.stringify(item.state) : undefined].filter(Boolean).join("\n"), data: item, completed: false });
          } else if (update.sessionUpdate === "available_commands_update") {
            emit({ kind: "activity", id: `${params.sessionId}:commands`, category: "tool", title: "Agent commands", detail: state.commands!.map(command => `/${command.name}${command.input ? ` ${JSON.stringify(command.input)}` : ""} — ${command.description}`).join("\n"), completed: true });
          }
          if (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update") emit({ kind: "activity", id: `${params.sessionId}:configuration`, category: "tool", title: "Agent configuration", detail: [state.currentModeId ? `Mode: ${state.currentModeId}` : "", ...(state.configOptions ?? []).map(option => `${option.name}: ${option.currentValue}`)].filter(Boolean).join("\n"), completed: true });
          return;
        }
        if (params.sessionId !== activeSessionId) {
          const key = `${params.sessionId}:${"toolCallId" in update ? "tool" : update.sessionUpdate}:${"toolCallId" in update ? update.toolCallId : "messageId" in update ? update.messageId ?? update.sessionUpdate : update.sessionUpdate}`;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            const tool = patchAcp(childTools.get(key), update); childTools.set(key, tool);
            emit({ kind: "activity", id: key, category: "tool", title: `[${params.sessionId}] ${tool.title ?? "Agent tool"}`, toolKind: tool.kind ?? undefined, detail: acpToolPresentation(tool), data: tool, completed: tool.status === "completed" || tool.status === "failed", outcome: tool.status === "failed" ? "failure" : tool.status === "completed" ? "success" : undefined });
          } else if (["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"].includes(update.sessionUpdate) && "content" in update) {
            const text = (childText.get(key) ?? "") + acpContentText(update.content as ContentBlock); childText.set(key, text);
            childContent.set(key, [...childContent.get(key) ?? [], update.content as ContentBlock]);
            emit({ kind: "activity", id: key, category: update.sessionUpdate === "agent_thought_chunk" ? "thinking" : "tool", title: `[${params.sessionId}] ${update.sessionUpdate}`, detail: text, data: { ...update, content: childContent.get(key) }, completed: false });
          } else if (["plan", "plan_update", "plan_removed", "usage_update"].includes(update.sessionUpdate)) {
            emit({ kind: "activity", id: `${params.sessionId}:${"planId" in update ? update.planId : "plan" in update ? update.plan.planId : update.sessionUpdate}`, category: update.sessionUpdate === "usage_update" ? "tool" : "plan", title: `[${params.sessionId}] ${update.sessionUpdate}`, detail: JSON.stringify(update, null, 2), data: update, completed: update.sessionUpdate === "plan_removed" || update.sessionUpdate === "usage_update" });
          } else if (update.sessionUpdate === "notice") emit({ kind: "system", text: `[${params.sessionId}] ${update.title} ${update.description ?? ""}` });
          else diagnostic(update.sessionUpdate);
          return;
        }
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
        if (update.sessionUpdate === "agent_message_chunk" && (phase === "live" || (phase === "setup" && !threadId))) {
          settleThought();
          const id = update.messageId ?? `answer-${anonymousMessage}`;
          const started = openMessageId !== id;
          if (started) settleMessage();
          openMessageId = id;
          lastMessageId = id;
          messageContent.set(id, [...messageContent.get(id) ?? [], update.content]);
          messages.set(id, (messages.get(id) ?? "") + acpContentText(update.content));
          if (started) emit({ kind: "status", text: "Responding…" });
          emit({ kind: "message", id, text: messages.get(id)!, content: messageContent.get(id), completed: false });
        } else if (update.sessionUpdate === "agent_thought_chunk" && (phase === "live" || (phase === "setup" && !threadId))) {
          const id = update.messageId ? `thought:${update.messageId}` : thought?.id ?? `thought:${thoughtIndex++}`;
          if (thought?.id !== id) { settleThought(); settleMessage(); }
          thought = { id, text: (thought?.text ?? "") + acpContentText(update.content), content: [...thought?.content ?? [], update.content] };
          emit({ kind: "activity", id, category: "thinking", title: "Thinking", detail: thought.text, data: { content: thought.content }, completed: false });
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
          const data = patchAcp(toolData.get(update.toolCallId), Object.fromEntries(Object.entries(update).filter(([key, value]) => value !== null || !["kind", "status", "title", "content", "locations"].includes(key))) as ToolCallUpdate);
          toolData.set(update.toolCallId, data);
          const detail = acpToolPresentation(data);
          const completed = update.status == null ? prior?.completed ?? false : update.status === "completed" || update.status === "failed";
          const outcome = update.status == null ? prior?.outcome : update.status === "failed" ? "failure" as const : update.status === "completed" ? "success" as const : undefined;
          tools.set(update.toolCallId, { title, toolKind, category, detail, completed, outcome });
          emit({ kind: "activity", id: update.toolCallId, category, title, toolKind, detail, data, completed, outcome });
        } else if (update.sessionUpdate === "notice") emit({ kind: "system", text: [update.title, update.description].filter(Boolean).join(" — ") });
        else if (update.sessionUpdate === "user_message_chunk") {
          if (phase === "live") {
            const id = `user:${update.messageId ?? "message"}`;
            const text = (childText.get(id) ?? "") + acpContentText(update.content); childText.set(id, text);
            childContent.set(id, [...childContent.get(id) ?? [], update.content]);
            emit({ kind: "activity", id, category: "tool", title: "Agent user message", detail: text, data: { ...update, content: childContent.get(id) }, completed: true });
          }
        } else if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") diagnostic(update.sessionUpdate);
      };
    const clientApp = client({ name: "pace" })
      .onNotification(methods.client.session.update, ({ params }) => handleUpdate(params))
      .onNotification(methods.client.elicitation.complete, ({ params }) => { emitConnection({ kind: "system", text: `Agent elicitation completed: ${params.elicitationId}` }); })
      .onNotification(methods.client.auth.statusUpdate, ({ params }) => {
        const known = ["authenticated", "unauthenticated", "not_required"].includes(params.state) ? params.state : "unknown";
        emitConnection({ kind: "system", text: `Agent authentication: ${known}${known === "unauthenticated" ? ". Open /agents to sign in." : ""}` });
      })
      .onNotification("*", ({ method }) => { diagnostic(method); })
      .onRequest("*", ({ method }) => { diagnostic(method); throw RequestError.methodNotFound(method); })
      .onRequest(methods.client.session.requestPermission, async ({ params }) => {
        if (phase !== "live" || (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId)) || signal?.aborted) return { outcome: { outcome: "cancelled" } };
        handleUpdate({ sessionId: params.sessionId, update: { ...params.toolCall, sessionUpdate: "tool_call_update" } });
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
          emit({ kind: "approval", id: `${turnId}:${params.toolCall.toolCallId}:${randomUUID()}`, command: params.toolCall.title || "Agent permission request", toolCall: params.toolCall, reason: acpToolPresentation(params.toolCall), cwd: sessionDirectory(params.sessionId), options: params.options.map(item => ({ ...item })), respond: finish });
        });
      })
      .onRequest(methods.client.elicitation.create, async ({ params }) => {
        if (phase !== "live" || params.mode !== "form" || (!("sessionId" in params) || typeof params.sessionId !== "string" || (params.sessionId !== activeSessionId && !childOwners.has(params.sessionId))) || signal?.aborted) return { action: "decline" };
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
        fs: { readTextFile: false, writeTextFile: false }, terminal: false, plan: {}, subagents: {}, elicitation: { form: {} }, session: { compaction: {}, notices: {}, cursors: {} },
      } }));
      if (init.agentCapabilities?.auth?.status) {
        const auth = await request(agent.request(methods.agent.auth.status, {}));
        if (auth.state === "unauthenticated") throw new Error("Agent authentication required. Open /agents to sign in.");
      }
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
      for (const initial of initialUpdates.splice(0)) handleUpdate(initial);
      const initialState = sessionState(activeSessionId);
      initialState.configOptions ??= state.configOptions ?? [];
      initialState.currentModeId ??= state.modes?.currentModeId;
      const modeId = route.settings?.modeId ?? (route.settings?.profileId && this.identity.agent === "codex" ? `permission-profile:${route.settings.profileId}` : route.settings?.profileId);
      if (modeId) {
        if (!state.modes?.availableModes.some(item => item.id === modeId)) throw new Error(`ACP mode is unavailable: ${modeId}`);
        await request(agent.request(methods.agent.session.setMode, { sessionId: activeSessionId, modeId }));
        initialState.currentModeId = modeId;
      }
      let options = initialState.configOptions ?? [];
      const selected: Record<string, string> = { ...(route.settings?.options ?? {}), model: route.model! };
      if (route.effort) selected[this.identity.agent === "agy" ? "thought_level" : "reasoning_effort"] = route.effort;
      for (const [id, value] of Object.entries(selected)) {
        const option = options.find(item => item.id === id);
        if (!option || !configValues(option).some(item => item.value === value)) throw new Error(`ACP setting is unavailable: ${id}=${value}`);
        const updated = await request(agent.request(methods.agent.session.setConfigOption, { sessionId: activeSessionId, configId: id, value }));
        options = updated.configOptions;
        initialState.configOptions = options;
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
      const audio = mode === "main" ? [...new Set([...current.matchAll(/\[Pace audio: ([^\]\n]+)\]/g)].map(match => match[1]!))] : [];
      if (audio.length && !init.agentCapabilities?.promptCapabilities?.audio) throw new Error("This agent does not support audio input");
      const resources = mode === "main" ? [...new Set([...current.matchAll(/\[Pace resource: ([^\]\n]+)\]/g)].map(match => match[1]!))] : [];
      const content: ContentBlock[] = [{ type: "text", text: artifactPrompt(prompt, artifactDirectory) }, ...await Promise.all(images.map(async path => ({ type: "image" as const, data: (await readFile(path)).toString("base64"), mimeType: ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[extname(path).toLowerCase()] ?? "application/octet-stream") }))),
        ...await Promise.all(audio.map(async path => ({ type: "audio" as const, data: (await readFile(path)).toString("base64"), mimeType: ({ ".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".flac": "audio/flac", ".m4a": "audio/mp4" }[extname(path).toLowerCase()] ?? "application/octet-stream") }))),
        ...resources.map(uri => ({ type: "resource_link" as const, uri: new URL(uri).href, name: uri }))];
      await onProgress({ kind: "prompt", threadId: activeSessionId, input: content });
      phase = "live";
      emit({ kind: "thread", text: activeSessionId }); emit({ kind: "route", route });
      for (const text of diagnostics.splice(0)) emit({ kind: "system", text });
      for (const event of setupEvents.splice(0)) emit(event);
      for (const [sessionId, snapshot] of sessionStates) emit({ kind: "acpState", sessionId, state: structuredClone(snapshot) });
      if (threadId && hasPlanState) publishPlans();
      if (threadId) for (const plan of plans.values()) publishMarkdown(plan);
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
