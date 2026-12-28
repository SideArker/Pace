import { memo } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import {
  artifactActionsFor,
  formatArtifactSize,
  type ArtifactActionKind,
  type ArtifactCardMeta,
} from "../../core/system/artifacts.js";
import { terminalLink } from "../../core/system/links.js";
import { StatusBadge } from "../primitives/index.js";
import { useTheme } from "../theme/tokens.js";

const ACTION_LABELS: Record<ArtifactActionKind, string> = {
  view: "View",
  review: "Review",
  execute: "Execute",
  open: "Open",
};

function truncateMiddle(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return text.slice(0, maxWidth);
  const chars = [...text];
  const leftBudget = Math.ceil((maxWidth - 1) / 2);
  const rightBudget = Math.floor((maxWidth - 1) / 2);
  let left = "";
  let leftW = 0;
  for (const ch of chars) {
    const w = stringWidth(ch);
    if (leftW + w > leftBudget) break;
    left += ch;
    leftW += w;
  }
  let right = "";
  let rightW = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const w = stringWidth(ch);
    if (rightW + w > rightBudget) break;
    right = ch + right;
    rightW += w;
  }
  return `${left}…${right}`;
}

export function measureArtifactCardRows(meta: ArtifactCardMeta, _width = 80): number {
  const actions = artifactActionsFor(meta);
  // Rounded border (2) + title row (1) + metadata row (1) + optional actions row (1).
  return actions.length > 0 ? 5 : 4;
}

/**
 * Compact contextual artifact card matching the P06/P08 Trello reference (`P06-tasks-dock-and-artifact.png`).
 * Reused across fullscreen transcript, inline transcript, and inline keyboard focus bar.
 */
export const ArtifactCard = memo(function ArtifactCard({
  meta,
  width,
  focused = false,
  selected = false,
  focusedActionIndex = 0,
}: {
  meta: ArtifactCardMeta;
  width?: number;
  focused?: boolean;
  selected?: boolean;
  focusedActionIndex?: number;
}) {
  const theme = useTheme();
  const actions = artifactActionsFor(meta);
  const clampedAction = actions.length ? Math.max(0, Math.min(focusedActionIndex, actions.length - 1)) : 0;
  const maxWidth = width ? Math.max(20, Math.min(width, 64)) : undefined;
  const borderColor = focused || selected
    ? theme.focus
    : meta.status === "unsafe"
      ? theme.error
      : meta.status === "missing" || meta.status === "snapshot"
        ? theme.warning
        : theme.border;
  const badgeLabel =
    meta.status === "unsafe" ? "blocked"
      : meta.status === "missing" ? "missing"
        : meta.status === "snapshot" ? "snapshot"
          : meta.legacy ? "legacy"
            : undefined;
  const innerWidth = maxWidth ? Math.max(12, maxWidth - 4) : 56;
  const rightReserve = (meta.id ? meta.id.length + 2 : 0) + (badgeLabel ? badgeLabel.length + (meta.id ? 1 : 0) : 0);
  const titleBudget = Math.max(6, innerWidth - 2 - rightReserve - (rightReserve ? 1 : 0));
  const displayName = truncateMiddle(meta.name, titleBudget);
  const titleText = meta.resolvedPath && meta.status === "ready"
    ? terminalLink(displayName, meta.resolvedPath)
    : displayName;

  const subtitle = (() => {
    if (meta.status === "unsafe") return "Unsafe path blocked";
    if (meta.status === "missing") return "File missing on disk";
    if (meta.status === "snapshot") return "File missing · saved snapshot";
    const kind = meta.isPlan ? "Plan" : "Markdown";
    const parts = [meta.legacy ? `Legacy ${kind}` : kind];
    if (meta.sizeBytes !== undefined) parts.push(formatArtifactSize(meta.sizeBytes));
    return parts.join(" · ");
  })();

  const statusBadge =
    meta.status === "unsafe" ? <StatusBadge label="blocked" tone="error" />
      : meta.status === "missing" ? <StatusBadge label="missing" tone="warning" />
        : meta.status === "snapshot" ? <StatusBadge label="snapshot" tone="warning" />
          : meta.legacy ? <StatusBadge label="legacy" tone="muted" />
            : null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
      width={maxWidth}
      overflowY="hidden"
    >
      <Box justifyContent="space-between" gap={1} width="100%">
        <Box gap={1} flexShrink={1} minWidth={0}>
          <Text color={focused || selected ? theme.focus : meta.isPlan ? theme.accent : theme.primary} bold>▤</Text>
          <Text color={selected ? theme.focus : theme.foreground} inverse={selected} bold>{titleText}</Text>
        </Box>
        <Box gap={1} flexShrink={0}>
          {meta.id ? <Text color={theme.dim}>[{meta.id}]</Text> : null}
          {statusBadge}
        </Box>
      </Box>
      <Text color={meta.status === "missing" || meta.status === "unsafe" ? theme.warning : theme.muted} wrap="truncate-end">
        {"  "}{subtitle}
      </Text>
      {actions.length > 0 ? (
        <Box gap={0} width="100%" overflowX="hidden">
          {actions.map((action, index) => {
            const active = focused && index === clampedAction;
            return (
              <Text key={action} wrap="truncate-end">
                {index > 0 ? <Text color={theme.dim}> · </Text> : null}
                <Text
                  color={active ? theme.focus : theme.accent}
                  bold={active}
                  underline={active}
                >
                  {active ? `[${ACTION_LABELS[action]}]` : ACTION_LABELS[action]}
                </Text>
              </Text>
            );
          })}
        </Box>
      ) : null}
    </Box>
  );
});
