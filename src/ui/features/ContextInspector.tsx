import { Box, Text } from "ink";
import { contextPercent, measuredContext } from "../../core/context.js";
import { agentLabel } from "../../shared/agents.js";
import type { Session } from "../../shared/types.js";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../input/index.js";
import { Dialog, Divider, KeyHint, StatusBadge } from "../primitives/index.js";
import { useTheme } from "../theme/tokens.js";

function gaugeBar(percent: number | undefined, width: number): string {
  const safe = Math.max(6, Math.min(24, width));
  if (percent === undefined) return "░".repeat(safe);
  const filled = Math.max(0, Math.min(safe, Math.round((percent / 100) * safe)));
  return `${"█".repeat(filled)}${"░".repeat(safe - filled)}`;
}

export function ContextInspector({
  session,
  busy = false,
  width,
  onClose,
  onCompact,
}: {
  session: Session;
  busy?: boolean;
  width: number;
  onClose: () => void;
  onCompact?: () => void;
}) {
  const theme = useTheme();
  const reading = measuredContext(session);
  const percent = contextPercent(reading);
  const canCompact = Boolean(session.threadId && !busy && onCompact);
  const freshOnNextTurn = Boolean(
    session.checkpoint?.threadId === session.threadId &&
      session.turns.some(turn => turn.at === session.checkpoint?.sourceTurnAt),
  );

  useFocusScope("modal", true);
  useScopedInput(
    (input, key) => {
      if (matchesKeybinding("modal.close", input, key) || matchesKeybinding("context.inspect", input, key)) {
        onClose();
        return true;
      }
      if ((input.toLowerCase() === "c" || key.return) && canCompact) {
        onClose();
        onCompact?.();
        return true;
      }
      return true;
    },
    { scope: "modal", trap: true, priority: 110 },
  );

  const innerWidth = Math.max(24, width - 4);
  const barColor = percent === undefined ? theme.dim : percent >= 90 ? theme.error : percent >= 75 ? theme.warning : theme.success;

  return (
    <Dialog
      title="Context Window"
      subtitle={`· ${agentLabel(session.route.agent)}${session.route.model ? ` ${session.route.model}` : ""}`}
      tone="focus"
      width={width}
      showClose
      divider={innerWidth >= 24}
      footer={
        <Box gap={2} flexWrap="nowrap" overflowX="hidden">
          {canCompact ? <KeyHint keys="c / Enter" label="Compact" active /> : null}
          <KeyHint keys="Esc" label="Close" />
        </Box>
      }
    >
      <Box justifyContent="space-between" width={innerWidth} gap={1}>
        <Text color={theme.muted} wrap="truncate-end">Occupancy</Text>
        {reading && percent !== undefined ? (
          <StatusBadge label={`${percent}%`} tone={percent >= 90 ? "error" : percent >= 75 ? "warning" : "success"} />
        ) : (
          <StatusBadge label="Unknown" tone="muted" />
        )}
      </Box>
      <Box width={innerWidth} gap={1}>
        <Text color={barColor}>{gaugeBar(percent, Math.min(20, Math.max(8, innerWidth - 26)))}</Text>
        <Text color={reading ? theme.foreground : theme.dim} wrap="truncate-end">
          {reading && percent !== undefined
            ? `${reading.tokens.toLocaleString()} / ${reading.windowTokens.toLocaleString()} tokens`
            : "Not reported for this thread/model"}
        </Text>
      </Box>
      <Divider width={innerWidth} />
      <Box justifyContent="space-between" width={innerWidth} gap={2}>
        <Text color={theme.muted}>Thread</Text>
        <Text color={theme.foreground} wrap="truncate-end">
          {session.threadId ? session.threadId.slice(0, 24) : "None (starts on next turn)"}
        </Text>
      </Box>
      {session.threadId ? (
        <Box justifyContent="space-between" width={innerWidth} gap={2}>
          <Text color={theme.muted}>Next turn</Text>
          <Text color={theme.foreground} wrap="truncate-end">
            {freshOnNextTurn ? "Fresh thread from checkpoint" : "Resumes active thread"}
          </Text>
        </Box>
      ) : null}
      {session.checkpoint ? (
        <Box justifyContent="space-between" width={innerWidth} gap={2}>
          <Text color={theme.muted}>Checkpoint</Text>
          <Text color={theme.foreground} wrap="truncate-end">
            {session.checkpoint.createdAt.slice(0, 16).replace("T", " ")}
          </Text>
        </Box>
      ) : null}
      <Text color={theme.dim} wrap="truncate-end">
        Context window only — account quota is in Usage.
      </Text>
      {busy ? <Text color={theme.warning}>Wait for the active turn to finish before compacting.</Text> : null}
    </Dialog>
  );
}
