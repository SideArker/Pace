import { useContext } from "react";
import { Box, Text, useStdout } from "ink";
import { ColorSchemeContext, supportsAnimation, useTheme } from "../shared/colors.js";
import type { AcpConnectionState } from "../shared/acp-contracts.js";
import { sanitizeTerminalOutput, type LiveTaskItem } from "../ui/features/live-tasks.js";
import { menuWindow } from "./conversation-menu-utils.js";

const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function WorkSpinner({ tick }: { tick: number }) {
  const theme = useTheme();
  const scheme = useContext(ColorSchemeContext);
  const { stdout } = useStdout();
  return <Text color={theme.secondary}>{supportsAnimation(stdout, process.env, scheme) ? spinner[tick % spinner.length] : "•"}</Text>;
}

export function ColorSweep({ text, tick, animated }: { text: string; tick: number; animated?: boolean }) {
  const theme = useTheme();
  const scheme = useContext(ColorSchemeContext);
  const { stdout } = useStdout();
  const moving = animated ?? supportsAnimation(stdout, process.env, scheme);
  if (!moving) return <Text bold>{text}</Text>;
  const letters = [...text];
  const positions = letters.flatMap((letter, index) => /\s/.test(letter) ? [] : [index]);
  const step = tick % (positions.length + 4);
  const primary = positions[step];
  const secondary = positions[step - 1];
  return <Text bold>{letters.map((letter, index) => <Text key={index}
    color={index === primary ? theme.primary : index === secondary ? theme.secondary : theme.dim}>{letter}</Text>)}</Text>;
}

export function workLabel(status: string): string {
  return status.trim() && !/^working(?:…|\.\.\.)?$/i.test(status.trim()) ? status : "Working";
}

