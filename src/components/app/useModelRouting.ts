import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { filterModelsByAgent, modelMenuTabsFor } from "../ModelMenu.js";
import type { AuthAccount } from "@agentclientprotocol/sdk/unstable";
import type { AcpConnectionState, AgentAuthState } from "../../shared/acp-contracts.js";
import type { Config, ManualWorkflow, Route, Session } from "../../shared/types.js";
import type { PaceStore } from "../../core/sessions.js";
import { manualSelection, saveNativeModeSelection, saveRoutingSelection } from "../../core/operations.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import { EFFORTS, sameAgent, withModels } from "../../shared/config.js";
import { currentVersionManifest, refreshVersionManifest } from "../../core/routing/pricing.js";
import { validateCatalogEntry } from "../../shared/agent-catalog.js";
import { isAgentSetupSelectable, modelFromKey, modelKey, modelLabel, groupModels, inspectAcp, readAvailableModels, type AvailableModel, type AgentSetup } from "../../integrations/models.js";
import { projectSessionAgentState } from "../../core/agent-service.js";
import type { Line } from "../Transcript.js";
import type { TurnJob } from "../turn-runner.js";

export const workflowChoices = [
  { shape: "single", label: "Single agent" },
  { shape: "scout", label: "Scout → Completion" },
  { shape: "plan", label: "Plan only" },
  { shape: "scout_plan", label: "Scout → Plan" },
] as const;
export type WorkflowShape = ManualWorkflow["shape"];
export type WorkflowStage = keyof ManualWorkflow["routes"];
export const workflowStages = (shape: WorkflowShape): WorkflowStage[] =>
  shape === "scout" || shape === "scout_plan" ? ["scout", "final"] : ["final"];

export type ManualWizard = {
  step: "workflow" | "model" | "effort";
  shape?: WorkflowShape;
  stageIndex: number;
  model?: string;
  routes: ManualWorkflow["routes"];
};

export type ModelRoutingOptions = {
  config: Config | undefined;
  setConfig: Dispatch<SetStateAction<Config | undefined>>;
  latestConfig?: RefObject<Config | undefined>;
  settingsReturnPendingRef?: RefObject<boolean>;
  session: Session | undefined;
  setSession: Dispatch<SetStateAction<Session | undefined>>;
  jobs: RefObject<Map<string, TurnJob>>;
  activeSessionId: RefObject<string | undefined>;
  store: PaceStore;
  rememberSession: (session: Session) => void;
  add: (role: Line["role"], text: string) => void;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
  liveAuthBySession?: Record<string, { state: AgentAuthState; accounts: AuthAccount[] }>;
  connectionBySession?: Record<string, { state: AcpConnectionState; detail?: string }>;
};

export function supportedEffortsForModel(
  targetKey: string,
  allModels: readonly AvailableModel[],
  availableModels: readonly AvailableModel[],
  manifestModels?: Readonly<Record<string, { efforts?: readonly string[] }>>,
): string[] {
  const saved = allModels.find(model => modelKey(model) === targetKey);
  const discovered = availableModels.find(model => modelKey(model) === targetKey);
  const manifestEfforts = saved?.agent === "codex"
    ? manifestModels?.[saved.model]?.efforts ?? []
    : [];
  return [...new Set([
    ...(discovered?.efforts ?? manifestEfforts),
    ...(saved?.efforts ?? []),
  ])];
}

