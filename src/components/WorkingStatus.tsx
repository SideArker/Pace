import { useContext } from "react";
import { Box, Text, useStdout } from "ink";
import { ColorSchemeContext, supportsAnimation, useTheme } from "../shared/colors.js";
import type { AcpConnectionState } from "../shared/acp-contracts.js";
import { sanitizeTerminalOutput, type LiveTaskItem } from "../ui/features/live-tasks.js";
import { menuWindow } from "./conversation-menu-utils.js";
import { useAnimationClock } from "./animation-tick.js";

const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function WorkSpinner({ tick }: { tick?: number }) {
  const theme = useTheme();
  const scheme = useContext(ColorSchemeContext);
  const { stdout } = useStdout();
  const moving = supportsAnimation(stdout, process.env, scheme);
  const clock = useAnimationClock(moving && tick === undefined);
  const frame = tick !== undefined ? tick : clock.nowMs > 0 ? Math.floor(clock.nowMs / 80) : clock.tick;
  return <Text color={theme.secondary}>{moving ? spinner[frame % spinner.length] : "•"}</Text>;
}

export function ColorSweep({ text, tick, animated }: { text: string; tick?: number; animated?: boolean }) {
  const theme = useTheme();
  const scheme = useContext(ColorSchemeContext);
  const { stdout } = useStdout();
  const moving = animated ?? supportsAnimation(stdout, process.env, scheme);
  const clock = useAnimationClock(moving && tick === undefined);
  if (!moving) return <Text bold>{text}</Text>;
  const letters = [...text];
  const positions = letters.flatMap((letter, index) => /\s/.test(letter) ? [] : [index]);
  const frame = tick !== undefined ? tick : clock.nowMs > 0 ? Math.floor(clock.nowMs / 45) : clock.tick;
  const step = frame % (positions.length + 4);
  const primary = positions[step];
  const secondary = positions[step - 1];
  return <Text bold>{letters.map((letter, index) => <Text key={index}
    color={index === primary ? theme.primary : index === secondary ? theme.secondary : theme.dim}>{letter}</Text>)}</Text>;
}

