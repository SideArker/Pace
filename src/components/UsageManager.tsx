import { useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { agentLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import type { Route, UsageDisplayConfig, UsageDisplayMode } from "../shared/types.js";
import {
  DEFAULT_USAGE_MAX_BARS,
  activeUsageTarget,
  flattenUsageBars,
  formatFullReset,
  selectUsageBars,
  type AgentUsage,
} from "../integrations/usage.js";
import { PanelFrame } from "./PanelFrame.js";

const MODES: readonly UsageDisplayMode[] = ["smart", "pinned", "off"];

export function UsageManager({
  providers,
  display,
  activeRoute,
  width,
  height,
  onRefresh,
  onSave,
  onClose,
}: {
  providers?: AgentUsage[];
  display?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
  width: number;
  height: number;
  onRefresh: () => void;
  onSave: (display: UsageDisplayConfig) => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const maxBars = display?.maxBars ?? DEFAULT_USAGE_MAX_BARS;
  const allBars = flattenUsageBars(providers);
  const smartPreview = selectUsageBars(providers, {
    display: { mode: "smart", maxBars },
    activeRoute,
  });
  const smartKeys = new Set(smartPreview.bars.map(bar => bar.key));

  const [mode, setMode] = useState<UsageDisplayMode>(display?.mode ?? "smart");
  const [pinned, setPinned] = useState<string[]>(display?.pinned ?? []);
  const [index, setIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const pending = useRef(false);

  const clampedIndex = allBars.length ? Math.min(index, allBars.length - 1) : 0;
  const pinnedSet = new Set(pinned);
  const errors = (providers ?? []).filter(item => !!item.error);
  const target = activeUsageTarget(activeRoute);
  const targetLabel = target ? `${agentLabel(target.agent)}${target.group ? ` ${target.group}` : ""}` : "current conversation";

  const contentWidth = Math.max(20, width - 2);
  const overheadRows = 6 + (errors.length ? Math.min(2, errors.length) + 1 : 0);
  const listRows = Math.max(1, height - overheadRows);
  const listStart = Math.max(0, Math.min(clampedIndex - Math.floor(listRows / 2), Math.max(0, allBars.length - listRows)));
  const visibleBars = allBars.slice(listStart, listStart + listRows);
  const nameColWidth = Math.min(22, Math.max(10, ...allBars.map(bar => `${bar.groupLabel} ${bar.shortLabel}`.length)));

  const seedPinned = () => (pinned.length ? pinned : smartPreview.bars.map(bar => bar.key));

  useInput((input, key) => {
    if (pending.current) return;
    if (key.escape || (key.ctrl && input === "c")) { onClose(); return; }
    if (key.upArrow && allBars.length) {
      setIndex(value => (value - 1 + allBars.length) % allBars.length);
      setError(undefined);
      return;
    }
    if (key.downArrow && allBars.length) {
      setIndex(value => (value + 1) % allBars.length);
      setError(undefined);
      return;
    }
    if (key.tab || input === "m" || input === "M") {
      const next = MODES[(MODES.indexOf(mode) + (key.tab && key.shift ? -1 : 1) + MODES.length) % MODES.length]!;
      setMode(next);
      if (next === "pinned" && !pinned.length && smartPreview.bars.length) {
        setPinned(smartPreview.bars.map(bar => bar.key));
      }
      setStatusMessage(undefined);
      setError(undefined);
      return;
    }
    if (input === " " && allBars[clampedIndex]) {
      const targetKey = allBars[clampedIndex]!.key;
      const base = mode === "pinned" ? pinned : seedPinned();
      const nextPinned = base.includes(targetKey)
        ? base.filter(item => item !== targetKey)
        : [...base, targetKey];
      setPinned(nextPinned);
      setMode("pinned");
      setStatusMessage(undefined);
      setError(undefined);
      return;
    }
    if (input === "r" || input === "R") {
      onRefresh();
      setStatusMessage("Refreshing usage…");
      setError(undefined);
      return;
    }
    if (key.return) {
      pending.current = true;
      setSaving(true);
      setError(undefined);
      const nextDisplay: UsageDisplayConfig = {
        mode,
        ...(pinned.length ? { pinned } : {}),
        maxBars,
      };
      void onSave(nextDisplay).catch(err => {
        setError(`Could not save usage display: ${String(err)}`);
      }).finally(() => {
        pending.current = false;
        setSaving(false);
      });
    }
  });

  const modeDescription = mode === "smart"
    ? `Smart: prioritizes ${targetLabel} + low quotas (<25%), up to ${maxBars} bars.`
    : mode === "pinned"
      ? pinned.length
        ? `Pinned: showing ${pinned.length} selected bar${pinned.length === 1 ? "" : "s"} in the bottom dock.`
        : "Pinned: press Space to choose bars (empty falls back to Smart)."
      : "Off: bottom usage dock is hidden. Run /usage anytime to check quotas.";

  return (
    <PanelFrame
      width={width}
      height={height}
      actions={
        error ? <Text color={theme.error} wrap="truncate-end">{error}</Text>
          : saving ? <Text color={theme.warning}>Saving…</Text>
            : statusMessage ? <Text color={theme.muted} wrap="truncate-end">{statusMessage}</Text>
              : undefined
      }
      footer={width < 64
        ? "↑/↓ · Space pin · m mode · r refresh · Enter save · Esc"
        : "↑/↓ select · Space pin/unpin · m/Tab mode · r refresh · Enter save · Esc cancel"}
    >
      <Text bold color={theme.primary}>◈ Usage</Text>
      <Box gap={2}>
        <Text color={theme.muted}>Dock mode:</Text>
        {MODES.map(item => (
          <Text
            key={item}
            bold={mode === item}
            color={mode === item ? theme.primary : theme.dim}
          >
            {mode === item ? `[${item[0]!.toUpperCase()}${item.slice(1)}]` : `${item[0]!.toUpperCase()}${item.slice(1)}`}
          </Text>
        ))}
      </Box>
      <Text color={theme.muted} wrap="truncate-end">{modeDescription}</Text>

      <Box flexDirection="column" marginTop={1} flexGrow={1} minHeight={0} overflowY="hidden">
        {allBars.length ? visibleBars.map((bar, offset) => {
          const itemIndex = listStart + offset;
          const selected = itemIndex === clampedIndex;
          const isPinned = pinnedSet.has(bar.key);
          const isSmart = smartKeys.has(bar.key);
          const marker = mode === "pinned"
            ? isPinned ? "[✓]" : "[ ]"
            : mode === "smart"
              ? isSmart ? "[★]" : "[·]"
              : "[·]";
          const markerColor = mode === "pinned"
            ? isPinned ? theme.success : theme.dim
            : mode === "smart" && isSmart ? theme.secondary : theme.dim;
          const name = `${bar.groupLabel} ${bar.shortLabel}`.padEnd(nameColWidth);
          const pctText = `${bar.remainingPercent.toFixed(0)}% left`;
          const usedText = `(${bar.usedPercent.toFixed(0)}% used)`;
          const reset = formatFullReset(bar.window);
          const barColor = bar.remainingPercent < 10 ? theme.error : bar.remainingPercent < 25 ? theme.warning : theme.success;

          const prefixLen = 2 + marker.length + 1 + name.length + 1 + pctText.length;
          const showUsed = contentWidth >= 68;
          const showReset = !!reset && contentWidth >= 56;
          const barWidth = Math.max(0, Math.min(18, contentWidth - prefixLen - (showUsed ? usedText.length + 1 : 0) - (showReset ? Math.min(28, reset.length + 3) : 0) - 2));
          const blocks = barWidth > 0 ? Math.round((bar.remainingPercent / 100) * barWidth) : 0;
          const empty = Math.max(0, barWidth - blocks);

          return (
            <Box key={bar.key} width={contentWidth} overflowX="hidden">
              <Text wrap="truncate-end">
                <Text color={selected ? theme.primary : theme.dim}>{selected ? "❯ " : "  "}</Text>
                <Text color={markerColor} bold={selected}>{marker}</Text>
                {" "}
                <Text color={selected ? theme.primary : undefined} bold={selected}>{name}</Text>
                {barWidth > 0 ? (
                  <>
                    {" "}
                    <Text color={barColor}>{"█".repeat(blocks)}</Text>
                    <Text color={theme.border}>{"░".repeat(empty)}</Text>
                  </>
                ) : null}
                {" "}
                <Text color={barColor} bold>{pctText}</Text>
                {showUsed ? <Text color={theme.dim}> {usedText}</Text> : null}
                {showReset ? <Text color={theme.muted}> · {reset}</Text> : null}
                {bar.stale ? <Text color={theme.dim}> · cached</Text> : null}
              </Text>
            </Box>
          );
        }) : (
          <Text color={theme.dim}>
            {providers === undefined
              ? "Loading usage…"
              : providers.length === 0
                ? "No installed agents; check /agents"
                : "No quota bars available right now."}
          </Text>
        )}
        {allBars.length > listRows ? (
          <Text color={theme.dim}>{listStart + 1}–{listStart + visibleBars.length} of {allBars.length}</Text>
        ) : null}
      </Box>

      {errors.length ? (
        <Box flexDirection="column" marginTop={1}>
          {errors.slice(0, 2).map(item => (
            <Text key={item.agent} color={theme.dim} wrap="truncate-end">
              {agentLabel(item.agent)}: {item.error}{item.limits ? " (showing cached reading)" : ""}
            </Text>
          ))}
        </Box>
      ) : null}
    </PanelFrame>
  );
}
