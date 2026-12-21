import { modelLabel } from "../shared/agents.js";
import { automaticModels } from "../shared/config.js";
import { filterModelsByUsage, type AgentUsage } from "../shared/usage.js";
import type { ModelOption, Route, Session, TurnSummary } from "../shared/types.js";
import type { AgentRunner, Progress } from "./agent.js";
import { AgentRunError } from "./agent.js";
import type { RoutingDecision } from "./routing/router.js";
import { stageRequest, type RoutingState, type VexRequest } from "./vex/client.js";
import type { RoutingPrompts } from "./routing/routing-prompts.js";
import type { StageRecord } from "./orchestrator.js";
import { chosenRoute } from "./routing/router.js";
import { costForUsage } from "./routing/pricing.js";
import { handoffPrompt, structuredHandoff } from "./orchestrator-helpers.js";
import { skillPrompt, type Skill } from "./system/skills.js";
export async function runPlanningStage({
  request, routingTurns, enabled, prompts, routingState, choose, runner, session,
  signal, onProgress, stages, priorHandoff,
  routeOverride, skills = [], usageProviders,
}: {
  request: string;
  routingTurns: TurnSummary[];
  enabled: ModelOption[];
  prompts: RoutingPrompts;
  routingState?: RoutingState;
  choose: (request: VexRequest, objective: string) => Promise<RoutingDecision>;
  runner: AgentRunner;
  session: Pick<Session, "projectPath" | "activeTask">;
  signal?: AbortSignal;
  onProgress: (progress: Progress) => void;
  stages: StageRecord[];
  priorHandoff?: string;
  routeOverride?: Route | "vex";
  skills?: Skill[];
  usageProviders?: readonly AgentUsage[];
}): Promise<string> {
  let handoff = "";
  const objective = prompts.objectives.scout;
  const stageModels = enabled.filter(model => model.enabled !== false);
  const explicitRoute = routeOverride && routeOverride !== "vex" && routeOverride.selection !== "vex" ? routeOverride : undefined;
  const available = routeOverride && routeOverride !== "vex" && routeOverride.model && routeOverride.selection === "vex"
    ? stageModels.filter(model => model.agent === routeOverride.agent && model.backend === routeOverride.backend && model.model === routeOverride.model) : routeOverride && routeOverride !== "vex" ? stageModels : automaticModels(stageModels);
  if (!explicitRoute && !available.length)
    throw new Error("No allowed route is available for the read-only scout");
  const { models: usageAvailable } = !routeOverride || routeOverride === "vex" || routeOverride.selection === "vex"
    ? filterModelsByUsage(available, usageProviders)
    : { models: available };
  let sideRoute = explicitRoute ?? chosenRoute(
    (
      await choose(
        stageRequest(
          request,
          routingTurns,
          usageAvailable,
          objective,
          priorHandoff,
          usageAvailable,
          prompts,
          routingState,
        ),
        objective,
      )
    ).choice,
    usageAvailable,
  );
  if (routeOverride && routeOverride !== "vex" && routeOverride.settings) sideRoute = { ...sideRoute, settings: routeOverride.settings };
  signal?.throwIfAborted();
  onProgress({ kind: "route", route: sideRoute });
  if (!routeOverride || routeOverride === "vex" || routeOverride.selection === "vex") {
    onProgress({
      kind: "system",
      text: `Vex routed to ${modelLabel(sideRoute)}`,
    });
  }
  onProgress({
    kind: "status",
    text: `${objective}: ${modelLabel(sideRoute)}`,
  });
  const basePrompt = skillPrompt(handoffPrompt(request, routingTurns, prompts, priorHandoff, session.activeTask), skills);
  let previousResult: string | undefined;
  let handoffError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const correction = previousResult
      ? `\n\nYour previous report was rejected (${String(handoffError)}). Rewrite it as exactly one JSON object following the required handoff schema. Previous report:\n${previousResult.slice(0, 10_000)}`
      : "";
    const stageStart = performance.now();
    let side;
    try {
      side = await runner.run(
        `${basePrompt}${correction}`,
        session.projectPath,
        sideRoute,
        undefined,
        (progress) => {
          if (progress.kind === "activity" || progress.kind === "usage") onProgress(progress);
        },
        signal,
        "side",
      );
    } catch (error) {
      const stageUsage = error instanceof AgentRunError ? error.usage ?? error.accounting?.knownUsage : undefined;
      if (stageUsage) stages.push({
        objective,
        route: sideRoute,
        durationMs: Math.round(performance.now() - stageStart),
        usage: stageUsage,
        estimatedCostUsd: costForUsage(sideRoute, stageUsage),
      });
      throw error;
    }
    sideRoute = side.route ?? sideRoute;
    const sideStage: StageRecord = {
      objective,
      route: sideRoute,
      durationMs: Math.round(performance.now() - stageStart),
      usage: side.usage,
      estimatedCostUsd: costForUsage(sideRoute, side.usage),
    };
    stages.push(sideStage);
    signal?.throwIfAborted();
    try {
      handoff = structuredHandoff(side.result);
      sideStage.handoff = handoff;
      break;
    } catch (error) {
      previousResult = side.result;
      handoffError = error;
      if (attempt === 1) throw error;
      onProgress({
        kind: "status",
        text: "Correcting the read-only report format...",
      });
    }
  }
  return handoff;
}
