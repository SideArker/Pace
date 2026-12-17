import { useContext } from "react";
import { Box, Text, useStdout } from "ink";
import { ColorSchemeContext, supportsAnimation, useTheme } from "../shared/colors.js";
import type { AcpConnectionState } from "../shared/acp-contracts.js";
import type { LiveTaskItem } from "../ui/features/live-tasks.js";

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

export function WorkingStatus({
  busy,
  status,
  runningCount,
  shellJobs,
  tick,
  usage,
  tip,
  hasActivity = false,
  waitingSince,
  liveTasks,
  connectionState,
  expanded = false,
  width,
  now,
}: {
  busy: boolean;
  status: string;
  runningCount: number;
  shellJobs: number;
  tick: number;
  usage?: string;
  tip?: string;
  hasActivity?: boolean;
  waitingSince?: number;
  liveTasks?: readonly LiveTaskItem[];
  connectionState?: AcpConnectionState;
  expanded?: boolean;
  width?: number;
  now?: number;
}) {
  const theme = useTheme();
  const currentTime = now ?? Date.now();

  if (liveTasks !== undefined) {
    const recoveryNotice = connectionState === "waiting_for_user" || connectionState === "stalled" || connectionState === "reconnecting"
      ? connectionState
      : undefined;
    if (!busy && !runningCount && !shellJobs && !liveTasks.length && !recoveryNotice) return null;

    const primary = liveTasks[0];
    const activeCount = Math.max(liveTasks.length, busy ? 1 : 0, runningCount);
    const primaryTitle = primary
      ? primary.title
      : busy
        ? workLabel(status)
        : runningCount
          ? `${runningCount} background turn${runningCount === 1 ? "" : "s"} running`
          : recoveryNotice === "stalled"
            ? "ACP connection stalled"
            : recoveryNotice === "reconnecting"
              ? "Reconnecting to ACP"
              : "Waiting for response";
    const startMs = primary?.startedAt ?? waitingSince;
    const elapsedSeconds = startMs === undefined ? undefined : Math.floor(Math.max(0, currentTime - startMs) / 1000);
    const elapsedText = elapsedSeconds === undefined ? "" : ` · ${formatElapsedSeconds(elapsedSeconds)}`;
    const actionable = /^(?:waiting\b|answer submitted\b|approval\b|question\b|failed\b|error\b|blocked\b)/i.test(primaryTitle) || !!recoveryNotice;
    const moving = (busy || liveTasks.length > 0) && !actionable;
    const rightSummary = `${activeCount} running ${expanded ? "▾" : "▸"} · ${(width ?? 80) < 64 ? "Alt+L" : expanded ? "Alt+L hide" : "Alt+L details"}`;
    const visibleTasks = liveTasks.slice(0, 4);
    const hiddenTasks = Math.max(0, liveTasks.length - visibleTasks.length);

    return (
      <Box flexDirection="column" flexShrink={0} width={width}>
        <Box justifyContent="space-between" gap={1} width="100%">
          <Box gap={1} flexShrink={1} minWidth={0}>
            <Box flexShrink={0}>
              {moving ? <WorkSpinner tick={tick} /> : <Text color={recoveryNotice ? theme.warning : theme.accent}>{recoveryNotice ? "!" : "✦"}</Text>}
            </Box>
            <Box flexShrink={1} minWidth={0}>
              <Text wrap="truncate-end">
                <ColorSweep text={`${primaryTitle}${elapsedText}`} tick={tick} animated={moving ? undefined : false} />
              </Text>
            </Box>
          </Box>
          <Box flexShrink={0} gap={1}>
            {shellJobs > 0 ? <Text color={theme.warning}>{`⚡ ${shellJobs} shell ·`}</Text> : null}
            <Text color={theme.muted}>{rightSummary}</Text>
          </Box>
        </Box>
        {recoveryNotice ? (
          <Text color={theme.warning} wrap="truncate">
            {recoveryNotice === "waiting_for_user"
              ? "Waiting for input or approval above · Esc×2 cancels turn"
              : recoveryNotice === "reconnecting"
                ? "Reconnecting ACP stream… Esc×2 cancels and resets turn"
                : "Connection stalled waiting for ACP response · Esc×2 to cancel"}
          </Text>
        ) : null}
        {expanded ? (
          <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} marginTop={0}>
            {visibleTasks.length ? visibleTasks.map(item => {
              const itemElapsed = formatElapsedSeconds(Math.floor(Math.max(0, currentTime - item.startedAt) / 1000));
              const badge = item.entityKind === "pace_shell" ? "SHELL" : item.entityKind === "acp_subagent" ? "SUBAGENT" : "ACP";
              const controlHint = item.capabilities.canStopTask
                ? "Pace-owned · stoppable"
                : "read-only · Esc×2 cancel turn";
              return (
                <Box key={item.key} flexDirection="column">
                  <Box justifyContent="space-between" gap={1} width="100%">
                    <Box gap={1} flexShrink={1} minWidth={0}>
                      <Box flexShrink={0}>
                        <Text color={item.status === "running" ? theme.accent : theme.warning} bold>[{badge}]</Text>
                      </Box>
                      <Box flexShrink={1} minWidth={0}>
                        <Text color={theme.foreground} wrap="truncate-end">{item.title}</Text>
                      </Box>
                      <Box flexShrink={0}>
                        <Text color={theme.muted}>· {itemElapsed}</Text>
                      </Box>
                    </Box>
                    <Box flexShrink={0} marginLeft={1}>
                      <Text color={theme.dim} wrap="truncate">{controlHint}</Text>
                    </Box>
                  </Box>
                  {item.detailLines.map((detail, idx) => (
                    <Text key={`${item.key}-d-${idx}`} color={theme.muted} dimColor wrap="truncate-end">
                      {"  "}{detail}
                    </Text>
                  ))}
                </Box>
              );
            }) : (
              <Text color={theme.muted} wrap="truncate">
                {busy ? `${workLabel(status)}${elapsedText} · Esc×2 cancels turn` : `${runningCount} background turn${runningCount === 1 ? "" : "s"} active`}
              </Text>
            )}
            {hiddenTasks > 0 ? <Text color={theme.dim}>+{hiddenTasks} more running</Text> : null}
            <Text color={theme.dim} wrap="truncate">Esc collapse · Alt+L toggle · Esc×2 cancel active turn</Text>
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

  if (!busy && !runningCount && !shellJobs) return null;
  const action = busy ? workLabel(status) : runningCount
    ? `${runningCount} background turn${runningCount === 1 ? "" : "s"} running` : "Ready";
  const actionable = /^(?:waiting\b|answer submitted\b|approval\b|question\b|failed\b|error\b|blocked\b)/i.test(action);
  const moving = busy && !actionable;
  const showAction = !busy || !hasActivity || actionable;
  const elapsed = waitingSince === undefined ? undefined : Math.floor(Math.max(0, currentTime - waitingSince) / 1000);
  const elapsedLabel = elapsed === undefined ? "" : formatElapsedSeconds(elapsed);
  const visibleAction = elapsedLabel ? `${action} · ${elapsedLabel}` : action;
  return <Box flexDirection="column" flexShrink={0}>
    {showAction || shellJobs ? <Box gap={1}>
      {showAction ? <>
        {moving ? <WorkSpinner tick={tick} /> : null}
        <Text wrap="truncate-end"><ColorSweep text={visibleAction} tick={tick} animated={moving ? undefined : false} /></Text>
      </> : null}
      {shellJobs ? <Text color={theme.warning}>· ⚡ {shellJobs} Bash command{shellJobs === 1 ? "" : "s"} running</Text> : null}
    </Box> : null}
    {busy && usage ? <Text color={theme.muted} wrap="truncate">{usage}</Text> : null}
    {busy && tip ? <Text color={theme.dim} wrap="truncate">Tip: {tip}</Text> : null}
  </Box>;
}