export function formatElapsedSeconds(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function recoveryBannerText(state: AcpConnectionState | undefined): string | undefined {
  switch (state) {
    case "waiting_for_user":
      return "Waiting for input or approval above · Esc×2 cancels turn";
    case "reconnecting":
      return "Reconnecting ACP stream… Esc×2 cancels and resets turn";
    case "stalled":
      return "Connection stalled waiting for ACP response · Esc×2 to cancel";
    case "interrupted":
      return "Stream interrupted (outcome unknown) · use /retry to continue";
    case "disconnected":
      return "ACP disconnected · reconnect or use /retry to continue";
    default:
      return undefined;
  }
}

export function WorkingStatus({
  busy,
  status,
  runningCount,
  backgroundTurns = 0,
  shellJobs,
  tick,
  usage,
  tip,
  hasActivity = false,
  waitingSince,
  liveTasks,
  connectionState,
  expanded = false,
  focused = false,
  selectedTaskIndex = 0,
  selectedTaskKey,
  width,
  now,
}: {
  busy: boolean;
  status: string;
  runningCount: number;
  backgroundTurns?: number;
  shellJobs: number;
  tick: number;
  usage?: string;
  tip?: string;
  hasActivity?: boolean;
  waitingSince?: number;
  liveTasks?: readonly LiveTaskItem[];
  connectionState?: AcpConnectionState;
  expanded?: boolean;
  focused?: boolean;
  selectedTaskIndex?: number;
  selectedTaskKey?: string;
  width?: number;
  now?: number;
}) {
  const theme = useTheme();
  const tasks = liveTasks ?? [];
  const recoveryText = recoveryBannerText(connectionState);
  const bgTurns = backgroundTurns || (!busy ? runningCount : 0);
  if (!busy && !runningCount && !bgTurns && !shellJobs && !tasks.length && !recoveryText) return null;

  const currentTime = now ?? Date.now();
  const primary = tasks[0];
  const action = primary
    ? sanitizeTerminalOutput(primary.title)
    : busy
      ? workLabel(status)
      : bgTurns
        ? `${bgTurns} background turn${bgTurns === 1 ? "" : "s"} running`
        : shellJobs
          ? "Ready"
          : recoveryText ?? "Ready";
  const actionable = /^(?:waiting\b|answer submitted\b|approval\b|question\b|failed\b|error\b|blocked\b)/i.test(action) || !!recoveryText;
  const moving = (busy || tasks.some(t => t.status === "running")) && !actionable;
  const showAction = !busy || !hasActivity || actionable || tasks.length > 0 || expanded;
  const startMs = primary?.startedAt ?? waitingSince;
  const elapsedSeconds = startMs === undefined ? undefined : Math.floor(Math.max(0, currentTime - startMs) / 1000);
  const elapsedLabel = elapsedSeconds === undefined ? "" : formatElapsedSeconds(elapsedSeconds);
  const visibleAction = elapsedLabel ? `${action} · ${elapsedLabel}` : action;
  const showDetailsToggle = liveTasks !== undefined && (tasks.length > 0 || busy || expanded || shellJobs > 0 || bgTurns > 0);
  const activeCount = tasks.length + (busy && tasks.length === 0 ? 1 : 0);
  const rightSummary = `${activeCount} running${bgTurns > 0 ? ` · ${bgTurns} bg` : ""} ${expanded ? "▾" : "▸"} · ${(width ?? 80) < 64 ? "Alt+L" : expanded ? "Alt+L hide" : "Alt+L details"}`;
  const resolvedSelectedIndex = selectedTaskKey !== undefined
    ? tasks.findIndex(item => item.key === selectedTaskKey)
    : (tasks.length ? Math.min(Math.max(0, selectedTaskIndex), tasks.length - 1) : -1);
  const { start, end } = menuWindow(tasks.length, Math.max(0, resolvedSelectedIndex), 4);
  const visibleTasks = tasks.slice(start, end);
  const hiddenTasks = Math.max(0, tasks.length - visibleTasks.length);
  const selectedItem = resolvedSelectedIndex >= 0 ? tasks[resolvedSelectedIndex] : undefined;
  const canStopSelected = focused && !!selectedItem?.capabilities.canStopTask;

  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      {showAction || shellJobs || showDetailsToggle ? (
        <Box justifyContent={showDetailsToggle ? "space-between" : "flex-start"} gap={1} width="100%">
          <Box gap={1} flexShrink={1} minWidth={0}>
            {showAction ? (
              <>
                <Box flexShrink={0}>
                  {moving ? <WorkSpinner tick={tick} /> : <Text color={recoveryText ? theme.warning : theme.accent}>{recoveryText ? "!" : "✦"}</Text>}
                </Box>
                <Box flexShrink={1} minWidth={0}>
                  <Text wrap="truncate-end">
                    <ColorSweep text={visibleAction} tick={tick} animated={moving ? undefined : false} />
                  </Text>
                </Box>
              </>
            ) : null}
            {shellJobs > 0 ? (
              <Box flexShrink={1} minWidth={0}>
                <Text color={theme.warning} wrap="truncate-end">{`· ⚡ ${shellJobs} Bash command${shellJobs === 1 ? "" : "s"} running`}</Text>
              </Box>
            ) : null}
          </Box>
          {showDetailsToggle ? (
            <Box flexShrink={0}>
              <Text color={theme.muted}>{rightSummary}</Text>
            </Box>
          ) : null}
        </Box>
      ) : null}
      {recoveryText ? (
        <Text color={theme.warning} wrap="truncate">
          {recoveryText}
        </Text>
      ) : null}
      {expanded ? (
        <Box flexDirection="column" borderStyle="round" borderColor={focused ? theme.focus : theme.border} paddingX={1}>
          {visibleTasks.length ? visibleTasks.map((item, idx) => {
            const globalIdx = start + idx;
            const itemElapsed = item.startedAt === undefined
              ? undefined
              : formatElapsedSeconds(Math.floor(Math.max(0, currentTime - item.startedAt) / 1000));
            const badge = item.entityKind === "pace_shell" ? "SHELL" : item.entityKind === "acp_subagent" ? "SUBAGENT" : "ACP";
            const selected = globalIdx === resolvedSelectedIndex;
            const showCursor = selected && (focused || selectedTaskKey === undefined);
            const controlHint = item.capabilities.canStopTask
              ? (selected && focused ? "Pace-owned · Alt+X stop" : "Pace-owned · stoppable")
              : `${item.status === "running" ? "read-only" : item.status} · Esc×2 cancel turn`;
            return (
              <Box key={item.key} flexDirection="column">
                <Box justifyContent="space-between" gap={1} width="100%">
                  <Box gap={1} flexShrink={1} minWidth={0}>
                    <Box flexShrink={0}>
                      <Text color={selected && focused ? theme.focus : item.status === "running" ? theme.accent : theme.warning} bold>
                        {showCursor ? "▶ " : ""}[{badge}]
                      </Text>
                    </Box>
                    <Box flexShrink={1} minWidth={0}>
                      <Text color={selected && focused ? theme.primary : theme.foreground} bold={selected && focused} wrap="truncate-end">{item.title}</Text>
                    </Box>
                    {itemElapsed ? (
                      <Box flexShrink={0}>
                        <Text color={theme.muted}>· {itemElapsed}</Text>
                      </Box>
                    ) : null}
                  </Box>
                  <Box flexShrink={0} marginLeft={1}>
                    <Text color={item.capabilities.canStopTask ? theme.warning : theme.dim} wrap="truncate">{controlHint}</Text>
                  </Box>
                </Box>
                {item.detailLines.map((detail, dIdx) => (
                  <Text key={`${item.key}-d-${dIdx}`} color={theme.muted} dimColor wrap="truncate-end">
                    {"  "}{detail}
                  </Text>
                ))}
              </Box>
            );
          }) : (
            <Text color={theme.muted} wrap="truncate">
              {busy ? `${workLabel(status)}${elapsedLabel ? ` · ${elapsedLabel}` : ""} · Esc×2 cancels turn` : `${bgTurns} background turn${bgTurns === 1 ? "" : "s"} active`}
            </Text>
          )}
          {hiddenTasks > 0 ? <Text color={theme.dim}>{`${start + 1}–${end} of ${tasks.length} (+${hiddenTasks} hidden)`}</Text> : null}
          <Text color={theme.dim} wrap="truncate">
            {canStopSelected ? "Alt+X stop selected shell · " : ""}{focused ? "↑↓ navigate · Tab composer · " : ""}Esc collapse · Alt+L toggle · Esc×2 cancel turn
          </Text>
        </Box>
      ) : (
        <>
          {busy && usage ? <Text color={theme.muted} wrap="truncate">{usage}</Text> : null}
          {busy && tip ? <Text color={theme.dim} wrap="truncate">Tip: {tip}</Text> : null}
        </>
      )}
    </Box>
  );
}
