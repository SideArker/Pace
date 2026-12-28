import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { DEFAULT_CONFIG, sameAgent } from "../shared/config.js";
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
import { ConfirmDialog, Divider, StatusBadge } from "../ui/primitives/index.js";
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
  | "notifications";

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
  { id: "usage", label: "Usage", subtitle: "Quota dock display", keywords: "usage quota bars smart pinned off max", hasDefaults: true },
  { id: "agents", label: "Agents & Routing", subtitle: "Defaults & links", keywords: "agents routing auto manual model default codex agy", hasDefaults: true },
  { id: "permissions", label: "Permissions", subtitle: "Approval defaults", keywords: "permissions approval mode bash acp policy safety", hasDefaults: true },
  { id: "memory", label: "Memory", subtitle: "Project & global", keywords: "memory basic-memory notes preferences" },
  { id: "mcp", label: "MCP", subtitle: "External servers", keywords: "mcp servers stdio http sse oauth tools" },
  { id: "rules", label: "Rules", subtitle: "AGENTS.md (Codex)", keywords: "rules agents.md override codex instructions" },
  { id: "notifications", label: "Notifications", subtitle: "OS alerts & test", keywords: "notifications os notify toast alerts sound test", hasDefaults: true },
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

function stableConfigKey(config: Config): string {
  return JSON.stringify({
    colorScheme: config.colorScheme ?? "christmas",
    uiMode: config.uiMode ?? "fullscreen",
    dockMode: config.dockMode ?? "auto",
    transcript: { expandOutputs: config.transcript?.expandOutputs ?? false },
    usageDisplay: {
      mode: config.usageDisplay?.mode ?? "smart",
      pinned: config.usageDisplay?.pinned ?? [],
      maxBars: config.usageDisplay?.maxBars ?? 6,
    },
    routingMode: config.routingMode,
    defaultRoute: config.defaultRoute,
    approvalMode: config.approvalMode ?? "request-approval",
    notifications: {
      mode: config.notifications?.mode ?? "off",
      notifyOnFailure: config.notifications?.notifyOnFailure ?? true,
      notifyOnAttention: config.notifications?.notifyOnAttention ?? true,
    },
  });
}

function resetCategoryDefaults(draft: Config, category: SettingsCategoryId): Config {
  switch (category) {
    case "appearance":
      return { ...draft, colorScheme: DEFAULT_CONFIG.colorScheme ?? "christmas" };
    case "layout":
      return { ...draft, uiMode: "fullscreen", dockMode: "auto" };
    case "transcript":
      return { ...draft, transcript: { expandOutputs: false } };
    case "usage":
      return { ...draft, usageDisplay: { mode: "smart" } };
    case "agents":
      return { ...draft, routingMode: DEFAULT_CONFIG.routingMode, defaultRoute: { ...DEFAULT_CONFIG.defaultRoute } };
    case "permissions":
      return { ...draft, approvalMode: DEFAULT_CONFIG.approvalMode ?? "request-approval" };
    case "notifications":
      return { ...draft, notifications: { mode: "off", notifyOnFailure: true, notifyOnAttention: true } };
    default:
      return draft;
  }
}

