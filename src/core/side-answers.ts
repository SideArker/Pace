import { automaticModels, validRoute } from "../shared/config.js";
import { filterModelsByUsage, type AgentUsage } from "../integrations/usage.js";
import { randomUUID } from "node:crypto";
import type { Config, Session } from "../shared/types.js";
import type { Progress } from "./agent.js";
import type { Orchestrator, TurnOutcome, RoutingRecord } from "./orchestrator.js";
import { loadRoutingPrompts } from "./routing/routing-prompts.js";
import { stageRequest } from "./vex/requests.js";
import { chosenRoute } from "./routing/router.js";
import { chooseDecision, decisionAudit } from "./vex/decisions.js";
import { durableRunner, requiredSave, TransitionSaveError } from "./task-execution.js";
import { costForUsage } from "./routing/pricing.js";

const SIDE_TEXT_LIMIT = 1_000;
const SIDE_SNAPSHOT_OMISSION = "\n[Older or excess context omitted; full record remains in Pace.]\n";

function sideExcerpt(value: string | undefined, limit = SIDE_TEXT_LIMIT): string | undefined {
  if (value === undefined || value.length <= limit) return value;
  const available = Math.max(0, limit - SIDE_SNAPSHOT_OMISSION.length);
  const head = Math.ceil(available * 0.7);
  return `${value.slice(0, head)}${SIDE_SNAPSHOT_OMISSION}${value.slice(-(available - head))}`;
}

function relevantActivity(question: string, session: Session): { attemptId: string; text: string }[] {
  const terms = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])
    .filter(term => !["what", "when", "where", "which", "about", "from", "with", "that", "this", "were", "have", "show", "tell", "does"].includes(term)))];
  if (!terms.length) return [];
  const matches = (session.attempts ?? []).filter(attempt => attempt.taskId === session.activeTask?.id)
    .flatMap(attempt => attempt.observations.filter(observation => observation.kind === "activity" && observation.text)
      .map(observation => {
        const value = observation.text!;
        const lower = value.toLowerCase();
        const hits = terms.filter(term => lower.includes(term));
        if (!hits.length) return undefined;
        const at = lower.indexOf(hits[0]!);
        return { attemptId: attempt.id, score: hits.length, text: sideExcerpt(value.slice(Math.max(0, at - 250), at + 850), 1_100)! };
      }).filter((item): item is { attemptId: string; score: number; text: string } => !!item));
  return matches.sort((a, b) => b.score - a.score).slice(0, 8).map(({ attemptId, text }) => ({ attemptId, text }));
}

/** Build a small model-facing view; the saved Pace session remains the full record. */
export function buildAsidePrompt(question: string, session: Session, instruction: string, snapshotAt: string): string {
  const task = session.activeTask;
  const snapshot = {
    snapshotAt,
    scope: "Recent conversation and execution evidence, plus relevant saved activity from the active task; this is not the full Pace or Codex history.",
    omitted: "Other older turns and observations remain in Pace but are omitted here to keep this request bounded.",
    turns: session.turns.slice(-5).map(turn => ({
      at: turn.at, intent: turn.intent,
      prompt: sideExcerpt(turn.displayPrompt ?? turn.prompt, 1_500),
      result: sideExcerpt(turn.result, 2_000),
    })),
    task: task ? {
      id: task.id,
      originalRequest: sideExcerpt(task.originalRequest, 3_000),
      instructions: task.instructions.slice(-6).map(item => sideExcerpt(item, 800)),
      latestOutcome: sideExcerpt(task.latestOutcome, 2_500),
      criteria: task.criteria?.slice(0, 8).map(item => ({ ...item, text: sideExcerpt(item.text, 500) })),
      constraints: task.constraints?.slice(0, 8).map(item => sideExcerpt(item, 500)),
      workflow: task.workflow ? { shape: task.workflow.shape, stage: task.workflow.stage, status: task.workflow.status } : undefined,
    } : undefined,
    tasks: (session.tasks ?? []).slice(-10).map(item => ({ ...item, text: sideExcerpt(item.text, 500) })),
    attempts: (session.attempts ?? []).filter(item => item.taskId === task?.id).slice(-4).map(item => ({
      id: item.id, role: item.role, stage: item.stage, status: item.status,
      result: sideExcerpt(item.result, 1_500), error: sideExcerpt(item.error, 800),
      observations: item.observations.slice(-5).map(observation => observation.kind === "activity"
        ? { kind: observation.kind, text: sideExcerpt(observation.text, 700) }
        : observation.kind === "tasks"
          ? { kind: observation.kind, items: observation.items?.slice(-8).map(entry => ({ ...entry, text: sideExcerpt(entry.text, 300) })) }
          : observation.kind === "artifacts"
            ? { kind: observation.kind, paths: observation.paths?.slice(-12) }
            : { kind: observation.kind, text: sideExcerpt(observation.text, 700) }),
    })),
    relevantActivity: relevantActivity(question, session),
  };
  return `${instruction}\n\nContext snapshot:\n${JSON.stringify(snapshot)}\n\nUser side question:\n${question}`;
}

