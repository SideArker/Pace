import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";

export type TransientNotice = {
  id: number;
  severity: "info" | "success" | "warning" | "error";
  text: string;
  sessionId?: string;
  dedupeKey?: string;
  count?: number;
  persistent?: boolean;
};

export type NotifyOptions = {
  dedupeKey?: string;
  durationMs?: number;
  persistent?: boolean;
};

export const MAX_TRANSIENT_NOTICE_QUEUE = 5;

export function defaultNoticeDurationMs(severity: TransientNotice["severity"]): number {
  if (severity === "warning") return 4000;
  return 3000;
}

export function TransientNoticeBar({
  notice,
  queueCount = 0,
  width,
}: {
  notice?: TransientNotice;
  queueCount?: number;
  width: number;
}) {
  const theme = useTheme();
  if (!notice) return null;
  const icon = notice.severity === "success"
    ? "✓"
    : notice.severity === "warning"
      ? "!"
      : notice.severity === "error"
        ? "✖"
        : "·";
  const color = notice.severity === "success"
    ? theme.success
    : notice.severity === "warning"
      ? theme.warning
      : notice.severity === "error"
        ? theme.error
        : theme.primary;
  const countSuffix = notice.count && notice.count > 1 ? ` (×${notice.count})` : "";
  const extraSuffix = queueCount > 0 ? ` · +${queueCount}` : "";
  const dismissSuffix = notice.persistent ? " · Alt+N dismiss" : "";
  return (
    <Box width={width} flexShrink={0} flexDirection="row" gap={1}>
      <Box flexShrink={0}>
        <Text color={color} bold>{icon}</Text>
      </Box>
      <Text color={color === theme.primary ? theme.foreground : color} wrap="truncate-end">
        {notice.text}{countSuffix}
      </Text>
      {(extraSuffix || dismissSuffix) ? (
        <Box flexShrink={0}>
          <Text color={theme.dim} wrap="truncate-end">{extraSuffix}{dismissSuffix}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
