import { modelLabel } from "../shared/agents.js";
import { automaticModels } from "../shared/config.js";
import { filterModelsByUsage, usagePoolId, type AgentUsage } from "../shared/usage.js";
import { effectiveAgentRoute } from "./agent-context.js";
import { contextKey } from "./context.js";
import { transferPublic, publicText, publicFailure, publicAt } from "./public-transcript.js";
import { tracedRunner, redactTrace, promptChange, type PromptTrace } from "./prompt-trace.js";
import { randomUUID } from "node:crypto";
import type { Config, Route, Session, AgentRole, OperationIntent, QueuedOperation, WorkflowShape, Usage } from "../shared/types.js";
import type { AgentRunner, Progress } from "./agent.js";
import { AgentRunError, type UserAnswers } from "./agent.js";
import {
  VexRouter,
  shapeRequest,
  stageRequest,
  controlRequest,
} from "./vex/client.js";
import {
  chosenRoute,
  type RoutingDecision,
} from "./routing/router.js";
import { costForUsage } from "./routing/pricing.js";
import { advanceTask, retainedTask, type TaskRelation } from "./active-task.js";
import { PaceStore } from "./sessions.js";
import { verifyPlanPrompt, tryReadPlanFile, structuredHandoff, addUsage, awaitRouting, loadPlanningInstructions, planningPrompt } from "./orchestrator-helpers.js";
import { createTurnRouting, VexUnavailableError } from "./orchestrator-routing.js";
import { decisionAudit } from "./vex/decisions.js";
export { VexUnavailableError } from "./orchestrator-routing.js";
import { runPlanningStage } from "./workflow-stages.js";
import { durableRunner, ensureTask, requiredSave, TransitionSaveError } from "./task-execution.js";
import { operation, preparePlanExecution, retiredOperation, currentPlan, validateOperationTarget } from "./operations.js";
import { beginFileEdits } from "./file-edits.js";
import { artifactSnapshot, changedArtifacts } from "./system/artifacts.js";
import { samePromptRequest } from "../shared/attachments.js";
import { validRoute } from "../shared/config.js";
import { validateCatalogEntry } from "../shared/agent-catalog.js";
import { prepareTurnPrompt, prepareRunnerPrompt } from "./orchestrator-prompts.js";
import { resolveMemory, initializeMemory } from './memory/resolved.js';
import { prepareTurnArtifacts, finishPlanArtifact } from "./orchestrator-artifacts.js";
import { prepareTurnSkills } from "./orchestrator-skills.js";
import {
  completionObjective,
  loadRoutingPrompts,
} from "./routing/routing-prompts.js";

