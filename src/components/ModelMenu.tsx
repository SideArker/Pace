import { agentLabel, modelShortLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import { Dialog } from "../ui/primitives/Dialog.js";
import type { Config } from "../shared/types.js";
import { modelFromKey, modelKey, modelLabel } from "../integrations/models.js";
import { menuWindow } from "./ConversationMenus.js";

export const PREFERRED_MODEL_MENU_ROWS = 12;

const AGENT_TAB_ORDER = ["codex", "agy"] as const;

function tabDisplayLabel(tab: string): string {
  if (tab === "all") return "All";
  if (tab === "agy") return "AGY";
  return agentLabel(tab);
}

/** Derive ordered ACP filter tabs (`all`, then available agents in canonical order) from actual catalog state. */
export function modelMenuTabsFor(
  models: readonly string[],
  agentCatalogStatus?: Readonly<Record<string, "loading" | "ready" | "stale" | "unavailable">>,
): string[] {
  const discovered = new Set<string>();
  for (const key of models) {
    const agent = modelFromKey(key)?.agent;
    if (agent) discovered.add(agent);
  }
  for (const agent of Object.keys(agentCatalogStatus ?? {})) {
    if (agentCatalogStatus?.[agent]) discovered.add(agent);
  }
  const ordered = [
    ...AGENT_TAB_ORDER.filter(agent => discovered.has(agent)),
    ...[...discovered].filter(agent => !(AGENT_TAB_ORDER as readonly string[]).includes(agent)).sort(),
  ];
  return ordered.length > 0 ? ["all", ...ordered] : ["all"];
}

export function filterModelsByAgent(models: readonly string[], filter: string): string[] {
  if (!filter || filter === "all") return [...models];
  return models.filter(key => modelFromKey(key)?.agent === filter);
}

function countCategoryHeaders(items: readonly string[], start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    const current = modelFromKey(items[i]!)?.agent;
    if (!current) continue;
    if (i === start || modelFromKey(items[i - 1]!)?.agent !== current) count++;
  }
  return count;
}

export function measureModelMenuLayout({
  mode,
  models,
  efforts = [],
  activeFilter = "all",
  tabs,
  catalogStatus,
  selectedIndex,
  maxHeight,
}: {
  mode: "models" | "efforts";
  models: readonly string[];
  efforts?: readonly string[];
  activeFilter?: string;
  tabs?: readonly string[];
  catalogStatus?: "loading" | "ready" | "unavailable";
  selectedIndex: number;
  maxHeight?: number;
}): { rows: number; maxVisible: number } {
  const items = mode === "models" ? models : efforts;
  const showTabs = mode === "models" && (tabs?.length ?? 0) > 1;
  const showStatusLine = mode === "models" && (catalogStatus === "loading" || catalogStatus === "unavailable");
  // Dialog chrome: border top + title + border bottom + footer (4 rows), plus optional tab/status rows.
  const baseChrome = 4 + (showTabs ? 1 : 0) + (showStatusLine ? 1 : 0);
  const safeMaxHeight = maxHeight !== undefined ? Math.max(5, maxHeight) : undefined;
  const budgetForItems = safeMaxHeight !== undefined
    ? Math.max(1, safeMaxHeight - baseChrome)
    : PREFERRED_MODEL_MENU_ROWS;
  const safeIndex = items.length > 0 ? Math.max(0, Math.min(selectedIndex, items.length - 1)) : 0;

  let maxVisible = Math.max(1, Math.min(PREFERRED_MODEL_MENU_ROWS, budgetForItems, Math.max(1, items.length)));
  for (let pass = 0; pass < 3; pass++) {
    const hasPagination = items.length > maxVisible ? 1 : 0;
    const { start, end } = menuWindow(items.length, safeIndex, maxVisible);
    const categoryRows = mode === "models" && activeFilter === "all"
      ? countCategoryHeaders(items, start, end)
      : 0;
    const emptyRow = items.length === 0 ? 1 : 0;
    const total = baseChrome + emptyRow + (end - start) + categoryRows + hasPagination;
    if (safeMaxHeight === undefined || total <= safeMaxHeight || maxVisible <= 1) {
      return { rows: total, maxVisible };
    }
    maxVisible = Math.max(1, maxVisible - (total - safeMaxHeight));
  }
  return { rows: safeMaxHeight ?? (baseChrome + maxVisible), maxVisible };
}

