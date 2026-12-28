import { sameAgent } from "../shared/config.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { Config, ImageAttachment, ManualWorkflow, QueuedOperation, Route, Session, WorkflowShape } from "../shared/types.js";
import { validImageAttachment } from "../shared/attachments.js";
import { newSession, type PaceStore } from "./sessions.js";
import { artifactPath, resolveArtifactId } from "./system/artifacts.js";
import { executePlanPrompt, tryReadPlanFile } from "./orchestrator-helpers.js";

export function operation(value: string | QueuedOperation, sessionId: string, taskId?: string, attachments?: readonly ImageAttachment[]): QueuedOperation {
  if (typeof value === "string") {
    return {
      id: randomUUID(),
      text: value,
      sessionId,
      taskId,
      role: "main",
      ...(attachments?.length ? { attachments: attachments.map(item => ({ ...item })) } : {}),
    };
  }
  return {
    ...value,
    ...(value.attachments?.length ? { attachments: value.attachments.map(item => ({ ...item })) } : {}),
  };
}
export function validOperation(value: unknown): value is QueuedOperation {
  if (!value || typeof value !== "object") return false;
  const item = value as QueuedOperation;
  return typeof item.id === "string" && /^[0-9a-f-]{36}$/i.test(item.id) && typeof item.text === "string" &&
    typeof item.sessionId === "string" && /^[0-9a-f-]{36}$/i.test(item.sessionId) &&
    (item.taskId === undefined || typeof item.taskId === "string") &&
    (item.sourceSideId === undefined || typeof item.sourceSideId === "string") &&
    (item.attachments === undefined || (Array.isArray(item.attachments) && item.attachments.every(validImageAttachment))) &&
    ["main", "scout", "verifier", "aside", "status"].includes(item.role) &&
    item.role === (item.intent === "verify_plan" || item.intent === "continue_verify" ? "verifier" : item.intent === "aside" ? "aside" : "main") &&
    (item.intent === undefined || ["verify_plan", "execute_plan", "revise_plan", "continue_verify", "aside", "adopt_side"].includes(item.intent));
}
export function validateOperationTarget(session: Session, item: QueuedOperation): void {
  if (item.sessionId === session.id) {
    if (item.taskId && item.taskId !== session.activeTask?.id) throw new Error("Queued operation belongs to another task; resolve its original target");
    return;
  }
  const source = session.executionSource;
  if (item.intent !== "execute_plan" || item.sessionId !== source?.sessionId ||
      (item.taskId && item.taskId !== source.taskId) || (source.operationId && item.id !== source.operationId))
    throw new Error("Queued operation belongs to another session");
}
/** Explicit user selections update task ownership without interpreting user prose. */
export function manualSelection(source: Session, selection: Route | ManualWorkflow): Session {
  const session = structuredClone(source);
  session.routingMode = "manual";
  let choice: string;
  if ("shape" in selection) {
    session.manualWorkflow = selection;
    const shape: WorkflowShape = selection.shape === "scout_plan_execute" ? "scout_plan" : ["plan_execute", "plan_verify"].includes(selection.shape) ? "plan" : selection.shape as WorkflowShape;
    if (session.activeTask) session.activeTask.workflow = {
      version: 1, generation: (source.activeTask?.workflow?.generation ?? 0) + 1, shape,
      stage: shape === "scout" || shape === "scout_plan" ? "scout" : shape === "plan" ? "plan" : "final", source: "user",
    };
    choice = shape;
  } else {
    if (!sameAgent(session.route, selection)) {
      // Preserve the previous harness in the registry; the next invocation
      // selects the target session and synchronizes its missing public work.
      session.checkpoint = undefined;
    }
    session.route = { ...selection }; session.manualWorkflow = undefined;
    if (session.activeTask?.workflow) { session.activeTask.workflow.mainRoute = { ...selection }; session.activeTask.workflow.source = "user"; }
    choice = `${selection.model ?? "default"}:${selection.effort ?? "default"}`;
  }
  session.controlDecisions = [...(session.controlDecisions ?? []), { id: randomUUID(), taskId: session.activeTask?.id, stage: session.activeTask?.workflow?.stage, role: "main", objective: "shape" in selection ? "manual workflow" : "manual route", choice, confidence: 1, probabilities: { [choice]: 1 }, durationMs: 0, at: new Date().toISOString(), source: "user", contextAction: "continue" }];
  return session;
}
/** Persist routing intent against the latest revision, rather than a mutable UI snapshot. */
export async function saveRoutingSelection(
  store: PaceStore, source: Session, selection: Route | ManualWorkflow | "auto",
  activate: boolean | (() => boolean) = true,
): Promise<Session> {
  // Startup conversations stay in memory until their first persisted action.
  if (!source.revision) await store.saveChanges(source, activate);
  return store.updateIdle(source, latest => {
    if (latest.attempts?.some(attempt => attempt.status === "running" &&
      (attempt.role === "main" || attempt.role === "scout" || attempt.role === "verifier" ||
        (attempt.role === "status" && ["checkpoint", "native_compaction"].includes(attempt.stage)))))
      throw new Error("Wait for the current turn to finish before changing routing.");
    if (selection === "auto") {
      latest.routingMode = "auto";
      latest.manualWorkflow = undefined;
    } else {
      Object.assign(latest, manualSelection(latest, selection));
    }
  }, activate);
}
/** Persist an ACP's native mode without changing the user's route or workflow policy. */
export async function saveNativeModeSelection(
  store: PaceStore, source: Session, modeId: string | undefined,
  activate: boolean | (() => boolean) = true,
): Promise<Session> {
  if (!source.revision) await store.saveChanges(source, activate);
  return store.updateIdle(source, latest => {
    const applyMode = (route: Route | undefined): Route | undefined => {
      if (!route || !sameAgent(route, latest.route)) return route;
      const settings = { ...route.settings };
      if (modeId) settings.modeId = modeId; else delete settings.modeId;
      return { ...route, ...(Object.keys(settings).length ? { settings } : { settings: undefined }) };
    };
    latest.route = applyMode(latest.route)!;
    if (latest.verifier) latest.verifier = { ...latest.verifier, route: applyMode(latest.verifier.route)! };
    if (latest.manualWorkflow) {
      const routes = { ...latest.manualWorkflow.routes };
      for (const stage of ["scout", "plan", "final"] as const) {
        const selected = routes[stage];
        if (selected && selected !== "vex") routes[stage] = applyMode(selected);
      }
      latest.manualWorkflow = { ...latest.manualWorkflow, routes };
    }
    if (latest.activeTask?.workflow?.mainRoute)
      latest.activeTask.workflow.mainRoute = applyMode(latest.activeTask.workflow.mainRoute);
  }, activate);
}
export async function currentPlan(store: PaceStore, source: Session): Promise<string | undefined> {
  if (source.planArtifact) return readFile(artifactPath(store, source, source.planArtifact), "utf8");
  return source.plan;
}
export function isExplicitPlanReference(token: string): boolean {
  const value = token.trim();
  if (!value) return false;
  return /^a-[a-f0-9]{4,8}$/i.test(value)
    || /\.md$/i.test(value)
    || isAbsolute(value)
    || /^(?:\.\.?[/\\]|artifacts[/\\]|\.pace[/\\]artifacts[/\\])/.test(value);
}