export function useModelRouting({
  config, setConfig, latestConfig, settingsReturnPendingRef, session, setSession, jobs, activeSessionId, store, rememberSession, add, notify, liveAuthBySession, connectionBySession,
}: ModelRoutingOptions) {
  const [agentSetups, setAgentSetups] = useState<AgentSetup[]>([]);
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([]);
  const [agentCatalogStatus, setAgentCatalogStatus] = useState<Record<"codex" | "agy", "loading" | "ready" | "stale" | "unavailable">>({ codex: "loading", agy: "loading" });
  const [knownModels, setKnownModels] = useState(() => Object.keys(currentVersionManifest().models ?? {}));
  const modelCatalogStatus: "loading" | "ready" | "unavailable" = Object.values(agentCatalogStatus).some(status => status === "loading")
    ? "loading"
    : Object.values(agentCatalogStatus).every(status => status === "unavailable") ? "unavailable" : "ready";
  const modelCatalogRequest = useRef<Record<"codex" | "agy", number>>({ codex: 0, agy: 0 });
  const manifestRequest = useRef(0);
  const [modelMenu, setModelMenu] = useState<
    "models" | "efforts" | undefined
  >();
  const [modelMenuFilter, setModelMenuFilter] = useState<string>("all");
  const [manualMenu, setManualMenu] = useState(false);
  const [workflowOnly, setWorkflowOnly] = useState(false);
  const [manualWizard, setManualWizard] = useState<ManualWizard>({ step: "workflow", stageIndex: 0, routes: {} });
  const [menuModel, setMenuModel] = useState("");
  const [menuIndex, setMenuIndex] = useState(0);
  const activeModelKeyRef = useRef<string | undefined>(undefined);
  const lastFilteredRef = useRef<string[]>([]);

  const setupByAgent = new Map(agentSetups.map(setup => [setup.agent, setup]));
  const isAgentSelectable = (agent: string) =>
    validateCatalogEntry(agent).ok && isAgentSetupSelectable(agent, setupByAgent.get(agent as "codex" | "agy"));

  const allModels = (() => {
    const catalog: AvailableModel[] = [
      ...availableModels.filter(model => isAgentSelectable(model.agent)),
      ...knownModels
        .filter(() => isAgentSelectable("codex"))
        .map(model => ({ agent: "codex", backend: "acp", model,
          efforts: [...(currentVersionManifest().models?.[model]?.efforts ?? EFFORTS)],
          defaultEffort: currentVersionManifest().models?.[model]?.efforts[0] ?? "medium" })),
    ];
    const byKey = new Map(catalog.map(model => [modelKey(model), model]));
    for (const saved of config?.models ?? []) {
      if (!isAgentSelectable(saved.agent)) continue;
      byKey.set(modelKey(saved), { ...byKey.get(modelKey(saved)), ...saved });
    }
    return groupModels([...byKey.values()]);
  })();
  const menuModels = allModels.map(modelKey);
  const modelMenuTabs = useMemo(
    () => modelMenuTabsFor(menuModels, agentCatalogStatus),
    [menuModels.join("\0"), agentCatalogStatus.codex, agentCatalogStatus.agy],
  );
  const effectiveModelMenuFilter = modelMenuTabs.includes(modelMenuFilter) ? modelMenuFilter : "all";
  const filteredMenuModels = useMemo(
    () => filterModelsByAgent(menuModels, effectiveModelMenuFilter),
    [menuModels.join("\0"), effectiveModelMenuFilter],
  );
  useEffect(() => {
    if (modelMenu !== "models") {
      lastFilteredRef.current = filteredMenuModels;
      return;
    }
    const prev = lastFilteredRef.current;
    const listChanged = prev.length !== filteredMenuModels.length || prev.some((item, i) => item !== filteredMenuModels[i]);
    if (listChanged) {
      lastFilteredRef.current = filteredMenuModels;
      const anchor = activeModelKeyRef.current;
      if (anchor) {
        const preservedIdx = filteredMenuModels.indexOf(anchor);
        if (preservedIdx >= 0) {
          if (preservedIdx !== menuIndex) setMenuIndex(preservedIdx);
          return;
        }
      }
      const clamped = filteredMenuModels.length > 0 ? Math.max(0, Math.min(menuIndex, filteredMenuModels.length - 1)) : 0;
      if (clamped !== menuIndex) setMenuIndex(clamped);
      activeModelKeyRef.current = filteredMenuModels[clamped];
      return;
    }
    activeModelKeyRef.current = filteredMenuModels[menuIndex];
  }, [modelMenu, filteredMenuModels, menuIndex]);
  const cycleModelMenuFilter = (delta: 1 | -1) => {
    if (modelMenuTabs.length <= 1) return;
    const currentIdx = Math.max(0, modelMenuTabs.indexOf(effectiveModelMenuFilter));
    const nextFilter = modelMenuTabs[(currentIdx + delta + modelMenuTabs.length) % modelMenuTabs.length]!;
    const currentKey = filteredMenuModels[menuIndex] ?? activeModelKeyRef.current;
    const nextFiltered = filterModelsByAgent(menuModels, nextFilter);
    const preservedIdx = currentKey ? nextFiltered.indexOf(currentKey) : -1;
    const nextIndex = preservedIdx >= 0 ? preservedIdx : 0;
    setModelMenuFilter(nextFilter);
    lastFilteredRef.current = nextFiltered;
    activeModelKeyRef.current = nextFiltered[nextIndex];
    setMenuIndex(nextIndex);
  };
  const manifestModels = currentVersionManifest().models;
  const effortsByModel = Object.fromEntries(
    menuModels.map(key => [key, supportedEffortsForModel(key, allModels, availableModels, manifestModels)]),
  );
  const selectedModel = allModels.find(model => modelKey(model) === menuModel);
  const menuEfforts: string[] = [...new Set([
    ...(effortsByModel[menuModel] ?? []),
    "Use native defaults",
  ])];
  const functionAgent = modelFromKey(menuModel) ?? session?.route;
  const agentSetup = functionAgent?.backend === "acp" ? agentSetups.find(item => item.agent === functionAgent.agent) : undefined;
  const sessionAgentSetup = session?.route.backend === "acp" ? agentSetups.find(item => item.agent === session.route.agent) : undefined;
  const sessionAgentState = projectSessionAgentState({
    session,
    setup: sessionAgentSetup,
    liveAuth: session ? liveAuthBySession?.[session.id] : undefined,
    connection: session ? connectionBySession?.[session.id] : undefined,
  });
  const nativeModes = agentSetup?.modes ?? [];
  const updateNativeMode = async (id: string | undefined) => {
    if (!session) return;
    if (jobs.current.has(session.id)) throw new Error("Wait for the active turn before changing its mode.");
    if (session.route.backend !== "acp") throw new Error("Native modes are only available for ACP agents.");
    const updated = await saveNativeModeSelection(store, session, id);
    setSession(updated); rememberSession(updated);
  };
  const selectNativeMode = async (id: string) => {
    if (!session || !functionAgent || !nativeModes.some(item => item.id === id)) return;
    if (jobs.current.has(session.id)) { add("error", "Wait for the active turn before changing its mode."); return; }
    if (!sameAgent(session.route, functionAgent)) { showStatusNotice("info", "Choose this agent manually before changing its mode.", session.id); return; }
    try {
      await updateNativeMode(id);
      showStatusNotice("success", `${functionAgent.agent} mode: ${id}.`, session.id);
    } catch (error) { add("error", `Could not save native mode: ${String(error)}`); }
  };
  const saveNativeMode = (id: string) => updateNativeMode(id);
  const clearNativeMode = () => updateNativeMode(undefined);
  const modelCatalogAbort = useRef<Partial<Record<"codex" | "agy", AbortController>>>({});
  const publishAgentSetup = (setup: AgentSetup) => {
    setAgentSetups(previous => [...previous.filter(item => item.agent !== setup.agent), setup]);
    setAvailableModels(previous => [
      ...previous.filter(item => item.agent !== setup.agent),
      ...(isAgentSetupSelectable(setup.agent, setup) ? setup.models : []),
    ]);
    setAgentCatalogStatus(previous => ({ ...previous, [setup.agent]: setup.status === "unavailable" ? "unavailable" : "ready" }));
  };
  const refreshModelCatalog = (forceManifest = false, targetAgents?: readonly ("codex" | "agy")[]) => {
    const manifestRequestId = ++manifestRequest.current;
    void refreshVersionManifest(fetch, undefined, forceManifest).then(manifest => {
      if (manifestRequestId === manifestRequest.current) setKnownModels(Object.keys(manifest.models ?? {}));
    });
    const agents = targetAgents ?? ["codex", "agy"];
    for (const agent of agents) {
      const request = ++modelCatalogRequest.current[agent];
      modelCatalogAbort.current[agent]?.abort();
      const controller = new AbortController();
      modelCatalogAbort.current[agent] = controller;
      setAgentCatalogStatus(previous => ({
        ...previous,
        [agent]: previous[agent] === "ready" || previous[agent] === "stale" ? "stale" : "loading",
      }));
      void inspectAcp(agent, undefined, undefined, controller.signal).then(setup => {
        if (request !== modelCatalogRequest.current[agent]) return;
        publishAgentSetup(setup);
      }).catch(error => {
        if (request !== modelCatalogRequest.current[agent] || controller.signal.aborted) return;
        const cached = agentSetups.find(item => item.agent === agent);
        const hasCachedCatalog = cached && cached.status !== "unavailable";
        setAgentCatalogStatus(previous => ({ ...previous, [agent]: hasCachedCatalog ? "stale" : "unavailable" }));
        if (!cached) {
          const setup: AgentSetup = {
            agent,
            status: "unavailable",
            detail: String(error),
            login: agent === "codex" ? "ACP authenticate" : "agy acp --login",
            installed: false,
            compatiblePlatform: validateCatalogEntry(agent).compatiblePlatform,
            compatibleProtocol: false,
            compatibleVersion: false,
            models: [],
            modes: [],
            capabilities: {
              resume: { status: "unknown" }, images: { status: "unknown" },
              steering: { status: "unknown" }, compaction: { status: "unknown" },
            },
            auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
          };
          setAgentSetups(previous => [...previous.filter(item => item.agent !== agent), setup]);
        }
      }).finally(() => {
        if (request === modelCatalogRequest.current[agent] && modelCatalogAbort.current[agent] === controller) {
          delete modelCatalogAbort.current[agent];
        }
      });
    }
  };
  useEffect(() => {
    refreshModelCatalog();
    return () => {
      manifestRequest.current++;
      for (const agent of ["codex", "agy"] as const) {
        modelCatalogRequest.current[agent]++;
        modelCatalogAbort.current[agent]?.abort();
      }
    };
  }, []);
  const saveModels = async (models: Config["models"], confirmation: string) => {
    const base = latestConfig?.current ?? config;
    if (!base) return;
    try {
      const updated = withModels(base, models);
      await store.saveConfig(updated);
      if (latestConfig) latestConfig.current = updated;
      setConfig(updated);
      showStatusNotice("success", confirmation, session?.id);
    } catch (error) {
      add("error", `Could not save models: ${String(error)}`);
    }
  };
  const toggleModel = (key: string) => {
    const base = latestConfig?.current ?? config;
    if (!base) return;
    const route = modelFromKey(key);
    const discovered = allModels.find(model => modelKey(model) === key);
    if (!route || !discovered || !isAgentSelectable(route.agent)) return;
    const found = base.models.find((model) => sameAgent(model, route) && model.model === route.model);
    const enabled = found?.enabled === false || !found;
    const models = found
      ? base.models.map((model) =>
          sameAgent(model, route) && model.model === route.model ? { ...model, enabled } : model,
        )
      : [
          ...base.models,
          {
            ...discovered,
            enabled: true,
          },
        ];
    void saveModels(models, `${modelLabel(discovered)} ${enabled ? "enabled" : "disabled"}.`);
  };
  const applyNativeDefaultsForModel = async (targetKey: string) => {
    const base = latestConfig?.current ?? config;
    const route = modelFromKey(targetKey);
    const discovered = allModels.find(model => modelKey(model) === targetKey);
    if (!base || !session || !route || !discovered || !isAgentSelectable(route.agent)) return;
    if (jobs.current.has(session.id)) {
      add("error", "Wait for the current turn to finish before changing its manual route.");
      return;
    }
    try {
      const existing = base.models.find(item => sameAgent(item, route) && item.model === route.model);
      const models = existing
        ? base.models.map(item => sameAgent(item, route) && item.model === route.model ? { ...item, enabled: true, defaultEffort: undefined } : item)
        : [...base.models, { ...discovered, defaultEffort: undefined, enabled: true }];
      const updated = withModels(base, models);
      await store.saveConfig(updated);
      if (latestConfig) latestConfig.current = updated;
      setConfig(updated);
      await saveRouting(session, { agent: route.agent, backend: route.backend, model: route.model });
      showStatusNotice("success", `Manual route: ${modelLabel(discovered)} using native defaults.`, session.id);
    } catch (error) {
      add("error", `Could not select native defaults: ${String(error)}`);
    }
  };
  const toggleEffort = (effort: string, explicitModelKey?: string) => {
    if (effort === "Use native defaults") {
      void applyNativeDefaultsForModel(explicitModelKey ?? menuModel);
      return;
    }
    const base = latestConfig?.current ?? config;
    if (!base) return;
    const targetKey = explicitModelKey ?? menuModel;
    const route = modelFromKey(targetKey);
    const targetModel = allModels.find(model => modelKey(model) === targetKey);
    if (!route || !targetModel) return;
    const found = base.models.find((model) => sameAgent(model, route) && model.model === route.model);
    const present = found?.efforts.includes(effort) ?? false;
    if (present && found?.efforts.length === 1) {
      add(
        "error",
        "Keep at least one setting; disable the model from the model list.",
      );
      return;
    }
    const models = found
      ? base.models.map((model) =>
          sameAgent(model, route) && model.model === route.model
            ? {
                ...model,
                efforts: present
                  ? model.efforts.filter((value) => value !== effort)
                  : [...model.efforts, effort],
                defaultEffort:
                  model.defaultEffort === effort && present
                    ? model.efforts.find((value) => value !== effort)
                    : model.defaultEffort,
              }
            : model,
        )
      : [
          ...base.models,
          { ...targetModel, efforts: [effort], defaultEffort: effort, enabled: true },
        ];
    void saveModels(
      models,
      `${modelLabel(targetModel)}: ${effort} ${present ? "disabled" : "enabled"}.`,
    );
  };
  const showStatusNotice = (severity: TransientNotice["severity"], text: string, targetSessionId?: string) => {
    if (notify) notify(severity, text, targetSessionId ?? session?.id);
    else add("info", text);
  };
  const [pendingRoutePreview, setPendingRoutePreview] = useState<{ sessionId: string; routingMode: Session["routingMode"]; route: Route; manualWorkflow?: ManualWorkflow }>();
  const routeSaveSequence = useRef(new Map<string, number>());
  useEffect(() => {
    setPendingRoutePreview(current => current?.sessionId === activeSessionId.current ? current : undefined);
  }, [session?.id, activeSessionId]);
  const saveRouting = async (target: Session, selection: Route | ManualWorkflow | "auto") => {
    if (jobs.current.has(target.id)) throw new Error("Wait for the current turn to finish before changing routing.");
    const request = (routeSaveSequence.current.get(target.id) ?? 0) + 1;
    routeSaveSequence.current.set(target.id, request);
    const preview = selection === "auto"
      ? { sessionId: target.id, routingMode: "auto" as const, route: target.route, manualWorkflow: undefined }
      : (() => {
          const applied = manualSelection(target, selection);
          return { sessionId: target.id, routingMode: applied.routingMode, route: applied.route, manualWorkflow: applied.manualWorkflow };
        })();
    if (activeSessionId.current === target.id) setPendingRoutePreview(preview);
    try {
      const updated = await saveRoutingSelection(store, target, selection, () => activeSessionId.current === target.id);
      if (routeSaveSequence.current.get(target.id) === request) {
        rememberSession(updated);
      }
      if (activeSessionId.current === updated.id && routeSaveSequence.current.get(target.id) === request) {
        setPendingRoutePreview(undefined);
        setSession(updated);
      }
      return updated;
    } catch (error) {
      if (activeSessionId.current === target.id && routeSaveSequence.current.get(target.id) === request) setPendingRoutePreview(undefined);
      throw error;
    }
  };
  const selectManualRoute = async (target: Route | string) => {
    if (typeof target === "string") {
      const effort = target;
      if (!config || !session || !menuModel) return;
      const base = modelFromKey(menuModel);
      const discovered = allModels.find(model => modelKey(model) === menuModel);
      if (!base || !discovered || !isAgentSelectable(base.agent)) return;
      if (jobs.current.has(session.id)) { add("error", "Wait for the current turn to finish before changing its manual route."); return; }
      if (effort === "Use native defaults") {
        try {
          const models = config.models.some(item => modelKey(item) === menuModel) ? config.models.map(item => modelKey(item) === menuModel ? { ...item, enabled: true } : item) : [...config.models, { ...discovered, enabled: true }];
          const updated = withModels(config, models);
          await store.saveConfig(updated); setConfig(updated);
          await saveRouting(session, base);
          if (settingsReturnPendingRef) settingsReturnPendingRef.current = false;
          setModelMenu(undefined);
          showStatusNotice("success", `Manual route: ${modelLabel(discovered)} using native defaults.`, session.id);
        } catch (error) { add("error", `Could not select model: ${String(error)}`); }
        return;
      }
      if (jobs.current.has(session.id)) {
        add("error", "Wait for the current turn to finish before changing its manual route.");
        return;
      }
      try {
        const existing = config.models.find((model) => sameAgent(model, base) && model.model === base.model);
        const models = existing
          ? config.models.map((model) => sameAgent(model, base) && model.model === base.model
            ? { ...model, enabled: true, efforts: model.efforts.includes(effort) ? model.efforts : [...model.efforts, effort] }
            : model)
          : [...config.models, { ...discovered, efforts: discovered.efforts.includes(effort) ? discovered.efforts : [...discovered.efforts, effort], defaultEffort: discovered.defaultEffort ?? effort, enabled: true }];
        const updatedConfig = withModels(config, models);
        await store.saveConfig(updatedConfig);
        setConfig(updatedConfig);
        await saveRouting(session, { ...base, effort });
        if (settingsReturnPendingRef) settingsReturnPendingRef.current = false;
        setModelMenu(undefined);
        showStatusNotice("success", `Manual route: ${modelLabel({ ...discovered, effort })}.`, session.id);
      } catch (error) {
        add("error", `Could not select model: ${String(error)}`);
      }
      return;
    }
    const route = target;
    setManualMenu(false);
    if (!session) return;
    if (!isAgentSelectable(route.agent)) {
      const setup = setupByAgent.get(route.agent as "codex" | "agy");
      add("error", setup?.detail ?? `${route.agent} is incompatible or unavailable.`);
      return;
    }
    try {
      await saveRouting(session, route);
      showStatusNotice("success", `Manual routing enabled: ${modelLabel(route)}.`, session.id);
    } catch (error) {
      add("error", `Could not save manual route: ${String(error)}`);
    }
  };
  const enabledModels = (config?.models ?? []).filter((m) => m.enabled !== false && isAgentSelectable(m.agent));
  const manualRoutes: Route[] = enabledModels.flatMap((m) =>
    m.efforts.length ? m.efforts.map((e) => ({ agent: m.agent, backend: m.backend, model: m.model, effort: e })) : [{ agent: m.agent, backend: m.backend, model: m.model }],
  );
  const availableWorkflows = workflowChoices.filter(choice =>
    !["scout", "scout_plan"].includes(choice.shape) || enabledModels.length > 0);
  const manualStage = manualWizard.shape ? workflowStages(manualWizard.shape)[manualWizard.stageIndex] : undefined;
  const manualOptions = manualWizard.step === "workflow"
    ? ["Delegate choice to Vex", ...availableWorkflows.map(choice => choice.label)]
    : manualWizard.step === "model"
      ? ["Delegate choice to Vex", ...enabledModels.map(modelLabel)]
      : ["Delegate choice to Vex", ...(enabledModels.find(m => modelKey(m) === manualWizard.model)?.efforts ?? []), "Use native defaults"];
  const saveWorkflow = async (shape: WorkflowShape, routes: ManualWorkflow["routes"]) => {
    if (!session) return;
    try {
      await saveRouting(session, { shape, routes });
      setManualMenu(false);
      showStatusNotice("success", `Manual ${shape} workflow saved. Send the task as your next message.`, session.id);
    } catch (error) { add("error", `Could not save workflow: ${String(error)}`); }
  };
  const finishManualStage = async (selection: Route | "vex") => {
    if (!session || !manualWizard.shape || !manualStage) return;
    const routes = { ...manualWizard.routes, [manualStage]: selection };
    const nextIndex = manualWizard.stageIndex + 1;
    if (nextIndex < workflowStages(manualWizard.shape).length) {
      setManualWizard({ ...manualWizard, step: "model", stageIndex: nextIndex, model: undefined, routes });
      setMenuIndex(0);
      return;
    }
    await saveWorkflow(manualWizard.shape, routes);
  };
  const selectManualOption = (index: number) => {
    if (manualWizard.step === "workflow") {
      if (index === 0) {
        if (!session) return;
        void saveRouting(session, "auto").then(() => {
          setManualMenu(false);
          showStatusNotice("success", "Workflow choice delegated to Vex.", session.id);
        }).catch(error => add("error", `Could not save routing mode: ${String(error)}`));
        return;
      }
      const shape = availableWorkflows[index - 1]?.shape;
      if (!shape) return;
      if (workflowOnly) {
        void saveWorkflow(shape, Object.fromEntries(workflowStages(shape).map(stage => [stage, "vex"])));
        return;
      }
      setManualWizard({ step: "model", shape, stageIndex: 0, routes: {} });
    } else if (manualWizard.step === "model") {
      if (index === 0) { void finishManualStage("vex"); return; }
      const model = enabledModels[index - 1];
      if (!model) return;
      setManualWizard({ ...manualWizard, step: "effort", model: modelKey(model) });
    } else {
      if (!manualWizard.model) return;
      const model = enabledModels.find(item => modelKey(item) === manualWizard.model);
      if (!model) return;
      const effort = manualOptions[index];
      void finishManualStage(index === manualOptions.length - 1 ? { agent: model.agent, backend: model.backend, model: model.model } : index === 0 ? { selection: "vex", agent: model.agent, backend: model.backend, model: model.model } : { agent: model.agent, backend: model.backend, model: model.model, effort });
    }
    setMenuIndex(0);
  };

  return {
    availableModels, setKnownModels, modelCatalogStatus, agentCatalogStatus, publishAgentSetup,
    agentSetups, agentSetup, sessionAgentState, nativeModes, selectNativeMode, saveNativeMode, clearNativeMode, modelMenu, setModelMenu, manualMenu, setManualMenu,
    setWorkflowOnly, manualWizard, setManualWizard, menuModel, setMenuModel, menuIndex, setMenuIndex,
    modelMenuFilter: effectiveModelMenuFilter, setModelMenuFilter, modelMenuTabs, filteredMenuModels, cycleModelMenuFilter,
    menuModels, menuEfforts, refreshModelCatalog, toggleModel, toggleEffort, saveRouting, selectManualRoute,
    enabledModels, manualRoutes, availableWorkflows, manualStage, manualOptions, saveWorkflow, selectManualOption, pendingRoutePreview,
  };
}
