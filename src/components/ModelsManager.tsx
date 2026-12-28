import { useMemo, useState } from "react";
import { Box, Text } from "ink";
import { agentLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import { sameAgent } from "../shared/config.js";
import type { Config, Route } from "../shared/types.js";
import { modelFromKey, modelKey, modelLabel, type AgentSetup } from "../integrations/models.js";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { Divider, StatusBadge } from "../ui/primitives/index.js";
import { computeManagerShellLayout, ManagerList, ManagerShell, type ManagerNavItem } from "../ui/layouts/ManagerShell.js";

/** Fullscreen Models & Routing manager hosted inside the shared ManagerShell. */
export function ModelsManager({
  config,
  currentRoute,
  routingMode,
  agentSetups = [],
  agentCatalogStatus,
  availableModelKeys = [],
  effortsByModel,
  models,
  width,
  height,
  onToggleModel,
  onToggleEffort,
  onUseNativeDefaults,
  onSelectManualRoute,
  onOpenAgents,
  onClose,
}: {
  config: Config;
  currentRoute?: Route;
  routingMode?: "auto" | "manual";
  agentSetups?: readonly AgentSetup[];
  agentCatalogStatus?: Readonly<Record<string, "loading" | "ready" | "stale" | "unavailable">>;
  availableModelKeys?: readonly string[];
  effortsByModel?: Readonly<Record<string, readonly string[]>>;
  models: readonly string[];
  width: number;
  height: number;
  onToggleModel: (key: string) => void;
  onToggleEffort: (modelKey: string, effort: string) => void;
  onUseNativeDefaults?: (modelKey: string) => void;
  onSelectManualRoute: (route: Route) => void;
  onOpenAgents?: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [focusPane, setFocusPane] = useState<"nav" | "detail">("nav");
  const [pane, setPane] = useState<"nav" | "detail">("nav");
  const [detailIndex, setDetailIndex] = useState(0);

  const navRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: Array<{ id: string; kind: "overview" | "model"; label: string; subtitle?: string; badge?: string; badgeTone?: "success" | "muted" | "warning"; section?: string }> = [
      {
        id: "__overview__",
        kind: "overview",
        label: "Routing overview",
        subtitle: `Mode: ${routingMode ?? config.routingMode}`,
      },
    ];
    for (const key of models) {
      const configured = config.models.find(item => modelKey(item) === key);
      const parsed = modelFromKey(key);
      const agent = parsed?.agent ?? "codex";
      const modelId = parsed?.model ?? key;
      const enabled = !!configured && configured.enabled !== false;
      const label = configured ? modelLabel(configured) : modelId;
      if (q && !label.toLowerCase().includes(q) && !agent.toLowerCase().includes(q) && !key.toLowerCase().includes(q)) {
        continue;
      }
      list.push({
        id: key,
        kind: "model",
        label,
        subtitle: configured ? (configured.efforts.length ? configured.efforts.join(", ") : "native defaults") : "not enabled",
        badge: enabled ? "On" : "Off",
        badgeTone: enabled ? "success" : "muted",
        section: agentLabel(agent),
      });
    }
    return list;
  }, [models, config.models, config.routingMode, routingMode, query]);

  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, navRows.length - 1)));
  const active = navRows[clampedIndex];
  const activeModel = active?.kind === "model" ? active.id : undefined;
  const activeConfigured = activeModel ? config.models.find(item => modelKey(item) === activeModel) : undefined;
  const activeEfforts = useMemo(() => {
    if (!activeModel) return [] as string[];
    const list = new Set<string>([
      ...(effortsByModel?.[activeModel] ?? []),
      ...(activeConfigured?.efforts ?? []),
    ]);
    return [...list, "Use native defaults"];
  }, [activeModel, activeConfigured, effortsByModel]);

  const layout = computeManagerShellLayout(width, height, { hasHeaderRow: true });

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (searching) {
      if (key.escape || key.return) { setSearching(false); return true; }
      if (key.backspace || key.delete) { setQuery(prev => prev.slice(0, -1)); setSelectedIndex(0); return true; }
      if (input && !key.ctrl && !key.meta) { setQuery(prev => prev + input); setSelectedIndex(0); return true; }
      return true;
    }
    if (key.escape) {
      if (query) { setQuery(""); setSelectedIndex(0); return true; }
      if (!layout.split && pane === "detail") { setPane("nav"); setFocusPane("nav"); return true; }
      onClose();
      return true;
    }
    if (matchesKeybinding("manager.close", input, key)) { onClose(); return true; }
    if (input === "/") { setSearching(true); return true; }
    if (key.tab) {
      if (layout.split) setFocusPane(prev => (prev === "nav" ? "detail" : "nav"));
      else {
        const next = pane === "nav" ? "detail" : "nav";
        setPane(next);
        setFocusPane(next);
      }
      return true;
    }
    const side = layout.split ? focusPane : pane;
    if (side === "nav") {
      if (key.upArrow || key.downArrow) {
        if (!navRows.length) return true;
        setSelectedIndex((clampedIndex + (key.upArrow ? -1 : 1) + navRows.length) % navRows.length);
        setDetailIndex(0);
        return true;
      }
      if (input === " " && activeModel) {
        onToggleModel(activeModel);
        return true;
      }
      if (key.return || key.rightArrow) {
        setFocusPane("detail");
        if (!layout.split) setPane("detail");
        setDetailIndex(0);
        return true;
      }
      return false;
    }
    // Detail pane
    if (active?.kind === "overview") {
      if (key.return && onOpenAgents) { onOpenAgents(); return true; }
      if (key.leftArrow) { setFocusPane("nav"); if (!layout.split) setPane("nav"); return true; }
      return false;
    }
    if (!activeModel) return false;
    const actionCount = 2 + activeEfforts.length;
    if (key.upArrow || key.downArrow) {
      setDetailIndex(prev => (prev + (key.upArrow ? -1 : 1) + actionCount) % actionCount);
      return true;
    }
    if (key.return || input === " ") {
      if (detailIndex === 0) onToggleModel(activeModel);
      else if (detailIndex === 1 && activeConfigured) {
        onSelectManualRoute({
          agent: activeConfigured.agent,
          backend: activeConfigured.backend,
          model: activeConfigured.model,
          effort: activeConfigured.defaultEffort ?? activeConfigured.efforts[0],
        });
      } else {
        const effort = activeEfforts[detailIndex - 2];
        if (effort === "Use native defaults") {
          onUseNativeDefaults?.(activeModel);
        } else if (effort) {
          onToggleEffort(activeModel, effort);
        }
      }
      return true;
    }
    return false;
  }, { scope: "manager" });

  const navItems: ManagerNavItem[] = navRows.map(row => ({
    id: row.id,
    label: row.label,
    subtitle: layout.compact ? undefined : row.subtitle,
    badge: row.badge,
    badgeTone: row.badgeTone,
    section: row.section,
  }));

  const detailWidth = Math.max(12, layout.detailWidth);
  const activeParsed = activeModel ? modelFromKey(activeModel) : undefined;
  const activeSetup = activeParsed ? agentSetups.find(setup => setup.agent === activeParsed.agent) : undefined;
  const activeIsCurrent = !!(activeConfigured && currentRoute && sameAgent(activeConfigured, currentRoute) && activeConfigured.model === currentRoute.model);

  const detail = active?.kind === "overview" ? (
    <Box flexDirection="column" width={detailWidth} gap={0}>
      <Text color={theme.accent} bold>Routing overview</Text>
      <Divider width={detailWidth} />
      <Text>Session mode: <Text color={theme.primary} bold>{routingMode ?? config.routingMode}</Text></Text>
      <Text>Global default: <Text color={theme.secondary}>{config.defaultRoute.model ? modelLabel(config.defaultRoute) : agentLabel(config.defaultRoute.agent)}</Text></Text>
      <Text>Enabled models: {config.models.filter(m => m.enabled !== false).length} / {config.models.length}</Text>
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.secondary} bold>Installed agents</Text>
        {agentSetups.length ? agentSetups.map(setup => (
          <Text key={setup.agent} wrap="truncate-end">
            {agentLabel(setup.agent)} · {setup.status} · {setup.models.length} discovered model{setup.models.length === 1 ? "" : "s"}
          </Text>
        )) : <Text color={theme.muted}>Discovering ACP agents…</Text>}
      </Box>
      {onOpenAgents ? (
        <Box marginTop={1}>
          <Text color={focusPane === "detail" ? theme.primary : theme.accent} bold>
            {focusPane === "detail" ? "› " : "  "}Open Agents manager (Enter)
          </Text>
        </Box>
      ) : null}
    </Box>
  ) : activeModel ? (
    <Box flexDirection="column" width={detailWidth}>
      <Box flexDirection="row" justifyContent="space-between" width={detailWidth}>
        <Text color={theme.accent} bold wrap="truncate-end">{active?.label}</Text>
        <StatusBadge label={activeConfigured && activeConfigured.enabled !== false ? "Enabled" : "Disabled"} tone={activeConfigured && activeConfigured.enabled !== false ? "success" : "muted"} />
      </Box>
      <Divider width={detailWidth} />
      <Text color={theme.muted} wrap="truncate-end">
        {activeSetup
          ? `${agentLabel(activeSetup.agent)} · ACP · ${agentCatalogStatus?.[activeSetup.agent] ?? activeSetup.status}`
          : activeParsed ? `${agentLabel(activeParsed.agent)} · ${activeParsed.backend} · ${activeParsed.model}` : activeModel}
        {activeIsCurrent ? " · current session route" : ""}
      </Text>
      {availableModelKeys.length > 0 && !availableModelKeys.includes(activeModel) ? (
        <Text color={theme.warning} wrap="truncate-end">Access unverified in latest catalog</Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        <Text color={focusPane === "detail" && detailIndex === 0 ? theme.primary : theme.foreground} bold={focusPane === "detail" && detailIndex === 0}>
          {focusPane === "detail" && detailIndex === 0 ? "› " : "  "}{activeConfigured && activeConfigured.enabled !== false ? "Disable model" : "Enable model"}
        </Text>
        <Text color={focusPane === "detail" && detailIndex === 1 ? theme.primary : activeConfigured ? theme.foreground : theme.dim} bold={focusPane === "detail" && detailIndex === 1}>
          {focusPane === "detail" && detailIndex === 1 ? "› " : "  "}Use manually in this session
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.secondary} bold>Reasoning / effort settings</Text>
        {activeEfforts.map((effort, idx) => {
          const selected = focusPane === "detail" && detailIndex === idx + 2;
          const isNativeDefault = effort === "Use native defaults";
          const on = isNativeDefault
            ? Boolean(activeIsCurrent && currentRoute?.effort === undefined)
            : !!activeConfigured?.efforts.includes(effort);
          const suffix = isNativeDefault
            ? (onUseNativeDefaults ? " (no effort override)" : " (informational)")
            : "";
          return (
            <Text key={effort} color={selected ? theme.primary : on ? theme.foreground : theme.muted} bold={selected} wrap="truncate-end">
              {selected ? "› " : "  "}{on ? "● " : "○ "}{effort}{suffix}
            </Text>
          );
        })}
      </Box>
    </Box>
  ) : (
    <Text color={theme.muted}>No matching models.</Text>
  );

  return (
    <ManagerShell
      title="Settings"
      breadcrumb="Models & Routing"
      backLabel="Esc Back"
      width={width}
      height={height}
      headerRow={
        <Text color={searching ? theme.primary : theme.muted} wrap="truncate-end">
          {searching ? `Search models: ${query}▌` : query ? `Filter: ${query} (/ edit · Esc clear)` : "Press / to search models · Space toggles enabled"}
        </Text>
      }
      navTitle="MODELS"
      nav={<ManagerList items={navItems} selectedIndex={clampedIndex} width={layout.navWidth - 1} maxRows={layout.bodyHeight - 1} focused={focusPane === "nav"} />}
      detail={detail}
      pane={pane}
      focusPane={focusPane}
      footer={layout.contentWidth < 56 ? "↑/↓ Nav · Space Toggle · Esc Back" : "↑/↓ Navigate · Tab Focus · Space Toggle · Enter Select · / Search · Esc Back"}
    />
  );
}
