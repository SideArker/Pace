import { useState } from "react";
import { Box, Text } from "ink";
import type { McpConsentCandidate } from "../core/mcp/index.js";
import { useTheme } from "../shared/colors.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import { useScopedInput } from "../ui/input/index.js";

const agentLabel = (agent: string) => agent === "codex" ? "Codex" : agent === "agy" ? "AGY" : agent;

const ACTIONS = [
  "Add selected to Pace",
  "Keep native configuration only",
  "Not now",
] as const;

export function McpConsentDialog({
  candidates,
  width,
  onAdopt,
  onKeepNative,
  onLater,
}: {
  candidates: readonly McpConsentCandidate[];
  width?: number;
  onAdopt: (selected: McpConsentCandidate[], declined: McpConsentCandidate[]) => void;
  onKeepNative: (candidates: McpConsentCandidate[]) => void;
  onLater: () => void;
}) {
  const theme = useTheme();
  const [checked, setChecked] = useState<Set<string>>(() => new Set(candidates.map(c => c.key)));
  const [cursor, setCursor] = useState(0);
  const totalRows = candidates.length + ACTIONS.length;

  useScopedInput((input, key) => {
    if (key.escape) {
      onLater();
      return true;
    }
    if (key.upArrow || key.downArrow || key.tab) {
      const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
      setCursor(prev => (prev + delta + totalRows) % totalRows);
      return true;
    }
    if (cursor < candidates.length) {
      if (input === " " || key.return) {
        const target = candidates[cursor]!;
        setChecked(prev => {
          const next = new Set(prev);
          if (next.has(target.key)) next.delete(target.key);
          else next.add(target.key);
          return next;
        });
        return true;
      }
      return true;
    }
    if (key.return) {
      const action = ACTIONS[cursor - candidates.length];
      if (action === "Add selected to Pace") {
        const selected = candidates.filter(c => checked.has(c.key));
        const declined = candidates.filter(c => !checked.has(c.key));
        if (!selected.length) {
          onKeepNative([...candidates]);
        } else {
          onAdopt(selected, declined);
        }
      } else if (action === "Keep native configuration only") {
        onKeepNative([...candidates]);
      } else {
        onLater();
      }
      return true;
    }
    return true;
  }, { scope: "manager", priority: 60 });

  return (
    <Dialog
      title="Discovered MCP servers"
      tone="focus"
      width={width}
      footer="↑/↓ select · Space toggle · Enter confirm · Esc later"
    >
      <Text color={theme.muted} wrap="wrap">
        Pace will manage its own copies; native files stay unchanged.
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {candidates.map((item, idx) => {
          const focused = idx === cursor;
          const isChecked = checked.has(item.key);
          const agents = item.agents.map(agentLabel).join(", ");
          const changeTag = item.kind === "changed"
            ? (item.securityChange ? "changed · security" : "changed")
            : item.kind === "expanded_agents"
              ? `+${(item.newAgents ?? []).map(agentLabel).join(", ")}`
              : item.divergedFromServerId
                ? "diverged · separate copy"
                : "";
          return (
            <Box key={item.key} flexDirection="row" justifyContent="space-between" gap={2}>
              <Text color={focused ? theme.primary : theme.foreground} bold={focused} wrap="truncate-end">
                {focused ? "› " : "  "}[{isChecked ? "x" : " "}] {item.name}
              </Text>
              <Text color={changeTag ? theme.warning : theme.muted} wrap="truncate-end">
                {changeTag ? `${agents} · ${changeTag}` : agents}
              </Text>
            </Box>
          );
        })}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {ACTIONS.map((label, idx) => {
          const focused = candidates.length + idx === cursor;
          return (
            <Text key={label} color={focused ? theme.primary : theme.foreground} bold={focused}>
              {focused ? "› " : "  "}{label}
            </Text>
          );
        })}
      </Box>
    </Dialog>
  );
}
