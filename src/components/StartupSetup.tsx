import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { PasswordInput } from "@inkjs/ui";
import { AGENT_CATALOG, getCatalogAgent, isPlatformCompatible, isSelectableAgentId, type SelectableAgentId } from "../shared/agent-catalog.js";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { CURRENT_SETUP_VERSION } from "../shared/config.js";
import { PACE_VERSION } from "../shared/version.js";
import type { ApprovalMode, Config, DockMode, UiMode } from "../shared/types.js";
import { parseKeyFormat } from "../core/system/keys.js";
import { getGitBranch } from "../core/system/git.js";
import { openLink } from "../core/system/links.js";
import { SETUP_STEPS, type SetupContextSummary, type SetupDraftConfig, type SetupDraftState, type SetupStepId } from "../core/setup-state.js";
import { authenticateAcpAgent } from "../integrations/acp-auth.js";
import { executeAgentPlan, planAgentActions, type AgentInstallPlan, type AgentInstallProgress, type AgentPlanExecutionResult } from "../integrations/install/installer.js";
import { inspectAcp, isAgentSetupSelectable, readAgentSetup, type AgentSetup } from "../integrations/models.js";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import { Divider, KeyHint, StatusBadge, type BadgeTone } from "../ui/primitives/index.js";
import { computeManagerShellLayout, ManagerShell } from "../ui/layouts/ManagerShell.js";
import { ThemePreview } from "./ThemePreview.js";

export type SetupAgentInfo = AgentSetup & {
  loginStatus?: "logged-in" | "auth-required" | "unknown";
};

export type SetupService = {
  readAgents: (cwd: string, signal: AbortSignal) => Promise<SetupAgentInfo[]>;
  inspectAgent: (agent: SelectableAgentId, cwd: string, signal: AbortSignal) => Promise<SetupAgentInfo>;
  planInstall: (agents: SelectableAgentId[], baseDir: string, existingSetups?: readonly SetupAgentInfo[]) => AgentInstallPlan;
  executeInstall: (
    plan: AgentInstallPlan,
    baseDir: string,
    cwd: string,
    signal: AbortSignal,
    onProgress: (progress: AgentInstallProgress) => void,
  ) => Promise<AgentPlanExecutionResult>;
  authenticate: typeof authenticateAcpAgent;
  openLink: typeof openLink;
  detectGitBranch: (cwd: string) => string | undefined;
};

function toLoginStatus(agent: AgentSetup): "logged-in" | "auth-required" | "unknown" {
  if (agent.auth?.state === "authenticated" || agent.auth?.state === "not_required") return "logged-in";
  if (agent.auth?.state === "unauthenticated" || agent.status === "auth_required") return "auth-required";
  return "unknown";
}

function defaultPlanInstall(agents: SelectableAgentId[], baseDir: string, existingSetups?: readonly SetupAgentInfo[]): AgentInstallPlan {
  const requests = agents
    .filter(agent => {
      const setup = existingSetups?.find(item => item.agent === agent);
      // Never reinstall/update an already-installed compatible agent during setup.
      if (setup && setup.installed !== false && setup.compatiblePlatform !== false && setup.compatibleVersion !== false && setup.compatibleProtocol !== false) {
        return false;
      }
      return true;
    })
    .map(agent => ({ agent, action: "install" as const }));
  if (!requests.length) {
    return {
      steps: [],
      requiresConfirmation: false,
      hasBlockedSteps: false,
      hasExecutableSteps: false,
      preservesUserData: true,
    };
  }
  return planAgentActions(requests, { baseDir });
}

const defaultService: SetupService = {
  readAgents: async (cwd, signal) => (await readAgentSetup(cwd, signal)).map(agent => ({ ...agent, loginStatus: toLoginStatus(agent) })),
  inspectAgent: async (agent, cwd, signal) => {
    const found = await inspectAcp(agent, cwd, undefined, signal);
    return { ...found, loginStatus: toLoginStatus(found) };
  },
  planInstall: defaultPlanInstall,
  executeInstall: (plan, baseDir, cwd, signal, onProgress) =>
    executeAgentPlan(plan, { confirmed: true, baseDir, cwd, signal, onProgress }),
  authenticate: authenticateAcpAgent,
  openLink,
  detectGitBranch: cwd => {
    try { return getGitBranch(cwd) || undefined; } catch { return undefined; }
  },
};

type AuthField = { id: string; label: string; sensitive: boolean; required: boolean; kind: "string" | "number" | "boolean" };
type AuthForm = { message: string; fields: AuthField[]; values: Record<string, string | number | boolean>; index: number; draft: string };

const APPROVAL_OPTIONS: readonly { id: ApprovalMode; label: string; description: string }[] = [
  { id: "request-approval", label: "Request Approval", description: "Default safe mode for Pace Bash; asks before risky commands. Native ACP modes follow each agent." },
  { id: "limited", label: "Limited", description: "Read-only defaults; asks before each typed Pace Bash command." },
  { id: "full-access", label: "Full Access", description: "Unrestricted Pace Bash turns without prompts. Never enabled automatically." },
];

const UI_MODES: readonly UiMode[] = ["fullscreen", "inline"];
const DOCK_MODES: readonly DockMode[] = ["auto", "right", "bottom", "hidden"];
const ROUTING_MODES: readonly ("manual" | "auto")[] = ["manual", "auto"];

const THEME_DESCRIPTIONS: Record<ColorScheme, string> = {
  default: "Sky, mint and indigo",
  ocean: "Cyan, blue and violet",
  warm: "Peach, gold and pink",
  forest: "Green, lime and teal",
  rose: "Rose, pink and magenta",
  violet: "Violet and lavender",
  amber: "Gold, cream and orange",
  slate: "Silver, gray and blue",
  christmas: "Candy cane red and snow white",
  mono: "Terminal foreground",
};

function cycle<T>(items: readonly T[], current: T, delta: -1 | 1): T {
  const idx = items.indexOf(current);
  const start = idx < 0 ? 0 : idx;
  return items[(start + delta + items.length) % items.length]!;
}

function agentBadge(agentId: string, setup?: SetupAgentInfo): { label: string; tone: BadgeTone } {
  const entry = getCatalogAgent(agentId);
  if (!entry?.verified || !entry.selectable) return { label: "Unverified", tone: "muted" };
  if (!isPlatformCompatible(entry)) return { label: "Unsupported", tone: "error" };
  if (!setup) return { label: "Checking", tone: "muted" };
  if (setup.status === "ready") return { label: "Ready", tone: "success" };
  if (setup.status === "auth_required") return { label: "Sign in", tone: "warning" };
  if (setup.installed === false) return { label: "Not installed", tone: "muted" };
  if (setup.compatibleVersion === false || setup.compatibleProtocol === false) return { label: "Incompatible", tone: "error" };
  return { label: "Unavailable", tone: "error" };
}

