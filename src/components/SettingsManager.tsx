import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { CURRENT_SETUP_VERSION, DEFAULT_CONFIG, sameAgent } from "../shared/config.js";
import { PACE_VERSION } from "../shared/version.js";
import { isDebugBuild } from "../core/build-mode.js";
import { debugTurn, redactTrace } from "../core/prompt-trace.js";
import { currentManifestSource, newerPaceVersion, refreshVersionManifest } from "../core/routing/pricing.js";
import { copyTextToClipboard } from "../core/system/clipboard.js";
import { artifactDirectory, listConversationArtifacts } from "../core/system/artifacts.js";
import { openLink } from "../core/system/links.js";
import { mkdir } from "node:fs/promises";
import type { PaceStore } from "../core/sessions.js";
import type { Session } from "../shared/types.js";
import { agentLabel } from "../shared/agents.js";
import type { ApprovalMode, Config, DockMode, NotificationMode, UiMode, UsageDisplayMode } from "../shared/types.js";
import type { AgentSetup } from "../integrations/models.js";
import {
  detectOsNotificationSupport,
  sendOsNotification,
  type OsNotificationResult,
  type OsNotificationSupport,
} from "../integrations/os-notify.js";
import { listAllMcpViews } from "../integrations/mcp-service.js";
import { memorySetupService } from "../core/memory/setup.js";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { ConfirmDialog, Dialog, Divider, StatusBadge } from "../ui/primitives/index.js";
import { computeManagerShellLayout, ManagerList, ManagerShell, type ManagerNavItem } from "../ui/layouts/ManagerShell.js";
import { ThemePreview } from "./ThemePreview.js";

export type SettingsCategoryId =
  | "appearance"
  | "layout"
  | "transcript"
  | "input"
  | "usage"
  | "agents"
  | "permissions"
  | "memory"
  | "mcp"
  | "rules"
  | "notifications"
  | "diagnostics";

export type SettingsManagerTarget =
  | "theme"
  | "agents"
  | "models"
  | "mcp"
  | "memory"
  | "rules"
  | "usage"
  | "approval"
  | "help";

export type SettingsDraftPatch = {
  colorScheme?: Config["colorScheme"];
  uiMode?: Config["uiMode"];
  dockMode?: Config["dockMode"];
  expandOutputs?: boolean;
  copyOnSelect?: boolean;
  imagePreview?: "auto" | "text";
  usageMode?: UsageDisplayMode;
  routingMode?: Config["routingMode"];
  defaultRoute?: Config["defaultRoute"];
  approvalMode?: ApprovalMode;
  notifications?: Config["notifications"];
};

export type SettingsViewSnapshot = {
  categoryId: SettingsCategoryId;
  rowIndex: number;
  focusPane: "nav" | "detail";
  pane: "nav" | "detail";
  query: string;
};

/** Merge only explicitly edited Settings fields onto the latest persisted config so unrelated keys stay intact. */
export function applySettingsPatch(base: Config, patch: SettingsDraftPatch): Config {
  const next: Config = { ...base };
  if (patch.colorScheme !== undefined) next.colorScheme = patch.colorScheme;
  if (patch.uiMode !== undefined) next.uiMode = patch.uiMode;
  if (patch.dockMode !== undefined) next.dockMode = patch.dockMode;
  if (patch.expandOutputs !== undefined || patch.copyOnSelect !== undefined || patch.imagePreview !== undefined) {
    next.transcript = {
      ...base.transcript,
      ...(patch.expandOutputs !== undefined ? { expandOutputs: patch.expandOutputs } : {}),
      ...(patch.copyOnSelect !== undefined ? { copyOnSelect: patch.copyOnSelect } : {}),
      ...(patch.imagePreview !== undefined ? { imagePreview: patch.imagePreview } : {}),
    };
  }
  if (patch.usageMode !== undefined) {
    next.usageDisplay = { ...base.usageDisplay, mode: patch.usageMode };
  }
  if (patch.routingMode !== undefined) next.routingMode = patch.routingMode;
  if (patch.defaultRoute !== undefined) next.defaultRoute = { ...patch.defaultRoute };
  if (patch.approvalMode !== undefined) next.approvalMode = patch.approvalMode;
  if (patch.notifications !== undefined) {
    next.notifications = { ...patch.notifications };
  }
  return next;
}

type SettingsRow = {
  id: string;
  label: string;
  value?: string;
  description?: string;
  scope?: "Global" | "Project" | "Session" | "Read-only";
  restart?: boolean;
  kind: "toggle" | "cycle" | "action" | "info";
  disabled?: boolean;
  onActivate?: (direction: -1 | 1) => void;
};

type CategoryMeta = {
  id: SettingsCategoryId;
  label: string;
  subtitle: string;
  keywords: string;
  hasDefaults?: boolean;
};

export const SETTINGS_CATEGORIES: readonly CategoryMeta[] = [
  { id: "appearance", label: "Appearance", subtitle: "Theme & preview", keywords: "theme color scheme palette preview", hasDefaults: true },
  { id: "layout", label: "Layout", subtitle: "UI mode & dock", keywords: "fullscreen inline dock sidebar bottom hidden", hasDefaults: true },
  { id: "transcript", label: "Transcript", subtitle: "Output expansion", keywords: "transcript output collapsed expanded details", hasDefaults: true },
  { id: "input", label: "Input & Clipboard", subtitle: "Shortcuts & paste", keywords: "keyboard shortcut clipboard paste bash queue keybindings" },
  { id: "usage", label: "Usage", subtitle: "Quota dock display", keywords: "usage quota bars smart pinned off", hasDefaults: true },
  { id: "agents", label: "Agents & Routing", subtitle: "Defaults & links", keywords: "agents routing auto manual model default codex agy", hasDefaults: true },
  { id: "permissions", label: "Permissions", subtitle: "Approval defaults", keywords: "permissions approval mode bash acp policy safety", hasDefaults: true },
  { id: "memory", label: "Memory", subtitle: "Project & global", keywords: "memory basic-memory notes preferences" },
  { id: "mcp", label: "MCP", subtitle: "External servers", keywords: "mcp servers stdio http sse oauth tools" },
  { id: "rules", label: "Rules", subtitle: "AGENTS.md & GEMINI.md", keywords: "rules agents.md gemini.md override codex agy instructions" },
  { id: "notifications", label: "Notifications", subtitle: "OS alerts & test", keywords: "notifications os notify toast alerts sound test", hasDefaults: true },
  { id: "diagnostics", label: "Diagnostics & About", subtitle: "Version, artifacts, logs", keywords: "about version update diagnostics debug trace acp artifacts folder" },
];

