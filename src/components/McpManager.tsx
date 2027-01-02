import { watch, type FSWatcher } from "node:fs";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdin, useStdout } from "ink";
import stringWidth from "string-width";
import {
  MCP_ENV_NAME_PATTERN,
  adoptDiscoveredMcpCandidates,
  getNativeMcpAdapter,
  getNativeWatchPaths,
  inspectNativeMcpDiscovery,
  mcpVerificationCacheKey,
  mcpViewKey,
  recordMcpDiscoveryDecisions,
  redactMcpSecrets,
  resolveNativeMcpTarget,
  resolveUnsupportedAgentAdapter,
  type McpAgentCapabilities,
  type McpConsentCandidate,
  type McpServerView,
  type McpSessionAttachment,
  type McpSourceKind,
  type McpTransportConfig,
  type McpVerificationState,
  type NativeMcpApplyResult,
  type NativeMcpChangePlan,
  type NativeMcpChangeRequest,
  type NativeMcpTargetRef,
} from "../core/mcp/index.js";
import { discoverAndListMcpViews, executePaceMcpCommand, testMcpServer, type McpTestTarget } from "../integrations/mcp-service.js";
import type { AgentName } from "../shared/usage.js";
import { useTheme } from "../shared/colors.js";
import {
  FULLSCREEN_MOUSE_DISABLE,
  MOUSE_CLICK_WHEEL_ENABLE,
  SGR_MOUSE_ANY_RE,
  matchesKeybinding,
  parseSgrMouseEvents,
  stripSgrMouseSequences,
  useFocusScope,
  useScopedInput,
} from "../ui/input/index.js";
import { Divider } from "../ui/primitives/index.js";
import {
  computeManagerListWindow,
  computeManagerShellLayout,
  ManagerList,
  ManagerShell,
  type ManagerNavItem,
} from "../ui/layouts/ManagerShell.js";
import { estimateMcpConsentDialogHeight, McpConsentDialog } from "./McpConsentDialog.js";
import { estimateNativeConsentDialogHeight, McpNativeConsentDialog } from "./mcp/McpNativeConsentDialog.js";
import {
  assignedAgentsSummary,
  buildAddCommandArgs,
  buildAgentToggleArgs,
  buildAllAgentsToggleArgs,
  buildEditCommandArgs,
  createAddDraft,
  createEditDraft,
  findHitRegion,
  resolveDiscoveredAgents,
  serverHasDiagnostics,
  serverListStatus,
  validateFormDraft,
  type HitRegion,
  type McpAgentInfo,
  type McpFormDraft,
} from "./mcp/model.js";
import {
  getDetailFocusItems,
  McpServerDetail,
  type DetailActionId,
} from "./mcp/McpServerDetail.js";
import {
  getFormFieldOrder,
  isTextFormField,
  McpServerForm,
  type FormFieldId,
} from "./mcp/McpServerForm.js";

export type McpManagerService = {
  list: (
    project: string,
    signal?: AbortSignal,
    verifications?: ReadonlyMap<string, McpVerificationState>,
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  ) => Promise<McpServerView[]>;
  listWithWarnings?: (
    project: string,
    signal?: AbortSignal,
    verifications?: ReadonlyMap<string, McpVerificationState>,
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  ) => Promise<{ views: McpServerView[]; pendingConsent?: McpConsentCandidate[]; warnings: string[] }>;
  adopt?: (candidates: readonly McpConsentCandidate[]) => Promise<{ added: string[]; updated: string[]; warnings: string[] }>;
  recordDecision?: (candidates: readonly McpConsentCandidate[], decision: "native_only" | "removed") => Promise<void>;
  run: (args: string[], project: string, options?: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<string>;
  test?: (
    name: string,
    options?: { signal?: AbortSignal; project?: string; target?: McpTestTarget },
  ) => Promise<McpVerificationState>;
  planNativeChange?: (
    agent: AgentName,
    request: NativeMcpChangeRequest,
    project: string,
  ) => Promise<NativeMcpChangePlan>;
  applyNativeChange?: (
    plan: NativeMcpChangePlan,
    consent: { approved: boolean },
  ) => Promise<NativeMcpApplyResult>;
};

export const defaultMcpManagerService: McpManagerService = {
  list: async (project, _signal, verifications, capabilitiesByAgent) =>
    (await inspectNativeMcpDiscovery({ project, verifications, capabilitiesByAgent })).views,
  listWithWarnings: (project, _signal, verifications, capabilitiesByAgent) =>
    discoverAndListMcpViews({ project, verifications, capabilitiesByAgent }),
  adopt: candidates => adoptDiscoveredMcpCandidates(candidates),
  recordDecision: (candidates, decision) => recordMcpDiscoveryDecisions(candidates, decision),
  run: async (args, project, options) => {
    const res = await executePaceMcpCommand(args, project, options);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || "MCP operation failed.");
    return res.stdout;
  },
  test: (name, options) => testMcpServer(name, {
    ...options,
    project: options?.project ?? options?.target?.project,
  }),
  planNativeChange: async (agent, request, project) => {
    const adapter = getNativeMcpAdapter(agent) ?? resolveUnsupportedAgentAdapter(agent);
    if (!adapter.planChange) {
      return {
        agent,
        agentDisplayName: adapter.displayName,
        kind: request.kind,
        serverName: request.name,
        ...(request.targetRef?.registrationKey ? { registrationKey: request.targetRef.registrationKey } : {}),
        targetPath: request.targetRef?.sourcePath ?? "",
        sourceKind: request.targetRef?.sourceKind ?? "user",
        summary: `Direct native MCP management is not supported for "${adapter.displayName}".`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: `Agent "${adapter.displayName}" does not support native MCP edits.`,
      };
    }
    if (request.kind !== "add" && (!request.targetRef?.sourcePath || !request.targetRef.registrationKey?.startsWith("native:"))) {
      throw new Error("An exact native registration must be selected. Refresh and select it again.");
    }
    const target = request.kind === "add" ? undefined : await resolveNativeMcpTarget({
      agent,
      name: request.name,
      ...request.targetRef,
      sourcePath: request.targetRef?.sourcePath ?? "",
      project: request.targetRef?.project ?? project,
    });
    if (request.kind !== "add" && !target) {
      throw new Error("Selected native registration no longer exists. Refresh and select it again.");
    }
    const plan = await adapter.planChange({ ...request, target }, { project });
    return { ...plan, targetRef: { ...request.targetRef, agent, name: request.name, project } };
  },
  applyNativeChange: async (plan, consent) => {
    const adapter = getNativeMcpAdapter(plan.agent) ?? resolveUnsupportedAgentAdapter(plan.agent);
    if (!adapter.applyChange) {
      throw new Error(plan.reason ?? `Direct native MCP management is not supported for "${adapter.displayName}".`);
    }
    if (plan.kind !== "add") {
      if (!plan.targetRef || !await resolveNativeMcpTarget({
        ...plan.targetRef, sourcePath: plan.targetRef.sourcePath ?? "", agent: plan.agent, name: plan.serverName,
      })) throw new Error("Selected native registration changed. Refresh and review it again.");
    }
    return adapter.applyChange(plan, consent);
  },
};