export function SettingsManager({
  config,
  project,
  baseDir,
  activeAgent,
  agentSetups = [],
  initialCategory = "appearance",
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
  initialCategory?: SettingsCategoryId;
  width: number;
  height: number;
  onSave: (updated: Config) => Promise<void>;
  onClose: () => void;
  onOpenManager?: (target: "theme" | "agents" | "models" | "mcp" | "memory" | "rules" | "usage" | "approval" | "help") => void;
  services?: SettingsManagerServices;
}) {
  const svc = { ...defaultServices, ...services };
  const [draft, setDraft] = useState<Config>(() => structuredClone(config));
  const [savedSnapshot, setSavedSnapshot] = useState(() => stableConfigKey(config));
  const [categoryId, setCategoryId] = useState<SettingsCategoryId>(initialCategory);
  const [rowIndex, setRowIndex] = useState(0);
  const [focusPane, setFocusPane] = useState<"nav" | "detail">("nav");
  const [pane, setPane] = useState<"nav" | "detail">("nav");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [memorySummary, setMemorySummary] = useState("Loading…");
  const [mcpSummary, setMcpSummary] = useState("Loading…");
  const [notifyResult, setNotifyResult] = useState<string>();
  const [notifyBusy, setNotifyBusy] = useState(false);
  const pendingSave = useRef(false);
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
    return () => { active = false; };
  }, [project, baseDir]);

  const notifySupport = useMemo(() => svc.detectNotifications(), []);
  const dirty = stableConfigKey(draft) !== savedSnapshot;
  const previewScheme: ColorScheme = draft.colorScheme ?? "default";
  const theme = getTheme(undefined, previewScheme);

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

  const rows: SettingsRow[] = useMemo(() => {
    if (!activeCategory) return [];
    const update = (patch: Partial<Config>) => {
      setDraft(prev => ({ ...prev, ...patch }));
      setError(undefined);
      setStatusMessage(undefined);
    };
    const restoreRow: SettingsRow[] = activeCategory.hasDefaults ? [{
      id: "restore-defaults",
      label: `Restore ${activeCategory.label} defaults`,
      description: "Stages default values in the draft until saved.",
      kind: "action",
      onActivate: () => {
        setDraft(prev => resetCategoryDefaults(prev, activeCategory.id));
        setStatusMessage(`Staged defaults for ${activeCategory.label}. Press Ctrl+S to save.`);
      },
    }] : [];

    switch (activeCategory.id) {
      case "appearance":
        return [
          {
            id: "colorScheme",
            label: "Color scheme",
            value: draft.colorScheme ?? "default",
            description: "Live preview updates below; Ctrl+S persists.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => update({ colorScheme: cycleValue(COLOR_SCHEMES, draft.colorScheme ?? "default", dir) }),
          },
          ...(onOpenManager ? [{
            id: "open-theme",
            label: "Open standalone Theme preview",
            description: "Switch to /theme full preview panel.",
            kind: "action" as const,
            onActivate: () => onOpenManager("theme"),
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
            onActivate: dir => update({ uiMode: cycleValue<UiMode>(["fullscreen", "inline"], draft.uiMode ?? "fullscreen", dir) }),
          },
          {
            id: "dockMode",
            label: "Dock placement",
            value: draft.dockMode ?? "auto",
            description: "Auto switches between right sidebar and bottom dock.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => update({ dockMode: cycleValue<DockMode>(["auto", "right", "bottom", "hidden"], draft.dockMode ?? "auto", dir) }),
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
            onActivate: () => update({ transcript: { ...draft.transcript, expandOutputs: !draft.transcript?.expandOutputs } }),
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
            label: "Mouse & keybinding remapping",
            value: "Not configurable",
            description: "Mouse capture, copy-on-select, and custom keybinding edits are not implemented yet.",
            scope: "Read-only",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-help",
            label: "Open keyboard shortcuts",
            description: "Browse and search active shortcuts (F1).",
            kind: "action" as const,
            onActivate: () => onOpenManager("help"),
          }] : []),
        ];
      case "usage": {
        const usageMode = draft.usageDisplay?.mode ?? "smart";
        const maxBars = draft.usageDisplay?.maxBars ?? 6;
        return [
          {
            id: "usageMode",
            label: "Usage dock mode",
            value: usageMode,
            description: "Smart follows active convo + low quotas; Pinned shows selected bars; Off hides dock.",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => update({
              usageDisplay: { ...draft.usageDisplay, mode: cycleValue<UsageDisplayMode>(["smart", "pinned", "off"], usageMode, dir) },
            }),
          },
          {
            id: "usageMaxBars",
            label: "Max usage bars",
            value: String(maxBars),
            description: "Upper limit for dock usage bars (1–12).",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => {
              const next = ((maxBars - 1 + dir + 12) % 12) + 1;
              update({ usageDisplay: { ...draft.usageDisplay, mode: usageMode, maxBars: next } });
            },
          },
          ...(onOpenManager ? [{
            id: "open-usage",
            label: "Open Usage selector",
            description: "Inspect live quotas and pin specific bars (/usage).",
            kind: "action" as const,
            onActivate: () => onOpenManager("usage"),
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
            onActivate: dir => update({ routingMode: cycleValue(["auto", "manual"] as const, draft.routingMode, dir) }),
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
              update({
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
              onActivate: () => onOpenManager("agents"),
            },
            {
              id: "open-models",
              label: "Open Models & Routing manager",
              description: "Enable/disable models, reasoning efforts, and workflow defaults.",
              kind: "action" as const,
              onActivate: () => onOpenManager("models"),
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
            onActivate: dir => update({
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
            onActivate: () => onOpenManager("approval"),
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
            onActivate: () => onOpenManager("memory"),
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
            onActivate: () => onOpenManager("mcp"),
          }] : []),
        ];
      case "rules": {
        const isCodex = !activeAgent || activeAgent === "codex";
        return [
          {
            id: "rulesScope",
            label: "Rules editor support",
            value: isCodex ? "Codex · AGENTS.md" : `${agentLabel(activeAgent)} manages its own rules`,
            description: "Pace edits global and project AGENTS.md files for Codex only.",
            scope: "Project",
            kind: "info",
          },
          ...(onOpenManager ? [{
            id: "open-rules",
            label: isCodex ? "Open Rules manager" : "Rules manager (Codex sessions only)",
            description: isCodex ? "Edit global and repository AGENTS.md files (/rules)." : "Switch to a Codex session to edit AGENTS.md rules.",
            kind: "action" as const,
            disabled: !isCodex,
            onActivate: () => { if (isCodex) onOpenManager("rules"); },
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
            value: notifMode === "background" ? "background conversations" : notifMode,
            description: "Off, Always, or Background Pace conversations only (OS window focus detection is unavailable).",
            scope: "Global",
            kind: "cycle",
            onActivate: dir => update({
              notifications: {
                mode: cycleValue<NotificationMode>(["off", "background", "always"], notifMode, dir),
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
            onActivate: () => update({
              notifications: { mode: notifMode, notifyOnFailure: !onFailure, notifyOnAttention: onAttention },
            }),
          },
          {
            id: "notifyOnAttention",
            label: "Notify on background approvals/questions",
            value: onAttention ? "On" : "Off",
            description: "Alerts when a background conversation waits for your input.",
            scope: "Global",
            kind: "toggle",
            onActivate: () => update({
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
    }
  }, [activeCategory, draft, enabledModels, acpOverrideCount, agentSetups, memorySummary, mcpSummary, activeAgent, notifySupport, notifyBusy, notifyResult, onOpenManager]);

  const clampedRowIndex = Math.max(0, Math.min(rowIndex, Math.max(0, rows.length - 1)));

  const saveDraft = async () => {
    if (pendingSave.current) return;
    pendingSave.current = true;
    setSaving(true);
    setError(undefined);
    try {
      await onSave(draft);
      if (mounted.current) {
        setSavedSnapshot(stableConfigKey(draft));
        setStatusMessage("Settings saved.");
      }
    } catch (failure) {
      if (mounted.current) setError(`Could not save settings: ${String(failure)}`);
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
    if (confirmDiscard) return false;
    if (searching) {
      if (key.escape) {
        setSearching(false);
        return true;
      }
      if (key.return) {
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
      setDraft(prev => resetCategoryDefaults(prev, activeCategory.id));
      setStatusMessage(`Staged defaults for ${activeCategory.label}. Press Ctrl+S to save.`);
      return true;
    }
    return false;
  }, { scope: "manager" });

  const navItems: ManagerNavItem[] = filteredCategories.map(cat => ({
    id: cat.id,
    label: cat.label,
    subtitle: layout.compact ? undefined : cat.subtitle,
  }));

  const headerRow = (
    <Box flexDirection="row" justifyContent="space-between" width={layout.contentWidth}>
      <Text color={searching ? theme.primary : theme.muted} wrap="truncate-end">
        {searching ? `Search: ${query}▌` : query ? `Filter: ${query} (/ to edit · Esc clear)` : "Press / to search categories"}
      </Text>
      <Box flexShrink={0} gap={1}>
        {dirty ? <StatusBadge label="Unsaved changes" tone="warning" /> : <StatusBadge label="Saved" tone="success" />}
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
                <Box flexDirection="row" gap={1} flexShrink={0} marginLeft={1}>
                  {row.value ? (
                    <Text color={selected ? theme.secondary : theme.accent} wrap="truncate-end">
                      {row.value}
                    </Text>
                  ) : null}
                  {row.restart ? <StatusBadge label="Next launch" tone="warning" /> : null}
                  {row.scope && !layout.compact ? <StatusBadge label={row.scope} tone="muted" /> : null}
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
          <ThemePreview scheme={previewScheme} width={detailWidth} compact={layout.bodyHeight < 18} />
        </Box>
      ) : null}
    </Box>
  ) : (
    <Text color={theme.muted}>No category matches “{query}”.</Text>
  );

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
            ? "↑/↓ Nav · Enter Edit · Ctrl+S Save · Esc Back"
            : "↑/↓ Navigate · Tab Focus · ←/→/Enter Change · / Search · Ctrl+S Save · Esc Back"
        }
      />
    </ColorSchemeContext>
  );
}