/** Separate read-only context snapshot; never transfers ownership of the main task. */
export async function runAside(orchestrator: Orchestrator, question: string, source: Session, config: Config, progress: (event: Progress) => void, signal?: AbortSignal, activate: boolean | (() => boolean) = true, usageProviders?: readonly AgentUsage[]): Promise<TurnOutcome> {
  if (!question.trim()) throw new Error("Type /btw <question> to ask a side question.");
  await requiredSave(orchestrator.store, source, activate);
  const session = structuredClone(source);
  const snapshotAt = new Date().toISOString();
  const prompts = loadRoutingPrompts(orchestrator.store.baseDir);
  const enabled = session.routingMode === "auto" ? automaticModels(config.models) : config.models.filter(model => model.enabled !== false);
  if (!enabled.length) throw new Error("No allowed route is available for a side answer.");
  const { models: available } = session.routingMode === "auto"
    ? filterModelsByUsage(enabled, usageProviders)
    : { models: enabled };
  const request = stageRequest(question, session.turns, available, prompts.side.objective, undefined, available, prompts, { activeTask: session.activeTask, previousRoute: session.route, hasCodexThread: !!session.threadId }, usageProviders);
  const started = performance.now();
  const routing: RoutingRecord[] = [];
  const selected = session.routingMode === "manual" ? { ok: true as const, value: session.route } : await chooseDecision({
    vex: orchestrator.vex, request, signal, prompts,
    accept: async (decision, attempt, details) => {
      const route = chosenRoute(decision.choice, available);
      routing.push({ objective: prompts.side.objective, ...decision, attempts: attempt });
      session.controlDecisions = [...(session.controlDecisions ?? []), { ...decisionAudit(started, attempt, decision, undefined, details), taskId: session.activeTask?.id, role: "aside", stage: "aside", objective: prompts.side.objective, at: snapshotAt }];
      await requiredSave(orchestrator.store, session, activate);
      return route;
    },
  });
  if (session.routingMode === "manual" && (session.route.selection === "vex" || !validRoute(session.route, enabled))) throw new Error("Choose a concrete enabled manual route before /btw");
  let route;
  if (!selected.ok) {
    session.controlDecisions = [...(session.controlDecisions ?? []), { ...decisionAudit(started, selected.details.requestAttempts.length, undefined, selected.failure, selected.details), taskId: session.activeTask?.id, role: "aside", stage: "aside", objective: prompts.side.objective, at: snapshotAt }];
    await requiredSave(orchestrator.store, session, activate);
    if (!/HTTP 403\b/.test(String(selected.failure))) {
      await requiredSave(orchestrator.store, source, activate);
      throw new Error(`Vex could not choose a side route after two attempts: ${String(selected.failure)}`);
    }
    const fallback = [config.defaultRoute, session.route].find(route =>
      route.agent === session.route.agent && route.backend === session.route.backend && validRoute(route, enabled));
    if (!fallback) throw new Error("Vex could not choose a side route, and no same-provider configured route is available.");
    route = fallback;
    session.controlDecisions.push({ id: randomUUID(), source: "policy", contextAction: "continue", choice: `${route.model}:${route.effort}`, confidence: 0, probabilities: {}, requests: 0, durationMs: 0, objective: prompts.side.objective, role: "aside", stage: "aside", taskId: session.activeTask?.id, at: snapshotAt });
    progress({ kind: "system", text: `Vex unavailable for side answer; using ${route.model} at ${route.effort} reasoning.` });
    await requiredSave(orchestrator.store, session, activate);
  } else {
    route = selected.value;
  }
  const id = randomUUID();
  let asideAttemptId: string | undefined;
  progress({ kind: "route", route, role: "aside", taskId: session.activeTask?.id });
  try {
    const execution = await durableRunner(orchestrator.runner, orchestrator.store, session, "aside", "aside", activate, undefined, id => { asideAttemptId = id; }).run(
      buildAsidePrompt(question, session, prompts.side.instruction, snapshotAt),
      session.projectPath, route, undefined, progress, signal, "side", [], config.approvalMode,
    );
    route = execution.route ?? route;
    const attempt = session.attempts!.find(item => item.id === asideAttemptId)!;
    session.sideAnswers = [...(session.sideAnswers ?? []), { id, taskId: session.activeTask?.id, attemptId: attempt.id, question, snapshotAt, route, result: execution.result, threadId: execution.threadId, agentSession: execution.agentSession }];
    await requiredSave(orchestrator.store, session, activate);
    // Refresh the caller through its concrete changes, preserving any main work
    // made while this isolated snapshot was running.
    await requiredSave(orchestrator.store, source, activate);
    return { session, role: "aside", result: execution.result, note: `Side answer ${id}; lead remains ${session.route.model ?? "default"} ${session.route.effort ?? "default"}`, route, durationMs: Math.round(performance.now() - started), artifacts: [], usage: execution.usage, estimatedCostUsd: costForUsage(route, execution.usage), stages: [{ objective: prompts.side.objective, route, durationMs: attempt.durationMs ?? 0, usage: execution.usage, estimatedCostUsd: costForUsage(route, execution.usage) }], routing };
  } catch (error) {
    if (error instanceof TransitionSaveError) throw error;
    const attempt = session.attempts!.find(item => item.id === asideAttemptId);
    if (attempt) { session.sideAnswers = [...(session.sideAnswers ?? []), { id, taskId: session.activeTask?.id, attemptId: attempt.id, question, snapshotAt, route, error: String(error), threadId: attempt.threadId, agentSession: attempt.agentSession }]; await requiredSave(orchestrator.store, session, activate); await requiredSave(orchestrator.store, source, activate); }
    throw error;
  }
}
