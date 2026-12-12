import { assessmentEvidence, taskCriteria } from "../task-assessment.js";
import type { ModelOption, Route, Session, TurnSummary } from "../../shared/types.js";
import { routeChoices, type RoutingChoice } from "../routing/router.js";
import { summarizeUsageForVex, usagePoolId, type AgentUsage } from "../../integrations/usage.js";
import { PROJECTION_CONSTRAINT } from "./context.js";
import {
  DEFAULT_ROUTING_PROMPTS,
  type RoutingPrompts,
} from "../routing/routing-prompts.js";
export type VexRequest = {
  question: string;
  context: Record<string, unknown>;
  options: RoutingChoice[];
  constraints: string;
  decisionType: "routing";
};
export type RoutingState = {
  previousRoute?: Route;
  openTasks?: string[];
  hasCodexThread?: boolean;
  activeTask?: Session["activeTask"];
};
function excerpt(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const marker = "\n[Earlier text omitted for routing; full text goes to Codex.]\n";
  const available = limit - marker.length;
  const head = Math.ceil(available * 0.6);
  return `${value.slice(0, head)}${marker}${value.slice(-(available - head))}`;
}
function recentConversation(turns: TurnSummary[]) {
  return turns.slice(-10).map(turn => ({
    user: excerpt(turn.prompt, 1200),
    assistant: excerpt(turn.result, 1200),
    route: turn.route, stages: turn.stages?.map(({ estimatedCostUsd, ...stage }) => stage), routing: turn.routing,
    intent: turn.intent, operation: turn.operation, questions: turn.questions, artifacts: turn.artifacts,
    role: turn.intent === "verify_plan" || turn.intent === "continue_verify" ? "verifier" : "main",
    ...(turn.failed ? { failed: true } : {}),
    ...(turn.cancelled ? { cancelled: true } : {}),
  }));
}
function compactState(state: RoutingState): RoutingState {
  return {
    ...state,
    openTasks: state.openTasks?.slice(-8).map(item => excerpt(item, 300)),
    activeTask: state.activeTask ? {
      ...state.activeTask,
      originalRequest: excerpt(state.activeTask.originalRequest, 3000),
      instructions: state.activeTask.instructions.slice(-4).map(item => excerpt(item, 800)),
      latestOutcome: state.activeTask.latestOutcome ? excerpt(state.activeTask.latestOutcome, 800) : undefined,
      failed: state.activeTask.failed,
    } : undefined,
  };
}
function compactAttempt(attempt: NonNullable<Session["attempts"]>[number]) {
  return {
    id: attempt.id, role: attempt.role, stage: attempt.stage, status: attempt.status,
    result: attempt.result ? excerpt(attempt.result, 900) : undefined,
    error: attempt.error ? excerpt(attempt.error, 400) : undefined,
    observations: attempt.observations.slice(-4).map(item => item.kind === "tasks"
      ? { kind: item.kind, items: item.items?.slice(-5).map(entry => ({ text: excerpt(entry.text, 180), completed: entry.completed })) }
      : item.kind === "artifacts" ? { kind: item.kind, paths: item.paths?.slice(-8) }
      : { kind: item.kind, text: item.text ? excerpt(item.text, 600) : undefined }),
  };
}
export class VexDiagnosticError extends Error {
  constructor(readonly stage: "discovery" | "startup" | "connection" | "tool validation", cause: unknown) {
    super(`${stage}: ${String(cause)}`, { cause });
  }
}
function taskContext(
  prompt: string,
  turns: TurnSummary[],
  models: ModelOption[],
  prompts: RoutingPrompts,
  state?: RoutingState,
  usageProviders?: readonly AgentUsage[],
) {
  const usageQuotas = summarizeUsageForVex(usageProviders);
  return {
    originalRequest: excerpt(prompt, 12000),
    recentConversation: recentConversation(turns),
    ...(state ? { conversationState: compactState(state) } : {}),
    ...(usageQuotas.length ? { usageQuotas } : {}),
    availableModels: models.map((model) => {
      const quotaPool = usageQuotas.length ? usagePoolId(model) : undefined;
      return {
        agent: model.agent, backend: model.backend, settings: model.settings, runtimeCapabilities: model.capabilities ?? "unknown",
        id: model.model,
        ...(quotaPool ? { quotaPool } : {}),
        capability:
          prompts.modelCapabilities[model.model] ??
          prompts.unknownModelCapability,
        supportedEfforts: model.efforts.map((effort) => ({
          id: effort,
          capability:
            prompts.effortCapabilities[effort] ?? prompts.unknownEffortCapability,
        })),
      };
    }),
  };
}
export function shapeRequest(
  prompt: string,
  turns: TurnSummary[],
  models: ModelOption[],
  prompts = DEFAULT_ROUTING_PROMPTS,
  state?: RoutingState,
  usageProviders?: readonly AgentUsage[],
): VexRequest {
  const configuredChoices = Object.entries(prompts.workflow.choices).map(
    ([id, description]) => ({ id, description }),
  );
  const options = models.some(model => model.enabled !== false) ? configuredChoices : configuredChoices.filter(choice => !["scout", "scout_plan"].includes(choice.id));
  return {
    question: prompts.workflow.question,
    context: taskContext(prompt, turns, models, prompts, state, usageProviders),
    options,
    decisionType: "routing",
    constraints: `${prompts.workflow.constraints}\n\n${prompts.routingRules.workflowResolution}\n\nPlan and scout_plan stop after saving a plan in conversation artifacts. Project files remain read-only in planning mode. Only /execute may start implementation from that plan. Retired plan_execute, scout_plan_execute, and plan_verify choices are unavailable.`,
  };
}
export function stageRequest(
  prompt: string,
  turns: TurnSummary[],
  models: ModelOption[],
  objective: string,
  handoff?: string,
  availableModels = models,
  prompts = DEFAULT_ROUTING_PROMPTS,
  state?: RoutingState,
  usageProviders?: readonly AgentUsage[],
): VexRequest {
  const options = routeChoices(models);
  return {
    question: prompts.stage.question,
    context: {
      ...taskContext(prompt, turns, availableModels, prompts, state, usageProviders),
      stageObjective: objective,
      ...(handoff ? { priorStageHandoff: handoff } : {}),
    },
    options,
    decisionType: "routing",
    constraints: `${prompts.stage.constraints}\n\n${prompts.routingRules.stageResolution}`,
  };
}

