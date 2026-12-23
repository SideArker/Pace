import { agentLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import type { Config } from "../shared/types.js";
import { modelFromKey, modelKey, modelLabel } from "../integrations/models.js";
import { menuWindow } from "./ConversationMenus.js";

export function ModelMenu({
  mode,
  agentSetup,
  nativeModes = [],
  models,
  availableModels = [],
  efforts = [],
  catalogStatus,
  agentCatalogStatus,
  selectedModel,
  selectedIndex,
  config,
}: {
  mode: "models" | "efforts" | "functions";
  agentSetup?: import("../integrations/models.js").AgentSetup;
  nativeModes?: { id: string; name: string; description?: string }[];
  models: string[];
  availableModels?: string[];
  efforts?: readonly string[];
  catalogStatus?: "loading" | "ready" | "unavailable";
  agentCatalogStatus?: Readonly<Record<string, "loading" | "ready" | "stale" | "unavailable">>;
  selectedModel: string;
  selectedIndex: number;
  config?: Config;
}) {
  const theme = useTheme();
  if (mode === "functions") return <Box flexDirection="column" borderStyle="round" paddingX={1}>
    <Text bold>Functions · {agentSetup?.agent ?? "Codex native"}</Text>
    <Text>{agentSetup?.detail ?? "Select an agent model to see its native functions."}</Text>
    {Object.entries(agentSetup?.capabilities ?? {}).map(([name, value]) => <Text key={name}>{name}: {value.status}{value.detail ? ` · ${value.detail}` : ""}</Text>)}
    <Text bold>Native modes</Text>
    {nativeModes.map((item, index) => <Text key={item.id} color={index === selectedIndex ? theme.primary : undefined}>{index === selectedIndex ? "❯" : " "} {item.id} · {item.description ?? item.name}</Text>)}
    <Text dimColor>↑/↓ choose · Enter apply mode · Esc back. Agent modes have their own semantics.</Text>
  </Box>;
  const items = mode === "models" ? models : efforts;
  const { start, end } = menuWindow(items.length, selectedIndex);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.success} paddingX={1} marginBottom={1}>
      <Text color={theme.secondary} bold>
        ◈ {mode === "models" ? "Agent Models" : `${modelFromKey(selectedModel)?.model ? modelLabel({ agent: modelFromKey(selectedModel)!.agent, backend: modelFromKey(selectedModel)!.backend, model: modelFromKey(selectedModel)!.model! }) : selectedModel} Settings`}
      </Text>
      {mode === "models" && catalogStatus === "loading" ? <Text color={theme.dim}>Discovering agent models…</Text> : null}
      {mode === "models" && catalogStatus === "unavailable" ? <Text color={theme.warning}>Agent catalogs unavailable; showing saved models.</Text> : null}
      {items.slice(start, end).map((item, offset) => {
        const index = start + offset;
        const modelRoute = mode === "models" ? modelFromKey(item) : modelFromKey(selectedModel);
        const configured = config?.models.find(
          (model) => !!modelRoute?.model && modelKey(model) === modelKey({ agent: modelRoute.agent, backend: modelRoute.backend, model: modelRoute.model }),
        );
        const enabled =
          mode === "models"
            ? !!configured && configured.enabled !== false
            : item === "Use native defaults" ? !!configured && configured.enabled !== false : !!configured?.efforts.includes(item);
        const selected = index === selectedIndex;
        return (
          <Box key={item} flexDirection="column">
            {mode === "models" && modelRoute && (offset === 0 || modelFromKey(items[index - 1]!)?.agent !== modelRoute.agent) ?
              <Text color={theme.secondary} bold>{agentLabel(modelRoute.agent)}{agentCatalogStatus?.[modelRoute.agent] === "stale" ? " · stale results" : agentCatalogStatus?.[modelRoute.agent] === "loading" ? " · loading" : agentCatalogStatus?.[modelRoute.agent] === "unavailable" ? " · unavailable" : ""}</Text> : null}
            <Box gap={1}>
              <Text color={selected ? theme.primary : theme.dim} bold={selected}>
                {selected ? "▶" : " "}
              </Text>
              <Text color={enabled ? theme.success : theme.dim} bold={enabled}>
                {enabled ? "●" : "○"}
              </Text>
              <Text color={selected ? undefined : undefined} bold={selected}>
                {mode === "models" ? (modelRoute?.model ? modelLabel(modelRoute) : item) : item}
              </Text>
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
      {items.length > 5 ? <Text color={theme.dim}>{start + 1}–{end} of {items.length}</Text> : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>
          {mode === "models"
            ? "↑/↓ or Tab select · Space toggle · Enter settings · F Functions · Esc close"
            : "↑/↓ or Tab select · Space/Enter toggle · M use manually · F Functions · Esc back"}
        </Text>
      </Box>
    </Box>
  );
}