export type SettingsManagerServices = {
  detectNotifications?: () => OsNotificationSupport;
  sendTestNotification?: () => Promise<OsNotificationResult>;
  loadMemorySummary?: (project: string, baseDir: string) => Promise<string>;
  loadMcpSummary?: (project: string) => Promise<string>;
};

const defaultServices: Required<SettingsManagerServices> = {
  detectNotifications: () => detectOsNotificationSupport(),
  sendTestNotification: () =>
    sendOsNotification({ title: "Pace", body: "Test notification from Pace Settings.", urgency: "normal" }),
  loadMemorySummary: async (project, baseDir) => {
    const [proj, glob] = await Promise.all([
      memorySetupService.load(project, baseDir),
      memorySetupService.loadGlobal(baseDir),
    ]);
    const globLabel = glob.config?.enabled ? "Global enabled" : "Global disabled";
    return `Project: ${proj.state} · ${globLabel}`;
  },
  loadMcpSummary: async project => {
    const views = await listAllMcpViews({ project });
    const enabled = views.filter(item => item.enabled).length;
    return views.length
      ? `${views.length} server${views.length === 1 ? "" : "s"} (${enabled} enabled)`
      : "No external MCP servers configured";
  },
};

function cycleValue<T>(list: readonly T[], current: T, direction: -1 | 1): T {
  const idx = list.indexOf(current);
  const start = idx < 0 ? 0 : idx;
  return list[(start + direction + list.length) % list.length]!;
}

function defaultsPatchForCategory(category: SettingsCategoryId): SettingsDraftPatch {
  switch (category) {
    case "appearance":
      return { colorScheme: DEFAULT_CONFIG.colorScheme ?? "christmas" };
    case "layout":
      return { uiMode: "fullscreen", dockMode: "auto" };
    case "transcript":
      return { expandOutputs: false, copyOnSelect: true, imagePreview: "auto" };
    case "usage":
      return { usageMode: "smart" };
    case "agents":
      return { routingMode: DEFAULT_CONFIG.routingMode, defaultRoute: { ...DEFAULT_CONFIG.defaultRoute } };
    case "permissions":
      return { approvalMode: DEFAULT_CONFIG.approvalMode ?? "request-approval" };
    case "notifications":
      return { notifications: { mode: "off", notifyOnFailure: true, notifyOnAttention: true } };
    default:
      return {};
  }
}