function ElapsedText({ startMs, fallbackNowMs, live }: { startMs: number; fallbackNowMs: number; live: boolean }) {
  const clock = useAnimationClock(live);
  const nowMs = live && clock.nowMs > 0 ? clock.nowMs : fallbackNowMs;
  const elapsedSeconds = Math.floor(Math.max(0, nowMs - startMs) / 1000);
  return <>{formatElapsedSeconds(elapsedSeconds)}</>;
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

export type WorkingStatusViewProps = {
  busy: boolean;
  status: string;
  runningCount: number;
  backgroundTurns?: number;
  shellJobs: number;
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
  maxHeight?: number;
  now?: number;
};

/** Compute shared WorkingStatus presentation and bounded visible slice for rendering and keyboard gating. */
export function resolveWorkingStatusView({
  busy,
  status,
  runningCount,
  backgroundTurns = 0,
  shellJobs,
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
  maxHeight,
  now,
}: WorkingStatusViewProps) {
  const tasks = liveTasks ?? [];
  const recoveryText = recoveryBannerText(connectionState);
  const bgTurns = backgroundTurns || (!busy ? runningCount : 0);
  const active = !(!busy && !runningCount && !bgTurns && !shellJobs && !tasks.length && !recoveryText);
  const visible = active && (maxHeight === undefined || maxHeight > 0);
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
  const showAction = liveTasks !== undefined
    ? (busy || tasks.length > 0 || bgTurns > 0 || !!recoveryText)
    : (!busy || !hasActivity || actionable || tasks.length > 0 || expanded);
  const onlyShellTasks = tasks.length > 0 && tasks.every(task => task.entityKind === "pace_shell");
  const showShellJobsSuffix = shellJobs > 0 && !(!busy && !expanded && onlyShellTasks);
  const startMs = primary?.startedAt ?? waitingSince;
  const elapsedSeconds = startMs === undefined ? undefined : Math.floor(Math.max(0, currentTime - startMs) / 1000);
  const elapsedLabel = elapsedSeconds === undefined ? "" : formatElapsedSeconds(elapsedSeconds);
  const visibleAction = elapsedLabel ? `${action} · ${elapsedLabel}` : action;
  const showStatusSummary = liveTasks !== undefined && (tasks.length > 0 || busy || shellJobs > 0 || bgTurns > 0);
  const showDetailsToggle = liveTasks !== undefined && tasks.some(task =>
    tasks.length > 1 || task.detailLines.length > 0 || task.capabilities.canStopTask || task.entityKind === "acp_subagent",
  );
  const runningTaskCount = tasks.filter(t => t.status === "running").length;
  const nonRunningConnection =
    connectionState === "waiting_for_user" ||
    connectionState === "interrupted" ||
    connectionState === "disconnected" ||
    connectionState === "stalled" ||
    connectionState === "reconnecting";
  const activeCount = runningTaskCount + (busy && tasks.length === 0 && !nonRunningConnection ? 1 : 0);
  const statusSummaryLabel = runningTaskCount > 0 || (busy && tasks.length === 0 && !nonRunningConnection)
    ? `${activeCount} running`
    : connectionState === "waiting_for_user"
      ? "waiting for input"
      : connectionState === "interrupted"
        ? `${tasks.length || 1} interrupted`
        : connectionState === "disconnected"
          ? `${tasks.length || 1} disconnected`
          : connectionState === "stalled"
            ? `${tasks.length || 1} stalled`
            : connectionState === "reconnecting"
              ? "reconnecting"
              : tasks.length > 0
                ? `${tasks.length} tracked`
                : bgTurns > 0
                  ? `${bgTurns} bg`
                  : "idle";
  const bgSuffix = bgTurns > 0 && statusSummaryLabel !== `${bgTurns} bg` ? ` · ${bgTurns} bg` : "";
  const rightSummary = `${statusSummaryLabel}${bgSuffix}${showDetailsToggle ? ` ${expanded ? "▾ · F6 close" : "▸ · F6 inspect"}` : ""}`;
  const resolvedSelectedIndex = selectedTaskKey !== undefined
    ? tasks.findIndex(item => item.key === selectedTaskKey)
    : (tasks.length ? Math.min(Math.max(0, selectedTaskIndex), tasks.length - 1) : -1);
  const summaryRows = (showAction || shellJobs || showDetailsToggle ? 1 : 0) + (recoveryText ? 1 : 0);
  const expandedBoxBudget = expanded && maxHeight !== undefined ? maxHeight - summaryRows : undefined;
  const renderExpandedBox = visible && expanded && (expandedBoxBudget === undefined || expandedBoxBudget >= 4);
  const renderExpandedCompact = visible && expanded && expandedBoxBudget !== undefined && expandedBoxBudget >= 2 && expandedBoxBudget < 4;
  const expandedVisible = renderExpandedBox || renderExpandedCompact;
  const showExpandedFooter = expandedBoxBudget === undefined || expandedBoxBudget >= 5;
  const innerBudget = expandedBoxBudget !== undefined
    ? renderExpandedBox
      ? Math.max(1, expandedBoxBudget - 2 - (showExpandedFooter ? 1 : 0))
      : Math.max(1, expandedBoxBudget)
    : undefined;
  const maxVisibleTasks = innerBudget === undefined
    ? 4
    : Math.min(4, innerBudget <= 1 ? 1 : tasks.length <= innerBudget ? tasks.length : Math.max(1, innerBudget - 1));
  const { start, end } = menuWindow(tasks.length, Math.max(0, resolvedSelectedIndex), maxVisibleTasks);
  const visibleTasks = expandedVisible ? tasks.slice(start, end) : [];
  const hiddenTasks = expandedVisible ? Math.max(0, tasks.length - visibleTasks.length) : 0;
  const showOverflowRow = hiddenTasks > 0 && (innerBudget === undefined || innerBudget > visibleTasks.length);
  let remainingDetailLines = innerBudget === undefined
    ? Number.MAX_SAFE_INTEGER
    : Math.max(0, innerBudget - Math.max(1, visibleTasks.length) - (showOverflowRow ? 1 : 0));
  const allocatedDetailCounts = visibleTasks.map(() => 0);
  if (remainingDetailLines > 0 && visibleTasks.length > 0) {
    const selectedVisibleIdx = visibleTasks.findIndex((_, idx) => start + idx === resolvedSelectedIndex);
    const order = selectedVisibleIdx >= 0
      ? [selectedVisibleIdx, ...visibleTasks.map((_, idx) => idx).filter(idx => idx !== selectedVisibleIdx)]
      : visibleTasks.map((_, idx) => idx);
    for (const idx of order) {
      if (remainingDetailLines <= 0) break;
      const take = Math.min(visibleTasks[idx]!.detailLines.length, remainingDetailLines);
      allocatedDetailCounts[idx] = take;
      remainingDetailLines -= take;
    }
  }
  const selectedItem = resolvedSelectedIndex >= 0 ? tasks[resolvedSelectedIndex] : undefined;
  const visiblySelectedTask = expandedVisible &&
    resolvedSelectedIndex >= start &&
    resolvedSelectedIndex < end &&
    (selectedTaskKey === undefined || visibleTasks[resolvedSelectedIndex - start]?.key === selectedTaskKey)
    ? visibleTasks[resolvedSelectedIndex - start]
    : undefined;
  const canStopSelected = focused && !!visiblySelectedTask?.capabilities.canStopTask;
  const collapsedExtraBudget = !expanded && maxHeight !== undefined ? Math.max(0, maxHeight - summaryRows) : undefined;
  const showUsageRow = visible && !expanded && busy && !!usage && (collapsedExtraBudget === undefined || collapsedExtraBudget >= 1);
  const showTipRow = visible && !expanded && busy && !!tip && (collapsedExtraBudget === undefined || collapsedExtraBudget >= (showUsageRow ? 2 : 1));

  return {
    visible,
    tasks,
    recoveryText,
    bgTurns,
    currentTime,
    action,
    actionable,
    moving,
    showAction,
    showShellJobsSuffix,
    elapsedLabel,
    visibleAction,
    showDetailsToggle,
    showStatusSummary,
    rightSummary,
    resolvedSelectedIndex,
    summaryRows,
    renderExpandedBox,
    renderExpandedCompact,
    expandedVisible,
    showExpandedFooter,
    start,
    end,
    visibleTasks,
    hiddenTasks,
    showOverflowRow,
    allocatedDetailCounts,
    visiblySelectedTask,
    canStopSelected,
    showUsageRow,
    showTipRow,
  };
}

export function WorkingStatus(props: WorkingStatusViewProps & { tick?: number }) {
  const { tick, status, busy, shellJobs, usage, tip, focused = false, selectedTaskKey, width } = props;
  const theme = useTheme();
  const view = resolveWorkingStatusView(props);
  if (!view.visible) return null;
  const {
    recoveryText,
    bgTurns,
    currentTime,
    action,
    moving,
    showAction,
    showShellJobsSuffix,
    elapsedLabel,
    showDetailsToggle,
    showStatusSummary,
    rightSummary,
    resolvedSelectedIndex,
    renderExpandedBox,
    renderExpandedCompact,
    showExpandedFooter,
    tasks,
    start,
    end,
    visibleTasks,
    hiddenTasks,
    showOverflowRow,
    allocatedDetailCounts,
    canStopSelected,
    showUsageRow,
    showTipRow,
  } = view;

  return (
    <Box flexDirection="column" flexShrink={0} width={width}>
      {showAction || shellJobs || showStatusSummary ? (
        <Box justifyContent={showStatusSummary ? "space-between" : "flex-start"} gap={1} width="100%">
          <Box gap={1} flexShrink={1} minWidth={0}>
            {showAction ? (
              <>
                <Box flexShrink={0}>
                  {moving ? <WorkSpinner tick={tick} /> : <Text color={recoveryText ? theme.warning : theme.accent}>{recoveryText ? "!" : "✦"}</Text>}
                </Box>
                <Box flexShrink={1} minWidth={0}>
                  <Text wrap="truncate-end">
                    <ColorSweep text={action} tick={tick} animated={moving ? undefined : false} />
                    {view.tasks[0]?.startedAt !== undefined || props.waitingSince !== undefined ? (
                      <>
                        {" · "}
                        <ElapsedText
                          startMs={(view.tasks[0]?.startedAt ?? props.waitingSince)!}
                          fallbackNowMs={currentTime}
                          live={moving && props.now === undefined}
                        />
                      </>
                    ) : null}
                  </Text>
                </Box>
              </>
            ) : null}
            {showShellJobsSuffix ? (
              <Box flexShrink={1} minWidth={0}>
                <Text color={theme.warning} wrap="truncate-end">{`· ⚡ ${shellJobs} Bash command${shellJobs === 1 ? "" : "s"} running`}</Text>
              </Box>
            ) : null}
          </Box>
          {showStatusSummary ? (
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
      {renderExpandedBox || renderExpandedCompact ? (
        <Box
          flexDirection="column"
          borderStyle={renderExpandedBox ? "round" : undefined}
          borderColor={renderExpandedBox ? (focused ? theme.focus : theme.border) : undefined}
          paddingX={renderExpandedBox ? 1 : 0}
        >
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
            const detailSlice = allocatedDetailCounts[idx] ? item.detailLines.slice(-allocatedDetailCounts[idx]!) : [];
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
                {detailSlice.map((detail, dIdx) => (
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
          {showOverflowRow ? <Text color={theme.dim} wrap="truncate">{`${start + 1}–${end} of ${tasks.length} (+${hiddenTasks} hidden)`}</Text> : null}
          {renderExpandedBox && showExpandedFooter ? (
            <Text color={theme.dim} wrap="truncate">
              {canStopSelected ? "Alt+X stop selected shell · " : ""}{focused ? "↑↓ navigate · Tab composer · " : ""}F6 close · Esc×2 cancel turn
            </Text>
          ) : null}
        </Box>
      ) : (
        <>
          {showUsageRow ? <Text color={theme.muted} wrap="truncate">{usage}</Text> : null}
          {showTipRow ? <Text color={theme.dim} wrap="truncate">Tip: {tip}</Text> : null}
        </>
      )}
    </Box>
  );
}
