import { Box, Text } from "ink";
import { Dialog } from "../ui/primitives/Dialog.js";
import { taskAccounting } from "../core/task-execution.js";
import { agentLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import type { Route, Session, UsageDisplayConfig } from "../shared/types.js";
import {
  flattenUsageBars,
  formatCompactReset,
  selectUsageBars,
  type AgentUsage,
  type UsageBarEntry,
} from "../integrations/usage.js";
import { menuWindow } from "./conversation-menu-utils.js";

export type UsageMenuItem =
  | { kind: "mode"; mode: "smart" | "off" }
  | { kind: "bar"; bar: UsageBarEntry };

export function usageMenuItems(providers?: readonly AgentUsage[]): UsageMenuItem[] {
  return [
    { kind: "mode", mode: "smart" },
    { kind: "mode", mode: "off" },
    ...flattenUsageBars(providers).map(bar => ({ kind: "bar" as const, bar })),
  ];
}

function buildAccountingLines(session?: Session): string[] {
  if (!session) return ["No active conversation."];
  const attempts = session.attempts ?? [];
  const compactions = session.compactions ?? [];
  const generations = session.checkpointGenerations ?? [];
  const controls = session.controlDecisions ?? [];
  if (!attempts.length && !session.turns.length && !compactions.length && !generations.length && !controls.length) {
    return ["No recorded attempts or context actions yet."];
  }
  const accounting = taskAccounting(session);
  const sumTokens = (key: "input_tokens" | "cached_input_tokens" | "cache_write_input_tokens" | "output_tokens") =>
    attempts.reduce((sum, attempt) => sum + ((attempt.knownUsage ?? attempt.usage)?.[key] ?? 0), 0);
  const failed = attempts.filter(attempt => attempt.status === "failed").length;
  const cancelled = attempts.filter(attempt => attempt.status === "cancelled").length;
  const lines: string[] = [
    "API list-price estimates only — not subscription quota.",
    `Attempts: ${accounting.attempts} (${failed} failed · ${cancelled} cancelled) · ${(accounting.durationMs / 1000).toFixed(1)}s`,
    `Known subtotal: ~$${accounting.knownSubtotalUsd.toFixed(4)} · Full cost: ${accounting.complete ? `~$${accounting.totalUsd!.toFixed(4)}` : "unknown"}`,
    `Tokens: ${sumTokens("input_tokens")} in (${sumTokens("cached_input_tokens")} cached, ${sumTokens("cache_write_input_tokens")} write) · ${sumTokens("output_tokens")} out`,
  ];
  if (session.activeTask?.id) {
    const task = taskAccounting(session, session.activeTask.id);
    lines.push(`Active task: ${task.attempts} attempts · ~$${task.knownSubtotalUsd.toFixed(4)} · full ${task.complete ? `~$${task.totalUsd!.toFixed(4)}` : "unknown"}`);
  }
  if (!attempts.length && session.turns.length) {
    lines.push("Legacy turns lack an attempt ledger; full cost is unknown.");
  }
  const vexCalls = controls.filter(item => item.source === "vex");
  const vexReq = vexCalls.reduce((sum, item) => sum + (item.requests ?? 1), 0);
  const vexFail = vexCalls.filter(item => item.failed).length;
  const vexSec = (vexCalls.reduce((sum, item) => sum + item.durationMs, 0) / 1000).toFixed(1);
  lines.push(`Vex routing: ${vexReq} calls (${vexFail} failed) · ${vexSec}s · token cost unavailable`);
  if (compactions.length) {
    const ok = compactions.filter(item => item.outcome === "completed").length;
    lines.push(`Compactions: ${compactions.length} (${ok} ok) · full cost ${compactions.every(item => item.estimatedCostUsd !== undefined && item.usageComplete !== false) ? "known" : "unknown"}`);
  }
  if (generations.length) {
    const valid = generations.filter(item => item.outcome === "valid").length;
    lines.push(`Checkpoints: ${generations.length} (${valid} valid) · full cost ${generations.every(item => item.estimatedCostUsd !== undefined) ? "known" : "unknown"}`);
  }
  return lines;
}

export function UsageMenu({
  providers,
  display,
  activeRoute,
  session,
  tab = "quota",
  selectedIndex,
  width = 80,
  maxVisible = 8,
}: {
  providers?: AgentUsage[];
  display?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
  session?: Session;
  tab?: "quota" | "accounting";
  selectedIndex: number;
  width?: number;
  maxVisible?: number;
}) {
  const theme = useTheme();
  const mode = display?.mode ?? "smart";
  const items = usageMenuItems(providers);
  const allBars = flattenUsageBars(providers);
  const smartKeys = new Set(
    selectUsageBars(providers, { display: { mode: "smart" }, activeRoute }).bars.map(bar => bar.key),
  );
  const pinnedSet = new Set(display?.pinned ?? []);
  const errors = (providers ?? []).filter(item => !!item.error && !item.limits);

  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, items.length - 1)));
  const { start, end } = menuWindow(items.length, clampedIndex, maxVisible);
  const visible = items.slice(start, end);
  const innerWidth = Math.max(24, width - 4);
  const nameColWidth = Math.min(18, Math.max(10, ...allBars.map(bar => `${bar.groupLabel} ${bar.shortLabel}`.length)));
  const barWidth = innerWidth >= 56 ? 14 : innerWidth >= 42 ? 10 : 0;
  const showReset = innerWidth >= 50;

  const modeSummary = tab === "accounting"
    ? "Session accounting"
    : mode === "off"
      ? "Off"
      : mode === "pinned"
        ? `Pinned (${pinnedSet.size})`
        : "Smart";

  const accountingLines = tab === "accounting" ? buildAccountingLines(session) : [];

  return (
    <Dialog
      title="◈ Usage"
      subtitle={`· ${modeSummary}`}
      tone="focus"
      width={width}
      showClose
      divider
      footer={
        innerWidth < 48
          ? "Tab view · Esc close"
          : tab === "accounting"
            ? "Tab quota view · Esc close"
            : width < 66
              ? "↑/↓ · Enter · Tab acct · Esc close"
              : "↑/↓ move · Enter select/toggle · Tab accounting · Esc close"
      }
    >
      {session ? (
        <Box gap={2} width={innerWidth}>
          <Text color={tab === "quota" ? theme.focus : theme.muted} bold={tab === "quota"}>
            {tab === "quota" ? "[Quota]" : " Quota "}
          </Text>
          <Text color={tab === "accounting" ? theme.focus : theme.muted} bold={tab === "accounting"}>
            {tab === "accounting" ? "[Accounting]" : " Accounting "}
          </Text>
        </Box>
      ) : null}

      {tab === "accounting" ? (
        accountingLines.slice(0, Math.max(3, maxVisible)).map((line, idx) => (
          <Text key={idx} color={idx === 0 ? theme.dim : theme.foreground} wrap="truncate-end">
            {line}
          </Text>
        ))
      ) : (
        <>
          {visible.map((item, offset) => {
            const index = start + offset;
            const selected = index === clampedIndex;
            if (item.kind === "mode") {
              const active = mode === item.mode;
              const label = item.mode === "smart" ? "Smart" : "Off  ";
              const desc = item.mode === "smart"
                ? "Follow active convo + low quotas (<25%), fits available space"
                : "Hide usage dock";
              return (
                <Box key={item.mode} width={innerWidth} overflowX="hidden">
                  <Text wrap="truncate-end">
                    <Text color={selected ? theme.secondary : theme.dim}>{selected ? "❯ " : "  "}</Text>
                    <Text color={active ? theme.success : theme.dim}>{active ? "●" : "○"}</Text>
                    {" "}
                    <Text color={selected ? theme.primary : active ? undefined : theme.muted} bold={selected || active}>
                      {label}
                    </Text>
                    <Text color={theme.dim}>  {desc}</Text>
                  </Text>
                </Box>
              );
            }

            const { bar } = item;
            const isPinned = pinnedSet.has(bar.key);
            const isSmart = smartKeys.has(bar.key);
            const marker = mode === "pinned"
              ? isPinned ? "[✓]" : "[ ]"
              : mode === "smart"
                ? isSmart ? "[★]" : "[ ]"
                : "[ ]";
            const markerColor = mode === "pinned"
              ? isPinned ? theme.success : theme.dim
              : mode === "smart" && isSmart ? theme.secondary : theme.dim;
            const barColor = bar.remainingPercent < 10 ? theme.error : bar.remainingPercent < 25 ? theme.warning : theme.success;
            const name = `${bar.groupLabel} ${bar.shortLabel}`.padEnd(nameColWidth);
            const pctText = `${String(Math.round(bar.remainingPercent)).padStart(3)}% left`;
            const reset = showReset ? formatCompactReset(bar.window) : undefined;
            const blocks = barWidth > 0 ? Math.round((bar.remainingPercent / 100) * barWidth) : 0;
            const empty = Math.max(0, barWidth - blocks);

            return (
              <Box key={bar.key} width={innerWidth} overflowX="hidden">
                <Text wrap="truncate-end">
                  <Text color={selected ? theme.secondary : theme.dim}>{selected ? "❯ " : "  "}</Text>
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
                  {reset ? <Text color={theme.muted}> · {reset}</Text> : null}
                </Text>
              </Box>
            );
          })}

          {!allBars.length ? (
            <Text color={theme.dim} wrap="truncate-end">
              {providers === undefined
                ? "Loading usage…"
                : providers.length === 0
                  ? "No installed agents; check /agents"
                  : "No quota bars available right now."}
            </Text>
          ) : null}
          {errors.map(item => (
            <Text key={item.agent} color={theme.dim} wrap="truncate-end">
              {agentLabel(item.agent)}: {item.error}
            </Text>
          ))}
          {items.length > maxVisible ? (
            <Text color={theme.dim}>{start + 1}–{end} of {items.length}</Text>
          ) : null}
        </>
      )}
    </Dialog>
  );
}
