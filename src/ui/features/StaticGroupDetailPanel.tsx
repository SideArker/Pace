import { useMemo, useState } from "react";
import { Box, Text } from "ink";
import { Panel, KeyHintRow, Divider, StatusBadge } from "../primitives/index.js";
import { useFocusScope, useScopedInput } from "../input/index.js";
import { useTheme } from "../theme/tokens.js";
import type { Line } from "../../components/Transcript.js";
import { acpToolDiagnosticDetail } from "../../integrations/acp-content.js";
import { formatActivityTitle, projectTranscript, type ActivityGroupBlock, type ProjectedActivityItem } from "./transcript-projection.js";

export function StaticGroupDetailPanel({
  lines,
  width,
  height,
  onClose,
}: {
  lines: readonly Line[];
  width: number;
  height: number;
  onClose: () => void;
}) {
  const theme = useTheme();
  const groups = useMemo(
    () => projectTranscript(lines, { expandAllGroups: true, outputsExpanded: true }).filter((b): b is ActivityGroupBlock => b.kind === "activity-group"),
    [lines],
  );
  const flatItems = useMemo<{ groupIndex: number; item: ProjectedActivityItem }[]>(
    () => groups.flatMap((group, groupIndex) => group.items.map(item => ({ groupIndex, item }))),
    [groups],
  );
  const [selectedIndex, setSelectedIndex] = useState(() => Math.max(0, flatItems.length - 1));
  const [detailOffset, setDetailOffset] = useState(0);
  const [showDiagnostic, setShowDiagnostic] = useState(false);

  useFocusScope("modal", true);

  const clampedIndex = Math.min(selectedIndex, Math.max(0, flatItems.length - 1));
  const selected = flatItems[clampedIndex];
  const diagnosticText = acpToolDiagnosticDetail(selected?.item.line.activity?.data);
  const detailText = showDiagnostic && diagnosticText
    ? diagnosticText
    : selected?.item.line.activity?.detail ?? diagnosticText ?? "(No additional output for this action)";
  const detailLines = useMemo(() => detailText.split("\n"), [detailText]);
  const innerWidth = Math.max(20, width - 2);
  const listHeight = Math.max(3, Math.min(8, Math.floor((height - 6) * 0.4)));
  const detailHeight = Math.max(3, height - listHeight - 6);
  const listStart = Math.max(0, Math.min(clampedIndex - Math.floor(listHeight / 2), Math.max(0, flatItems.length - listHeight)));
  const visibleList = flatItems.slice(listStart, listStart + listHeight);
  const maxDetailOffset = Math.max(0, detailLines.length - detailHeight);
  const clampedDetailOffset = Math.min(detailOffset, maxDetailOffset);

  useScopedInput(
    (input, key) => {
      if (key.escape || (key.meta && input.toLowerCase() === "o") || (key.ctrl && input.toLowerCase() === "c")) {
        onClose();
        return true;
      }
      if (key.upArrow) {
        setSelectedIndex(prev => Math.max(0, prev - 1));
        setDetailOffset(0);
        return true;
      }
      if (key.downArrow) {
        setSelectedIndex(prev => Math.min(Math.max(0, flatItems.length - 1), prev + 1));
        setDetailOffset(0);
        return true;
      }
      if (key.pageUp) {
        setDetailOffset(prev => Math.max(0, prev - Math.max(1, detailHeight - 1)));
        return true;
      }
      if (key.pageDown) {
        setDetailOffset(prev => Math.min(maxDetailOffset, prev + Math.max(1, detailHeight - 1)));
        return true;
      }
      if (input.toLowerCase() === "d" && !key.ctrl && !key.meta) {
        setShowDiagnostic(prev => !prev);
        setDetailOffset(0);
        return true;
      }
      return true;
    },
    { scope: "modal", trap: true, priority: 115 },
  );

  return (
    <Panel
      width={width}
      height={height}
      title="Activity & Group Details"
      badge={<StatusBadge label={`${groups.length} group${groups.length === 1 ? "" : "s"} · ${flatItems.length} action${flatItems.length === 1 ? "" : "s"}`} tone="accent" />}
      focused
      footer={
        <KeyHintRow
          items={[
            { keys: "↑↓", label: "Select action" },
            { keys: "PgUp/PgDn", label: "Scroll output" },
            ...(diagnosticText ? [{ keys: "D", label: showDiagnostic ? "Output view" : "Diagnostic JSON" }] : []),
            { keys: "Esc / Alt+O", label: "Close", active: true },
          ]}
        />
      }
    >
      {!flatItems.length ? (
        <Text color={theme.muted}>No tool or reasoning activity recorded in this conversation yet.</Text>
      ) : (
        <Box flexDirection="column" width={innerWidth}>
          <Box flexDirection="column" height={listHeight} overflowY="hidden">
            {visibleList.map((entry, idx) => {
              const absoluteIdx = listStart + idx;
              const isSelected = absoluteIdx === clampedIndex;
              const act = entry.item.line.activity!;
              const glyph = !act.completed ? "◌" : act.outcome === "failure" ? "✖" : "✓";
              return (
                <Text
                  key={entry.item.key}
                  color={isSelected ? theme.focus : act.outcome === "failure" ? theme.error : theme.foreground}
                  bold={isSelected}
                  wrap="truncate"
                >
                  {isSelected ? "❯ " : "  "}
                  {glyph} [G{entry.groupIndex + 1}] {formatActivityTitle(entry.item.line, innerWidth - 10, true)}
                </Text>
              );
            })}
          </Box>
          <Divider width={innerWidth} />
          <Box flexDirection="column" height={detailHeight} overflowY="hidden">
            {detailLines.slice(clampedDetailOffset, clampedDetailOffset + detailHeight).map((row, idx) => (
              <Text key={clampedDetailOffset + idx} color={theme.muted} wrap="truncate">
                {row || " "}
              </Text>
            ))}
          </Box>
        </Box>
      )}
    </Panel>
  );
}