function buildNativeTargetRef(
  item: McpServerView,
  agent: AgentName,
  project: string,
): Partial<NativeMcpTargetRef> {
  const eff = item.effectiveAgents?.[agent];
  const src = item.sources?.find(s => s.agent === agent && (!eff?.sourcePath || s.sourcePath === eff.sourcePath))
    ?? item.sources?.find(s => s.agent === agent);
  const sourcePath = eff?.sourcePath ?? src?.sourcePath;
  const sourceKind: McpSourceKind | undefined = eff?.sourceKind ?? src?.sourceKind;
  const pluginId = eff?.pluginId ?? src?.pluginId;
  return {
    agent,
    name: item.name,
    registrationKey: eff?.registrationKey ?? (item.ownership === "native" ? mcpViewKey(item) : undefined),
    project,
    ...(sourcePath ? { sourcePath } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(pluginId ? { pluginId } : {}),
  };
}

function buildTestTarget(item: McpServerView, project: string): McpTestTarget {
  const regKey = mcpViewKey(item);
  const effEntries = Object.entries(item.effectiveAgents ?? {});
  const nativeEntries = effEntries.filter(([, eff]) => eff?.sourcePath && eff.configured !== "removed");
  const identities = new Set(nativeEntries.map(([, eff]) => eff?.registrationKey).filter(Boolean));
  if (identities.size > 1) throw new Error("Multiple native registrations remain. Select a specific registration.");
  const preferredEff = nativeEntries.find(([, eff]) => eff?.activeNatively) ?? nativeEntries[0];
  const sourceAgent = (preferredEff?.[0] as AgentName | undefined) ?? item.sources?.[0]?.agent;
  const sourcePath = preferredEff?.[1]?.sourcePath ?? item.sources?.find(s => s.agent === sourceAgent)?.sourcePath;
  const sourceKind = preferredEff?.[1]?.sourceKind ?? item.sources?.find(s => s.agent === sourceAgent)?.sourceKind;
  const pluginId = preferredEff?.[1]?.pluginId ?? item.sources?.find(s => s.agent === sourceAgent)?.pluginId;
  const isPaceRecord = Boolean(item.id && item.ownership !== "native" && item.ownership !== "both" && !regKey.startsWith("native:"));
  return {
    registrationKey: isPaceRecord ? regKey : preferredEff?.[1]?.registrationKey ?? regKey,
    ...(isPaceRecord && item.id ? { id: item.id } : {}),
    ...(item.origin ? { origin: item.origin } : {}),
    ...(sourceAgent ? { agent: sourceAgent } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(pluginId ? { pluginId } : {}),
    ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
    project,
  };
}

type PaneFocus = "header" | "nav" | "detail" | "form";
type FormMode = { kind: "add" } | { kind: "edit"; key: string; name: string } | undefined;

export function McpManager({
  project,
  sessionId,
  initialAgent: _initialAgent,
  availableAgents,
  capabilitiesByAgent,
  sessionMcp,
  verificationsCache,
  nativeWatchPaths,
  width,
  height,
  onClose,
  service = defaultMcpManagerService,
}: {
  project: string;
  sessionId?: string;
  initialAgent?: AgentName;
  availableAgents?: readonly McpAgentInfo[];
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>;
  verificationsCache?: Map<string, McpVerificationState>;
  nativeWatchPaths?: readonly string[];
  width: number;
  height: number;
  onClose: () => void;
  service?: McpManagerService;
}) {
  const theme = useTheme();
  const { stdout } = useStdout();
  const stdinContext = useStdin() as {
    internal_eventEmitter?: {
      on?: (event: string, listener: (data: unknown) => void) => void;
      off?: (event: string, listener: (data: unknown) => void) => void;
      removeListener?: (event: string, listener: (data: unknown) => void) => void;
    };
  };
  const internal_eventEmitter = stdinContext.internal_eventEmitter;

  const [servers, setServers] = useState<McpServerView[]>([]);
  const [discoveryWarnings, setDiscoveryWarnings] = useState<string[]>([]);
  const [pendingConsent, setPendingConsent] = useState<McpConsentCandidate[]>([]);
  const [consentCandidates, setConsentCandidates] = useState<McpConsentCandidate[]>([]);
  const [nativeConsentPlans, setNativeConsentPlans] = useState<NativeMcpChangePlan[]>([]);
  const [nativeConsentOnSuccess, setNativeConsentOnSuccess] = useState<(() => void) | undefined>(undefined);
  const [testingServerKey, setTestingServerKey] = useState<string | undefined>(undefined);
  const dismissedConsentKeysRef = useRef(new Set<string>());

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [navScrollOffset, setNavScrollOffset] = useState<number | undefined>(undefined);
  const [serverQuery, setServerQuery] = useState("");
  const [serverSearching, setServerSearching] = useState(false);

  const [paneFocus, setPaneFocus] = useState<PaneFocus>("nav");
  const [headerFocusIndex, setHeaderFocusIndex] = useState<0 | 1>(1);
  const [narrowPane, setNarrowPane] = useState<"nav" | "detail">("nav");
  const [detailFocusIndex, setDetailFocusIndex] = useState(0);
  const [detailScrollOffset, setDetailScrollOffset] = useState(0);
  const [toolQuery, setToolQuery] = useState("");
  const [toolSearching, setToolSearching] = useState(false);
  const [expandedTools, setExpandedTools] = useState<Set<string>>(() => new Set());
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const [formMode, setFormMode] = useState<FormMode>(undefined);
  const formReturnPaneRef = useRef<"header" | "nav" | "detail">("nav");
  const [addDraft, setAddDraft] = useState<McpFormDraft | undefined>(undefined);
  const [editDrafts, setEditDrafts] = useState<Record<string, McpFormDraft>>({});
  const [formFocusField, setFormFocusField] = useState<FormFieldId>("name");
  const [formError, setFormError] = useState("");
  const [formScrollOffset, setFormScrollOffset] = useState(0);

  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");

  const localVerifications = useRef(new Map<string, McpVerificationState>());
  const verifications = verificationsCache ?? localVerifications.current;
  const capabilitiesRef = useRef(capabilitiesByAgent);
  capabilitiesRef.current = capabilitiesByAgent;
  const capabilitiesKey = useMemo(() => JSON.stringify(capabilitiesByAgent ?? {}), [capabilitiesByAgent]);
  const mounted = useRef(false);
  const operation = useRef<AbortController | undefined>(undefined);
  const lastSelectedKeyRef = useRef<string | undefined>(undefined);
  const lastSelectedNameFallbackRef = useRef<string | undefined>(undefined);

  const detailHitsRef = useRef<HitRegion[]>([]);
  const detailMaxScrollRef = useRef(0);
  const detailFocusedRowRef = useRef<number | undefined>(undefined);
  const formHitsRef = useRef<HitRegion[]>([]);
  const formMaxScrollRef = useRef(0);
  const formFocusedRowRef = useRef<number | undefined>(undefined);

  // Enable click + wheel reporting cleanly without button-motion hover noise (Shift+drag keeps native selection).
  useEffect(() => {
    if (!stdout?.write) return;
    stdout.write(MOUSE_CLICK_WHEEL_ENABLE);
    const cleanup = () => {
      try { stdout.write(FULLSCREEN_MOUSE_DISABLE); } catch { /* ignore closed stream */ }
    };
    process.once("exit", cleanup);
    return () => {
      process.off("exit", cleanup);
      cleanup();
    };
  }, [stdout]);

  const discoveredAgents = useMemo(
    () => resolveDiscoveredAgents(servers, availableAgents, capabilitiesByAgent, sessionMcp),
    [servers, availableAgents, capabilitiesByAgent, sessionMcp],
  );
  const agentInfoByName = useMemo(() => {
    const map = new Map<AgentName, McpAgentInfo>();
    for (const info of availableAgents ?? []) map.set(info.agent, info);
    return map;
  }, [availableAgents]);

  const filteredServers = useMemo(() => {
    const q = serverQuery.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(item =>
      item.name.toLowerCase().includes(q)
      || item.transport.type.toLowerCase().includes(q)
      || item.scope.toLowerCase().includes(q)
      || (item.agents?.some(a => a.toLowerCase().includes(q)) ?? false)
      || (item.sources?.some(src => src.agent.toLowerCase().includes(q)) ?? false),
    );
  }, [servers, serverQuery]);

  const clampedIndex = filteredServers.length
    ? Math.max(0, Math.min(selectedIndex, filteredServers.length - 1))
    : 0;
  const activeServer = filteredServers[clampedIndex];

  if (!busy && activeServer) {
    lastSelectedKeyRef.current = mcpViewKey(activeServer);
    lastSelectedNameFallbackRef.current = undefined;
  }

  const activeDraft: McpFormDraft | undefined = formMode?.kind === "add"
    ? addDraft
    : formMode?.kind === "edit"
      ? editDrafts[formMode.key]
      : undefined;

  const activeCandidate = activeServer?.discoveryKey
    ? pendingConsent.find(c => c.key === activeServer.discoveryKey)
    : undefined;

  const hasActionsBar = Boolean(error || message || busy);
  const layout = computeManagerShellLayout(width, height, {
    navRatio: 0.30,
    maxNavWidth: 44,
    headerRows: 1,
    hasActions: hasActionsBar,
  });

  // Auto-scroll focused detail row or form field into view when navigating by keyboard.
  useEffect(() => {
    if (paneFocus !== "detail") return;
    const targetRow = detailFocusedRowRef.current;
    if (targetRow === undefined) return;
    const viewRows = Math.max(1, layout.bodyHeight - 1);
    setDetailScrollOffset(prev => {
      if (targetRow < prev) return targetRow;
      if (targetRow >= prev + viewRows) return Math.min(detailMaxScrollRef.current, targetRow - viewRows + 1);
      return prev;
    });
  }, [paneFocus, detailFocusIndex, expandedTools, layout.bodyHeight]);

  useEffect(() => {
    if (paneFocus !== "form") return;
    const targetRow = formFocusedRowRef.current;
    if (targetRow === undefined) return;
    const viewRows = Math.max(1, layout.bodyHeight - 1);
    setFormScrollOffset(prev => {
      if (targetRow < prev) return targetRow;
      if (targetRow >= prev + viewRows) return Math.min(formMaxScrollRef.current, targetRow - viewRows + 1);
      return prev;
    });
  }, [paneFocus, formFocusField, activeDraft?.transport, activeDraft?.authMode, activeDraft?.args.length, activeDraft?.envEntries.length, activeDraft?.unsetEnvKeys.length, layout.bodyHeight]);

  const resetPerServerUi = () => {
    setToolQuery("");
    setToolSearching(false);
    setExpandedTools(new Set());
    setConfirmingRemove(false);
    setShowDiagnostics(false);
    setDetailFocusIndex(0);
    setDetailScrollOffset(0);
  };

  const restoreSelection = (listed: McpServerView[]) => {
    const targetKey = lastSelectedKeyRef.current;
    if (targetKey) {
      const nextIdx = listed.findIndex(item => mcpViewKey(item) === targetKey);
      if (nextIdx >= 0) {
        setSelectedIndex(nextIdx);
        return;
      }
    }
    const fallbackName = lastSelectedNameFallbackRef.current;
    if (fallbackName) {
      const matching = listed.filter(item => item.name === fallbackName);
      if (matching.length === 1) {
        const idx = listed.indexOf(matching[0]!);
        lastSelectedKeyRef.current = mcpViewKey(matching[0]!);
        lastSelectedNameFallbackRef.current = undefined;
        setSelectedIndex(idx);
        return;
      }
    }
    setSelectedIndex(prev => Math.max(0, Math.min(prev, Math.max(0, listed.length - 1))));
  };

  const syncVerifications = (listed: McpServerView[]) => {
    for (const item of listed) {
      const cacheKey = mcpVerificationCacheKey(item, project);
      const cached = verifications.get(cacheKey);
      if (cached?.fingerprint && item.fingerprint && cached.fingerprint !== item.fingerprint) {
        verifications.delete(cacheKey);
      }
    }
  };

  const perform = async (
    args?: string[],
    options?: {
      testTarget?: McpServerView;
      invalidateTarget?: McpServerView;
      selectKey?: string;
      selectName?: string;
      onSuccess?: () => void;
    },
  ) => {
    if (operation.current) return;
    let controller = new AbortController();
    operation.current = controller;
    const current = () => mounted.current && operation.current === controller;
    const testTarget = options?.testTarget;
    const actionLabel = testTarget
      ? `Testing ${testTarget.name}…`
      : args
        ? `${args[0]} ${args[1] ?? ""}…`.trim()
        : "Loading servers…";
    setBusy(actionLabel);
    setError("");
    setMessage("");
    if (args || testTarget) setOutput("");

    try {
      if (testTarget && service.test) {
        const targetKey = mcpViewKey(testTarget);
        const cacheKey = mcpVerificationCacheKey(testTarget, project);
        setTestingServerKey(targetKey);
        const result = await service.test(testTarget.name, {
          signal: controller.signal,
          project,
          target: buildTestTarget(testTarget, project),
        });
        if (current()) {
          const stamped: McpVerificationState = {
            ...result,
            registrationKey: targetKey,
            project,
            ...(testTarget.fingerprint && !result.fingerprint ? { fingerprint: testTarget.fingerprint } : {}),
          };
          verifications.set(cacheKey, stamped);
          if (result.status === "verified_independent") {
            setMessage(result.detail ?? `Verified ${testTarget.name} independently.`);
            const toolCount = result.toolDetails?.length ?? result.tools?.length ?? 0;
            if (toolCount) setOutput(`Discovered ${toolCount} tool${toolCount === 1 ? "" : "s"}.`);
          } else {
            setError(redactMcpSecrets(result.detail ?? `${testTarget.name}: ${result.status}`));
          }
          options?.onSuccess?.();
        }
      } else if (args) {
        if (options?.invalidateTarget) {
          verifications.delete(mcpVerificationCacheKey(options.invalidateTarget, project));
        }
        const secretArgs = args.filter(a => a.includes("=")).map(a => a.slice(a.indexOf("=") + 1));
        const res = await service.run(args, project, {
          signal: controller.signal,
          onOutput: text => {
            if (current()) setOutput(value => redactMcpSecrets((value + text).slice(-16_384), secretArgs));
          },
        });
        if (current()) {
          if (res && args[0] !== "add" && args[0] !== "edit" && args[0] !== "disable" && args[0] !== "enable" && args[0] !== "remove") {
            setOutput(prev => prev || redactMcpSecrets(res, secretArgs));
          }
          if (options?.selectKey) {
            lastSelectedKeyRef.current = options.selectKey;
            lastSelectedNameFallbackRef.current = undefined;
          } else if (options?.selectName) {
            lastSelectedKeyRef.current = undefined;
            lastSelectedNameFallbackRef.current = options.selectName;
          }
          setMessage("Saved. Changes apply on the next turn.");
          options?.onSuccess?.();
        }
      } else {
        const result = service.listWithWarnings
          ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
          : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
        if (current()) {
          syncVerifications(result.views);
          setServers(result.views);
          setDiscoveryWarnings(result.warnings);
          const nextPending = result.pendingConsent ?? [];
          setPendingConsent(nextPending);
          restoreSelection(result.views);
          options?.onSuccess?.();
        }
      }
    } catch (failure) {
      if (current()) {
        setError(controller.signal.aborted ? "MCP operation cancelled." : redactMcpSecrets(String(failure)));
      }
    } finally {
      if ((args || testTarget) && current()) {
        controller = new AbortController();
        operation.current = controller;
        try {
          const result = service.listWithWarnings
            ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
            : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
          if (current()) {
            syncVerifications(result.views);
            setServers(result.views);
            setDiscoveryWarnings(result.warnings);
            setPendingConsent(result.pendingConsent ?? []);
            restoreSelection(result.views);
          }
        } catch (failure) {
          if (current()) {
            setError(value => [value, `Could not refresh servers: ${redactMcpSecrets(String(failure))}`].filter(Boolean).join("\n"));
          }
        }
      }
      if (current()) {
        operation.current = undefined;
        setTestingServerKey(undefined);
        setBusy("");
      }
    }
  };

  const applyConsent = async (selectedCandidates: McpConsentCandidate[], declinedCandidates: McpConsentCandidate[]) => {
    setConsentCandidates([]);
    if (!service.adopt && !service.recordDecision) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy("Saving MCP choices…");
    setError("");
    setMessage("");
    try {
      const notes: string[] = [];
      if (selectedCandidates.length && service.adopt) {
        const res = await service.adopt(selectedCandidates);
        if (res.added.length) notes.push(`Added: ${res.added.join(", ")}`);
        if (res.updated.length) notes.push(`Updated: ${res.updated.join(", ")}`);
        if (res.warnings.length) notes.push(...res.warnings);
      }
      if (declinedCandidates.length && service.recordDecision) {
        await service.recordDecision(declinedCandidates, "native_only");
        notes.push(`Kept native-only: ${declinedCandidates.map(c => c.name).join(", ")}`);
      }
      if (mounted.current) {
        setMessage(notes.join(" · ") || "Saved. Changes apply on the next turn.");
        const result = service.listWithWarnings
          ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
          : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
        syncVerifications(result.views);
        setServers(result.views);
        setDiscoveryWarnings(result.warnings);
        setPendingConsent(result.pendingConsent ?? []);
        restoreSelection(result.views);
      }
    } catch (failure) {
      if (mounted.current) setError(redactMcpSecrets(String(failure)));
    } finally {
      if (mounted.current) {
        operation.current = undefined;
        setBusy("");
      }
    }
  };

  const dismissConsent = (candidates: McpConsentCandidate[]) => {
    for (const c of candidates) dismissedConsentKeysRef.current.add(`${c.key}:${c.fingerprint}`);
    setConsentCandidates([]);
  };

  useEffect(() => {
    mounted.current = true;
    void perform();
    return () => {
      mounted.current = false;
      const pending = operation.current;
      operation.current = undefined;
      pending?.abort();
    };
  }, [project, service, capabilitiesKey]);

  // Auto-refresh inventory when native agent config files or plugin directories change on disk.
  useEffect(() => {
    const paths = nativeWatchPaths ?? getNativeWatchPaths({ project });
    if (!paths.length) return;
    const watchers: FSWatcher[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!mounted.current || operation.current || nativeConsentPlans.length > 0) return;
        void perform();
      }, 250);
    };
    for (const target of paths) {
      try {
        const w = watch(target, { persistent: false }, scheduleRefresh);
        w.on("error", () => {});
        watchers.push(w);
      } catch {
        // Missing files/directories are expected for optional configs or plugins.
      }
    }
    return () => {
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try { w.close(); } catch { /* ignore */ }
      }
    };
  }, [project, nativeWatchPaths, nativeConsentPlans.length]);

  const queueNativePlans = async (
    requests: ReadonlyArray<{ agent: AgentName; request: NativeMcpChangeRequest }>,
    onSuccess?: () => void,
  ) => {
    if (!service.planNativeChange) {
      setError("Direct native MCP editing is unavailable in this environment.");
      return;
    }
    setError("");
    setMessage("");
    const writablePlans: NativeMcpChangePlan[] = [];
    const blockedReasons: string[] = [];
    for (const entry of requests) {
      try {
        const plan = await service.planNativeChange(entry.agent, entry.request, project);
        if (plan.writable) writablePlans.push(plan);
        else if (plan.reason) blockedReasons.push(`${plan.agentDisplayName}: ${plan.reason}`);
      } catch (err) {
        blockedReasons.push(redactMcpSecrets(String(err)));
      }
    }
    if (blockedReasons.length || !writablePlans.length) {
      setError(blockedReasons.join(" · ") || "No writable native MCP configuration found for this action.");
      return;
    }
    setNativeConsentOnSuccess(() => onSuccess);
    setNativeConsentPlans(writablePlans);
  };

  const applyNativePlans = async (plans: readonly NativeMcpChangePlan[]) => {
    const onSuccess = nativeConsentOnSuccess;
    setNativeConsentPlans([]);
    setNativeConsentOnSuccess(undefined);
    if (!service.applyNativeChange) {
      setError("Direct native MCP editing is unavailable in this environment.");
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setBusy("Updating native config…");
    setError("");
    setMessage("");
    try {
      const summaries: string[] = [];
      let needsRestart = false;
      for (const plan of plans) {
        const res = await service.applyNativeChange(plan, { approved: true });
        if (res.changed) {
          if (plan.registrationKey) {
            verifications.delete(mcpVerificationCacheKey(plan.registrationKey, project));
          }
          summaries.push(res.summary);
          if (res.restartRequired) needsRestart = true;
        }
      }
      if (mounted.current) {
        const fallback = needsRestart ? "Updated native config. Restart active agent sessions to apply." : "No native config changes needed.";
        setMessage(summaries.join(" · ") || fallback);
        const result = service.listWithWarnings
          ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
          : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
        syncVerifications(result.views);
        setServers(result.views);
        setDiscoveryWarnings(result.warnings);
        setPendingConsent(result.pendingConsent ?? []);
        restoreSelection(result.views);
        onSuccess?.();
      }
    } catch (failure) {
      if (mounted.current) setError(redactMcpSecrets(String(failure)));
    } finally {
      if (mounted.current) {
        operation.current = undefined;
        setBusy("");
      }
    }
  };

  const denyNativePlans = () => {
    setNativeConsentPlans([]);
    setNativeConsentOnSuccess(undefined);
    setMessage("Cancelled. Native configuration left unchanged.");
  };

  const openAddForm = () => {
    if (busy) return;
    formReturnPaneRef.current = paneFocus === "detail" ? "detail" : paneFocus === "header" ? "header" : "nav";
    setFormError("");
    setFormScrollOffset(0);
    setAddDraft(prev => prev ?? createAddDraft(discoveredAgents));
    setFormMode({ kind: "add" });
    setFormFocusField("name");
    setPaneFocus("form");
    setNarrowPane("detail");
    setServerSearching(false);
    setToolSearching(false);
    setConfirmingRemove(false);
    setShowDiagnostics(false);
  };

  const openEditForm = (item: McpServerView) => {
    if (busy) return;
    if (item.ownership === "native" || item.ownership === "both") {
      const canEdit = Object.values(item.effectiveAgents ?? {}).some(eff => eff?.canEdit);
      if (!canEdit) {
        setError(`"${item.name}" is read-only or plugin-managed and cannot be edited directly.`);
        return;
      }
    }
    const key = mcpViewKey(item);
    formReturnPaneRef.current = paneFocus === "detail" ? "detail" : paneFocus === "header" ? "header" : "nav";
    setFormError("");
    setFormScrollOffset(0);
    setEditDrafts(prev => ({
      ...prev,
      [key]: prev[key] ?? createEditDraft(item, discoveredAgents),
    }));
    setFormMode({ kind: "edit", key, name: item.name });
    setFormFocusField("transport");
    setPaneFocus("form");
    setNarrowPane("detail");
    setServerSearching(false);
    setToolSearching(false);
    setConfirmingRemove(false);
    setShowDiagnostics(false);
  };

  const closeFormPreservingDraft = () => {
    if (formMode && activeDraft && !activeDraft.dirty) {
      if (formMode.kind === "add") {
        setAddDraft(undefined);
      } else {
        setEditDrafts(prev => {
          const next = { ...prev };
          delete next[formMode.key];
          return next;
        });
      }
    }
    const targetPane: PaneFocus =
      formReturnPaneRef.current === "detail" && activeServer ? "detail"
        : formReturnPaneRef.current === "header" ? "header"
          : "nav";
    setFormMode(undefined);
    setFormError("");
    setFormScrollOffset(0);
    setPaneFocus(targetPane);
    if (!layout.split) setNarrowPane(targetPane === "detail" ? "detail" : "nav");
  };

  const updateActiveDraft = (change: (prev: McpFormDraft) => McpFormDraft) => {
    const updater = (prev: McpFormDraft): McpFormDraft => {
      const next = change(prev);
      if (prev.transport !== next.transport || prev.url !== next.url || prev.command !== next.command
        || JSON.stringify(prev.args) !== JSON.stringify(next.args)) {
        return { ...next, credentialsReset: true, authMode: "none", bearer: "", existingEnvKeys: [],
          unsetEnvKeys: [...new Set([...next.unsetEnvKeys, ...prev.existingEnvKeys])],
          envEntries: [], envNameInput: "", envValueInput: "" };
      }
      return next;
    };
    if (!formMode) return;
    setFormError("");
    if (formMode.kind === "add") {
      setAddDraft(prev => updater(prev ?? createAddDraft(discoveredAgents)));
    } else {
      const targetKey = formMode.key;
      const fallback = servers.find(s => mcpViewKey(s) === targetKey);
      setEditDrafts(prev => {
        const current = prev[targetKey] ?? (fallback ? createEditDraft(fallback, discoveredAgents) : createAddDraft(discoveredAgents));
        return { ...prev, [targetKey]: updater(current) };
      });
    }
  };

  const saveActiveForm = () => {
    if (!formMode || !activeDraft || busy) return;
    const validation = validateFormDraft(activeDraft, servers);
    if (!validation.ok) {
      setFormError(validation.error);
      return;
    }
    if (formMode.kind === "add") {
      const args = buildAddCommandArgs(activeDraft, discoveredAgents);
      const savedName = activeDraft.name.trim();
      void perform(args, {
        selectName: savedName,
        onSuccess: () => {
          setAddDraft(undefined);
          setFormMode(undefined);
          setFormError("");
          setPaneFocus("detail");
          setNarrowPane("detail");
        },
      });
    } else {
      const original = servers.find(s => mcpViewKey(s) === formMode.key);
      if (!original) {
        setFormError("Server no longer exists. Refresh and try again.");
        return;
      }
      const hasNativeTargets = Boolean(
        original.ownership === "native"
        || Object.values(original.effectiveAgents ?? {}).some(eff => eff?.canEdit),
      );
      if (hasNativeTargets) {
        const liveKeys = Object.values(original.effectiveAgents ?? {}).flatMap(eff => eff?.registrationKey ? [eff.registrationKey] : []).sort();
        if (JSON.stringify(activeDraft.nativeRegistrationKeys) !== JSON.stringify(liveKeys)) {
          setFormError("Native registration changed while editing. Cancel and reopen the form.");
          return;
        }
        const finalized = {
          ...activeDraft,
          args: activeDraft.argInput ? [...activeDraft.args, activeDraft.argInput] : activeDraft.args,
        };
        const transport: McpTransportConfig = finalized.transport === "stdio"
          ? { type: "stdio", command: finalized.command.trim(), args: finalized.args }
          : {
            type: finalized.transport,
            url: finalized.url.trim(),
            ...(finalized.authMode === "bearer" && finalized.bearer.trim()
              ? { bearerTokenEnvVar: finalized.bearer.trim() }
              : {}),
          };
        const envSecrets = finalized.envEntries.length
          ? Object.fromEntries(finalized.envEntries.map(e => [e.name, e.value]))
          : undefined;
        const requests = Object.entries(original.effectiveAgents ?? {})
          .filter(([, eff]) => eff?.canEdit)
          .map(([agent]) => ({
            agent: agent as AgentName,
            request: {
              kind: "edit" as const,
              name: original.name,
              targetRef: buildNativeTargetRef(original, agent as AgentName, project),
              transport,
              ...(finalized.credentialsReset && (finalized.bearer.trim() || finalized.envEntries.length) ? { allowCredentialReuse: true } : {}),
              ...(envSecrets ? { envSecrets } : {}),
              ...(finalized.unsetEnvKeys.length ? { unsetEnvKeys: finalized.unsetEnvKeys } : {}),
              scope: finalized.scope,
              ...(finalized.scope === "project" ? { projectPath: project } : {}),
            },
          }));
        void queueNativePlans(requests, () => {
          setEditDrafts(prev => {
            const next = { ...prev };
            delete next[formMode.key];
            return next;
          });
          setFormMode(undefined);
          setFormError("");
          setPaneFocus("detail");
        });
        return;
      }
      const args = buildEditCommandArgs(activeDraft, original, discoveredAgents);
      if (args.length <= 2) {
        setEditDrafts(prev => {
          const next = { ...prev };
          delete next[formMode.key];
          return next;
        });
        setFormMode(undefined);
        setFormError("");
        setPaneFocus("detail");
        return;
      }
      void perform(args, {
        invalidateTarget: original,
        selectKey: mcpViewKey(original),
        onSuccess: () => {
          setEditDrafts(prev => {
            const next = { ...prev };
            delete next[formMode.key];
            return next;
          });
          setFormMode(undefined);
          setFormError("");
          setPaneFocus("detail");
        },
      });
    }
  };

  const openAdoptCandidate = (item: McpServerView) => {
    const candidate = item.discoveryKey ? pendingConsent.find(c => c.key === item.discoveryKey) : undefined;
    if (candidate) {
      setConsentCandidates([candidate]);
    } else if (item.discoveryKey && item.discoveryFingerprint) {
      setConsentCandidates([{
        key: item.discoveryKey,
        name: item.name,
        kind: "new",
        enabled: item.enabled,
        scope: item.scope,
        ...(item.projectPath ? { projectPath: item.projectPath } : {}),
        agents: item.agents ? [...item.agents] : [...discoveredAgents],
        transport: structuredClone(item.transport),
        fingerprint: item.discoveryFingerprint,
        sources: item.sources ? item.sources.map(s => ({ ...s })) : [],
      }]);
    } else {
      setError(`"${item.name}" is configured natively and cannot be edited by Pace.`);
    }
  };

  const toggleAllAgentsForServer = (item: McpServerView) => {
    if (busy) return;
    if (item.nativeChange === "removed") {
      setError("This native registration was removed. Restore it in native configuration.");
      return;
    }
    if (item.effectiveAgents && Object.keys(item.effectiveAgents).length > 0) {
      const targetAgents = discoveredAgents.filter(agent => {
        const eff = item.effectiveAgents?.[agent];
        return eff && eff.configured !== "unconfigured" && eff.configured !== "removed";
      });
      const allEnabled = targetAgents.length > 0 && targetAgents.every(agent => item.effectiveAgents?.[agent]?.configured === "enabled");
      const requests = targetAgents.map(agent => ({
        agent,
        request: {
          kind: (allEnabled ? "disable" : "enable") as "enable" | "disable",
          name: item.name,
          targetRef: buildNativeTargetRef(item, agent, project),
        },
      }));
      void queueNativePlans(requests);
      return;
    }
    const args = buildAllAgentsToggleArgs(item, discoveredAgents);
    void perform(args, { invalidateTarget: item, selectKey: mcpViewKey(item) });
  };

  const toggleAgentForServer = (item: McpServerView, agent: AgentName) => {
    if (busy) return;
    const eff = item.effectiveAgents?.[agent];
    if (eff?.configured === "removed" || (item.origin === "imported" && !eff)) {
      setError("This native registration was removed. Refresh native configuration to restore it.");
      return;
    }
    if (eff && eff.configured !== "unconfigured" && item.nativeChange !== "removed") {
      const nextKind: "enable" | "disable" = eff.configured === "enabled" ? "disable" : "enable";
      void queueNativePlans([{
        agent,
        request: {
          kind: nextKind,
          name: item.name,
          targetRef: buildNativeTargetRef(item, agent, project),
        },
      }]);
      return;
    }
    if (item.ownership === "native") {
      if (item.transport.type === "sse") {
        setError(`"${item.name}" uses SSE which may not be supported natively by ${agent}.`);
        return;
      }
      void queueNativePlans([{
        agent,
        request: {
          kind: "add",
          name: item.name,
          targetRef: { agent, name: item.name, registrationKey: mcpViewKey(item), project },
          transport: item.transport,
          scope: item.scope,
          ...(item.scope === "project" ? { projectPath: item.projectPath ?? project } : {}),
        },
      }]);
      return;
    }
    const args = buildAgentToggleArgs(item, agent, discoveredAgents);
    void perform(args, { invalidateTarget: item, selectKey: mcpViewKey(item) });
  };

  const toggleServerEnabled = (item: McpServerView) => {
    if (busy) return;
    if (item.nativeChange === "removed" || (item.effectiveAgents && Object.keys(item.effectiveAgents).length > 0)) {
      toggleAllAgentsForServer(item);
      return;
    }
    void perform([item.enabled ? "disable" : "enable", item.name], {
      invalidateTarget: item,
      selectKey: mcpViewKey(item),
    });
  };

  const toggleTool = (name: string) => {
    setExpandedTools(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const handleDetailAction = (actionId: DetailActionId) => {
    if (!activeServer || busy) return;
    switch (actionId) {
      case "test":
        if (service.test) void perform(undefined, { testTarget: activeServer });
        break;
      case "edit":
        openEditForm(activeServer);
        break;
      case "login":
        void perform(["login", activeServer.name], { invalidateTarget: activeServer, selectKey: mcpViewKey(activeServer) });
        break;
      case "logout":
        void perform(["logout", activeServer.name], { invalidateTarget: activeServer, selectKey: mcpViewKey(activeServer) });
        break;
      case "remove": {
        const nextItems = getDetailFocusItems(activeServer, discoveredAgents, toolQuery, {
          hasTest: Boolean(service.test),
          hasCandidate: Boolean(activeCandidate),
          confirmingRemove: true,
          showDiagnostics,
        });
        const keepIdx = nextItems.findIndex(entry => entry.kind === "action" && entry.id === "cancel_remove");
        setConfirmingRemove(true);
        setDetailFocusIndex(keepIdx >= 0 ? keepIdx : 0);
        break;
      }
      case "cancel_remove": {
        const nextItems = getDetailFocusItems(activeServer, discoveredAgents, toolQuery, {
          hasTest: Boolean(service.test),
          hasCandidate: Boolean(activeCandidate),
          confirmingRemove: false,
          showDiagnostics,
        });
        const rmIdx = nextItems.findIndex(entry => entry.kind === "action" && entry.id === "remove");
        setConfirmingRemove(false);
        if (rmIdx >= 0) setDetailFocusIndex(rmIdx);
        break;
      }
      case "confirm_remove": {
        setConfirmingRemove(false);
        const removableNative = Object.entries(activeServer.effectiveAgents ?? {})
          .filter(([, eff]) => eff?.canRemove);
        if (activeServer.nativeChange !== "removed" && (activeServer.ownership === "native" || removableNative.length > 0)) {
          const requests = removableNative.map(([agent]) => ({
            agent: agent as AgentName,
            request: {
              kind: "remove" as const,
              name: activeServer.name,
              targetRef: buildNativeTargetRef(activeServer, agent as AgentName, project),
            },
          }));
          void queueNativePlans(requests);
          break;
        }
        void perform(["remove", activeServer.name], { invalidateTarget: activeServer });
        break;
      }
      case "adopt":
      case "review_change":
        openAdoptCandidate(activeServer);
        break;
      case "diagnostics":
        setShowDiagnostics(true);
        setDetailScrollOffset(0);
        setDetailFocusIndex(0);
        break;
      case "back_from_diagnostics":
        setShowDiagnostics(false);
        setDetailScrollOffset(0);
        setDetailFocusIndex(0);
        break;
    }
  };

  const selectServerAt = (idx: number, focusDetail = false) => {
    if (idx < 0 || idx >= filteredServers.length) return;
    const target = filteredServers[idx]!;
    if (formMode) {
      if (activeDraft && !activeDraft.dirty) {
        if (formMode.kind === "add") {
          setAddDraft(undefined);
        } else {
          setEditDrafts(prev => {
            const next = { ...prev };
            delete next[formMode.name];
            return next;
          });
        }
      }
      setFormMode(undefined);
      setFormError("");
    }
    if (idx !== clampedIndex) {
      setSelectedIndex(idx);
      setNavScrollOffset(undefined);
      resetPerServerUi();
    }
    lastSelectedKeyRef.current = mcpViewKey(target);
    lastSelectedNameFallbackRef.current = undefined;
    if (focusDetail) {
      setPaneFocus("detail");
      setNarrowPane("detail");
    }
  };

  const detailFocusItems = useMemo(() => {
    if (!activeServer) return [];
    return getDetailFocusItems(activeServer, discoveredAgents, toolQuery, {
      hasTest: Boolean(service.test),
      hasCandidate: Boolean(activeCandidate),
      confirmingRemove,
      showDiagnostics,
    });
  }, [activeServer, discoveredAgents, toolQuery, service.test, activeCandidate, confirmingRemove, showDiagnostics]);

  const clampedDetailFocusIndex = detailFocusItems.length
    ? Math.max(0, Math.min(detailFocusIndex, detailFocusItems.length - 1))
    : 0;
  const activeDetailFocusItem = paneFocus === "detail" ? detailFocusItems[clampedDetailFocusIndex] : undefined;

  const formFields = useMemo(() => {
    if (!activeDraft) return [];
    return getFormFieldOrder(activeDraft, discoveredAgents, Boolean(service.test));
  }, [activeDraft, discoveredAgents, service.test]);

  const effectiveFormFocus: FormFieldId = formFields.includes(formFocusField)
    ? formFocusField
    : (formFields[0] ?? "cancel");

  const navInnerWidth = layout.split ? Math.max(10, layout.navWidth - 1) : layout.contentWidth;
  // navTop has search line (1) + divider (1) = 2 rows; navTitle "SERVERS" = 1 row.
  const navListMaxRows = Math.max(1, layout.bodyHeight - 3);
  const detailOriginCol = layout.split ? 2 + layout.navWidth + 2 : 2;
  const detailOriginRow = 4;

  const navItems: ManagerNavItem[] = useMemo(() => filteredServers.map(item => {
    const status = serverListStatus(item, discoveredAgents, sessionMcp, sessionId);
    return {
      id: `srv-${mcpViewKey(item)}`,
      label: item.name,
      subtitle: assignedAgentsSummary(item, discoveredAgents),
      badge: layout.compact && navInnerWidth < 24 ? undefined : status.label,
      badgeTone: status.tone,
    };
  }), [filteredServers, discoveredAgents, sessionMcp, sessionId, layout.compact, navInnerWidth]);

  // Build exact header hit regions aligned to right-hand header controls.
  const showFullHeaderLabels = layout.contentWidth >= 60;
  const refreshLabel = busy ? (showFullHeaderLabels ? "Loading…" : "…") : "Refresh";
  const addLabel = showFullHeaderLabels ? "[ + Add server ]" : "[+ Add]";
  const backLabel = showFullHeaderLabels ? "Esc Back" : "Esc";
  const headerGap = 2;
  const headerRightWidth = stringWidth(refreshLabel) + headerGap + stringWidth(addLabel) + headerGap + stringWidth(backLabel);
  const headerRightStartCol = 2 + Math.max(0, layout.contentWidth - headerRightWidth);

  const headerHits = useMemo<HitRegion[]>(() => {
    const hits: HitRegion[] = [];
    let c = headerRightStartCol;
    const rLen = stringWidth(refreshLabel);
    hits.push({
      row: 1,
      colStart: c,
      colEnd: c + rLen - 1,
      onClick: () => { if (!busy) void perform(); },
    });
    c += rLen + headerGap;
    const aLen = stringWidth(addLabel);
    hits.push({
      row: 1,
      colStart: c,
      colEnd: c + aLen - 1,
      onClick: openAddForm,
    });
    c += aLen + headerGap;
    const bLen = stringWidth(backLabel);
    hits.push({
      row: 1,
      colStart: c,
      colEnd: c + bLen - 1,
      onClick: () => {
        if (operation.current) operation.current.abort();
        else if (formMode) closeFormPreservingDraft();
        else if (showDiagnostics) { setShowDiagnostics(false); setDetailFocusIndex(0); }
        else if (!layout.split && narrowPane === "detail") { setNarrowPane("nav"); setPaneFocus("nav"); }
        else onClose();
      },
    });
    return hits;
  }, [headerRightStartCol, refreshLabel, addLabel, backLabel, busy, formMode, showDiagnostics, layout.split, narrowPane]);

  const navHits = useMemo<HitRegion[]>(() => {
    if (!layout.split && narrowPane !== "nav") return [];
    const hits: HitRegion[] = [];
    // Search line sits at row 4, col 2..2+navInnerWidth-1
    hits.push({
      row: 4,
      colStart: 2,
      colEnd: 2 + navInnerWidth - 1,
      onClick: () => {
        setPaneFocus("nav");
        setServerSearching(true);
        setToolSearching(false);
      },
    });
    const win = computeManagerListWindow(navItems.length, clampedIndex, navListMaxRows, true, navScrollOffset);
    const listStartRow = 7; // header(1) + subtitle(2) + div(3) + search(4) + div(5) + SERVERS(6) + item0(7)
    for (let offset = 0; offset < win.end - win.start; offset++) {
      const idx = win.start + offset;
      const topRow = listStartRow + offset * win.perItemRows;
      for (let r = 0; r < win.perItemRows; r++) {
        hits.push({
          row: topRow + r,
          colStart: 2,
          colEnd: 2 + navInnerWidth - 1,
          onClick: () => selectServerAt(idx, !layout.split),
        });
      }
    }
    return hits;
  }, [layout.split, narrowPane, navInnerWidth, navItems.length, clampedIndex, navListMaxRows, navScrollOffset, filteredServers, formMode]);

  const handleCloseAction = () => {
    if (operation.current) {
      operation.current.abort();
      return;
    }
    if (formMode) {
      closeFormPreservingDraft();
      return;
    }
    if (toolSearching) {
      setToolSearching(false);
      return;
    }
    if (serverSearching) {
      setServerSearching(false);
      return;
    }
    if (confirmingRemove) {
      setConfirmingRemove(false);
      return;
    }
    if (showDiagnostics) {
      setShowDiagnostics(false);
      setDetailScrollOffset(0);
      setDetailFocusIndex(0);
      return;
    }
    if (paneFocus === "header") {
      setPaneFocus("nav");
      if (!layout.split) setNarrowPane("nav");
      return;
    }
    if (paneFocus === "detail") {
      if (toolQuery) {
        setToolQuery("");
        setDetailFocusIndex(0);
        return;
      }
      setPaneFocus("nav");
      if (!layout.split) setNarrowPane("nav");
      return;
    }
    if (serverQuery) {
      setServerQuery("");
      setSelectedIndex(0);
      return;
    }
    onClose();
  };

  const addPendingEnv = () => {
    if (!activeDraft) return;
    const name = activeDraft.envNameInput.trim();
    if (!name) return;
    if (!MCP_ENV_NAME_PATTERN.test(name)) {
      setFormError("Enter a valid environment variable name (e.g. API_KEY).");
      return;
    }
    updateActiveDraft(prev => ({
      ...prev,
      envEntries: [...prev.envEntries.filter(e => e.name !== name), { name, value: prev.envValueInput }],
      unsetEnvKeys: prev.unsetEnvKeys.filter(k => k !== name),
      envNameInput: "",
      envValueInput: "",
      dirty: true,
    }));
  };

  const handleFormKey = (input: string, key: Parameters<Parameters<typeof useScopedInput>[0]>[1]) => {
    if (!activeDraft || !formMode) return true;
    if (matchesKeybinding("manager.close", input, key)) {
      closeFormPreservingDraft();
      return true;
    }
    if (busy) return true;

    const currentIdx = Math.max(0, formFields.indexOf(effectiveFormFocus));
    const moveField = (delta: number) => {
      const nextIdx = (currentIdx + delta + formFields.length) % formFields.length;
      setFormFocusField(formFields[nextIdx]!);
    };

    if (key.tab) {
      moveField(key.shift ? -1 : 1);
      return true;
    }
    if (key.upArrow) {
      moveField(-1);
      return true;
    }
    if (key.downArrow) {
      moveField(1);
      return true;
    }

    if (effectiveFormFocus === "transport") {
      const cycle: Array<"http" | "sse" | "stdio"> = ["http", "sse", "stdio"];
      if (key.leftArrow || key.rightArrow || input === " ") {
        const cur = cycle.indexOf(activeDraft.transport);
        const dir = key.leftArrow ? -1 : 1;
        updateActiveDraft(prev => ({ ...prev, transport: cycle[(cur + dir + cycle.length) % cycle.length]!, dirty: true }));
        return true;
      }
      if (key.return) {
        moveField(1);
        return true;
      }
      return true;
    }

    if (effectiveFormFocus === "scope") {
      if (key.leftArrow || key.rightArrow || input === " ") {
        updateActiveDraft(prev => ({ ...prev, scope: prev.scope === "global" ? "project" : "global", dirty: true }));
        return true;
      }
      if (key.return) {
        moveField(1);
        return true;
      }
      return true;
    }

    if (effectiveFormFocus === "auth") {
      const cycle: Array<"none" | "bearer" | "oauth"> = ["none", "bearer", "oauth"];
      if (key.leftArrow || key.rightArrow || input === " ") {
        const cur = cycle.indexOf(activeDraft.authMode);
        const dir = key.leftArrow ? -1 : 1;
        updateActiveDraft(prev => ({ ...prev, authMode: cycle[(cur + dir + cycle.length) % cycle.length]!, dirty: true }));
        return true;
      }
      if (key.return) {
        moveField(1);
        return true;
      }
      return true;
    }

    if (effectiveFormFocus === "agent:all") {
      if (input === " " || key.return) {
        updateActiveDraft(prev => {
          const allChecked = discoveredAgents.length > 0 && discoveredAgents.every(a => prev.agents.includes(a));
          return { ...prev, agents: allChecked ? [] : [...discoveredAgents], dirty: true };
        });
        return true;
      }
      if (key.leftArrow) { moveField(-1); return true; }
      if (key.rightArrow) { moveField(1); return true; }
      return true;
    }

    if (effectiveFormFocus.startsWith("agent:")) {
      const agent = effectiveFormFocus.slice("agent:".length) as AgentName;
      if (input === " " || key.return) {
        updateActiveDraft(prev => ({
          ...prev,
          agents: prev.agents.includes(agent)
            ? prev.agents.filter(a => a !== agent)
            : [...prev.agents, agent],
          dirty: true,
        }));
        return true;
      }
      if (key.leftArrow) { moveField(-1); return true; }
      if (key.rightArrow) { moveField(1); return true; }
      return true;
    }

    if (effectiveFormFocus === "env_add") {
      if (key.return || input === " ") {
        addPendingEnv();
        return true;
      }
      if (key.leftArrow) { moveField(-1); return true; }
      if (key.rightArrow) { moveField(1); return true; }
      return true;
    }

    if (effectiveFormFocus === "test" || effectiveFormFocus === "cancel" || effectiveFormFocus === "save") {
      if (key.leftArrow) { moveField(-1); return true; }
      if (key.rightArrow) { moveField(1); return true; }
      if (key.return || input === " ") {
        if (effectiveFormFocus === "cancel") closeFormPreservingDraft();
        else if (effectiveFormFocus === "save") saveActiveForm();
        else if (formMode.kind === "edit" && service.test) {
          const target = servers.find(s => mcpViewKey(s) === formMode.key);
          if (target) void perform(undefined, { testTarget: target });
        }
        return true;
      }
      return true;
    }

    if (isTextFormField(effectiveFormFocus)) {
      if (key.return) {
        if (effectiveFormFocus === "arg_input") {
          if (activeDraft.argInput) {
            updateActiveDraft(prev => ({ ...prev, args: [...prev.args, prev.argInput], argInput: "", dirty: true }));
          } else {
            moveField(1);
          }
        } else if (effectiveFormFocus === "env_value") {
          if (activeDraft.envNameInput.trim()) addPendingEnv();
          else moveField(1);
        } else {
          moveField(1);
        }
        return true;
      }
      const fieldKey: "name" | "url" | "command" | "argInput" | "bearer" | "envNameInput" | "envValueInput" =
        effectiveFormFocus === "arg_input" ? "argInput"
          : effectiveFormFocus === "env_name" ? "envNameInput"
            : effectiveFormFocus === "env_value" ? "envValueInput"
              : effectiveFormFocus;
      if (key.ctrl && input.toLowerCase() === "u") {
        updateActiveDraft(prev => ({ ...prev, [fieldKey]: "", dirty: true }));
        return true;
      }
      if (key.backspace || key.delete) {
        if (effectiveFormFocus === "arg_input" && !activeDraft.argInput && activeDraft.args.length) {
          updateActiveDraft(prev => ({ ...prev, args: prev.args.slice(0, -1), dirty: true }));
        } else {
          updateActiveDraft(prev => ({ ...prev, [fieldKey]: prev[fieldKey].slice(0, -1), dirty: true }));
        }
        return true;
      }
      if (input && !key.ctrl && !key.meta) {
        updateActiveDraft(prev => ({ ...prev, [fieldKey]: prev[fieldKey] + input, dirty: true }));
        return true;
      }
    }
    return true;
  };

  // Mouse click and wheel dispatcher.
  const mouseHandlerRef = useRef<(data: unknown) => void>(() => {});
  mouseHandlerRef.current = data => {
    if (consentCandidates.length > 0 || nativeConsentPlans.length > 0 || typeof data !== "string" || !SGR_MOUSE_ANY_RE.test(data)) return;
    const events = parseSgrMouseEvents(data);
    for (const event of events) {
      if (event.kind === "wheel") {
        const overNav = layout.split
          ? event.col >= 2 && event.col <= 2 + layout.navWidth - 1
          : narrowPane === "nav";
        if (overNav) {
          const win = computeManagerListWindow(navItems.length, clampedIndex, navListMaxRows, true, navScrollOffset);
          const maxStart = Math.max(0, navItems.length - win.capacity);
          const deltaItems = event.delta < 0 ? -1 : 1;
          setNavScrollOffset(prev => Math.max(0, Math.min(maxStart, (prev ?? win.start) + deltaItems)));
        } else if (formMode) {
          setFormScrollOffset(prev => Math.max(0, Math.min(formMaxScrollRef.current, prev + (event.delta < 0 ? -2 : 2))));
        } else {
          setDetailScrollOffset(prev => Math.max(0, Math.min(detailMaxScrollRef.current, prev + (event.delta < 0 ? -2 : 2))));
        }
        continue;
      }
      if (event.kind === "press" && event.button === "left") {
        const activeHits = [...headerHits, ...navHits, ...(formMode ? formHitsRef.current : detailHitsRef.current)];
        const hit = findHitRegion(activeHits, event.row, event.col);
        if (hit) hit.onClick();
      }
    }
  };

  useEffect(() => {
    if (!internal_eventEmitter?.on) return;
    const listener = (data: unknown) => mouseHandlerRef.current(data);
    internal_eventEmitter.on("input", listener);
    return () => {
      if (internal_eventEmitter.off) internal_eventEmitter.off("input", listener);
      else internal_eventEmitter.removeListener?.("input", listener);
    };
  }, [internal_eventEmitter]);

  useFocusScope("manager");
  useScopedInput((rawInput, key) => {
    if (consentCandidates.length > 0 || nativeConsentPlans.length > 0) return;
    const input = SGR_MOUSE_ANY_RE.test(rawInput) ? stripSgrMouseSequences(rawInput) : rawInput;
    if (SGR_MOUSE_ANY_RE.test(rawInput) && !input) return true;

    if (serverSearching) {
      if (key.escape) {
        if (serverQuery) { setServerQuery(""); setSelectedIndex(0); setNavScrollOffset(undefined); }
        setServerSearching(false);
        return true;
      }
      if (key.return) {
        setServerSearching(false);
        return true;
      }
      if (key.backspace || key.delete) {
        setServerQuery(prev => prev.slice(0, -1));
        setSelectedIndex(0);
        setNavScrollOffset(undefined);
        return true;
      }
      if (input && !key.ctrl && !key.meta) {
        setServerQuery(prev => prev + input);
        setSelectedIndex(0);
        setNavScrollOffset(undefined);
        return true;
      }
      return true;
    }

    if (toolSearching) {
      if (key.escape) {
        if (toolQuery) setToolQuery("");
        setToolSearching(false);
        return true;
      }
      if (key.return) {
        setToolSearching(false);
        return true;
      }
      if (key.backspace || key.delete) {
        setToolQuery(prev => prev.slice(0, -1));
        return true;
      }
      if (input && !key.ctrl && !key.meta) {
        setToolQuery(prev => prev + input);
        return true;
      }
      return true;
    }

    if (formMode && paneFocus === "form") {
      return handleFormKey(input, key);
    }

    if (matchesKeybinding("manager.close", input, key)) {
      handleCloseAction();
      return true;
    }

    if (busy) return true;

    if (input.toLowerCase() === "d" && !key.ctrl && !key.meta && activeServer && (serverHasDiagnostics(activeServer) || discoveryWarnings.length > 0)) {
      setShowDiagnostics(prev => !prev);
      setDetailScrollOffset(0);
      setDetailFocusIndex(0);
      setPaneFocus("detail");
      setNarrowPane("detail");
      return true;
    }

    if (paneFocus === "header") {
      if (input === "/") {
        setPaneFocus("nav");
        setServerSearching(true);
        return true;
      }
      if (key.leftArrow || key.rightArrow) {
        setHeaderFocusIndex(prev => (prev === 0 ? 1 : 0));
        return true;
      }
      if (key.tab) {
        if (key.shift) {
          if (headerFocusIndex === 1) setHeaderFocusIndex(0);
          else if (activeServer) {
            setPaneFocus("detail");
            setNarrowPane("detail");
          } else {
            setHeaderFocusIndex(1);
          }
        } else {
          if (headerFocusIndex === 0) setHeaderFocusIndex(1);
          else {
            setPaneFocus("nav");
            if (!layout.split) setNarrowPane("nav");
          }
        }
        return true;
      }
      if (key.downArrow) {
        setPaneFocus("nav");
        if (!layout.split) setNarrowPane("nav");
        return true;
      }
      if (key.return || input === " ") {
        if (headerFocusIndex === 0) void perform();
        else openAddForm();
        return true;
      }
      if (input.toLowerCase() === "a" && !key.ctrl && !key.meta) {
        openAddForm();
        return true;
      }
      if (input.toLowerCase() === "r" && !key.ctrl && !key.meta) {
        void perform();
        return true;
      }
      return true;
    }

    if (paneFocus === "nav") {
      if (input === "/") {
        setServerSearching(true);
        return true;
      }
      if (input.toLowerCase() === "a" && !key.ctrl && !key.meta) {
        openAddForm();
        return true;
      }
      if (input.toLowerCase() === "r" && !key.ctrl && !key.meta) {
        void perform();
        return true;
      }
      if (key.upArrow) {
        if (!filteredServers.length || clampedIndex === 0) {
          setHeaderFocusIndex(1);
          setPaneFocus("header");
        } else {
          selectServerAt(clampedIndex - 1);
        }
        return true;
      }
      if (key.downArrow && filteredServers.length) {
        selectServerAt((clampedIndex + 1) % filteredServers.length);
        return true;
      }
      if (key.tab) {
        if (key.shift) {
          setHeaderFocusIndex(1);
          setPaneFocus("header");
        } else if (activeServer) {
          setPaneFocus("detail");
          setNarrowPane("detail");
          setDetailFocusIndex(0);
        } else {
          setHeaderFocusIndex(1);
          setPaneFocus("header");
        }
        return true;
      }
      if (key.return || key.rightArrow) {
        if (activeServer) {
          setPaneFocus("detail");
          setNarrowPane("detail");
          setDetailFocusIndex(0);
        } else if (key.return) {
          openAddForm();
        }
        return true;
      }
      if (input === " " && activeServer) {
        toggleServerEnabled(activeServer);
        return true;
      }
      return false;
    }

    if (paneFocus === "detail" && activeServer) {
      if (input === "/") {
        setToolSearching(true);
        return true;
      }
      if (key.pageUp) {
        setDetailScrollOffset(prev => Math.max(0, prev - Math.max(2, layout.bodyHeight - 3)));
        return true;
      }
      if (key.pageDown) {
        setDetailScrollOffset(prev => Math.min(detailMaxScrollRef.current, prev + Math.max(2, layout.bodyHeight - 3)));
        return true;
      }
      if (key.upArrow) {
        if (detailFocusItems.length) {
          setDetailFocusIndex(prev => (prev - 1 + detailFocusItems.length) % detailFocusItems.length);
        }
        return true;
      }
      if (key.downArrow) {
        if (detailFocusItems.length) {
          setDetailFocusIndex(prev => (prev + 1) % detailFocusItems.length);
        }
        return true;
      }
      if (key.tab) {
        if (key.shift && clampedDetailFocusIndex === 0) {
          setPaneFocus("nav");
          if (!layout.split) setNarrowPane("nav");
        } else if (detailFocusItems.length) {
          setDetailFocusIndex(prev => (prev + (key.shift ? -1 : 1) + detailFocusItems.length) % detailFocusItems.length);
        }
        return true;
      }
      if (key.leftArrow) {
        setPaneFocus("nav");
        if (!layout.split) setNarrowPane("nav");
        return true;
      }
      if (key.return || input === " ") {
        const current = detailFocusItems[clampedDetailFocusIndex];
        if (!current) return true;
        if (current.kind === "agent_all") {
          toggleAllAgentsForServer(activeServer);
        } else if (current.kind === "agent") {
          toggleAgentForServer(activeServer, current.agent);
        } else if (current.kind === "tool_search") {
          setToolSearching(true);
        } else if (current.kind === "tool") {
          toggleTool(current.name);
        } else if (current.kind === "action") {
          handleDetailAction(current.id);
        }
        return true;
      }
      if (input.toLowerCase() === "e" && !key.ctrl && !key.meta) {
        openEditForm(activeServer);
        return true;
      }
      if (input.toLowerCase() === "a" && !key.ctrl && !key.meta) {
        openAddForm();
        return true;
      }
      if (input.toLowerCase() === "r" && !key.ctrl && !key.meta) {
        void perform();
        return true;
      }
    }
    return false;
  }, { scope: "manager" });

  // Explicit consent dialog before modifying native agent configuration files.
  if (nativeConsentPlans.length > 0) {
    const dialogWidth = Math.min(Math.max(46, width - 4), 78);
    const dialogHeight = estimateNativeConsentDialogHeight(nativeConsentPlans, dialogWidth);
    const originCol = Math.max(1, Math.floor((width - dialogWidth) / 2) + 1);
    const originRow = Math.max(1, Math.floor((height - dialogHeight) / 2) + 1);
    return (
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <McpNativeConsentDialog
          plans={nativeConsentPlans}
          width={dialogWidth}
          originCol={originCol}
          originRow={originRow}
          onApprove={plans => void applyNativePlans(plans)}
          onDeny={denyNativePlans}
        />
      </Box>
    );
  }

  // Legacy consent overlay modal (only when explicitly invoked).
  if (consentCandidates.length > 0) {
    const dialogWidth = Math.min(Math.max(44, width - 4), 76);
    const dialogHeight = estimateMcpConsentDialogHeight(consentCandidates.length, dialogWidth);
    const originCol = Math.max(1, Math.floor((width - dialogWidth) / 2) + 1);
    const originRow = Math.max(1, Math.floor((height - dialogHeight) / 2) + 1);
    return (
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <McpConsentDialog
          candidates={consentCandidates}
          width={dialogWidth}
          originCol={originCol}
          originRow={originRow}
          onAdopt={(selectedItems, declinedItems) => void applyConsent(selectedItems, declinedItems)}
          onKeepNative={declinedItems => void applyConsent([], declinedItems)}
          onLater={() => dismissConsent(consentCandidates)}
        />
      </Box>
    );
  }

  const refreshFocused = paneFocus === "header" && headerFocusIndex === 0;
  const addFocused = formMode?.kind === "add" || (paneFocus === "header" && headerFocusIndex === 1);
  const headerRight = (
    <Box flexDirection="row" gap={headerGap} flexShrink={0}>
      <Text
        color={busy ? theme.warning : refreshFocused ? theme.primary : theme.accent}
        backgroundColor={refreshFocused ? theme.selection : undefined}
        bold={refreshFocused}
      >
        {refreshLabel}
      </Text>
      <Text
        color={addFocused ? theme.primary : theme.accent}
        backgroundColor={addFocused ? theme.selection : undefined}
        bold={addFocused}
      >
        {addLabel}
      </Text>
      <Text color={theme.muted}>{backLabel}</Text>
    </Box>
  );

  const navTop = (
    <Box flexDirection="column" width={navInnerWidth} flexShrink={0}>
      <Box width={navInnerWidth} backgroundColor={serverSearching ? theme.selection : undefined}>
        <Text color={serverSearching ? theme.primary : serverQuery ? theme.foreground : theme.muted} backgroundColor={serverSearching ? theme.selection : undefined} wrap="truncate-end">
          {serverSearching
            ? `/ ${serverQuery}▌`
            : serverQuery
              ? `/ ${serverQuery}`
              : "/ Search servers"}
        </Text>
      </Box>
      <Divider width={navInnerWidth} />
    </Box>
  );

  const detailContent = formMode && activeDraft ? (
    <McpServerForm
      draft={activeDraft}
      agents={discoveredAgents}
      focusedField={effectiveFormFocus}
      error={formError || undefined}
      hasTest={Boolean(service.test)}
      busy={Boolean(busy)}
      width={layout.detailWidth}
      height={layout.bodyHeight}
      originCol={detailOriginCol}
      originRow={detailOriginRow}
      scrollOffset={formScrollOffset}
      onFocusField={field => {
        setPaneFocus("form");
        setFormFocusField(field);
      }}
      onChangeDraft={updater => updateActiveDraft(updater)}
      onAddArg={() => {
        if (!activeDraft.argInput) return;
        updateActiveDraft(prev => ({ ...prev, args: [...prev.args, prev.argInput], argInput: "", dirty: true }));
      }}
      onRemoveArg={idx => {
        updateActiveDraft(prev => ({ ...prev, args: prev.args.filter((_, i) => i !== idx), dirty: true }));
      }}
      onAddEnv={addPendingEnv}
      onRemoveExistingEnv={keyName => {
        updateActiveDraft(prev => ({
          ...prev,
          unsetEnvKeys: prev.unsetEnvKeys.includes(keyName) ? prev.unsetEnvKeys : [...prev.unsetEnvKeys, keyName],
          dirty: true,
        }));
      }}
      onRemoveDraftEnv={name => {
        updateActiveDraft(prev => ({
          ...prev,
          envEntries: prev.envEntries.filter(e => e.name !== name),
          dirty: true,
        }));
      }}
      onToggleAllAgents={() => {
        updateActiveDraft(prev => {
          const allChecked = discoveredAgents.length > 0 && discoveredAgents.every(a => prev.agents.includes(a));
          return { ...prev, agents: allChecked ? [] : [...discoveredAgents], dirty: true };
        });
      }}
      onToggleAgent={agent => {
        updateActiveDraft(prev => ({
          ...prev,
          agents: prev.agents.includes(agent)
            ? prev.agents.filter(a => a !== agent)
            : [...prev.agents, agent],
          dirty: true,
        }));
      }}
      onTest={() => {
        if (formMode.kind === "edit" && service.test) {
          const target = servers.find(s => mcpViewKey(s) === formMode.key);
          if (target) void perform(undefined, { testTarget: target });
        }
      }}
      onCancel={closeFormPreservingDraft}
      onSave={saveActiveForm}
      onHitsChange={(hits, maxScroll, focusedRow) => {
        formHitsRef.current = hits;
        formMaxScrollRef.current = maxScroll;
        formFocusedRowRef.current = focusedRow;
      }}
    />
  ) : activeServer ? (
    <McpServerDetail
      item={activeServer}
      agents={discoveredAgents}
      agentInfoByName={agentInfoByName}
      sessionMcp={sessionMcp}
      sessionId={sessionId}
      width={layout.detailWidth}
      height={layout.bodyHeight}
      originCol={detailOriginCol}
      originRow={detailOriginRow}
      paneFocused={paneFocus === "detail"}
      focusItem={activeDetailFocusItem}
      toolQuery={toolQuery}
      toolSearching={toolSearching}
      expandedTools={expandedTools}
      scrollOffset={detailScrollOffset}
      confirmingRemove={confirmingRemove}
      showDiagnostics={showDiagnostics}
      discoveryWarnings={discoveryWarnings}
      hasTest={Boolean(service.test)}
      hasCandidate={Boolean(activeCandidate)}
      loadingTools={testingServerKey === mcpViewKey(activeServer)}
      output={output || undefined}
      isNarrow={!layout.split}
      onToggleAllAgents={() => toggleAllAgentsForServer(activeServer)}
      onToggleAgent={agent => toggleAgentForServer(activeServer, agent)}
      onFocusToolSearch={() => {
        setPaneFocus("detail");
        setToolSearching(true);
      }}
      onToggleTool={name => {
        const items = getDetailFocusItems(activeServer, discoveredAgents, toolQuery, {
          hasTest: Boolean(service.test),
          hasCandidate: Boolean(activeCandidate),
          confirmingRemove,
          showDiagnostics,
        });
        const idx = items.findIndex(entry => entry.kind === "tool" && entry.name === name);
        if (idx >= 0) setDetailFocusIndex(idx);
        setPaneFocus("detail");
        toggleTool(name);
      }}
      onAction={id => {
        setPaneFocus("detail");
        handleDetailAction(id);
      }}
      onBackToList={() => {
        setPaneFocus("nav");
        setNarrowPane("nav");
      }}
      onHitsChange={(hits, maxScroll, focusedRow) => {
        detailHitsRef.current = hits;
        detailMaxScrollRef.current = maxScroll;
        detailFocusedRowRef.current = focusedRow;
      }}
    />
  ) : (
    <Box flexDirection="column" width={layout.detailWidth} paddingTop={1}>
      {busy ? (
        <Text color={theme.warning}>{busy}</Text>
      ) : servers.length === 0 ? (
        <Box flexDirection="column" gap={1}>
          <Text color={theme.foreground} bold>No MCP servers configured</Text>
          <Text color={theme.muted} wrap="wrap">Press a or focus [ + Add server ] above to connect a server across your agents.</Text>
          {discoveryWarnings.length ? (
            <Text color={theme.warning} wrap="wrap">{discoveryWarnings[0]}</Text>
          ) : null}
        </Box>
      ) : (
        <Text color={theme.muted} wrap="wrap">No servers match &quot;{serverQuery}&quot;.</Text>
      )}
    </Box>
  );

  // Clear stale hit regions when right pane shows empty state.
  if (!formMode && !activeServer) {
    detailHitsRef.current = [];
    detailMaxScrollRef.current = 0;
    detailFocusedRowRef.current = undefined;
  }

  const headerSubtitle = `${servers.length} ${servers.length === 1 ? "server" : "servers"} · ${discoveredAgents.length} ${discoveredAgents.length === 1 ? "agent" : "agents"}`;

  const footer = formMode
    ? layout.contentWidth < 56
      ? "Tab Next · Space Toggle · Enter Select · Esc Cancel"
      : "Tab Next field · Space Toggle · Enter Select · Esc Cancel"
    : paneFocus === "header"
      ? layout.contentWidth < 56
        ? "←/→ Switch · Enter · ↓ List · Esc"
        : "←/→ Switch · Enter Select · ↓ Servers · Esc Back"
      : layout.contentWidth < 86
        ? "↑/↓ Nav · Tab · Enter · a Add · r Ref · / Search"
        : "↑/↓ Navigate · Tab Focus · Enter Select · Space Toggle · a Add · r Refresh · / Search";

  return (
    <ManagerShell
      title="MCP servers"
      headerSubtitle={headerSubtitle}
      headerRight={headerRight}
      width={width}
      height={height}
      navRatio={0.30}
      maxNavWidth={44}
      navTitle="SERVERS"
      navTop={navTop}
      nav={
        <ManagerList
          items={navItems}
          selectedIndex={clampedIndex}
          width={navInnerWidth}
          maxRows={navListMaxRows}
          emptyText={servers.length === 0 ? "No servers yet." : "No matching servers."}
          focused={paneFocus === "nav"}
          highlightSelected
          scrollOffset={navScrollOffset}
        />
      }
      detail={detailContent}
      pane={formMode ? "detail" : layout.split ? "nav" : narrowPane}
      focusPane={paneFocus === "nav" ? "nav" : "detail"}
      error={error || undefined}
      actions={
        busy
          ? <Text color={theme.warning} wrap="truncate-end">{busy} · Esc cancels</Text>
          : message
            ? <Text color={theme.secondary} wrap="truncate-end">{message}</Text>
            : undefined
      }
      footer={footer}
    />
  );
}