export function controlRequest(
  prompt: string,
  session: Session,
  prompts = DEFAULT_ROUTING_PROMPTS,
  usageProviders?: readonly AgentUsage[],
): VexRequest {
  const choices = Object.entries(prompts.control.choices).filter(([id]) => id !== "adopt_side");
  const usageQuotas = summarizeUsageForVex(usageProviders);
  const currentRouteQuotaPool = usageQuotas.length ? usagePoolId(session.route) : undefined;
  return { question: prompts.control.question, decisionType: "routing", options: choices.map(([id, description]) => ({ id, description })), constraints: `${prompts.control.constraints}\n\n${PROJECTION_CONSTRAINT}`,
    context: { latestRequest: excerpt(prompt, 4_000), recentConversation: recentConversation(session.turns).slice(-5), attempts: (session.attempts ?? []).filter(item => item.taskId === session.activeTask?.id && ["main", "scout"].includes(item.role)).slice(-4).map(compactAttempt), conversationState: compactState({ previousRoute: session.route, activeTask: session.activeTask, hasCodexThread: !!session.threadId }), ...(usageQuotas.length ? { usageQuotas } : {}), ...(currentRouteQuotaPool ? { currentRouteQuotaPool } : {}) } };
}
export function assessmentRequest(session: Session, attemptId: string, prompts = DEFAULT_ROUTING_PROMPTS): VexRequest {
  const attempt = session.attempts?.find(item => item.id === attemptId && ["main", "scout", "verifier"].includes(item.role));
  // Observations belong in evidence once, rather than both evidence and attempt.
  const { observations, pricing, estimatedCostUsd, knownCostUsd, ...summary } = attempt ?? {};
  const catalog = attempt ? assessmentEvidence(attempt) : [];
  return { question: prompts.assessment.question, decisionType: "routing", options: Object.entries(prompts.assessment.choices).map(([id, description]) => ({ id, description })), constraints: `${prompts.assessment.constraints}\n\n${PROJECTION_CONSTRAINT}`,
    context: { goal: session.activeTask, attempt: attempt ? summary : undefined, priorAttempts: session.attempts?.map(({ pricing, estimatedCostUsd, knownCostUsd, ...attempt }) => attempt).filter(item => item.taskId === attempt?.taskId && item.id !== attemptId && (attempt?.role === "verifier" ? item.role === "verifier" : ["main", "scout"].includes(item.role))).slice(-10), recentConversation: recentConversation(session.turns), criteria: attempt?.taskCriteria ?? taskCriteria(session.activeTask), evidence: observations?.map((observation, index) => ({ ...observation, ...catalog[index] })) } };
}