export function ModelMenu({
  mode,
  models,
  availableModels = [],
  efforts = [],
  catalogStatus,
  agentCatalogStatus,
  selectedModel,
  selectedIndex,
  activeFilter = "all",
  tabs,
  maxHeight,
  config,
}: {
  mode: "models" | "efforts";
  models: string[];
  availableModels?: string[];
  efforts?: readonly string[];
  catalogStatus?: "loading" | "ready" | "unavailable";
  agentCatalogStatus?: Readonly<Record<string, "loading" | "ready" | "stale" | "unavailable">>;
  selectedModel: string;
  selectedIndex: number;
  activeFilter?: string;
  tabs?: readonly string[];
  maxHeight?: number;
  config?: Config;
}) {
  const theme = useTheme();
  const effectiveTabs = tabs ?? modelMenuTabsFor(models, agentCatalogStatus);
  const safeFilter = effectiveTabs.includes(activeFilter) ? activeFilter : "all";
  const items = mode === "models" ? models : efforts;
  const safeIndex = items.length > 0 ? Math.max(0, Math.min(selectedIndex, items.length - 1)) : 0;
  const { maxVisible } = measureModelMenuLayout({
    mode,
    models,
    efforts,
    activeFilter: safeFilter,
    tabs: effectiveTabs,
    catalogStatus,
    selectedIndex: safeIndex,
    maxHeight,
  });
  const { start, end } = menuWindow(items.length, safeIndex, maxVisible);
  const selectedRoute = modelFromKey(selectedModel);
  const title = mode === "models"
    ? "◈ Agent Models"
    : `◈ ${selectedRoute?.model ? modelLabel({ agent: selectedRoute.agent, backend: selectedRoute.backend, model: selectedRoute.model }) : selectedModel} Settings`;
  const showTabs = mode === "models" && effectiveTabs.length > 1;
  const filterStatus = safeFilter !== "all" ? agentCatalogStatus?.[safeFilter] : undefined;
  return (
    <Dialog
      title={title}
      tone="focus"
      showClose
      footer={mode === "models"
        ? (showTabs
            ? "↑/↓ select · Tab filter · Space toggle · Enter settings · Esc close"
            : "↑/↓ select · Space toggle · Enter settings · Esc close")
        : "↑/↓ or Tab select · Space/Enter toggle · M use manually · Esc back"}
    >
      {showTabs ? (
        <Box flexDirection="row" gap={1}>
          {effectiveTabs.map((tab, idx) => {
            const active = tab === safeFilter;
            const status = tab !== "all" ? agentCatalogStatus?.[tab] : undefined;
            const suffix = active && status === "stale" ? " · stale" : active && status === "loading" ? " · loading" : active && status === "unavailable" ? " · unavailable" : "";
            return (
              <Box key={tab} flexDirection="row" gap={1}>
                {idx > 0 ? <Text color={theme.dim}>|</Text> : null}
                <Text color={active ? theme.primary : theme.muted} bold={active}>
                  {tabDisplayLabel(tab)}{suffix}
                </Text>
              </Box>
            );
          })}
        </Box>
      ) : null}
      {mode === "models" && catalogStatus === "loading" ? <Text color={theme.dim}>Discovering agent models…</Text> : null}
      {mode === "models" && catalogStatus === "unavailable" ? <Text color={theme.warning}>Agent catalogs unavailable; showing saved models.</Text> : null}
      {mode === "models" && items.length === 0 ? (
        <Text color={theme.dim}>
          {filterStatus === "loading"
            ? `Discovering ${tabDisplayLabel(safeFilter)} models…`
            : filterStatus === "unavailable"
              ? `${tabDisplayLabel(safeFilter)} catalog unavailable.`
              : "No models available for this filter."}
        </Text>
      ) : null}
      {items.slice(start, end).map((item, offset) => {
        const index = start + offset;
        const modelRoute = mode === "models" ? modelFromKey(item) : selectedRoute;
        const configured = config?.models.find(
          (model) => !!modelRoute?.model && modelKey(model) === modelKey({ agent: modelRoute.agent, backend: modelRoute.backend, model: modelRoute.model }),
        );
        const enabled =
          mode === "models"
            ? !!configured && configured.enabled !== false
            : item === "Use native defaults" ? !!configured && configured.enabled !== false : !!configured?.efforts.includes(item);
        const selected = index === safeIndex;
        const showCategoryHeading =
          mode === "models"
          && safeFilter === "all"
          && !!modelRoute
          && (offset === 0 || modelFromKey(items[index - 1]!)?.agent !== modelRoute.agent);
        const label = mode === "models"
          ? (modelRoute?.model
              ? (safeFilter !== "all" ? modelShortLabel(modelRoute) : modelLabel(modelRoute))
              : item)
          : item;
        return (
          <Box key={item} flexDirection="column">
            {showCategoryHeading && modelRoute ? (
              <Text color={theme.secondary} bold>
                {agentLabel(modelRoute.agent)}
                {agentCatalogStatus?.[modelRoute.agent] === "stale" ? " · stale results" : agentCatalogStatus?.[modelRoute.agent] === "loading" ? " · loading" : agentCatalogStatus?.[modelRoute.agent] === "unavailable" ? " · unavailable" : ""}
              </Text>
            ) : null}
            <Box gap={1}>
              <Text color={selected ? theme.primary : theme.dim} bold={selected}>
                {selected ? "▶" : " "}
              </Text>
              <Text color={enabled ? theme.success : theme.dim} bold={enabled}>
                {enabled ? "●" : "○"}
              </Text>
              <Text bold={selected}>{label}</Text>
              {mode === "models" ? (
                <Text color={theme.dim}>({configured?.enabled === false ? "intentionally disabled" : configured ? configured.efforts.length ? configured.efforts.join(", ") : "native defaults" : "not enabled"})</Text>
              ) : null}
              {mode === "models" && catalogStatus === "ready" && !availableModels.includes(item) ? (
                <Text color={theme.warning}>(access unverified)</Text>
              ) : null}
            </Box>
          </Box>
        );
      })}
      {items.length > maxVisible ? <Text color={theme.dim}>{start + 1}–{end} of {items.length}</Text> : null}
    </Dialog>
  );
}
