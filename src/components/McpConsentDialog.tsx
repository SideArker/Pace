import { useEffect, useRef, useState } from "react";
import { Box, Text, useStdin } from "ink";
import type { McpConsentCandidate } from "../core/mcp/index.js";
import { useTheme } from "../shared/colors.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import {
  parseSgrMouseEvents,
  SGR_MOUSE_ANY_RE,
  stripSgrMouseSequences,
  useFocusScope,
  useScopedInput,
} from "../ui/input/index.js";

const agentLabel = (agent: string) => agent === "codex" ? "Codex" : agent === "agy" ? "AGY" : agent;

const SUBTITLE_TEXT = "Pace will manage its own copies; native files stay unchanged.";

export function estimateMcpConsentDialogHeight(candidateCount: number, dialogWidth: number): number {
  const innerWidth = Math.max(1, dialogWidth - 4);
  const subtitleLines = Math.max(1, Math.ceil(SUBTITLE_TEXT.length / innerWidth));
  // border(2) + title(1) + subtitle + gap(1) + candidates + gap(1) + actions(3) + footer(1)
  return 2 + 1 + subtitleLines + 1 + candidateCount + 1 + ACTIONS.length + 1;
}

const ACTIONS = [
  "Add selected to Pace",
  "Keep native configuration only",
  "Not now",
] as const;

export function McpConsentDialog({
  candidates,
  width,
  originCol,
  originRow,
  onAdopt,
  onKeepNative,
  onLater,
}: {
  candidates: readonly McpConsentCandidate[];
  width?: number;
  originCol?: number;
  originRow?: number;
  onAdopt: (selected: McpConsentCandidate[], declined: McpConsentCandidate[]) => void;
  onKeepNative: (candidates: McpConsentCandidate[]) => void;
  onLater: () => void;
}) {
  const theme = useTheme();
  const [checked, setChecked] = useState<Set<string>>(() => new Set(candidates.map(c => c.key)));
  const [cursor, setCursor] = useState(0);
  const totalRows = candidates.length + ACTIONS.length;
  const clampedCursor = Math.max(0, Math.min(cursor, Math.max(0, totalRows - 1)));
  const stdinContext = useStdin() as {
    internal_eventEmitter?: {
      on?: (event: string, listener: (data: unknown) => void) => void;
      off?: (event: string, listener: (data: unknown) => void) => void;
      removeListener?: (event: string, listener: (data: unknown) => void) => void;
    };
  };
  const internal_eventEmitter = stdinContext.internal_eventEmitter;

  const activateAction = (action: typeof ACTIONS[number]) => {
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
  };

  const toggleCandidate = (index: number) => {
    const target = candidates[index];
    if (!target) return;
    setChecked(prev => {
      const next = new Set(prev);
      if (next.has(target.key)) next.delete(target.key);
      else next.add(target.key);
      return next;
    });
  };

  const mouseHandlerRef = useRef<(data: unknown) => void>(() => {});
  mouseHandlerRef.current = data => {
    if (originCol === undefined || originRow === undefined || width === undefined) return;
    if (typeof data !== "string" || !SGR_MOUSE_ANY_RE.test(data)) return;
    for (const event of parseSgrMouseEvents(data)) {
      if (event.kind !== "press" || event.button !== "left") continue;
      if (event.col < originCol || event.col >= originCol + width) continue;
      // Dialog layout: border(0), title(1), subtitle(2..2+S-1), gap, candidates, gap, actions
      const innerWidth = Math.max(1, width - 4);
      const subtitleLines = Math.max(1, Math.ceil(SUBTITLE_TEXT.length / innerWidth));
      const firstCandRow = originRow + 2 + subtitleLines + 1;
      const firstActionRow = firstCandRow + candidates.length + 1;
      if (event.row >= firstCandRow && event.row < firstCandRow + candidates.length) {
        const idx = event.row - firstCandRow;
        setCursor(idx);
        toggleCandidate(idx);
      } else if (event.row >= firstActionRow && event.row < firstActionRow + ACTIONS.length) {
        const idx = event.row - firstActionRow;
        setCursor(candidates.length + idx);
        activateAction(ACTIONS[idx]!);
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

  useFocusScope("modal", true);
  useScopedInput((rawInput, key) => {
    const input = SGR_MOUSE_ANY_RE.test(rawInput) ? stripSgrMouseSequences(rawInput) : rawInput;
    if (SGR_MOUSE_ANY_RE.test(rawInput) && !input) return true;
    if (key.ctrl && input.toLowerCase() === "c") return false;
    if (key.escape) {
      onLater();
      return true;
    }
    if (key.upArrow || key.downArrow || key.tab) {
      const delta = key.upArrow || (key.tab && key.shift) ? -1 : 1;
      setCursor(prev => (Math.max(0, Math.min(prev, totalRows - 1)) + delta + totalRows) % totalRows);
      return true;
    }
    if (clampedCursor < candidates.length) {
      if (input === " " || key.return) {
        toggleCandidate(clampedCursor);
        return true;
      }
      return true;
    }
    if (key.return) {
      activateAction(ACTIONS[clampedCursor - candidates.length]!);
      return true;
    }
    return true;
  }, { scope: "modal", priority: 110 });

  return (
    <Dialog
      title="Discovered MCP servers"
      tone="focus"
      width={width}
      footer="↑/↓ select · Space toggle · Enter confirm · Esc later"
    >
      <Text color={theme.muted} wrap="wrap">
        {SUBTITLE_TEXT}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {candidates.map((item, idx) => {
          const focused = idx === clampedCursor;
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
          const focused = candidates.length + idx === clampedCursor;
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