export async function preparePlanExecution(
  store: PaceStore,
  source: Session,
  config: Config,
  argument?: string,
  operationId?: string,
  options?: { explicitTarget?: boolean },
) {
  if (operationId) {
    const existing = (await store.list(source.projectPath)).find(item => item.executionSource?.sessionId === source.id && item.executionSource.operationId === operationId);
    if (existing) return { session: existing, prompt: existing.executionSource!.prompt ?? executePlanPrompt(existing.executionSource!.plan), completed: existing.turns.some(turn => turn.operation?.id === operationId && !turn.failed) };
  }
  let plan: string | undefined;
  let artifact = source.planArtifact;
  let extra: string | undefined;
  if (argument?.trim()) {
    const text = argument.trim();
    const parts = text.split(/\s+/);
    if (/^a-/i.test(parts[0]!)) {
      artifact = await resolveArtifactId(store, source, parts[0]!);
      plan = await readFile(artifact, "utf8");
      extra = parts.slice(1).join(" ");
    } else {
      const whole = tryReadPlanFile(text, source.projectPath);
      const first = whole ?? tryReadPlanFile(parts[0]!, source.projectPath);
      if (first) {
        plan = first.content;
        artifact = first.path;
        extra = whole ? undefined : parts.slice(1).join(" ");
      } else if (options?.explicitTarget || isExplicitPlanReference(parts[0]!)) {
        throw new Error(`Selected plan artifact not found or unreadable: ${parts[0]!}`);
      } else {
        extra = text;
      }
    }
  } else if (options?.explicitTarget) {
    throw new Error("Selected plan artifact is no longer available.");
  }
  if (plan === undefined) plan = await currentPlan(store, source);
  if (!plan?.trim()) throw new Error("No plan found to execute. Provide a plan file or create one with /plan.");
  const session = newSession(source.projectPath, source.routingMode, "normal", config.autoLaunchSkills);
  if (source.routingMode === "manual") { session.route = structuredClone(source.route); session.manualWorkflow = source.manualWorkflow ? { shape: source.manualWorkflow.shape === "scout" || source.manualWorkflow.shape === "scout_plan" ? "scout" : "single", routes: structuredClone(source.manualWorkflow.routes) } : undefined; }
  session.title = artifact ? `Exec: ${basename(artifact)}` : `Exec: ${source.title ?? "Plan Execution"}`;
  const prompt = executePlanPrompt(plan) + (extra ? `\n\nAdditional user instructions:\n${extra}` : "");
  session.executionSource = { sessionId: source.id, taskId: source.activeTask?.id, artifact, plan, prompt, ...(operationId ? { operationId } : {}) };
  await store.saveChanges(session);
  return { session, prompt, completed: false };
}
/** Legacy records remain inspectable, but can never become ordinary prompts or executable work. */
export function retiredOperation(value: string | { text?: string; prompt?: string; intent?: import("../shared/types.js").OperationIntent; sourceSideId?: string; operation?: QueuedOperation } | undefined): string | undefined {
  if (!value) return;
  const text = typeof value === "string" ? value : value.text ?? value.prompt ?? "";
  if (typeof value !== "string" && (value.intent === "adopt_side" || value.sourceSideId || retiredOperation(value.operation))) return "Unsupported command: /adopt is retired. Remove this blocked operation.";
  if (/^\s*\/adopt(?:\s|$)/i.test(text)) return "Unsupported command: /adopt is retired.";
  if ((typeof value !== "string" && value.intent === "aside") || /^\s*\/btw(?:\s|$)/i.test(text)) return "Unsupported command: /btw is currently unavailable while side answers are being redesigned.";
  if (/^\s*\/trust(?:\s|$)/i.test(text)) return "Unsupported command: /trust is retired. Request Approval writes only to the project and conversation artifacts.";
}