function authBadge(setup?: SetupAgentInfo): { label: string; tone: BadgeTone } {
  if (!setup) return { label: "Not checked", tone: "muted" };
  if (setup.installed === false) return { label: "Not installed", tone: "muted" };
  if (setup.loginStatus === "logged-in" || setup.auth?.state === "authenticated" || setup.auth?.state === "not_required") {
    return { label: "Signed in", tone: "success" };
  }
  if (setup.loginStatus === "auth-required" || setup.auth?.state === "unauthenticated" || setup.status === "auth_required") {
    return { label: "Sign-in required", tone: "warning" };
  }
  return { label: "Unconfirmed", tone: "muted" };
}

function LayoutPreview({ uiMode, dockMode, width }: { uiMode: UiMode; dockMode: DockMode; width: number }) {
  const theme = getTheme();
  const safeW = Math.max(18, Math.min(40, width));
  if (uiMode === "inline") {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={safeW}>
        <Text color={theme.accent} bold wrap="truncate">Inline · native scrollback</Text>
        <Text color={theme.muted} wrap="truncate">Transcript flows in terminal</Text>
        <Text color={theme.dim} wrap="truncate">────────────────</Text>
        <Text color={theme.primary} wrap="truncate">› Composer</Text>
        {dockMode !== "hidden" ? <Text color={theme.dim} wrap="truncate">[Dock below: {dockMode}]</Text> : null}
      </Box>
    );
  }
  if (dockMode === "right" || dockMode === "auto") {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={safeW}>
        <Text color={theme.accent} bold wrap="truncate">Fullscreen · dock {dockMode}</Text>
        <Text color={theme.muted} wrap="truncate">Chat        │ Dock</Text>
        <Text color={theme.dim} wrap="truncate">────────────┤ {dockMode === "auto" ? "(bottom if narrow)" : "(stacks if narrow)"}</Text>
        <Text color={theme.primary} wrap="truncate">› Composer  │</Text>
      </Box>
    );
  }
  if (dockMode === "bottom") {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={safeW}>
        <Text color={theme.accent} bold wrap="truncate">Fullscreen · dock bottom</Text>
        <Text color={theme.muted} wrap="truncate">Chat</Text>
        <Text color={theme.primary} wrap="truncate">› Composer</Text>
        <Text color={theme.dim} wrap="truncate">[Dock bar below composer]</Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={safeW}>
      <Text color={theme.accent} bold wrap="truncate">Fullscreen · dock hidden</Text>
      <Text color={theme.muted} wrap="truncate">Full-width chat</Text>
      <Text color={theme.primary} wrap="truncate">› Composer</Text>
    </Box>
  );
}

function StepProgressBar({ stepIndex, total, width }: { stepIndex: number; total: number; width: number }) {
  const theme = getTheme();
  const safeWidth = Math.max(total, width);
  const segWidth = Math.max(1, Math.floor((safeWidth - (total - 1)) / total));
  return (
    <Box flexDirection="row" width={safeWidth} gap={1} overflowX="hidden">
      {Array.from({ length: total }, (_, idx) => (
        <Text
          key={idx}
          color={idx <= stepIndex ? theme.primary : theme.border}
          wrap="truncate-end"
        >
          {(idx <= stepIndex ? "━" : "─").repeat(segWidth)}
        </Text>
      ))}
    </Box>
  );
}