export function SettingsManager({
  config,
  project,
  baseDir,
  activeAgent,
  agentSetups = [],
  session,
  store,
  initialCategory = "appearance",
  initialSnapshot,
  initialPatch,
  width,
  height,
  onSave,
  onClose,
  onOpenManager,
  services,
}: {
  config: Config;
  project: string;
  baseDir: string;
  activeAgent?: string;
  agentSetups?: readonly AgentSetup[];
  session?: Session;
  store?: PaceStore;
  initialCategory?: SettingsCategoryId;
  initialSnapshot?: SettingsViewSnapshot;
  initialPatch?: SettingsDraftPatch;
  width: number;
  height: number;
  onSave: (updated: Config, patch: SettingsDraftPatch) => Promise<void>;
  onClose: () => void;
  onOpenManager?: (target: SettingsManagerTarget, snapshot: SettingsViewSnapshot, pendingPatch: SettingsDraftPatch) => void;
  services?: SettingsManagerServices;
}) {
  const svc = { ...defaultServices, ...services };
  const [patch, setPatch] = useState<SettingsDraftPatch>(() => (initialPatch ? structuredClone(initialPatch) : {}));
  const [categoryId, setCategoryId] = useState<SettingsCategoryId>(initialSnapshot?.categoryId ?? initialCategory);
  const [rowIndex, setRowIndex] = useState(initialSnapshot?.rowIndex ?? 0);
  const [focusPane, setFocusPane] = useState<"nav" | "detail">(initialSnapshot?.focusPane ?? "nav");
  const [pane, setPane] = useState<"nav" | "detail">(initialSnapshot?.pane ?? "nav");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState(initialSnapshot?.query ?? "");
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState<CategoryMeta | undefined>(undefined);
  const [pendingNavigate, setPendingNavigate] = useState<{ target: SettingsManagerTarget; choice: "cancel" | "save" | "discard" } | undefined>(undefined);
  const [memorySummary, setMemorySummary] = useState("Loading…");
  const [mcpSummary, setMcpSummary] = useState("Loading…");
  const [notifyResult, setNotifyResult] = useState<string>();
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [versionInfo, setVersionInfo] = useState<string>();
  const [versionBusy, setVersionBusy] = useState(false);
  const [artifactCount, setArtifactCount] = useState<string>("—");
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const pendingSave = useRef(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const latestConfigRef = useRef(config);
  latestConfigRef.current = applySettingsPatch(config, patch);
  const fieldSeqRef = useRef(new Map<string, number>());
  const inFlightRef = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    void svc.loadMemorySummary(project, baseDir)
      .then(text => { if (active) setMemorySummary(text); })
      .catch(err => { if (active) setMemorySummary(`Unavailable: ${String(err)}`); });
    void svc.loadMcpSummary(project)
      .then(text => { if (active) setMcpSummary(text); })
      .catch(err => { if (active) setMcpSummary(`Unavailable: ${String(err)}`); });
    if (store && session) {
      void listConversationArtifacts(store, session)
        .then(items => { if (active) setArtifactCount(`${items.length} file${items.length === 1 ? "" : "s"}`); })
        .catch(() => { if (active) setArtifactCount("Unavailable"); });
    }
    return () => { active = false; };
  }, [project, baseDir, store, session?.id]);

  const notifySupport = useMemo(() => svc.detectNotifications(), []);
  const draft = useMemo(() => applySettingsPatch(config, patch), [config, patch]);
  const dirty = Object.keys(patch).length > 0;
  const previewScheme: ColorScheme = draft.colorScheme ?? "default";
  const theme = getTheme(undefined, previewScheme);

  const snapshot = (): SettingsViewSnapshot => ({
    categoryId,
    rowIndex: clampedRowIndex,
    focusPane,
    pane,
    query,
  });

  const filteredCategories = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SETTINGS_CATEGORIES;
    return SETTINGS_CATEGORIES.filter(cat =>
      cat.label.toLowerCase().includes(q) ||
      cat.subtitle.toLowerCase().includes(q) ||
      cat.keywords.toLowerCase().includes(q),
    );
  }, [query]);

  const catIndex = Math.max(0, filteredCategories.findIndex(cat => cat.id === categoryId));
  const activeCategory = filteredCategories[catIndex] ?? filteredCategories[0];

  useEffect(() => {
    if (activeCategory && activeCategory.id !== categoryId) {
      setCategoryId(activeCategory.id);
      setRowIndex(0);
    }
  }, [activeCategory?.id, categoryId]);

  const enabledModels = draft.models.filter(m => m.enabled !== false);
  const acpOverrideCount =
    Object.keys(draft.acpApprovalPolicy?.byAgent ?? {}).length +
    Object.keys(draft.acpApprovalPolicy?.byModel ?? {}).length;

  const requestOpenManager = (target: SettingsManagerTarget) => {
    if (!onOpenManager || pendingSave.current) return;
    if (dirty) {
      setPendingNavigate({ target, choice: "cancel" });
      return;
    }
    onOpenManager(target, snapshot(), {});
  };

  const enqueuePatchSave = (nextDelta: SettingsDraftPatch, label?: string) => {
    const keys = Object.keys(nextDelta) as Array<keyof SettingsDraftPatch>;
    if (!keys.length) return;
    const versions = new Map<string, number>();
    for (const key of keys) {
      const seq = (fieldSeqRef.current.get(key) ?? 0) + 1;
      fieldSeqRef.current.set(key, seq);
      versions.set(key, seq);
    }
    setPatch(prev => ({ ...prev, ...nextDelta }));
    setError(undefined);
    setStatusMessage(undefined);
    inFlightRef.current += 1;
    setSaving(true);
    const run = saveQueueRef.current.then(async () => {
      const nextConfig = applySettingsPatch(latestConfigRef.current, nextDelta);
      await onSave(nextConfig, nextDelta);
      latestConfigRef.current = nextConfig;
      if (mounted.current) {
        setPatch(prev => {
          const remaining = { ...prev };
          for (const key of keys) {
            if (fieldSeqRef.current.get(key) === versions.get(key)) {
              delete remaining[key];
            }
          }
          return remaining;
        });
        setStatusMessage(label ?? "Saved.");
      }
    }).catch(failure => {
      if (mounted.current) {
        setError(`Could not save settings: ${String(failure)}`);
      }
    }).finally(() => {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (mounted.current && inFlightRef.current === 0) setSaving(false);
    });
    saveQueueRef.current = run;
  };

  const rows: SettingsRow[] = useMemo(() => {
    if (!activeCategory) return [];
    const stagePatch = (next: SettingsDraftPatch) => {
      enqueuePatchSave(next);
    };
    const restoreRow: SettingsRow[] = activeCategory.hasDefaults ? [{
      id: "restore-defaults",
      label: `Restore ${activeCategory.label} defaults`,
      description: "Resets this section to default values after confirmation.",
      kind: "action",
      onActivate: () => {
        setConfirmRestore(activeCategory);
      },
    }] : [];

    switch (activeCategory.id) {
      case "appearance":
        return [
          {
            id: "colorScheme",
            label: "Color scheme",
            value: draft.colorScheme ?? "default",
            description: "Updates live and saves automatically.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({ colorScheme: cycleValue(COLOR_SCHEMES, draft.colorScheme ?? "default", dir) }),
          },
          ...(onOpenManager ? [{
            id: "open-theme",
            label: "Open standalone Theme preview",
            description: "Switch to /theme full preview panel.",
            kind: "action" as const,
            onActivate: () => requestOpenManager("theme"),
          }] : []),
          ...restoreRow,
        ];
      case "layout":
        return [
          {
            id: "uiMode",
            label: "Display mode",
            value: draft.uiMode ?? "fullscreen",
            description: "Fullscreen workspace or inline native scrollback.",
            scope: "Global",
            restart: true,
            kind: "cycle",
            onActivate: dir => stagePatch({ uiMode: cycleValue<UiMode>(["fullscreen", "inline"], draft.uiMode ?? "fullscreen", dir) }),
          },
          {
            id: "dockMode",
            label: "Dock placement",
            value: draft.dockMode ?? "auto",
            description: "Auto switches between right sidebar and bottom dock.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({ dockMode: cycleValue<DockMode>(["auto", "right", "bottom", "hidden"], draft.dockMode ?? "auto", dir) }),
          },
          ...restoreRow,
        ];
      case "transcript":
        return [
          {
            id: "expandOutputs",
            label: "Default tool output expansion",
            value: draft.transcript?.expandOutputs ? "Expanded" : "Collapsed",
            description: "Initial state on launch. Toggle live anytime with Ctrl+O.",
            scope: "Global",
            kind: "toggle",
            onActivate: () => stagePatch({ expandOutputs: !draft.transcript?.expandOutputs }),
          },
          {
            id: "imagePreview",
            label: "Image previews",
            value: (draft.transcript?.imagePreview ?? "auto") === "auto" ? "Auto" : "Text only",
            description: "Show bounded inline thumbnails on verified graphics terminals (Kitty/iTerm2), with text fallback everywhere else.",
            scope: "Global",
            kind: "cycle",
            onActivate: () => stagePatch({ imagePreview: (draft.transcript?.imagePreview ?? "auto") === "auto" ? "text" : "auto" }),
          },
          {
            id: "copyOnSelect",
            label: "Copy on select",
            value: (draft.transcript?.copyOnSelect ?? true) ? "On" : "Off",
            description: "In fullscreen, dragging copies selected plain text on release. When Off, press y or Ctrl+C to copy.",
            scope: "Global",
            kind: "toggle",
            onActivate: () => stagePatch({ copyOnSelect: !(draft.transcript?.copyOnSelect ?? true) }),
          },
          {
            id: "detailsHint",
            label: "Activity & group details",
            value: "Alt+O",
            description: "Opens full command/tool output without leaving inline history.",
            scope: "Read-only",
            kind: "info",
          },
          ...restoreRow,
        ];
      case "input":
        return [
          {
            id: "newline",
            label: "Multiline composer",
            value: "Shift+Enter / Ctrl+J",
            description: "Insert newlines without submitting the prompt.",
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "paste",
            label: "Clipboard paste",
            value: "Ctrl+V",
            description: "Pastes clipboard images or text into the composer.",
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "shell",
            label: "Bash mode",
            value: "!",
            description: "Toggle direct shell command mode or run ! <cmd>.",
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "limitations",
            label: "Keybinding remapping",
            value: "Not configurable",
            description: "Mouse wheel scrolling and drag selection work simultaneously in fullscreen. Custom keybinding edits are not implemented yet.",
            scope: "Read-only",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-help",
            label: "Open keyboard shortcuts",
            description: "Browse and search active shortcuts (F1).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("help"),
          }] : []),
        ];
      case "usage": {
        const usageMode = draft.usageDisplay?.mode ?? "smart";
        return [
          {
            id: "usageMode",
            label: "Usage dock mode",
            value: usageMode,
            description: "Smart fits available space dynamically; Pinned shows selected bars; Off hides dock.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({ usageMode: cycleValue<UsageDisplayMode>(["smart", "pinned", "off"], usageMode, dir) }),
          },
          ...(onOpenManager ? [{
            id: "open-usage",
            label: "Open Usage selector",
            description: "Inspect live quotas and pin specific bars (/usage).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("usage"),
          }] : []),
          ...restoreRow,
        ];
      }
      case "agents": {
        const defaultModelLabel = draft.defaultRoute.model
          ? `${agentLabel(draft.defaultRoute.agent)} · ${draft.defaultRoute.model}${draft.defaultRoute.effort ? ` (${draft.defaultRoute.effort})` : ""}`
          : `${agentLabel(draft.defaultRoute.agent)} default`;
        const readiness = agentSetups.length
          ? agentSetups.map(setup => `${agentLabel(setup.agent)}: ${setup.status}`).join(" · ")
          : "Inspecting installed ACP agents…";
        return [
          {
            id: "routingMode",
            label: "Default routing mode",
            value: draft.routingMode,
            description: "Auto lets Vex select models; Manual uses the default route.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({ routingMode: cycleValue(["auto", "manual"] as const, draft.routingMode, dir) }),
          },
          {
            id: "defaultRoute",
            label: "Default model route",
            value: defaultModelLabel,
            description: enabledModels.length ? "Cycles enabled models from your catalog." : "No enabled models configured.",
            scope: "Global",
            kind: "cycle",
            disabled: enabledModels.length === 0,
            onActivate: dir => {
              if (!enabledModels.length) return;
              const currentIdx = enabledModels.findIndex(item => sameAgent(item, draft.defaultRoute) && item.model === draft.defaultRoute.model);
              const nextIdx = (Math.max(0, currentIdx) + dir + enabledModels.length) % enabledModels.length;
              const next = enabledModels[nextIdx]!;
              stagePatch({
                defaultRoute: {
                  agent: next.agent,
                  backend: next.backend,
                  model: next.model,
                  effort: next.defaultEffort ?? next.efforts[0],
                },
              });
            },
          },
          {
            id: "agentReadiness",
            label: "ACP agent readiness",
            value: readiness,
            description: "Live status discovered through ACP inspection (no CLI fallback).",
            scope: "Read-only",
            kind: "info",
          },
          ...(onOpenManager ? [
            {
              id: "open-agents",
              label: "Open Agents manager",
              description: "Install, verify, sign in/out, and inspect ACP capabilities (/agents).",
              kind: "action" as const,
              onActivate: () => requestOpenManager("agents"),
            },
            {
              id: "open-models",
              label: "Open model picker",
              description: "Toggle models, reasoning efforts, native defaults, and manual routes (/models).",
              kind: "action" as const,
              onActivate: () => requestOpenManager("models"),
            },
          ] : []),
          ...restoreRow,
        ];
      }
      case "permissions":
        return [
          {
            id: "approvalMode",
            label: "Global approval default",
            value: draft.approvalMode ?? "request-approval",
            description: "Controls Pace Bash and default approval intent. Native ACP modes vary by agent.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({
              approvalMode: cycleValue<ApprovalMode>(["request-approval", "limited", "full-access"], draft.approvalMode ?? "request-approval", dir),
            }),
          },
          {
            id: "acpOverrides",
            label: "ACP native mode overrides",
            value: acpOverrideCount ? `${acpOverrideCount} configured` : "Inheriting global default",
            description: "Per-agent and per-model overrides are managed in /approval.",
            scope: "Read-only",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-approval",
            label: "Open Approval policy menu",
            description: "Inspect and update per-agent/per-model ACP native modes (/approval).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("approval"),
          }] : []),
          ...restoreRow,
        ];
      case "memory":
        return [
          {
            id: "memoryStatus",
            label: "Memory store status",
            value: memorySummary,
            description: "Stored separately from config.json; notes remain yours.",
            scope: "Project",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-memory",
            label: "Open Memory manager",
            description: "Set up, repair, toggle project memory, or edit global preferences (/memory).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("memory"),
          }] : []),
        ];
      case "mcp":
        return [
          {
            id: "mcpStatus",
            label: "External MCP registry",
            value: mcpSummary,
            description: "Managed in Pace's private MCP registry (secrets stay redacted).",
            scope: "Project",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-mcp",
            label: "Open MCP manager",
            description: "Add, edit, test, authenticate, enable/disable, or migrate servers (/mcp).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("mcp"),
          }] : []),
        ];
      case "rules": {
        return [
          {
            id: "rulesScope",
            label: "Rule files",
            value: "AGENTS.md · GEMINI.md",
            description: "Shared project AGENTS.md and agent-specific native files for Codex and AGY. Never injected twice into prompts.",
            scope: "Project",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-rules",
            label: "Open Rules manager",
            description: "Edit global and repository instruction files (/rules).",
            kind: "action" as const,
            onActivate: () => requestOpenManager("rules"),
          }] : []),
        ];
      }
      case "notifications": {
        const notifMode: NotificationMode = draft.notifications?.mode ?? "off";
        const onFailure = draft.notifications?.notifyOnFailure ?? true;
        const onAttention = draft.notifications?.notifyOnAttention ?? true;
        return [
          {
            id: "notifyMode",
            label: "Host OS notifications",
            value: notifMode,
            description: "Off or Always. Terminal focus detection is not implemented; background-only delivery is deferred.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => stagePatch({
              notifications: {
                mode: cycleValue<NotificationMode>(["off", "always"], notifMode, dir),
                notifyOnFailure: onFailure,
                notifyOnAttention: onAttention,
              },
            }),
          },
          {
            id: "notifyOnFailure",
            label: "Notify on failed turns & tasks",
            value: onFailure ? "On" : "Off",
            description: "Privacy-safe generic message; never includes prompts or outputs.",
            scope: "Global",
            kind: "toggle",
            onActivate: () => stagePatch({
              notifications: { mode: notifMode, notifyOnFailure: !onFailure, notifyOnAttention: onAttention },
            }),
          },
          {
            id: "notifyOnAttention",
            label: "Notify on background approvals/questions",
            value: onAttention ? "On" : "Off",
            description: "Alerts when an inactive Pace conversation waits for your input.",
            scope: "Global",
            kind: "toggle",
            onActivate: () => stagePatch({
              notifications: { mode: notifMode, notifyOnFailure: onFailure, notifyOnAttention: !onAttention },
            }),
          },
          {
            id: "notifyBackend",
            label: "Delivery backend",
            value: notifySupport.supported ? (notifySupport.backend ?? "Available") : "Unavailable",
            description: notifySupport.supported
              ? "Uses host OS command on demand (no daemon or extra dependencies)."
              : (notifySupport.reason ?? "Unsupported environment."),
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "notifyTest",
            label: notifyBusy ? "Sending test notification…" : "Send test notification",
            value: notifyResult,
            description: "Sends a privacy-safe test alert through the detected OS backend.",
            kind: "action",
            disabled: notifyBusy || !notifySupport.supported,
            onActivate: () => {
              if (notifyBusy) return;
              setNotifyBusy(true);
              setNotifyResult("Sending…");
              void svc.sendTestNotification()
                .then(res => {
                  if (!mounted.current) return;
                  setNotifyResult(res.ok ? `Sent via ${res.backend ?? "OS"}` : `Failed: ${res.reason ?? "unavailable"}`);
                })
                .catch(err => {
                  if (!mounted.current) return;
                  setNotifyResult(`Failed: ${String(err)}`);
                })
                .finally(() => {
                  if (mounted.current) setNotifyBusy(false);
                });
            },
          },
          ...restoreRow,
        ];
      }
      case "diagnostics": {
        const recentAcpFailures = (session?.attempts ?? []).filter(attempt => attempt.acpFailure?.diagnostics).slice(-5);
        const redactedDiagnostics = recentAcpFailures.length
          ? JSON.stringify(redactTrace(recentAcpFailures.map(a => ({ at: a.startedAt, role: a.role, stage: a.stage, diagnostics: a.acpFailure!.diagnostics }))), null, 2)
          : undefined;
        return [
          {
            id: "about-version",
            label: "Pace version",
            value: PACE_VERSION,
            description: versionInfo ?? "Check updates and price catalog date below.",
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "setup-version",
            label: "Setup state",
            value: `v${config.setupVersion ?? 0} / v${CURRENT_SETUP_VERSION}`,
            description: (config.setupVersion ?? 0) >= CURRENT_SETUP_VERSION ? "One-time setup completed." : "Setup pending on next interactive launch.",
            scope: "Read-only",
            kind: "info",
          },
          {
            id: "check-updates",
            label: versionBusy ? "Checking catalog…" : "Check version & price catalog",
            description: "Fetches latest release metadata and pricing timestamp on demand.",
            kind: "action",
            disabled: versionBusy,
            onActivate: () => {
              if (versionBusy) return;
              setVersionBusy(true);
              void refreshVersionManifest(fetch, undefined, true)
                .then(manifest => {
                  if (!mounted.current) return;
                  const updateNote = newerPaceVersion(PACE_VERSION, manifest.pace.latest) ? ` (update available)` : " (up to date)";
                  setVersionInfo(`${currentManifestSource()} catalog reports ${manifest.pace.latest}${updateNote} · prices checked ${manifest.pricing.checkedAt}`);
                  setStatusMessage(`Catalog checked: ${manifest.pricing.checkedAt}`);
                })
                .catch(err => {
                  if (mounted.current) setError(`Could not check updates: ${String(err)}`);
                })
                .finally(() => {
                  if (mounted.current) setVersionBusy(false);
                });
            },
          },
          {
            id: "artifacts-folder",
            label: "Open conversation artifacts folder",
            value: artifactCount,
            description: store && session ? "Opens this conversation's artifact directory in your OS." : "Open a conversation to browse its artifacts.",
            kind: "action",
            disabled: !store || !session,
            onActivate: () => {
              if (!store || !session) return;
              const directory = artifactDirectory(store, session);
              void mkdir(directory, { recursive: true })
                .then(() => openLink(directory))
                .then(() => { if (mounted.current) setStatusMessage(`Opened artifacts folder.`); })
                .catch(err => { if (mounted.current) setError(`Could not open artifacts folder: ${String(err)}`); });
            },
          },
          {
            id: "acp-diagnostics",
            label: diagnosticsExpanded ? "Hide redacted ACP diagnostics" : "View redacted ACP diagnostics",
            value: recentAcpFailures.length ? `${recentAcpFailures.length} recent` : "None",
            description: "Redacted failure metadata only; no prompts, secrets, or transcript dumps.",
            kind: "action",
            disabled: !recentAcpFailures.length,
            onActivate: () => setDiagnosticsExpanded(prev => !prev),
          },
          ...(redactedDiagnostics ? [{
            id: "copy-diagnostics",
            label: "Copy redacted ACP diagnostics",
            description: "Copies redacted failure metadata to clipboard.",
            kind: "action" as const,
            onActivate: () => {
              void copyTextToClipboard(redactedDiagnostics)
                .then(res => {
                  if (!mounted.current) return;
                  if (res.ok) setStatusMessage("Copied redacted diagnostics to clipboard.");
                  else setError(res.reason ?? "Clipboard unavailable.");
                })
                .catch(err => { if (mounted.current) setError(String(err)); });
            },
          }] : []),
          ...(isDebugBuild && session?.turns.length ? [{
            id: "copy-debug-trace",
            label: "Copy latest turn debug trace (debug build)",
            description: "Redacted prompt provenance and routing decisions for the last saved turn.",
            kind: "action" as const,
            onActivate: () => {
              const trace = debugTurn(session, session.turns.length - 1);
              void copyTextToClipboard(trace)
                .then(res => {
                  if (!mounted.current) return;
                  if (res.ok) setStatusMessage("Copied redacted debug trace.");
                  else setError(res.reason ?? "Clipboard unavailable.");
                })
                .catch(err => { if (mounted.current) setError(String(err)); });
            },
          }] : []),
        ];
      }
    }
  }, [activeCategory, draft, enabledModels, acpOverrideCount, agentSetups, memorySummary, mcpSummary, activeAgent, notifySupport, notifyBusy, notifyResult, onOpenManager, dirty, categoryId, focusPane, pane, query, versionInfo, versionBusy, artifactCount, diagnosticsExpanded, session, store]);

  const clampedRowIndex = Math.max(0, Math.min(rowIndex, Math.max(0, rows.length - 1)));

  const saveDraft = async (): Promise<boolean> => {
    if (pendingSave.current) return false;
    pendingSave.current = true;
    setSaving(true);
    setError(undefined);
    const appliedPatch = { ...patch };
    try {
      await onSave(draft, appliedPatch);
      if (mounted.current) {
        setPatch({});
        setStatusMessage("Settings saved.");
      }
      return true;
    } catch (failure) {
      if (mounted.current) setError(`Could not save settings: ${String(failure)}`);
      return false;
    } finally {
      pendingSave.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const layout = computeManagerShellLayout(width, height, {
    hasHeaderRow: true,
    hasActions: true,
  });

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (pendingSave.current) return true;
    if (confirmDiscard || confirmRestore) return false;
    if (pendingNavigate) {
      const order: readonly ("cancel" | "save" | "discard")[] = ["cancel", "save", "discard"];
      if (key.escape || (key.ctrl && input === "c")) {
        setPendingNavigate(undefined);
        return true;
      }
      if (key.leftArrow || key.rightArrow || key.tab) {
        const delta = key.leftArrow || (key.tab && key.shift) ? -1 : 1;
        const idx = order.indexOf(pendingNavigate.choice);
        setPendingNavigate({ ...pendingNavigate, choice: order[(idx + delta + order.length) % order.length]! });
        return true;
      }
      if (key.return) {
        const { target, choice } = pendingNavigate;
        if (choice === "cancel") {
          setPendingNavigate(undefined);
          return true;
        }
        if (choice === "discard") {
          setPendingNavigate(undefined);
          setPatch({});
          onOpenManager?.(target, snapshot(), {});
          return true;
        }
        void saveDraft().then(ok => {
          if (!mounted.current) return;
          setPendingNavigate(undefined);
          if (ok) onOpenManager?.(target, snapshot(), {});
        });
        return true;
      }
      return true;
    }
    if (searching) {
      if (key.escape || key.return) {
        setSearching(false);
        return true;
      }
      if (key.backspace || key.delete) {
        setQuery(prev => prev.slice(0, -1));
        return true;
      }
      if (input && !key.ctrl && !key.meta) {
        setQuery(prev => prev + input);
        return true;
      }
      return true;
    }

    if (matchesKeybinding("manager.save", input, key)) {
      void saveDraft();
      return true;
    }
    if (key.escape) {
      if (query) {
        setQuery("");
        return true;
      }
      if (!layout.split && pane === "detail") {
        setPane("nav");
        setFocusPane("nav");
        return true;
      }
      if (dirty) {
        setConfirmDiscard(true);
        return true;
      }
      onClose();
      return true;
    }
    if (matchesKeybinding("manager.close", input, key)) {
      if (dirty) {
        setConfirmDiscard(true);
        return true;
      }
      onClose();
      return true;
    }
    if (input === "/") {
      setSearching(true);
      return true;
    }
    if (key.tab) {
      if (layout.split) {
        setFocusPane(prev => (prev === "nav" ? "detail" : "nav"));
      } else {
        setPane(prev => (prev === "nav" ? "detail" : "nav"));
        setFocusPane(prev => (prev === "nav" ? "detail" : "nav"));
      }
      return true;
    }

    const activeSide = layout.split ? focusPane : pane;
    if (activeSide === "nav") {
      if (key.upArrow || key.downArrow) {
        if (!filteredCategories.length) return true;
        const delta = key.upArrow ? -1 : 1;
        const next = filteredCategories[(catIndex + delta + filteredCategories.length) % filteredCategories.length]!;
        setCategoryId(next.id);
        setRowIndex(0);
        setStatusMessage(undefined);
        return true;
      }
      if (key.return || key.rightArrow) {
        if (!activeCategory) return true;
        setRowIndex(0);
        setFocusPane("detail");
        if (!layout.split) setPane("detail");
        return true;
      }
      return false;
    }

    // Detail pane input
    if (key.leftArrow && rows[clampedRowIndex]?.kind === "action") {
      setFocusPane("nav");
      if (!layout.split) setPane("nav");
      return true;
    }
    if (key.upArrow || key.downArrow) {
      if (!rows.length) return true;
      const delta = key.upArrow ? -1 : 1;
      setRowIndex((clampedRowIndex + delta + rows.length) % rows.length);
      return true;
    }
    const currentRow = rows[clampedRowIndex];
    if (currentRow && !currentRow.disabled && (key.leftArrow || key.rightArrow) && (currentRow.kind === "cycle" || currentRow.kind === "toggle")) {
      currentRow.onActivate?.(key.leftArrow ? -1 : 1);
      return true;
    }
    if (currentRow && !currentRow.disabled && (key.return || input === " ")) {
      currentRow.onActivate?.(1);
      return true;
    }
    if (input.toLowerCase() === "r" && activeCategory?.hasDefaults) {
      setConfirmRestore(activeCategory);
      return true;
    }
    return false;
  }, { scope: "manager" });

  const navItems: ManagerNavItem[] = filteredCategories.map(cat => ({
    id: cat.id,
    label: cat.label,
  }));

  const headerRow = (
    <Box flexDirection="row" justifyContent="space-between" width={layout.contentWidth}>
      <Text color={searching ? theme.primary : theme.muted} wrap="truncate-end">
        {searching ? `Search: ${query}▌` : query ? `Filter: ${query} (/ to edit · Esc clear)` : "Press / to search categories"}
      </Text>
      <Box flexShrink={0} gap={1}>
        {saving
          ? <StatusBadge label="Saving…" tone="warning" />
          : dirty
            ? <StatusBadge label="Unsaved changes" tone="warning" />
            : <StatusBadge label="Saved" tone="success" />}
      </Box>
    </Box>
  );

  const detailWidth = Math.max(12, layout.detailWidth);
  const showAppearancePreview = activeCategory?.id === "appearance" && layout.bodyHeight >= 11;
  const maxVisibleRows = showAppearancePreview ? Math.min(rows.length, 4) : Math.max(1, layout.bodyHeight - 4);
  const rowStart = Math.max(0, Math.min(clampedRowIndex - Math.floor(maxVisibleRows / 2), Math.max(0, rows.length - maxVisibleRows)));

  const detailPane = activeCategory ? (
    <Box flexDirection="column" width={detailWidth} minHeight={0} overflowY="hidden">
      <Box flexDirection="row" justifyContent="space-between" width={detailWidth} flexShrink={0}>
        <Text color={theme.accent} bold wrap="truncate-end">{activeCategory.label}</Text>
        <Text color={theme.muted} wrap="truncate-end">{activeCategory.subtitle}</Text>
      </Box>
      <Box flexShrink={0} width={detailWidth}>
        <Divider width={detailWidth} />
      </Box>
      <Box flexDirection="column" flexShrink={0} width={detailWidth}>
        {rows.slice(rowStart, rowStart + maxVisibleRows).map((row, offset) => {
          const idx = rowStart + offset;
          const selected = (layout.split ? focusPane === "detail" : pane === "detail") && idx === clampedRowIndex;
          return (
            <Box key={row.id} flexDirection="column" width={detailWidth}>
              <Box flexDirection="row" justifyContent="space-between" width={detailWidth}>
                <Text
                  color={selected ? theme.primary : row.disabled ? theme.dim : theme.foreground}
                  bold={selected}
                  wrap="truncate-end"
                >
                  {selected ? "› " : "  "}{row.label}
                </Text>
                <Box flexDirection="row" flexShrink={0} marginLeft={1}>
                  {row.value ? (
                    <Text color={selected ? theme.secondary : theme.accent} wrap="truncate-end">
                      {row.value}
                    </Text>
                  ) : null}
                  {row.restart ? (
                    <>
                      {row.value ? <Text>{" "}</Text> : null}
                      <StatusBadge label="Next launch" tone="warning" />
                    </>
                  ) : null}
                  {row.scope && !layout.compact ? (
                    <>
                      {row.value || row.restart ? <Text>{" "}</Text> : null}
                      <StatusBadge label={row.scope} tone="muted" />
                    </>
                  ) : null}
                </Box>
              </Box>
              {row.description && (!layout.compact || selected) ? (
                <Text color={theme.muted} wrap="truncate-end">{"  "}{row.description}</Text>
              ) : null}
            </Box>
          );
        })}
      </Box>
      {showAppearancePreview ? (
        <Box flexDirection="column" marginTop={1} flexGrow={1} minHeight={0} overflowY="hidden">
          <ThemePreview scheme={previewScheme} width={detailWidth} compact={layout.bodyHeight < 27} />
        </Box>
      ) : null}
      {activeCategory.id === "diagnostics" && diagnosticsExpanded && session ? (
        <Box flexDirection="column" marginTop={1} flexShrink={1} borderStyle="round" borderColor={theme.border} paddingX={1} width={detailWidth} overflowY="hidden">
          <Text color={theme.accent} bold wrap="truncate-end">Redacted ACP failure metadata</Text>
          {JSON.stringify(
            redactTrace((session.attempts ?? []).filter(a => a.acpFailure?.diagnostics).slice(-5).map(a => ({ at: a.startedAt, role: a.role, stage: a.stage, diagnostics: a.acpFailure!.diagnostics }))),
            null,
            2,
          ).split("\n").slice(0, Math.max(3, layout.bodyHeight - 12)).map((line, i) => (
            <Text key={i} color={theme.muted} wrap="truncate-end">{line}</Text>
          ))}
        </Box>
      ) : null}
    </Box>
  ) : (
    <Text color={theme.muted}>No category matches “{query}”.</Text>
  );

  if (confirmRestore) {
    return (
      <ColorSchemeContext value={previewScheme}>
        <Box width={width} height={height} alignItems="center" justifyContent="center">
          <ConfirmDialog
            title={`Restore ${confirmRestore.label} defaults?`}
            message={`This resets ${confirmRestore.label} preferences to Pace defaults and saves immediately.`}
            confirmLabel="Restore defaults"
            cancelLabel="Cancel"
            tone="warning"
            width={Math.min(width - 2, 62)}
            onConfirm={() => {
              const target = confirmRestore;
              setConfirmRestore(undefined);
              enqueuePatchSave(defaultsPatchForCategory(target.id), `Restored ${target.label} defaults.`);
            }}
            onCancel={() => setConfirmRestore(undefined)}
          />
        </Box>
      </ColorSchemeContext>
    );
  }

  if (confirmDiscard) {
    return (
      <ColorSchemeContext value={previewScheme}>
        <Box width={width} height={height} alignItems="center" justifyContent="center">
          <ConfirmDialog
            title="Discard unsaved settings?"
            message="You have unsaved changes in Settings. Closing without saving discards them."
            warning="Press Ctrl+S inside Settings to save before closing."
            confirmLabel="Discard"
            cancelLabel="Keep editing"
            tone="warning"
            width={Math.min(width - 2, 62)}
            onConfirm={onClose}
            onCancel={() => setConfirmDiscard(false)}
          />
        </Box>
      </ColorSchemeContext>
    );
  }

  if (pendingNavigate) {
    const buttons: Array<{ id: "cancel" | "save" | "discard"; label: string }> = [
      { id: "cancel", label: "Cancel" },
      { id: "save", label: "Save & Open" },
      { id: "discard", label: "Discard & Open" },
    ];
    return (
      <ColorSchemeContext value={previewScheme}>
        <Box width={width} height={height} alignItems="center" justifyContent="center">
          <Dialog
            title="Unsaved settings"
            tone="warning"
            width={Math.min(width - 2, 66)}
            showClose
            divider={width - 2 >= 24}
            footer="←/→ Navigate · Enter Select · Esc Cancel"
          >
            <Box flexDirection="column" paddingY={1} gap={1}>
              <Text wrap="wrap">You have unsaved changes before opening {pendingNavigate.target}.</Text>
              <Box flexDirection="row" flexWrap="wrap" gap={1}>
                {buttons.map(button => {
                  const selected = pendingNavigate.choice === button.id;
                  const bg = button.id === "discard" ? theme.error : theme.primary;
                  const fg = theme.panel ?? theme.background;
                  return (
                    <Box
                      key={button.id}
                      borderStyle="round"
                      borderColor={selected ? (button.id === "cancel" ? theme.borderFocus : bg) : theme.border}
                      paddingX={1}
                    >
                      <Text
                        backgroundColor={selected && button.id !== "cancel" ? bg : undefined}
                        color={selected ? (button.id === "cancel" ? theme.foreground : fg) : theme.muted}
                        bold={selected}
                      >
                        {button.label}
                      </Text>
                    </Box>
                  );
                })}
              </Box>
            </Box>
          </Dialog>
        </Box>
      </ColorSchemeContext>
    );
  }

  return (
    <ColorSchemeContext value={previewScheme}>
      <ManagerShell
        title="Settings"
        breadcrumb={activeCategory?.label}
        backLabel="Esc Back"
        width={width}
        height={height}
        headerRow={headerRow}
        navTitle="CATEGORIES"
        nav={
          <ManagerList
            items={navItems}
            selectedIndex={catIndex}
            width={layout.navWidth - 1}
            maxRows={layout.bodyHeight - 1}
            emptyText="No matching categories."
            focused={focusPane === "nav"}
          />
        }
        detail={detailPane}
        pane={pane}
        focusPane={focusPane}
        error={error}
        actions={
          saving
            ? <Text color={theme.warning}>Saving settings…</Text>
            : statusMessage
              ? <Text color={theme.success} wrap="truncate-end">{statusMessage}</Text>
              : undefined
        }
        footer={
          layout.contentWidth < 56
            ? "↑↓ Nav · Enter · / Search · Esc"
            : "↑/↓ Navigate · Tab Focus · ←/→/Enter Change (autosave) · / Search · Esc Back"
        }
      />
    </ColorSchemeContext>
  );
}
