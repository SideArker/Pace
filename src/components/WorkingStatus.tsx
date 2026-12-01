import { useContext } from "react";
import { Box, Text, useStdout } from "ink";
import { ColorSchemeContext, supportsAnimation, useTheme } from "../shared/colors.js";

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

export function WorkingStatus({ busy, status, runningCount, shellJobs, tick, usage, tip, hasActivity = false, waitingSince }: {
  busy: boolean; status: string; runningCount: number; shellJobs: number; tick: number;
  usage?: string; tip?: string; hasActivity?: boolean; waitingSince?: number;
}) {
  const theme = useTheme();
  if (!busy && !runningCount && !shellJobs) return null;
  const action = busy ? workLabel(status) : runningCount
    ? `${runningCount} background turn${runningCount === 1 ? "" : "s"} running` : "Ready";
  const actionable = /^(?:waiting\b|answer submitted\b|approval\b|question\b|failed\b|error\b|blocked\b)/i.test(action);
  const moving = busy && !actionable;
  const showAction = !busy || !hasActivity || actionable;
  const elapsed = waitingSince === undefined ? undefined : Math.floor(Math.max(0, Date.now() - waitingSince) / 1000);
  const elapsedLabel = elapsed === undefined ? "" : elapsed < 60 ? `${elapsed}s`
    : `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, "0")}s`;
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