export function StartupSetup({
  config,
  width,
  height,
  hasRoutingKey,
  cwd = process.cwd(),
  baseDir = "",
  setupContext,
  initialDraft,
  agents: initialAgents,
  onSave,
  onDraftChange,
  onFinish,
  onCancel,
  service,
}: {
  config: Config;
  width: number;
  height: number;
  hasRoutingKey: boolean;
  cwd?: string;
  baseDir?: string;
  setupContext?: SetupContextSummary;
  initialDraft?: SetupDraftState;
  agents?: SetupAgentInfo[];
  onSave: (config: Config, apiKey?: string) => Promise<void>;
  onDraftChange?: (draft: { step: SetupStepId; selectedAgents: SelectableAgentId[]; draftConfig: SetupDraftConfig }) => void;
  onFinish: () => void;
  onCancel: () => void;
  service?: Partial<SetupService>;
}) {
  const svc = useMemo<SetupService>(() => ({ ...defaultService, ...service }), [service]);
  const resumedMissingKey = initialDraft?.step === "review"
    && initialDraft.draftConfig.routingMode === "auto"
    && !hasRoutingKey;
  const initialStepId: SetupStepId = resumedMissingKey ? "preferences" : (initialDraft?.step ?? "welcome");
  const [stepId, setStepId] = useState<SetupStepId>(initialStepId);
  const stepIndex = SETUP_STEPS.findIndex(item => item.id === stepId);
  const [resumedNotice, setResumedNotice] = useState<boolean>(Boolean(initialDraft && initialDraft.step !== "welcome"));
  const [draft, setDraft] = useState<Config>(() => {
    const dc = initialDraft?.draftConfig;
    const routingDefault: "auto" | "manual" = dc?.routingMode ?? (hasRoutingKey ? config.routingMode : "manual");
    return {
      ...config,
      ...(dc?.colorScheme ? { colorScheme: dc.colorScheme } : {}),
      ...(dc?.uiMode ? { uiMode: dc.uiMode } : {}),
      ...(dc?.dockMode ? { dockMode: dc.dockMode } : {}),
      ...(dc?.approvalMode ? { approvalMode: dc.approvalMode } : {}),
      routingMode: routingDefault,
    };
  });
  const [apiKey, setApiKey] = useState("");
  const [editingKey, setEditingKey] = useState(false);
  const [agents, setAgents] = useState<SetupAgentInfo[] | undefined>(initialAgents);
  const [agentsLoading, setAgentsLoading] = useState(!initialAgents);
  const [agentsError, setAgentsError] = useState<string>();
  const [selectedAgents, setSelectedAgents] = useState<SelectableAgentId[]>(() => {
    if (initialDraft?.selectedAgents) return initialDraft.selectedAgents;
    if (initialAgents?.length) {
      const installed = initialAgents.filter(item => item.installed !== false && item.status !== "unavailable").map(item => item.agent);
      if (installed.length) return installed;
    }
    return [];
  });
  const userToggledAgents = useRef(Boolean(initialDraft?.selectedAgents));
  const [cursorIndex, setCursorIndex] = useState(() => {
    if (initialStepId === "appearance") {
      const scheme = initialDraft?.draftConfig.colorScheme ?? config.colorScheme ?? "default";
      return Math.max(0, COLOR_SCHEMES.indexOf(scheme));
    }
    return 0;
  });
  const [installBusy, setInstallBusy] = useState(false);
  const [installProgress, setInstallProgress] = useState<AgentInstallProgress | undefined>();
  const [installResult, setInstallResult] = useState<AgentPlanExecutionResult | undefined>();
  const [authBusy, setAuthBusy] = useState(false);
  const [authMessage, setAuthMessage] = useState<string>();
  const [authForm, setAuthForm] = useState<AuthForm | undefined>();
  const [authMethodPicker, setAuthMethodPicker] = useState<{ agent: SelectableAgentId; methods: NonNullable<SetupAgentInfo["auth"]>["methods"]; index: number } | undefined>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(
    resumedMissingKey
      ? "Your staged Vex/Jev key was not saved when setup closed. Add a key below or switch Routing mode to manual."
      : undefined,
  );
  const pendingSave = useRef(false);
  const opController = useRef<AbortController | undefined>(undefined);
  const formResolver = useRef<((result: { action: "accept"; content: Record<string, string | number | boolean> } | { action: "cancel" }) => void) | undefined>(undefined);
  const mounted = useRef(true);
  const gitBranch = useMemo(() => svc.detectGitBranch(cwd), [svc, cwd]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      opController.current?.abort();
      formResolver.current?.({ action: "cancel" });
    };
  }, []);

  const loadAgents = () => {
    opController.current?.abort();
    const controller = new AbortController();
    opController.current = controller;
    setAgentsLoading(true);
    setAgentsError(undefined);
    void svc.readAgents(cwd, controller.signal).then(found => {
      if (!mounted.current || controller.signal.aborted) return;
      setAgents(found);
      setAgentsLoading(false);
      if (!userToggledAgents.current) {
        const installed = found.filter(item => item.installed !== false && item.status !== "unavailable").map(item => item.agent);
        if (installed.length) setSelectedAgents(installed);
      }
    }).catch(failure => {
      if (!mounted.current || controller.signal.aborted) return;
      setAgentsError(`Could not inspect agents: ${String(failure)}`);
      setAgentsLoading(false);
    }).finally(() => {
      if (opController.current === controller) opController.current = undefined;
    });
  };

  useEffect(() => {
    if (initialAgents) return;
    loadAgents();
  }, []);

  // Persist non-secret resumable onboarding progress whenever step or draft changes.
  useEffect(() => {
    onDraftChange?.({
      step: stepId,
      selectedAgents,
      draftConfig: {
        colorScheme: draft.colorScheme,
        uiMode: draft.uiMode,
        dockMode: draft.dockMode,
        approvalMode: draft.approvalMode,
        routingMode: draft.routingMode,
      },
    });
  }, [stepId, selectedAgents, draft.colorScheme, draft.uiMode, draft.dockMode, draft.approvalMode, draft.routingMode]);

  const installPlan = useMemo(
    () => svc.planInstall(selectedAgents, baseDir, agents),
    [svc, selectedAgents, baseDir, agents],
  );

  const keyAvailable = hasRoutingKey || Boolean(apiKey);
  const effectiveScheme: ColorScheme = stepId === "appearance" ? (COLOR_SCHEMES[cursorIndex] ?? draft.colorScheme ?? "default") : (draft.colorScheme ?? "default");
  const theme = getTheme(undefined, effectiveScheme);

  const goToStep = (next: SetupStepId) => {
    setError(undefined);
    setAuthMessage(undefined);
    setEditingKey(false);
    setAuthMethodPicker(undefined);
    setStepId(next);
    if (next === "appearance") {
      setCursorIndex(Math.max(0, COLOR_SCHEMES.indexOf(draft.colorScheme ?? "default")));
    } else if (next === "signin") {
      const needsSignIn = selectedAgents.some(id => {
        const setup = agents?.find(item => item.agent === id);
        return setup?.loginStatus !== "logged-in" && setup?.installed !== false;
      });
      setCursorIndex(needsSignIn ? 0 : selectedAgents.length);
    } else {
      setCursorIndex(0);
    }
    if (next !== initialDraft?.step) setResumedNotice(false);
  };

  const refreshAgent = (agent: SelectableAgentId) => {
    opController.current?.abort();
    const controller = new AbortController();
    opController.current = controller;
    setAuthMessage(`Checking ${agent} ACP readiness…`);
    void svc.inspectAgent(agent, cwd, controller.signal).then(updated => {
      if (!mounted.current || controller.signal.aborted) return;
      setAgents(prev => {
        const list = prev ?? [];
        const exists = list.some(item => item.agent === agent);
        return exists ? list.map(item => (item.agent === agent ? updated : item)) : [...list, updated];
      });
      setAuthMessage(`${getCatalogAgent(agent)?.name ?? agent}: ${updated.status} · ${updated.detail}`);
    }).catch(failure => {
      if (!mounted.current || controller.signal.aborted) return;
      setAuthMessage(`Check failed: ${String(failure)}`);
    }).finally(() => {
      if (opController.current === controller) opController.current = undefined;
    });
  };

  const startInstall = () => {
    if (installBusy || !installPlan.hasExecutableSteps) return;
    const controller = new AbortController();
    opController.current = controller;
    setInstallBusy(true);
    setInstallResult(undefined);
    setInstallProgress(undefined);
    setError(undefined);
    void svc.executeInstall(installPlan, baseDir, cwd, controller.signal, progress => {
      if (mounted.current) setInstallProgress(progress);
    }).then(result => {
      if (!mounted.current) return;
      setInstallResult(result);
      setInstallBusy(false);
      if (result.ok) loadAgents();
      else if (result.cancelled) setError("Installation cancelled. Retry anytime.");
      else setError(result.outcomes.find(o => o.status === "failed")?.message ?? "Installation incomplete.");
    }).catch(failure => {
      if (!mounted.current) return;
      setInstallBusy(false);
      setError(`Installation failed: ${String(failure)}`);
    }).finally(() => {
      if (opController.current === controller) opController.current = undefined;
    });
  };

  const startAuth = (agent: SelectableAgentId, methodId?: string) => {
    if (authBusy) return;
    const controller = new AbortController();
    opController.current = controller;
    setAuthMethodPicker(undefined);
    setAuthBusy(true);
    setError(undefined);
    setAuthMessage(`Starting ${getCatalogAgent(agent)?.name ?? agent} ACP sign-in…`);
    void svc.authenticate(agent, {
      cwd,
      methodId,
      signal: controller.signal,
      onUrl: async info => {
        if (mounted.current) setAuthMessage(`${info.message}\nOpened authentication URL in browser. Esc cancels.`);
        try {
          await svc.openLink(info.url);
          return true;
        } catch (err) {
          if (mounted.current) setError(`Could not open authentication URL: ${String(err)}`);
          return false;
        }
      },
      onForm: info => new Promise(resolve => {
        const schema = info.requestedSchema;
        const properties = schema.properties && typeof schema.properties === "object"
          ? schema.properties as Record<string, Record<string, unknown>>
          : {};
        const required = Array.isArray(schema.required)
          ? schema.required.filter((id): id is string => typeof id === "string")
          : [];
        const fields: AuthField[] = Object.entries(properties).map(([id, prop]) => ({
          id,
          label: typeof prop.title === "string" ? prop.title : id,
          sensitive: /password|secret|token|key/i.test(id) || prop.format === "password",
          required: required.includes(id),
          kind: prop.type === "boolean" ? "boolean" : prop.type === "number" || prop.type === "integer" ? "number" : "string",
        }));
        if (!fields.length) {
          resolve({ action: "decline" });
          return;
        }
        const values = Object.fromEntries(
          Object.entries(properties).flatMap(([id, prop]) =>
            typeof prop.default === "string" || typeof prop.default === "number" || typeof prop.default === "boolean"
              ? [[id, prop.default]]
              : [],
          ),
        );
        if (mounted.current) setAuthForm({ message: info.message, fields, values, index: 0, draft: "" });
        formResolver.current = resolve;
      }),
    }).then(result => {
      if (!mounted.current) return;
      setAuthForm(undefined);
      setAuthBusy(false);
      if (result.ok) {
        setAuthMessage(`${getCatalogAgent(agent)?.name ?? agent}: signed in and verified via ACP.`);
        refreshAgent(agent);
      } else {
        setError(result.message ?? `ACP authentication ${result.outcome}.`);
      }
    }).catch(failure => {
      if (!mounted.current) return;
      setAuthForm(undefined);
      setAuthBusy(false);
      setError(`Authentication failed: ${String(failure)}`);
    }).finally(() => {
      if (opController.current === controller) opController.current = undefined;
    });
  };

  const finishSetup = () => {
    if (pendingSave.current) return;
    if (draft.routingMode === "auto" && !keyAvailable) {
      setError("Add a Vex/Jev key in Preferences before enabling auto routing, or switch Routing mode to manual.");
      return;
    }
    pendingSave.current = true;
    setSaving(true);
    setError(undefined);
    const finalized: Config = {
      ...draft,
      setupVersion: CURRENT_SETUP_VERSION,
    };
    void onSave(finalized, apiKey || undefined)
      .then(() => {
        if (mounted.current) onFinish();
      })
      .catch(failure => {
        if (mounted.current) setError(`Could not save setup: ${String(failure)}`);
      })
      .finally(() => {
        pendingSave.current = false;
        if (mounted.current) setSaving(false);
      });
  };

  const selectedAgentInfos = selectedAgents.map(id => ({
    id,
    entry: getCatalogAgent(id)!,
    setup: agents?.find(item => item.agent === id),
  }));

  const preferenceRows = [
    { id: "uiMode", label: "Display mode", value: draft.uiMode ?? "fullscreen" },
    { id: "dockMode", label: "Dock position", value: draft.dockMode ?? "auto" },
    { id: "approvalMode", label: "Approval level", value: draft.approvalMode ?? "request-approval" },
    { id: "routingMode", label: "Routing mode", value: draft.routingMode },
    { id: "apiKey", label: "Vex / Jev key", value: apiKey ? "Staged (hidden)" : hasRoutingKey ? "Configured" : "Skipped" },
    { id: "continue", label: "Continue to Review", value: "→" },
  ] as const;

  const modalTrapped = useIsModalTrapped();
  useFocusScope("setup");
  useScopedInput((input, key) => {
    if (pendingSave.current || saving) return true;

    // Interactive ACP auth form takes priority while active.
    if (authForm) {
      if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
        formResolver.current?.({ action: "cancel" });
        formResolver.current = undefined;
        setAuthForm(undefined);
        opController.current?.abort();
        return true;
      }
      if (key.backspace || key.delete) {
        setAuthForm(curr => curr ? { ...curr, draft: curr.draft.slice(0, -1) } : curr);
        return true;
      }
      if (key.return) {
        const field = authForm.fields[authForm.index]!;
        if (field.required && !authForm.draft && authForm.values[field.id] === undefined) {
          setError(`${field.label} is required.`);
          return true;
        }
        const values = { ...authForm.values };
        if (authForm.draft) {
          if (field.kind === "number" && !Number.isFinite(Number(authForm.draft))) {
            setError(`${field.label} must be a number.`);
            return true;
          }
          if (field.kind === "boolean" && !/^(?:true|false)$/i.test(authForm.draft)) {
            setError(`${field.label} must be true or false.`);
            return true;
          }
          values[field.id] = field.kind === "boolean" ? authForm.draft.toLowerCase() === "true"
            : field.kind === "number" ? Number(authForm.draft) : authForm.draft;
        }
        setError(undefined);
        if (authForm.index + 1 < authForm.fields.length) {
          setAuthForm({ ...authForm, values, index: authForm.index + 1, draft: "" });
        } else {
          formResolver.current?.({ action: "accept", content: values });
          formResolver.current = undefined;
          setAuthForm(undefined);
        }
        return true;
      }
      if (input && !key.ctrl && !key.meta) {
        setAuthForm(curr => curr ? { ...curr, draft: curr.draft + input } : curr);
      }
      return true;
    }

    if (matchesKeybinding("setup.cancel", input, key)) {
      if (editingKey) { setEditingKey(false); setError(undefined); return true; }
      if (authMethodPicker) { setAuthMethodPicker(undefined); return true; }
      if (installBusy || authBusy) {
        opController.current?.abort();
        setAuthMessage("Cancellation requested…");
        return true;
      }
      onCancel();
      return true;
    }

    // While PasswordInput owns text input, only Ctrl+B backs out.
    if (editingKey) {
      if (matchesKeybinding("setup.back", input, key)) {
        setEditingKey(false);
        setError(undefined);
        return true;
      }
      return false;
    }

    if (authMethodPicker) {
      const len = Math.max(1, authMethodPicker.methods.length);
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setAuthMethodPicker(curr => curr ? { ...curr, index: (curr.index + delta + len) % len } : curr);
        return true;
      }
      if (key.return) {
        const chosen = authMethodPicker.methods[authMethodPicker.index];
        if (chosen) startAuth(authMethodPicker.agent, chosen.id);
        return true;
      }
      if (key.leftArrow || matchesKeybinding("setup.back", input, key)) {
        setAuthMethodPicker(undefined);
        return true;
      }
      return true;
    }

    if ((key.leftArrow || matchesKeybinding("setup.back", input, key)) && stepIndex > 0 && !installBusy && !authBusy) {
      if (stepId === "preferences" && key.leftArrow && cursorIndex < 4) {
        // On cycleable preference rows, Left arrow adjusts the setting value; Ctrl+B always goes back.
        const row = preferenceRows[cursorIndex]!;
        if (row.id === "uiMode") setDraft(prev => ({ ...prev, uiMode: cycle(UI_MODES, prev.uiMode ?? "fullscreen", -1) }));
        else if (row.id === "dockMode") setDraft(prev => ({ ...prev, dockMode: cycle(DOCK_MODES, prev.dockMode ?? "auto", -1) }));
        else if (row.id === "approvalMode") setDraft(prev => ({ ...prev, approvalMode: cycle(APPROVAL_OPTIONS.map(o => o.id), prev.approvalMode ?? "request-approval", -1) }));
        else if (row.id === "routingMode") {
          const next = cycle(ROUTING_MODES, draft.routingMode, -1);
          if (next === "auto" && !keyAvailable) {
            setError("Add a Vex/Jev key below before enabling auto routing, or keep manual.");
            return true;
          }
          setDraft(prev => ({ ...prev, routingMode: next }));
        }
        setError(undefined);
        return true;
      }
      goToStep(SETUP_STEPS[stepIndex - 1]!.id);
      return true;
    }

    if (stepId === "welcome") {
      if (key.return) goToStep("agents");
      return true;
    }

    if (stepId === "agents") {
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setCursorIndex(idx => (idx + delta + AGENT_CATALOG.length) % AGENT_CATALOG.length);
        return true;
      }
      if (input === " ") {
        const entry = AGENT_CATALOG[cursorIndex]!;
        if (entry.verified && entry.selectable && isPlatformCompatible(entry) && isSelectableAgentId(entry.id)) {
          userToggledAgents.current = true;
          setSelectedAgents(prev => prev.includes(entry.id as SelectableAgentId)
            ? prev.filter(id => id !== entry.id)
            : [...prev, entry.id as SelectableAgentId]);
          setError(undefined);
        } else {
          setError(entry.installGuidance);
        }
        return true;
      }
      if (input.toLowerCase() === "r") {
        loadAgents();
        return true;
      }
      if (key.return) {
        goToStep("installation");
        return true;
      }
      return true;
    }

    if (stepId === "installation") {
      if (installBusy) return true;
      if (input.toLowerCase() === "r") {
        loadAgents();
        if (installPlan.hasExecutableSteps) startInstall();
        return true;
      }
      if (input.toLowerCase() === "o") {
        const ext = selectedAgentInfos.find(item => item.entry.trustedSource.kind === "external");
        if (ext && ext.entry.trustedSource.kind === "external") {
          void svc.openLink(ext.entry.trustedSource.docsUrl).catch(err => setError(`Could not open guide: ${String(err)}`));
        }
        return true;
      }
      if (key.return) {
        if (installPlan.hasExecutableSteps && !installResult?.ok) {
          startInstall();
        } else {
          goToStep("signin");
        }
        return true;
      }
      if (input.toLowerCase() === "c") {
        goToStep("signin");
        return true;
      }
      return true;
    }

    if (stepId === "signin") {
      if (authBusy) return true;
      const totalRows = selectedAgentInfos.length + 1;
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setCursorIndex(idx => (idx + delta + totalRows) % totalRows);
        return true;
      }
      if (input.toLowerCase() === "r") {
        const target = selectedAgentInfos[cursorIndex];
        if (target) refreshAgent(target.id);
        else loadAgents();
        return true;
      }
      if (key.return) {
        if (cursorIndex >= selectedAgentInfos.length) {
          goToStep("appearance");
          return true;
        }
        const target = selectedAgentInfos[cursorIndex]!;
        const methods = target.setup?.auth?.methods ?? [];
        if (target.setup?.installed === false) {
          setError(`${target.entry.name} is not installed yet. Go back to Installation or press Continue.`);
          return true;
        }
        if (target.setup?.loginStatus === "logged-in") {
          setAuthMessage(`${target.entry.name} is already signed in via ACP.`);
          return true;
        }
        if (!methods.length) {
          refreshAgent(target.id);
          return true;
        }
        if (methods.length === 1) startAuth(target.id, methods[0]!.id);
        else setAuthMethodPicker({ agent: target.id, methods, index: 0 });
        return true;
      }
      if (input.toLowerCase() === "c") {
        goToStep("appearance");
        return true;
      }
      return true;
    }

    if (stepId === "appearance") {
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setCursorIndex(idx => (idx + delta + COLOR_SCHEMES.length) % COLOR_SCHEMES.length);
        return true;
      }
      if (key.return) {
        setDraft(prev => ({ ...prev, colorScheme: COLOR_SCHEMES[cursorIndex] ?? prev.colorScheme }));
        goToStep("preferences");
        return true;
      }
      return true;
    }

    if (stepId === "preferences") {
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
        setCursorIndex(idx => (idx + delta + preferenceRows.length) % preferenceRows.length);
        setError(undefined);
        return true;
      }
      const row = preferenceRows[cursorIndex]!;
      const advanceCycle = (delta: -1 | 1) => {
        if (row.id === "uiMode") setDraft(prev => ({ ...prev, uiMode: cycle(UI_MODES, prev.uiMode ?? "fullscreen", delta) }));
        else if (row.id === "dockMode") setDraft(prev => ({ ...prev, dockMode: cycle(DOCK_MODES, prev.dockMode ?? "auto", delta) }));
        else if (row.id === "approvalMode") setDraft(prev => ({ ...prev, approvalMode: cycle(APPROVAL_OPTIONS.map(o => o.id), prev.approvalMode ?? "request-approval", delta) }));
        else if (row.id === "routingMode") {
          const next = cycle(ROUTING_MODES, draft.routingMode, delta);
          if (next === "auto" && !keyAvailable) {
            setError("Add a Vex/Jev key below before enabling auto routing, or keep manual.");
            return;
          }
          setDraft(prev => ({ ...prev, routingMode: next }));
        }
        setError(undefined);
      };
      if (key.rightArrow || input === " ") {
        if (row.id === "apiKey") setEditingKey(true);
        else if (row.id !== "continue") advanceCycle(1);
        return true;
      }
      if (key.return) {
        if (row.id === "apiKey") setEditingKey(true);
        else if (row.id === "continue") {
          if (draft.routingMode === "auto" && !keyAvailable) {
            setError("Add a Vex/Jev key or switch Routing mode to manual before continuing.");
            return true;
          }
          goToStep("review");
        } else {
          advanceCycle(1);
        }
        return true;
      }
      return true;
    }

    if (stepId === "review") {
      if (key.return || input.toLowerCase() === "r") {
        finishSetup();
      }
      return true;
    }
    return false;
  }, { scope: "setup" });

  const layout = computeManagerShellLayout(width, height, {
    navRatio: 0.28,
    maxNavWidth: 28,
    headerRows: 1,
    hasActions: Boolean(error || editingKey || saving),
  });
  const innerWidth = Math.max(12, layout.detailWidth);

  const navContent = (
    <Box flexDirection="column" width={Math.max(8, layout.navWidth - 1)} overflowY="hidden">
      {SETUP_STEPS.map((item, idx) => {
        const active = idx === stepIndex;
        const done = idx < stepIndex;
        const marker = active ? "›" : done ? "✓" : "○";
        const color = active ? theme.focus : done ? theme.success : theme.muted;
        return (
          <Box key={item.id} flexDirection="row" width={Math.max(8, layout.navWidth - 1)} overflowX="hidden">
            <Text color={color} bold={active} wrap="truncate-end">
              {marker} {item.label}
            </Text>
          </Box>
        );
      })}
    </Box>
  );

  const detailContent = (
    <Box flexDirection="column" width={innerWidth} flexGrow={1} minHeight={0} overflowY="hidden">
      {stepId === "welcome" ? (
        <>
          <Text color={theme.primary} bold wrap="truncate-end">Welcome to Pace</Text>
          <Text color={theme.foreground} wrap="truncate-end">Your agents. Your terminal.</Text>
          <Box marginTop={1} flexDirection="column">
            <Text color={theme.muted} wrap="wrap">
              {setupContext?.isUpgrade
                ? "Review your existing setup once to complete this Pace upgrade."
                : "Choose your coding agents, customize your workspace and connect your accounts."}
            </Text>
          </Box>
          <Box marginTop={1}><Divider width={innerWidth} /></Box>
          {setupContext?.isUpgrade ? (
            <Box flexDirection="column" marginTop={1}>
              {setupContext.hasSessions || setupContext.hasLegacySessions ? (
                <Text color={theme.success}>✓ Existing conversations preserved</Text>
              ) : null}
              {setupContext.hasConfig ? (
                <Text color={theme.success}>✓ Existing preferences loaded</Text>
              ) : null}
              {hasRoutingKey ? (
                <Text color={theme.success}>✓ Existing routing key kept</Text>
              ) : null}
            </Box>
          ) : null}
          <Box marginTop={1} flexDirection="column">
            <Text color={theme.muted} wrap="wrap">No agents will be installed without your selection.</Text>
            <Text color={theme.dim}>Pace {PACE_VERSION} · ACP runtime</Text>
          </Box>
          {resumedNotice ? <Text color={theme.warning}>Resuming interrupted setup.</Text> : null}
        </>
      ) : null}

      {stepId === "agents" ? (
        <>
          <Text color={theme.primary} bold>Choose your agents</Text>
          <Text color={theme.muted} wrap="truncate-end">Install only what you need. Space toggles selection.</Text>
          {resumedNotice ? <Text color={theme.warning}>Resumed previous selection.</Text> : null}
          <Box marginTop={1} flexDirection="column" gap={0}>
            {AGENT_CATALOG.map((entry, idx) => {
              const selected = isSelectableAgentId(entry.id) && selectedAgents.includes(entry.id);
              const focused = idx === cursorIndex;
              const setup = agents?.find(item => item.agent === entry.id);
              const badge = agentBadge(entry.id, setup);
              const canSelect = entry.verified && entry.selectable && isPlatformCompatible(entry);
              return (
                <Box
                  key={entry.id}
                  flexDirection="column"
                  borderStyle="round"
                  borderColor={focused ? theme.focus : selected ? theme.primary : theme.border}
                  paddingX={1}
                  width={innerWidth}
                >
                  <Box justifyContent="space-between" width={Math.max(8, innerWidth - 4)}>
                    <Text color={canSelect ? (focused ? theme.primary : theme.foreground) : theme.dim} bold={focused}>
                      {selected ? "☑" : canSelect ? "☐" : "○"} {entry.name}
                    </Text>
                    <StatusBadge label={badge.label} tone={badge.tone} />
                  </Box>
                  <Text color={theme.muted} wrap="truncate-end">
                    {!canSelect
                      ? "Future integration · requires validation"
                      : setup?.version
                        ? `${setup.ownership ?? "detected"} · v${setup.version}${selected ? " · Selected" : ""}`
                        : selected ? "Selected for setup" : "Not selected"}
                  </Text>
                </Box>
              );
            })}
          </Box>
          {agentsLoading ? <Text color={theme.warning}>Inspecting local ACP agents…</Text> : null}
          {agentsError ? <Text color={theme.error} wrap="truncate-end">{agentsError}</Text> : null}
          {!selectedAgents.length && !agentsLoading ? (
            <Text color={theme.warning} wrap="truncate-end">No agents selected. You can add one later in /agents.</Text>
          ) : null}
        </>
      ) : null}

      {stepId === "installation" ? (
        <>
          <Text color={theme.primary} bold>Installation plan</Text>
          <Text color={theme.muted} wrap="truncate-end">Preview of required operations. Existing installs stay untouched.</Text>
          <Box marginTop={1} flexDirection="column">
            {!selectedAgentInfos.length ? (
              <Text color={theme.muted}>No agents selected. Press Enter to continue.</Text>
            ) : (
              selectedAgentInfos.map(({ id, entry, setup }) => {
                const step = installPlan.steps.find(item => item.agent === id);
                const ready = isAgentSetupSelectable(id, setup);
                return (
                  <Box key={id} flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={innerWidth}>
                    <Box justifyContent="space-between" width={Math.max(8, innerWidth - 4)}>
                      <Text bold color={theme.foreground}>{entry.name}</Text>
                      <StatusBadge
                        label={ready ? "Already installed" : step?.action === "manual-external" ? "External" : step?.action === "unsupported" ? "Blocked" : installResult?.ok ? "Installed" : "Pending"}
                        tone={ready || installResult?.ok ? "success" : step?.action === "unsupported" ? "error" : "warning"}
                      />
                    </Box>
                    {ready ? (
                      <Text color={theme.muted} wrap="truncate-end">
                        {setup?.ownership ?? "detected"}{setup?.version ? ` v${setup.version}` : ""} · No reinstall needed
                      </Text>
                    ) : step ? (
                      <>
                        {step.operations.slice(0, 3).map((op, i) => (
                          <Text key={i} color={theme.muted} wrap="truncate-end">• {op}</Text>
                        ))}
                        {step.guidance ? <Text color={theme.dim} wrap="truncate-end">{step.guidance}</Text> : null}
                        {step.blockedReason ? <Text color={theme.error} wrap="truncate-end">{step.blockedReason}</Text> : null}
                      </>
                    ) : (
                      <Text color={theme.muted} wrap="truncate-end">Checking status…</Text>
                    )}
                  </Box>
                );
              })
            )}
          </Box>
          {installBusy ? (
            <Text color={theme.warning} wrap="truncate-end">
              {installProgress ? `${installProgress.phase}: ${installProgress.message}` : "Preparing selected agents…"}
            </Text>
          ) : installResult ? (
            <Text color={installResult.ok ? theme.success : theme.warning} wrap="truncate-end">
              {installResult.outcomes.map(o => `${o.agent}: ${o.message}`).join(" · ") || (installResult.cancelled ? "Cancelled" : "Done")}
            </Text>
          ) : (
            <Text color={theme.dim} wrap="truncate-end">Only selected missing agents will be prepared.</Text>
          )}
        </>
      ) : null}

      {stepId === "signin" ? (
        <>
          <Text color={theme.primary} bold>Connect your accounts</Text>
          <Text color={theme.muted} wrap="truncate-end">Uses supported ACP sign-in. Pace does not collect passwords.</Text>
          <Box marginTop={1} flexDirection="column">
            {authForm ? (
              <Box flexDirection="column" borderStyle="round" borderColor={theme.focus} paddingX={1} width={innerWidth}>
                <Text color={theme.accent} bold wrap="truncate-end">{authForm.message}</Text>
                {(() => {
                  const field = authForm.fields[authForm.index]!;
                  return (
                    <Text color={theme.foreground} wrap="truncate-end">
                      {field.label}: {field.sensitive ? "*".repeat(authForm.draft.length) : authForm.draft || "_"}
                    </Text>
                  );
                })()}
                <Text color={theme.dim}>Enter submit · Esc cancel</Text>
              </Box>
            ) : authMethodPicker ? (
              <Box flexDirection="column" borderStyle="round" borderColor={theme.focus} paddingX={1} width={innerWidth}>
                <Text color={theme.accent} bold>Choose ACP sign-in method for {getCatalogAgent(authMethodPicker.agent)?.name}</Text>
                {authMethodPicker.methods.map((method, idx) => (
                  <Text key={method.id} color={idx === authMethodPicker.index ? theme.primary : theme.muted} bold={idx === authMethodPicker.index}>
                    {idx === authMethodPicker.index ? "❯ " : "  "}{method.name}{method.description ? ` · ${method.description}` : ""}
                  </Text>
                ))}
              </Box>
            ) : (
              <>
                {selectedAgentInfos.map(({ id, entry, setup }, idx) => {
                  const badge = authBadge(setup);
                  const focused = idx === cursorIndex;
                  return (
                    <Box key={id} flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1} width={innerWidth}>
                      <Box justifyContent="space-between" width={Math.max(8, innerWidth - 4)}>
                        <Text bold={focused} color={focused ? theme.primary : theme.foreground}>{focused ? "› " : "  "}{entry.name}</Text>
                        <StatusBadge label={badge.label} tone={badge.tone} />
                      </Box>
                      <Text color={theme.muted} wrap="truncate-end">
                        {setup?.loginStatus === "logged-in"
                          ? "Authenticated · no re-login required"
                          : setup?.auth?.methods?.length
                            ? "Press Enter to start ACP authentication"
                            : setup?.installed === false
                              ? "Not installed yet"
                              : setup?.detail ?? "Press r to re-check readiness"}
                      </Text>
                    </Box>
                  );
                })}
                <Box marginTop={1}>
                  <Text color={cursorIndex >= selectedAgentInfos.length ? theme.primary : theme.muted} bold={cursorIndex >= selectedAgentInfos.length}>
                    {cursorIndex >= selectedAgentInfos.length ? "❯ " : "  "}Continue to Appearance →
                  </Text>
                </Box>
              </>
            )}
          </Box>
          {authMessage ? <Text color={authBusy ? theme.warning : theme.muted} wrap="truncate-end">{authMessage}</Text> : null}
        </>
      ) : null}

      {stepId === "appearance" ? (
        <>
          <Text color={theme.primary} bold>Make Pace yours</Text>
          <Box flexDirection="row" justifyContent="space-between" width={innerWidth}>
            <Text color={theme.foreground} bold>
              ❯ {effectiveScheme} <Text color={theme.muted}>· {THEME_DESCRIPTIONS[effectiveScheme]}</Text>
            </Text>
            <StatusBadge label={`${cursorIndex + 1}/${COLOR_SCHEMES.length}`} tone="accent" />
          </Box>
          <Box marginTop={1} flexDirection="column" flexShrink={1} overflowY="hidden">
            <Box flexShrink={0} gap={2} marginBottom={0}>
              <StatusBadge label="Approval required" tone="warning" />
              <Text color={theme.dim} wrap="truncate-end">Dock: {draft.dockMode ?? "auto"} · {draft.uiMode ?? "fullscreen"}</Text>
            </Box>
            <ThemePreview scheme={effectiveScheme} width={innerWidth} compact={height < 26 || innerWidth < 50} />
          </Box>
        </>
      ) : null}

      {stepId === "preferences" ? (
        <>
          <Text color={theme.primary} bold>Workspace preferences</Text>
          <Box flexDirection="column" marginTop={1}>
            {preferenceRows.map((row, idx) => {
              const focused = idx === cursorIndex;
              return (
                <Box key={row.id} justifyContent="space-between" width={innerWidth} overflowX="hidden">
                  <Text color={focused ? theme.primary : theme.foreground} bold={focused} wrap="truncate-end">
                    {focused ? "❯ " : "  "}{row.label}
                  </Text>
                  <Text color={row.id === "approvalMode" && row.value === "full-access" ? theme.warning : focused ? theme.accent : theme.muted} wrap="truncate-end">
                    {row.value}
                  </Text>
                </Box>
              );
            })}
          </Box>
          <Box marginTop={1} flexDirection="column">
            {cursorIndex === 0 ? (
              <Text color={theme.muted} wrap="wrap">Fullscreen uses an interactive workspace. Inline keeps native terminal scrollback.</Text>
            ) : cursorIndex === 1 ? (
              <Text color={theme.muted} wrap="wrap">Auto places the dock on the right when wide, or below when narrow.</Text>
            ) : cursorIndex === 2 ? (
              <Text color={draft.approvalMode === "full-access" ? theme.warning : theme.muted} wrap="wrap">
                {APPROVAL_OPTIONS.find(o => o.id === (draft.approvalMode ?? "request-approval"))?.description}
              </Text>
            ) : cursorIndex === 3 ? (
              <Text color={theme.muted} wrap="wrap">
                {draft.routingMode === "auto"
                  ? "Vex chooses a model and effort per turn (requires API key)."
                  : "Manual uses your default model directly with no routing key."}
              </Text>
            ) : cursorIndex === 4 ? (
              <Text color={theme.muted} wrap="wrap">
                Optional TypeSafe/Jev (ts-/ts_) or OpenRouter (sk-) key. Masked and saved separately from config.json.
              </Text>
            ) : (
              <Text color={theme.muted} wrap="wrap">Workspace: {cwd}{gitBranch ? ` (git: ${gitBranch})` : " (no git metadata)"}</Text>
            )}
          </Box>
          {height >= 20 ? (
            <Box marginTop={1}>
              <LayoutPreview uiMode={draft.uiMode ?? "fullscreen"} dockMode={draft.dockMode ?? "auto"} width={innerWidth} />
            </Box>
          ) : null}
        </>
      ) : null}

      {stepId === "review" ? (
        <>
          <Text color={theme.primary} bold>Review your setup</Text>
          <Box marginTop={1} flexDirection="column">
            {[
              ["Agents", selectedAgents.length ? selectedAgents.map(id => {
                const s = agents?.find(a => a.agent === id);
                const state = s?.status === "ready" ? "ready" : s?.status === "auth_required" ? "sign-in needed" : s?.installed === false ? "not installed" : "unverified";
                return `${getCatalogAgent(id)?.name ?? id} (${state})`;
              }).join(", ") : "None selected"],
              ["Theme", draft.colorScheme ?? "default"],
              ["Display", draft.uiMode ?? "fullscreen"],
              ["Dock", draft.dockMode ?? "auto"],
              ["Routing", draft.routingMode],
              ["Approval", draft.approvalMode ?? "request-approval"],
              ["Vex / Jev key", apiKey ? "Ready to save (hidden)" : hasRoutingKey ? "Already configured" : "Skipped"],
              ["Backend", "ACP only"],
              ["Workspace", `${cwd}${gitBranch ? ` (${gitBranch})` : ""}`],
              ["Data", setupContext?.isUpgrade ? "Preserve existing data" : "New workspace"],
            ].map(([label, val]) => (
              <Box key={label} justifyContent="space-between" width={innerWidth} gap={2} overflowX="hidden">
                <Text color={theme.muted} wrap="truncate">{label}</Text>
                <Text color={label === "Approval" && val === "full-access" ? theme.warning : theme.foreground} wrap="truncate-end">{val}</Text>
              </Box>
            ))}
          </Box>
          <Box marginTop={1}>
            <Text color={theme.dim} wrap="truncate-end">All preferences can be changed later in /settings.</Text>
          </Box>
        </>
      ) : null}
    </Box>
  );

  const footerNode = editingKey ? (
    <Box gap={2} flexWrap="nowrap" overflowX="hidden">
      <KeyHint keys="Enter" label="Keep/Skip" active />
      <KeyHint keys="Ctrl+B" label="Back" />
      <KeyHint keys="Esc" label="Cancel input" />
    </Box>
  ) : (
    <Box gap={2} flexWrap="nowrap" overflowX="hidden">
      {stepIndex > 0 ? <KeyHint keys={stepId === "preferences" ? "Ctrl+B" : "←"} label="Back" /> : null}
      {stepId === "agents" ? <KeyHint keys="Space" label="Toggle" /> : null}
      {stepId === "agents" || stepId === "installation" || stepId === "signin" ? <KeyHint keys="r" label="Retry" /> : null}
      {stepId === "installation" && installPlan.hasExecutableSteps && !installResult?.ok ? (
        <KeyHint keys="Enter" label="Install" active />
      ) : stepId === "review" ? (
        <KeyHint keys="Enter" label="Finish setup" active />
      ) : (
        <KeyHint keys="Enter" label="Continue" active />
      )}
      <KeyHint keys="Esc" label="Cancel" />
    </Box>
  );

  const actionsNode = editingKey ? (
    <Box height={1} overflow="hidden">
      <PasswordInput
        isDisabled={modalTrapped}
        placeholder={apiKey ? "Enter to keep staged key" : hasRoutingKey ? "Enter to keep existing key" : "Paste ts-/ts_/sk- key or Enter to skip"}
        onSubmit={raw => {
          const value = raw.trim();
          if (value && parseKeyFormat(value) === "unknown") {
            setError("Use a TypeSafe/Jev key (ts- or ts_) or OpenRouter key (sk-).");
            return;
          }
          if (value) setApiKey(value);
          setEditingKey(false);
          setError(undefined);
        }}
      />
    </Box>
  ) : saving ? <Text color={theme.warning}>Saving setup…</Text> : undefined;

  return (
    <ColorSchemeContext value={effectiveScheme}>
      <ManagerShell
        title="Pace"
        breadcrumb="Setup"
        backLabel={`${stepIndex + 1} / ${SETUP_STEPS.length}`}
        width={width}
        height={height}
        navRatio={0.28}
        maxNavWidth={28}
        headerRow={<StepProgressBar stepIndex={stepIndex} total={SETUP_STEPS.length} width={layout.contentWidth} />}
        headerRows={1}
        nav={navContent}
        detail={detailContent}
        pane="detail"
        focusPane="detail"
        error={error}
        actions={actionsNode}
        footer={footerNode}
      />
    </ColorSchemeContext>
  );
}