import type { StageRecord, RoutingRecord } from "../shared/types.js";
export type { StageRecord, RoutingRecord };
export type TurnOutcome = {
  role?: AgentRole;
  session: Session;
  result: string;
  note: string;
  route: Route;
  durationMs: number;
  artifacts: string[];
  usage?: Usage;
  stages: StageRecord[];
  routing: RoutingRecord[];
  estimatedCostUsd?: number;
};
export class Orchestrator {
  constructor(
    readonly store: PaceStore,
    readonly runner: AgentRunner,
    readonly vex: Pick<VexRouter, "choose"> &
      Partial<Pick<VexRouter, "verify">> = new VexRouter(),
    readonly readUsage?: (project: string) => Promise<readonly AgentUsage[]>,
  ) {}
  private async resolveUsage(project: string, provided?: readonly AgentUsage[], signal?: AbortSignal): Promise<readonly AgentUsage[] | undefined> {
    if (provided !== undefined) return provided;
    if (!this.readUsage) return undefined;
    signal?.throwIfAborted();
    try { return await awaitRouting(this.readUsage(project), signal); }
    catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
  }
  async turn(
    prompt: string,
    session: Session,
    config: Config,
    onProgress: (progress: Progress) => void,
    signal?: AbortSignal,
    activateOnSave: boolean | (() => boolean) = true,
    intent?: OperationIntent,
    displayPrompt?: string,
    queuedOperation?: QueuedOperation,
    usageProviders?: readonly AgentUsage[],
    attachments?: readonly import("../shared/attachments.js").ImageAttachment[],
  ): Promise<TurnOutcome> {
    const retired = retiredOperation(queuedOperation) ?? retiredOperation({ prompt, intent });
    if (retired) throw new Error(retired);
    return this.store.withExecution(session, () => this.executeTurn(prompt, session, config, onProgress, signal, activateOnSave, intent, displayPrompt, queuedOperation, usageProviders, attachments));
  }
  private async executeTurn(
    prompt: string, session: Session, config: Config, onProgress: (progress: Progress) => void,
    signal?: AbortSignal, activateOnSave: boolean | (() => boolean) = true, intent?: OperationIntent,
    displayPrompt?: string, queuedOperation?: QueuedOperation, usageProviders?: readonly AgentUsage[],
    attachments?: readonly import("../shared/attachments.js").ImageAttachment[],
  ): Promise<TurnOutcome> {
    const effectiveAttachments = attachments?.length ? attachments : queuedOperation?.attachments;
    const startedAt = performance.now();
    const publicRequest = { id: randomUUID(), text: displayPrompt ?? prompt, display: !!displayPrompt };
    const publicSystems: import("../shared/types.js").PublicEntry[] = [];
    const priorMemoryAttempts = new Set(session.attempts?.map(attempt => attempt.id));
    const memoryAttemptIds = () => session.attempts?.filter(attempt => !priorMemoryAttempts.has(attempt.id) && attempt.role === 'main' && attempt.memoryProvenance).map(attempt => attempt.id) ?? [];
    const prompts = loadRoutingPrompts(this.store.baseDir);
    if (queuedOperation) {
      if (session.steeringRecords?.some(record => record.id === queuedOperation?.id))
        throw new Error("This queued operation is already recorded as steering; review delivery before submitting a new message.");
      validateOperationTarget(session, queuedOperation);
      const operationId = queuedOperation.id;
      const completed = session.turns.find(turn => turn.operation?.id === operationId && !turn.failed);
      if (completed) return { session, role: completed.intent === "verify_plan" || completed.intent === "continue_verify" ? "verifier" : "main", result: completed.result, note: "Operation already completed", route: completed.route ?? session.route, durationMs: 0, artifacts: [], stages: [], routing: [] };
    }
    if (!queuedOperation && !intent && /^\/(?:execute|run-plan)(?:\s|$)/.test(prompt)) {
      queuedOperation = { ...operation(prompt, session.id, session.activeTask?.id), intent: "execute_plan" }; intent = "execute_plan";
    }
    if (!queuedOperation && !intent && /^\/verify(?:\s|$)/.test(prompt)) {
      queuedOperation = { ...operation(prompt, session.id, session.activeTask?.id), intent: "verify_plan", role: "verifier" }; intent = "verify_plan";
    }
    if (intent === "execute_plan" && !session.executionSource && (session.kind === "planning" || session.plan || session.planArtifact)) {
      const argument = (queuedOperation?.text ?? prompt).replace(/^\/(?:execute|run-plan)(?:\s+|$)/, "").trim();
      const execution = await preparePlanExecution(this.store, session, config, argument || undefined, queuedOperation?.id);
      return this.turn(execution.prompt, execution.session, config, onProgress, signal, activateOnSave, intent, displayPrompt, queuedOperation, usageProviders, effectiveAttachments);
    }
    if (intent === "verify_plan" && queuedOperation?.text.startsWith("/verify")) {
      const argument = queuedOperation.text.replace(/^\/verify(?:\s+|$)/, "").trim();
      const parts = argument.split(/\s+/); const file = argument ? tryReadPlanFile(parts[0]!, session.projectPath) : undefined;
      const plan = file?.content ?? await currentPlan(this.store, session);
      if (!plan?.trim()) throw new Error("No saved plan to verify");
      prompt = verifyPlanPrompt(plan, session.activeTask?.originalRequest, file ? parts.slice(1).join(" ") : argument || undefined);
    }
    if (queuedOperation) validateOperationTarget(session, queuedOperation);
    if (intent === "execute_plan" && session.executionSource) displayPrompt ??= "Executing saved plan in a fresh agent session.";
    const verifierTurn = intent === "verify_plan" || intent === "continue_verify";
    // Recover only attempts whose owners and registered children are no longer live.
    await this.store.recoverInterruptedAttempts(session, activateOnSave);
    const effectiveMemory = await resolveMemory(session.projectPath, this.store.baseDir);
    const memoryMessage = initializeMemory(session, effectiveMemory);
    if (memoryMessage) onProgress({ kind: "system", intent: "memory", durability: "durable", dedupeKey: `memory:${memoryMessage}`, text: memoryMessage });
    await requiredSave(this.store, session, activateOnSave);
    const preparedSkills = await prepareTurnSkills({ prompt, session, config, store: this.store, activateOnSave, startedAt });
    if ("outcome" in preparedSkills) return preparedSkills.outcome;
    const { skills, routingTurns } = preparedSkills;
    let { request } = preparedSkills;
    const rawEnabled = session.routingMode === "auto" ? automaticModels(config.models) : config.models.filter(model => model.enabled !== false);
    const catalogEnabled = rawEnabled.filter(model => validateCatalogEntry(model.agent).ok);
    const compatibilityCache = new Map<string, Promise<{ compatible: boolean; reason?: string }>>();
    const checkAgentCompatibility = (agent: string): Promise<{ compatible: boolean; reason?: string }> => {
      signal?.throwIfAborted();
      let pending = compatibilityCache.get(agent);
      if (!pending) {
        pending = (async () => {
          signal?.throwIfAborted();
          const catalog = validateCatalogEntry(agent);
          if (!catalog.ok) return { compatible: false, reason: catalog.reason };
          if (typeof this.runner.checkCompatibility === "function") {
            const res = await this.runner.checkCompatibility(agent, signal);
            signal?.throwIfAborted();
            return res;
          }
          return { compatible: true };
        })();
        compatibilityCache.set(agent, pending);
      }
      return pending;
    };
    const agentChecks = new Map<string, { compatible: boolean; reason?: string }>();
    let enabled = catalogEnabled;
    let incompatibleReasons: string[] = [];
    const savedTask = retainedTask(session);
    // Legacy data supplies evidence, never a guessed workflow or completed scout.
    if (!session.activeTask && savedTask) session.activeTask = savedTask;
    const priorTask = savedTask;
    let taskRelation: TaskRelation = "replace";
    let relationResolved = !priorTask && !session.turns.length;
    const routingState = {
      previousRoute: session.route,
      openTasks: (session.tasks ?? []).filter(task => !task.completed).map(task => task.text),
      hasCodexThread: !!session.threadId,
      activeTask: priorTask,
    };
    const save = () => requiredSave(this.store, session, activateOnSave);
    const stages: StageRecord[] = [];
    const routing: RoutingRecord[] = [];
    const trace: PromptTrace = { version: 1, request: redactTrace(prompt), sections: [], calls: [], vex: [] };
    const runner = tracedRunner(this.runner, trace);
    const secretValues: string[] = [];
    const systemMessages: string[] = memoryMessage ? [memoryMessage] : [];
    if (memoryMessage) publicSystems.push({ id: randomUUID(), at: publicAt(session.activeTask?.id ?? session.id), role: "main", kind: "system", intent: "memory", durability: "durable", dedupeKey: `memory:${memoryMessage}`, text: memoryMessage });
    const answeredQuestions: { question: string; answer: string }[] = [];
    const systemMessage = (text: string) => {
      systemMessages.push(text);
      publicSystems.push({ id: randomUUID(), at: publicAt(session.activeTask?.id ?? session.id), role: "main", kind: "system", intent: "routing", durability: "durable", text });
      onProgress({ kind: "system", intent: "routing", durability: "durable", text });
    };
    const { choose } = createTurnRouting({
      vex: this.vex, session, prompts, verifierTurn, routing, save, onProgress, signal, trace,
    });
    let vexAvailable = true;
    let usedFallback = false;
    const chooseWithFallback = async (decisionRequest: Parameters<typeof choose>[0], objective: string): Promise<RoutingDecision> => {
      try {
        if (vexAvailable) return await choose(decisionRequest, objective);
      } catch (error) {
        if (!(error instanceof VexUnavailableError) || !/HTTP 403\b/.test(String(error))) throw error;
        vexAvailable = false;
      }
      const options = decisionRequest.options;
      const fallbackRoutes = [config.defaultRoute, session.route].filter(route => route.agent === session.route.agent && route.backend === session.route.backend);
      const choice = objective === "task control" ? (priorTask ? "continue" : "replace")
        : objective === "workflow" ? (session.kind === "planning" ? "plan" : "single")
        : fallbackRoutes.map(route => options.find(option => option.description === modelLabel(route))?.id).find(Boolean);
      if (!choice || !options.some(option => option.id === choice))
        throw new Error(`Vex could not decide ${objective}, and no configured fallback is available.`);
      usedFallback = true;
      const selected = options.find(option => option.id === choice)!;
      systemMessage(`Vex unavailable for ${objective}; using ${choice}.`);
      routing.push({ objective, choice, choiceLabel: selected.description, confidence: 0, probabilities: {}, attempts: 0 });
      session.controlDecisions = [...(session.controlDecisions ?? []), {
        id: randomUUID(), source: "policy", contextAction: "continue", choice, confidence: 0,
        probabilities: {}, requests: 0, durationMs: 0, objective, at: new Date().toISOString(),
        taskId: session.activeTask?.id, role: verifierTurn ? "verifier" : "main",
      }];
      await save();
      return { contractVersion: "1", choice, abstained: false, confidence: 0, probabilities: {} };
    };
    const previousPlanRoute = intent === "verify_plan" && session.planRoute
      ? { ...session.planRoute }
      : intent === "continue_verify" && session.verifierThreadId
        ? session.turns.find(turn => turn.intent === "verify_plan")?.route ?? { ...session.route }
        : session.planRoute ? { ...session.planRoute } : { ...session.route };
    let route: Route = intent === "continue_verify" ? session.verifier?.route ?? previousPlanRoute : intent === "revise_plan" ? previousPlanRoute : session.route;
    let note = "Manual route";
    let shape = "single";
    let control = "replace";
    let preserveWorkflow = false;
    let preserveRoute = false;
    if (intent === "revise_plan") {
      taskRelation = "continue";
      relationResolved = true;
      preserveWorkflow = !!session.activeTask?.workflow;
      preserveRoute = !!session.activeTask?.workflow?.mainRoute;
      shape = session.activeTask?.workflow?.shape ?? "plan";
    }
    let handoff: string | undefined;
    let fileEdits: string | undefined;
    let editCapture: Awaited<ReturnType<typeof beginFileEdits>> | undefined;
    const finishFileEdits = async () => {
      const capture = editCapture;
      editCapture = undefined;
      if (!capture) return;
      try {
        const recorded = await capture.finish();
        if (recorded.skipped) systemMessage(recorded.skipped);
        fileEdits = recorded.id ?? (recorded.skipped ? undefined : "none");
      } catch (error) { systemMessage(`File undo unavailable: ${String(error)}`); }
    };
    let auto = session.routingMode === "auto";
    let workflowSource: "user" | "vex" | "policy" = auto ? "vex" : "user";
    const manualWorkflow: Session["manualWorkflow"] = !auto && !verifierTurn && intent !== "revise_plan"
      ? session.manualWorkflow ? { ...session.manualWorkflow, routes: {
        ...session.manualWorkflow.routes,
        scout: session.manualWorkflow.routes.scout ?? session.route,
        final: session.manualWorkflow.routes.final ?? session.manualWorkflow.routes.plan ?? session.route,
      } } : session.route.selection === "vex" ? { shape: "single" as const, routes: { final: session.route } } : undefined : undefined;
    if (!auto && (verifierTurn || intent === "revise_plan")) route = verifierTurn && session.verifier ? session.verifier.route : session.route;
    const manualWorkflowShape = manualWorkflow?.shape === "scout_plan_execute" ? "scout_plan"
      : manualWorkflow?.shape === "plan_execute" || manualWorkflow?.shape === "plan_verify" ? "plan"
      : manualWorkflow?.shape;
    const savedScoutHandoff = () => {
      const workflow = session.activeTask?.workflow;
      if (!workflow) return undefined;
      if (workflow.scoutHandoff) return { text: workflow.scoutHandoff };
      const attempt = [...(session.attempts ?? [])].reverse().find(item => item.taskId === session.activeTask?.id && item.generation === workflow.generation && item.role === "scout" && item.status === "completed" && item.result);
      if (attempt) {
        try { return { text: structuredHandoff(attempt.result!), attempt }; }
        catch { /* Invalid evidence does not establish a completed scout. */ }
      }
      return undefined;
    };
    const manualWorkflowRoutes = manualWorkflow
      ? [
          ...((manualWorkflowShape === "scout" || manualWorkflowShape === "scout_plan") && !savedScoutHandoff() ? [{ stage: "scout" as const, route: manualWorkflow.routes.scout }] : []),
          { stage: "final" as const, route: manualWorkflow.routes.final ?? (manualWorkflowShape === "plan" ? manualWorkflow.routes.plan : undefined) },
        ]
      : [];
    const activeManualRoutes = manualWorkflowRoutes.filter((entry): entry is typeof entry & { route: Route | "vex" } => entry.route !== undefined);
    const delegated = activeManualRoutes.some(({ route: selected }) => typeof selected === "string" ? selected === "vex" : selected.selection === "vex");
    if (!auto) {
      taskRelation = priorTask ? "continue" : "replace";
      relationResolved = true;
    }
    let resolvedUsage = usageProviders;
    try {
      const agentsToProbe = new Set<string>();
      if (auto) {
        for (const model of catalogEnabled) agentsToProbe.add(model.agent);
      } else if (manualWorkflow) {
        for (const { route: selected } of activeManualRoutes) {
          if (selected === "vex") {
            for (const model of automaticModels(catalogEnabled)) agentsToProbe.add(model.agent);
          } else {
            agentsToProbe.add(selected.agent);
          }
        }
      } else {
        agentsToProbe.add(route.agent);
        if (!verifierTurn && intent !== "revise_plan") {
          agentsToProbe.add(session.route.agent);
        }
      }
      for (const agent of agentsToProbe) {
        signal?.throwIfAborted();
        agentChecks.set(agent, await checkAgentCompatibility(agent));
      }
      signal?.throwIfAborted();
      incompatibleReasons = [...agentChecks.entries()]
        .filter(([, res]) => !res.compatible && res.reason)
        .map(([agent, res]) => `${agent}: ${res.reason}`);
      enabled = catalogEnabled.filter(model => agentChecks.get(model.agent)?.compatible ?? true);

      if (!enabled.length && (auto || delegated))
        throw new Error(
          incompatibleReasons.length
            ? `No compatible agents available (${incompatibleReasons.join("; ")}).`
            : "No models enabled. Open /models and enable one before running a turn.",
        );
      if (!auto && !manualWorkflow) {
        if (route.model && config.models.some(model =>
          model.agent === route.agent && model.backend === route.backend && model.model === route.model && model.enabled === false)) {
          throw new Error(`Manual route ${modelLabel(route)} is explicitly disabled in /models. Re-enable it or choose another route.`);
        }
        const compat = await checkAgentCompatibility(route.agent);
        if (!compat.compatible) {
          throw new Error(compat.reason ?? `Agent '${route.agent}' is incompatible.`);
        }
      }
      if (manualWorkflow) {
        shape = manualWorkflowShape!;
        note = `Manual ${shape} workflow`;
        for (const { stage, route: selected } of activeManualRoutes) {
          if (selected !== "vex") {
            if (selected.selection !== "vex" && selected.model && config.models.some(model =>
              model.agent === selected.agent && model.backend === selected.backend && model.model === selected.model && model.enabled === false)) {
              throw new Error(`Manual ${stage} route ${modelLabel(selected)} is explicitly disabled in /models. Re-enable it or choose another route.`);
            }
            const compat = await checkAgentCompatibility(selected.agent);
            if (!compat.compatible) {
              throw new Error(compat.reason ?? `Manual ${stage} route for ${selected.agent} is incompatible.`);
            }
          }
        }
        if (delegated) {
          if (activeManualRoutes.some(entry => entry.route === "vex") && automaticModels(enabled).reduce((count, model) => count + Math.max(1, model.efforts.length), 0) > 64)
            throw new Error("Vex routing supports at most 64 model and effort pairs. Narrow /models.");
        }
      }
      const usagePromise = (auto || delegated) && resolvedUsage === undefined
        ? this.resolveUsage(session.projectPath, undefined, signal)
        : undefined;
      if (auto || delegated) {
        try {
          await awaitRouting(Promise.resolve(this.vex.verify?.()), signal);
        } catch (error) {
          signal?.throwIfAborted();
          vexAvailable = false;
          session.controlDecisions = [...(session.controlDecisions ?? []), {
            ...decisionAudit(performance.now(), 0, undefined, error),
            role: verifierTurn ? "verifier" : "main", objective: "connection",
            taskId: session.activeTask?.id, at: new Date().toISOString(),
          }];
          await save();
          systemMessage(`Vex connection unavailable; using the configured route where needed.`);
        }
      }
      if (usagePromise) resolvedUsage = await usagePromise;
      const { models: usageEligible, excludedExhaustedPools } = (auto || delegated) && vexAvailable
        ? filterModelsByUsage(enabled, resolvedUsage)
        : { models: enabled, excludedExhaustedPools: [] as string[] };
      if (auto) {
        const choices = usageEligible.reduce(
          (count, model) => count + Math.max(1, model.efforts.length),
          0,
        );
        if (choices > 64)
          throw new Error(
            "Auto routing supports at most 64 model and effort pairs. Narrow /models.",
          );
        if (excludedExhaustedPools.length) {
          systemMessage(`Quota exhausted for ${excludedExhaustedPools.join(", ")}; routing with remaining enabled models.`);
        }
        if (!verifierTurn && intent !== "revise_plan" && (priorTask || session.turns.length) && intent !== "execute_plan") {
          control = (await chooseWithFallback(controlRequest(request, session, prompts), "task control")).choice;
          taskRelation = control === "replace" ? "replace" : "continue";
          relationResolved = true;
          preserveWorkflow = ["continue", "reroute"].includes(control) && !!session.activeTask?.workflow;
          const savedRoute = session.activeTask?.workflow?.mainRoute;
          const lowLunaCompletion = savedRoute?.model === "gpt-6-luna" && savedRoute.effort === "low" && session.kind !== "planning";
          const savedRoutePool = savedRoute ? usagePoolId(savedRoute) : undefined;
          const savedRouteExhausted = !!savedRoutePool && excludedExhaustedPools.includes(savedRoutePool);
          preserveRoute = control === "continue" && !!savedRoute && validRoute(savedRoute, enabled) && !lowLunaCompletion && !savedRouteExhausted;
          if (control === "continue" && savedRoute && !validRoute(savedRoute, enabled))
            systemMessage(`Saved task route ${savedRoute.model ?? "Codex default"} is unavailable; choosing an enabled route for this turn.`);
          else if (control === "continue" && savedRoute && savedRouteExhausted)
            systemMessage(`Saved task route ${modelLabel(savedRoute)} quota is exhausted; choosing an available route for this turn.`);
          if (preserveWorkflow) { shape = session.activeTask!.workflow!.shape; route = session.activeTask!.workflow!.mainRoute ?? session.route; }
          if (control === "clarify") shape = "clarify";
        }
        if (!verifierTurn && intent !== "revise_plan" && !preserveWorkflow && control !== "clarify") {
          onProgress({ kind: "status", text: "Choosing workflow..." });
          const workflowRequest = shapeRequest(request, routingTurns, usageEligible, prompts, routingState);
          if (intent === "execute_plan") {
            workflowRequest.options = workflowRequest.options.filter(option => ["single", "scout"].includes(option.id));
            workflowRequest.constraints += "\n\nThe user invoked /execute on a saved plan. Implementation is authorized; select a completion route.";
          } else if (session.kind === "planning")
            workflowRequest.options = workflowRequest.options.filter(option => ["plan", "scout_plan", "clarify"].includes(option.id));
          else if (taskRelation === "continue" && !priorTask && session.threadId)
            workflowRequest.options = workflowRequest.options.filter(option => ["single", "plan", "scout_plan"].includes(option.id));
          else if (taskRelation === "continue" && priorTask)
            workflowRequest.options = workflowRequest.options.filter(option => option.id !== "clarify");
          shape = (await chooseWithFallback(workflowRequest, "workflow")).choice;
          if (usedFallback) workflowSource = "policy";
        }
        if (shape === "clarify") {
          shape = "single";
          systemMessage("Vex defaulted into single workflow because it was unsure about the deliverable.");
        } else if (!usedFallback && !preserveWorkflow && intent !== "verify_plan" && intent !== "revise_plan") {
          systemMessage(`Vex chose ${shape} workflow.`);
        }

      }
      signal?.throwIfAborted();
      if (!verifierTurn) {
        if (taskRelation === "replace" || !session.activeTask) session.activeTask = advanceTask(undefined, "replace", prompt, "", false);
        else session.activeTask = advanceTask(session.activeTask, "continue", prompt, session.activeTask.latestOutcome ?? "", !!session.activeTask.failed);
        if (control === "replan" && session.activeTask?.workflow) {
          const generation = session.activeTask.workflow.generation + 1;
          session.activeTask.workflow = undefined;
          ensureTask(session, shape as WorkflowShape, auto ? workflowSource : "user");
          session.activeTask.workflow!.generation = generation;
        } else ensureTask(session, shape as WorkflowShape, auto ? workflowSource : "user");
        if (!auto && session.activeTask?.workflow) {
          preserveWorkflow = taskRelation === "continue";
          shape = manualWorkflow ? manualWorkflowShape! : session.activeTask.workflow.shape;
          // A delegated final stage may retain its valid resolved lead on ordinary
          // continuation. A concrete manual stage route always wins over the
          // remembered task route, including when that remembered route is stale.
          const selectedFinal = manualWorkflow?.routes.final ?? (manualWorkflowShape === "plan" ? manualWorkflow?.routes.plan : undefined);
          const delegatesFinal = selectedFinal === "vex" || (typeof selectedFinal === "object" && selectedFinal.selection === "vex");
          const savedRoute = session.activeTask.workflow.mainRoute;
          if (manualWorkflow && delegatesFinal && savedRoute && validRoute(savedRoute, enabled)) {
            preserveRoute = true;
            route = savedRoute;
          }
        }
        for (const record of session.controlDecisions ?? []) if (!record.taskId) record.taskId = session.activeTask?.id;
        await save();
      }
      if (shape === "plan" || shape === "scout_plan" || intent === "verify_plan" || intent === "revise_plan") {
        if (!verifierTurn) session.kind = "planning";
        await save();
        if (intent !== "verify_plan" && intent !== "revise_plan")
          systemMessage("Pace switched to planning mode. Only conversation artifacts are writable; use /verify or /execute after the plan is saved.");
      }
      const { conversationArtifacts, planningTurn, planReference, planPath, planBefore, artifactsBefore } = await prepareTurnArtifacts({
        store: this.store, session, prompt, intent, taskRelation, save,
      });
      const artifactWritableRoots = [conversationArtifacts];
      signal?.throwIfAborted();
      const workflow = session.activeTask?.workflow;
      handoff = workflow?.scoutHandoff;
      if (!handoff && workflow && ["scout", "scout_plan"].includes(shape)) {
        const recovered = savedScoutHandoff();
        if (recovered) {
          handoff = recovered.text;
          workflow.scoutHandoff = handoff;
          if (recovered.attempt) recovered.attempt.handoff = handoff;
          workflow.stage = shape === "scout_plan" ? "plan" : "final";
          await save();
        }
      }
      if (!verifierTurn && (auto || manualWorkflow) && ["scout", "scout_plan"].includes(shape) && !handoff) {
        let scoutAttemptId: string | undefined;
        const stageProgress = (progress: Progress) => {
          if (progress.kind === "system") systemMessages.push(progress.text);
          onProgress(progress);
        };
        const firstHandoff = await runPlanningStage({
          request, routingTurns, enabled, prompts, routingState, choose: chooseWithFallback, runner: durableRunner(runner, this.store, session, "scout", "scout", activateOnSave, async id => { scoutAttemptId = id; }, undefined, effectiveMemory, publicRequest, publicSystems),
          session, signal, onProgress: stageProgress, stages, skills,
          routeOverride: manualWorkflow?.routes.scout,
          usageProviders: vexAvailable ? resolvedUsage : undefined,
        });
        handoff = firstHandoff;
        if (session.activeTask?.workflow) { session.activeTask.workflow.scoutHandoff = handoff; session.activeTask.workflow.stage = shape === "scout_plan" ? "plan" : "final"; session.activeTask.workflow.status = "pending"; }
        const attempt = session.attempts!.find(item => item.id === scoutAttemptId)!; attempt.handoff = handoff;
        await save();
      }
      if (handoff) onProgress({ kind: "handoff", text: handoff });
      if ((auto || manualWorkflow) && !preserveRoute && intent !== "continue_verify") {
        const objective = intent === "verify_plan"
          ? "Independently verify the saved implementation plan against the repository. Identify concrete errors, missing steps, risks, and propose precise plan changes. Do not edit or save the plan."
          : intent === "revise_plan"
            ? "Revise the saved implementation plan using the user's accepted verification findings. Inspect the repository and save the complete revised plan."
          : session.kind === "planning" ? prompts.objectives.plan : completionObjective(shape, prompts);
        const selected = manualWorkflow?.routes.final ?? (shape === "plan" ? manualWorkflow?.routes.plan : undefined);
        if (!auto && selected && selected !== "vex" && selected.selection !== "vex") route = selected;
        else {
          const eligible = selected && selected !== "vex" ? enabled : automaticModels(enabled);
          const candidates = session.kind === "planning" || verifierTurn ? eligible
            : eligible.map(model => model.model === "gpt-6-luna" ? { ...model, efforts: model.efforts.filter(effort => effort !== "low") } : model).filter(model => model.model !== "gpt-6-luna" || model.efforts.length > 0);
          const available = selected && selected !== "vex" && selected.model
            ? candidates.filter(model => model.agent === selected.agent && model.backend === selected.backend && model.model === selected.model) : candidates;
          if (!available.length) throw new Error("No eligible completion route is enabled. Choose another model or raise Luna above low in /models.");
          const { models: usageAvailable, excludedExhaustedPools: stageExcluded } = vexAvailable
            ? filterModelsByUsage(available, resolvedUsage)
            : { models: available, excludedExhaustedPools: [] as string[] };
          if (!auto && stageExcluded.length) {
            systemMessage(`Quota exhausted for ${stageExcluded.join(", ")}; routing with remaining enabled models.`);
          }
          route = chosenRoute(
            (
              await chooseWithFallback(
                stageRequest(request, routingTurns, usageAvailable, objective, handoff, usageAvailable, prompts, routingState),
                objective,
              )
            ).choice,
            usageAvailable,
          );
          if (selected && selected !== "vex" && selected.settings) route = { ...route, settings: selected.settings };
          if (!usedFallback && (auto || (selected && (selected === "vex" || selected.selection === "vex")))) {
            systemMessage(`Vex routed to ${modelLabel(route)}`);
          }
        }
      if (auto && !preserveRoute) note = usedFallback ? "Vex unavailable; configured default route" : `Vex chose ${shape} workflow`;
      }
      signal?.throwIfAborted();
      if (preserveRoute) note = "Vex retained the task stage and lead route";
      const finalRouteCompat = await checkAgentCompatibility(route.agent);
      if (!finalRouteCompat.compatible) {
        throw new Error(finalRouteCompat.reason ?? `Agent '${route.agent}' is incompatible.`);
      }
      if (!planningTurn && !verifierTurn && route.model === "gpt-6-luna" && route.effort === "low")
        throw new Error("Luna low cannot run a completion turn. Select Sol or Luna at medium or higher reasoning.");
      route = effectiveAgentRoute(session, verifierTurn ? "verifier" : "main", route);
      if (intent !== "verify_plan" && intent !== "revise_plan" && intent !== "continue_verify") session.route = route;
      if (verifierTurn) session.verifier = { ...(session.verifier ?? {}), route: { ...route } };
      else if (session.activeTask?.workflow) { session.activeTask.workflow.mainRoute = { ...route }; session.activeTask.workflow.needsAssessment = false; }
      await save();
      onProgress({ kind: "route", route, role: verifierTurn ? "verifier" : "main", taskId: session.activeTask?.id });
      onProgress({
        kind: "status",
        text: `${note}: ${modelLabel(route)}`,
      });
      const { promptWithHandoff, resumingDeferred, sections: turnSections } = prepareTurnPrompt({
        prompt, session, intent, taskRelation, priorTask, prompts, skills, handoff, attachments,
      });
      const executionPrompt = intent === "verify_plan" || intent === "continue_verify"
        ? `${promptWithHandoff}\n\nIndependently verify the plan. Propose precise changes for every finding. Work read-only; do not edit or save the plan.`
        : planningTurn ? planningPrompt(promptWithHandoff, session.projectPath, planPath!, planBefore ?? session.plan, await loadPlanningInstructions(), intent === "revise_plan" ? session.turns.at(-1)?.result : undefined) : promptWithHandoff;
      const { runnerPrompt, runThreadId, checkpoint, sections: runnerSections } = prepareRunnerPrompt({
        executionPrompt, session, intent, verifierTurn, planningTurn, skills,
      });
      trace.workflow = shape;
      trace.sections = redactTrace([...turnSections, ...promptChange("Pace planning / verifier instructions", promptWithHandoff, executionPrompt), ...runnerSections]);
      if (checkpoint) onProgress({ kind: "status", text: "Starting fresh thread from checkpoint…" });
      const stageStart = performance.now();
      if (!verifierTurn) session.undoneTurns = undefined;
      if (!planningTurn && !verifierTurn && intent !== "revise_plan") {
        try { editCapture = await beginFileEdits(this.store, session); }
        catch (error) { systemMessage(`File undo unavailable: ${String(error)}`); }
      }
      const role = verifierTurn ? "verifier" : "main";
      let completedAttemptId: string | undefined;
      let activeThreadId: string | undefined;
      const stageObjective = intent === "verify_plan" ? "Verify plan" : intent === "continue_verify" ? "Continue plan verification" : intent === "revise_plan" ? "Revise plan" : session.kind === "planning" ? "Draft plan" : "Complete request";
      let execution;
      try {
        execution = await durableRunner(runner, this.store, session, role, verifierTurn ? "verify" : planningTurn ? "plan" : "final", activateOnSave, async id => { completedAttemptId = id; }, undefined, effectiveMemory, publicRequest, publicSystems).run(
          runnerPrompt,
          session.projectPath,
          route,
          runThreadId,
          async (progress) => {
            if (progress.kind === "thread") {
              activeThreadId = progress.text;
              if (verifierTurn) { session.verifierThreadId = progress.text; session.verifier!.threadId = progress.text; }
              else session.threadId = progress.text;
              if (progress.text !== runThreadId) { if (verifierTurn) session.verifier!.threadTurnCount = 0; else session.threadTurnCount = 0; }
              if (intent !== "verify_plan" && intent !== "continue_verify" && !planningTurn && session.autoLaunchSkills?.length) session.autoLaunchThreadId = progress.text;
            } else if (progress.kind === "question") {
              onProgress({ ...progress, respond: (answers: UserAnswers) => {
                for (const item of progress.questions) {
                  const answer = answers[item.id]?.answers.join(", ");
                  if (item.isSecret) secretValues.push(item.question, item.header, ...item.options.flatMap(option => [option.label, option.description]), ...(answers[item.id]?.answers ?? []));
                  Object.assign(trace, redactTrace(trace, secretValues));
                  if (answer) answeredQuestions.push({ question: item.isSecret ? "[hidden]" : item.question, answer: item.isSecret ? "[hidden]" : answer });
                }
                progress.respond(answers);
              } });
            } else onProgress(progress);
          },
          signal,
          intent === "verify_plan" || intent === "continue_verify" ? "side" : planningTurn ? "planning" : "main",
          artifactWritableRoots,
          config.approvalMode,
          conversationArtifacts,
          { resolved: effectiveMemory, recallQuery: taskRelation === 'replace' || !runThreadId ? prompt : undefined },
          config.acpApprovalPolicy,
          effectiveAttachments,
        );
      } catch (error) {
        if (error instanceof AgentRunError) {
          const stageUsage = error.usage ?? error.accounting?.knownUsage;
          if (stageUsage) stages.push({
            objective: stageObjective,
            route,
            durationMs: Math.round(performance.now() - stageStart),
            usage: stageUsage,
            estimatedCostUsd: costForUsage(route, stageUsage),
          });
          const threadId = error.accounting?.threadId ?? activeThreadId ?? runThreadId;
          const hadTurn = !!(error.accounting?.turnId || stageUsage || error.context);
          if (verifierTurn) {
            if (threadId && hadTurn) session.verifier!.threadTurnCount = runThreadId && threadId === runThreadId ? (session.verifier!.threadTurnCount ?? 0) + 1 : 1;
            if (error.context) session.verifier!.context = error.context;
          } else {
            if (threadId && hadTurn) session.threadTurnCount = runThreadId && threadId === runThreadId ? (session.threadTurnCount ?? session.turns.length) + 1 : 1;
            if (threadId && error.context) {
              session.contextByThread ??= {};
              session.contextByThread[contextKey(route, threadId)] = error.context;
            }
            if (session.activeTask?.workflow && session.threadId) session.activeTask.workflow.mainThreadId = session.threadId;
          }
        }
        throw error;
      }
      await finishFileEdits();
      stages.push({
        objective: stageObjective,
        route,
        durationMs: Math.round(performance.now() - stageStart),
        usage: execution.usage,
        estimatedCostUsd: costForUsage(route, execution.usage),
      });
      if (execution.threadId) {
        if (verifierTurn) { session.verifierThreadId = execution.threadId; session.verifier!.threadId = execution.threadId; }
        else session.threadId = execution.threadId;
        if (!verifierTurn && intent !== "revise_plan" && !planningTurn && session.autoLaunchSkills?.length) session.autoLaunchThreadId = execution.threadId;
      }
      const planChanged = planningTurn
        ? await finishPlanArtifact({ session, route, planPath: planPath!, planBefore, planReference, systemMessage })
        : false;
      if (checkpoint && session.threadId === checkpoint.threadId) {
        session.threadId = undefined;
        onProgress({ kind: "error", text: "Fresh Codex thread ID was unavailable; the next turn will use retained conversation history." });
      }
      if (verifierTurn) {
        session.verifier!.threadTurnCount = runThreadId && execution.threadId === runThreadId ? (session.verifier!.threadTurnCount ?? 0) + 1 : 1;
        session.verifier!.context = execution.context;
      } else {
        session.threadTurnCount = runThreadId && session.threadId === runThreadId ? (session.threadTurnCount ?? session.turns.length) + 1 : 1;
        if (session.threadId) {
          session.contextByThread ??= {};
          if (execution.context) session.contextByThread[contextKey(route, session.threadId)] = execution.context;
          else delete session.contextByThread[contextKey(route, session.threadId)];
        }
        if (session.activeTask?.workflow) session.activeTask.workflow.mainThreadId = session.threadId;
      }
      signal?.throwIfAborted();
      const artifacts = changedArtifacts(
        artifactsBefore,
        await artifactSnapshot(conversationArtifacts).catch(
          () => new Map<string, number>(),
        ),
      );
      if (planChanged && planReference && !artifacts.includes(planReference)) artifacts.push(planReference);
      if (intent === "revise_plan") session.route = previousPlanRoute;

      const durationMs = Math.round(performance.now() - startedAt);
      const usage = addUsage(stages);
      const estimatedCostUsd = stages.every(
        (stage) => stage.estimatedCostUsd !== undefined,
      )
        ? stages.reduce((sum, stage) => sum + stage.estimatedCostUsd!, 0)
        : undefined;
      session.turns = [
        ...session.turns,
        {
          prompt,
          ...(intent ? { intent } : {}),
          ...(queuedOperation ? { operation: queuedOperation } : {}),
          ...(fileEdits ? { fileEdits } : {}),
          ...(displayPrompt ? { displayPrompt } : {}),
          ...(effectiveAttachments?.length ? { attachments: effectiveAttachments.map(item => ({ ...item })) } : {}),
          result: execution.result,
          memoryAttemptId: completedAttemptId,
          ...(memoryAttemptIds().length ? { memoryAttemptIds: memoryAttemptIds() } : {}),
          at: publicAt(session.activeTask?.id ?? session.id),
          route,
          routeNote: note,
          ...(systemMessages.length ? { systemMessages } : {}),
          ...(handoff ? { scoutHandoff: handoff } : {}),
          promptTrace: redactTrace(trace, secretValues),
          questions: answeredQuestions,
          durationMs,
          artifacts,
          usage,
          stages,
          routing,
          estimatedCostUsd,
        },
      ];
      transferPublic(session, (session.attempts ?? []).filter(a => !priorMemoryAttempts.has(a.id) && a.role !== 'status' && a.role !== 'aside'), session.turns.at(-1)!, [], publicSystems);
      const completedAttempt = session.attempts!.find(item => item.id === completedAttemptId)!;
      completedAttempt.observations.push({ kind: "artifacts", eventId: "artifacts", paths: artifacts });
      if (!verifierTurn && session.activeTask) { session.activeTask.latestOutcome = execution.result.slice(0, 2000); session.activeTask.failed = false; session.activeTask.assessment = "unknown"; }
      await save();
      session.turns.at(-1)!.promptTrace = redactTrace(trace, secretValues);
      if (resumingDeferred) session.deferredTurn = undefined;
      await save();
      return {
        session,
        result: execution.result,
        role: verifierTurn ? "verifier" : "main",
        note,
        route,
        durationMs,
        artifacts,
        usage,
        stages,
        routing,
        estimatedCostUsd,
      };
    } catch (error) {
      error = publicFailure(session, error);
      await finishFileEdits();
      if (error instanceof TransitionSaveError) throw error;
      const cancelled = !!signal?.aborted || error instanceof AgentRunError && error.accounting?.stopReason === "cancelled";
      const previousFailure = session.turns.at(-1);
      const repeatedFailure = previousFailure?.failed && !previousFailure.cancelled
        && samePromptRequest(previousFailure, { prompt, attachments });
      // A retry with no new edits can reuse the previous snapshot. Changed retries keep separate history.
      if (repeatedFailure && fileEdits === "none" && previousFailure.fileEdits) fileEdits = previousFailure.fileEdits;
      const retainedTurns = repeatedFailure &&
        (!previousFailure.fileEdits || previousFailure.fileEdits === "none" || fileEdits === previousFailure.fileEdits)
        ? session.turns.slice(0, -1) : session.turns;
      const discardedMemory = memoryAttemptIds();
      if (discardedMemory.length) session.memoryRetractedAttempts = [...new Set([...(session.memoryRetractedAttempts ?? []), ...discardedMemory])];
      const usage = addUsage(stages);
      const estimatedCostUsd = stages.length > 0 && stages.every(
        (stage) => stage.estimatedCostUsd !== undefined,
      )
        ? stages.reduce((sum, stage) => sum + stage.estimatedCostUsd!, 0)
        : undefined;
      session.turns = [
        ...retainedTurns,
        {
          prompt,
          ...(fileEdits ? { fileEdits } : {}),
          ...(displayPrompt ? { displayPrompt } : {}),
          ...(effectiveAttachments?.length ? { attachments: effectiveAttachments.map(item => ({ ...item })) } : {}),
          ...(intent ? { intent } : {}),
          ...(queuedOperation ? { operation: queuedOperation } : {}),
          result: cancelled ? "Turn cancelled by user" : String(error),
          at: publicAt(session.activeTask?.id ?? session.id),
          route,
          routeNote: note,
          ...(systemMessages.length ? { systemMessages } : {}),
          ...(handoff ? { scoutHandoff: handoff } : {}),
          promptTrace: redactTrace(trace, secretValues),
          questions: answeredQuestions,
          durationMs: Math.round(performance.now() - startedAt),
          failed: true,
          cancelled,
          ...(usage ? { usage } : {}),
          ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
          stages,
          routing,
        },
      ];
      transferPublic(session, (session.attempts ?? []).filter(a => !priorMemoryAttempts.has(a.id) && a.role !== 'status' && a.role !== 'aside'), session.turns.at(-1)!, repeatedFailure && !retainedTurns.includes(previousFailure!) ? [...(previousFailure?.publicTranscript ?? []), { id: `failure:${previousFailure!.at}`, at: previousFailure!.at, role: "main", kind: "system", text: previousFailure!.result }] : [], publicSystems);
      if (!verifierTurn && relationResolved && session.activeTask) { session.activeTask.latestOutcome = String(error).slice(0, 2000); session.activeTask.failed = true; session.activeTask.assessment = "unknown"; }
      await save();
      throw error;
    }
  }
}
