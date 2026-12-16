import { terminalLink } from "../core/system/links.js";
import { ColorSweep, WorkSpinner } from "./WorkingStatus.js";
import { useTheme } from "../shared/colors.js";
import { ThemedRule } from "./ThemedRule.js";
import { Box, Text } from "ink";
import { stripVTControlCharacters } from "node:util";
import { MarkdownText, trimBlankLines } from "./TranscriptMarkdown.js";
import { wrapDisplayText } from "./display-wrap.js";
import { parseDiffRows } from "./diff-rows.js";
import {
  formatAcpContentSummary,
  formatActivityTitle,
  MAX_VISIBLE_COMPLETED_ACTIONS,
  projectTranscript,
  type ActivityGroupBlock,
  type ProjectedActivityItem,
  type TranscriptBlock,
  type TranscriptLine,
} from "../ui/features/transcript-projection.js";
export { Header, letterGradients } from "./Header.js";

export type Line = TranscriptLine;

export function settleTurnActivities(lines: Line[], turnId: number, now = Date.now()): Line[] {
  const prefix = `turn-${turnId}-`;
  return lines.map(line => line.sourceId?.startsWith(prefix) && line.activity && !line.activity.completed
    ? {
        ...line,
        activity: {
          ...line.activity,
          completed: true,
          durationMs: line.activity.startedAt === undefined ? undefined : now - line.activity.startedAt,
        },
      }
    : line);
}

const activityColors = {
  thinking: "accent",
  command: "primary",
  files: "warning",
  tool: "primary",
  search: "primary",
  plan: "accent",
} as const;

function DiffDetail({ detail, livePreview }: { detail: string; livePreview: boolean }) {
  const theme = useTheme();
  const rows = parseDiffRows(detail);
  // Older saved activities may contain bare +/- lines without hunk headers.
  const bare = !rows.some(row => row.kind === "hunk");
  return (
    <Box flexDirection="column">
      {(livePreview ? rows.slice(-2) : rows).map((row, index) => (
        <Text
          key={index}
          color={
            row.kind === "addition" || (bare && row.text.startsWith("+") && !row.text.startsWith("+++"))
              ? theme.success
              : row.kind === "deletion" || (bare && row.text.startsWith("-") && !row.text.startsWith("---"))
                ? theme.error
                : theme.muted
          }
          wrap={livePreview ? "truncate" : "wrap"}
        >
          {row.text || " "}
        </Text>
      ))}
    </Box>
  );
}

function ShellOutput({ line, width, preview, tick }: { line: Line; width: number; preview: boolean; tick: number }) {
  const theme = useTheme();
  const activity = line.activity!;
  const plainText = (text: string) =>
    stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  const output = plainText(activity.detail ?? "Waiting for output…").split("\n");
  const hidden = preview ? Math.max(0, output.length - 6) : 0;
  return (
    <Box flexDirection="column" width={width}>
      <Text color={activity.outcome === "failure" ? theme.error : theme.primary} bold wrap={preview ? "truncate" : "wrap"}>
        {activity.completed ? (activity.outcome === "failure" ? "✖" : "✓") : <WorkSpinner tick={tick} />}{" "}
        {plainText(line.text.replace(": Bash: ", ": $ "))}
      </Text>
      {hidden ? <Text color={theme.muted}>[{hidden} earlier lines · Ctrl+O shows retained output]</Text> : null}
      <Box paddingLeft={2} flexDirection="column">
        <Text wrap={preview ? "truncate" : "wrap"}>{output.slice(hidden).join("\n")}</Text>
      </Box>
      {!activity.completed ? <Text color={theme.muted}>Ctrl+C stops Bash</Text> : null}
    </Box>
  );
}

function ActivityItemRow({
  item,
  width,
  expanded,
  preview,
  tick,
  focused = false,
}: {
  item: ProjectedActivityItem;
  width: number;
  expanded: boolean;
  preview: boolean;
  tick: number;
  focused?: boolean;
}) {
  const theme = useTheme();
  const line = item.line;
  const activity = line.activity!;
  if (activity.category === "command" && line.sourceId?.startsWith("shell-")) {
    return <ShellOutput line={line} width={width} preview={preview} tick={tick} />;
  }
  const completedGlyph = activity.outcome === "failure" ? "✖" : "✓";
  const glyphColor = !activity.completed
    ? theme.dim
    : activity.outcome === "failure"
      ? theme.error
      : theme.success;
  const titleColor = activity.outcome === "failure"
    ? theme.error
    : focused
      ? theme.focus
      : theme[activityColors[activity.category]];
  return (
    <Box flexDirection="column" width={width}>
      <Box gap={1} width={width}>
        <Box flexShrink={0}>
          <Text color={glyphColor}>{activity.completed ? completedGlyph : <WorkSpinner tick={tick} />}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text wrap={preview ? "truncate" : "wrap"} color={titleColor} bold={focused || activity.category === "command"}>
            {!activity.completed && !expanded
              ? <ColorSweep text={formatActivityTitle(line, width)} tick={tick} />
              : formatActivityTitle(line, width, expanded)}
          </Text>
        </Box>
        {activity.detail ? (
          <Box flexShrink={0}>
            <Text dimColor>{expanded ? "▾" : "▸"}</Text>
          </Box>
        ) : null}
      </Box>
      {activity.detail && expanded ? (
        <Box
          marginLeft={2}
          paddingLeft={1}
          borderStyle="single"
          borderLeft
          borderRight={false}
          borderTop={false}
          borderBottom={false}
          borderColor={theme.border}
          width={width ? Math.max(10, width - 2) : undefined}
        >
          {activity.category === "files" ? (
            <DiffDetail detail={activity.detail} livePreview={preview} />
          ) : (
            <Text color={theme.dim} wrap={preview ? "truncate" : "wrap"}>
              {preview ? activity.detail.slice(-500).split("\n").slice(-2).join("\n") : activity.detail}
            </Text>
          )}
        </Box>
      ) : null}
    </Box>
  );
}

function ActivityGroupView({
  group,
  width,
  outputsExpanded,
  detailsExpanded,
  livePreview,
  tick,
  expandedActionKeys,
  focusedTargetKey,
}: {
  group: ActivityGroupBlock;
  width: number;
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview: boolean;
  tick: number;
  expandedActionKeys?: ReadonlySet<string>;
  focusedTargetKey?: string;
}) {
  const theme = useTheme();
  const spaceBefore = group.items[0]?.line.spaceBefore ?? false;
  const globalExpanded = outputsExpanded || detailsExpanded;
  const showToggle = group.hiddenCount > 0 || (group.expanded && group.items.length > MAX_VISIBLE_COMPLETED_ACTIONS);
  const toggleFocused = focusedTargetKey === group.key;

  return (
    <Box flexDirection="column" marginTop={spaceBefore ? 1 : 0} width={width}>
      {group.visibleItems.map(item => {
        const itemExpanded = globalExpanded || !!expandedActionKeys?.has(item.key);
        const preview = livePreview && !itemExpanded;
        return (
          <ActivityItemRow
            key={item.key}
            item={item}
            width={width}
            expanded={itemExpanded}
            preview={preview}
            tick={tick}
            focused={focusedTargetKey === item.key}
          />
        );
      })}
      {showToggle ? (
        <Box paddingLeft={2} width={width}>
          <Text color={toggleFocused ? theme.focus : theme.muted} bold={toggleFocused}>
            {group.expanded
              ? `▾ Collapse ${Math.max(0, group.items.length - MAX_VISIBLE_COMPLETED_ACTIONS)} earlier actions`
              : `▸ +${group.hiddenCount} Action${group.hiddenCount === 1 ? "" : "s"} · Expand`}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

function EntryRow({
  line,
  width,
  expanded,
  highlighted = false,
}: {
  line: Line;
  width: number;
  expanded: boolean;
  highlighted?: boolean;
}) {
  const theme = useTheme();
  const dividerLength = Math.max(20, Math.min(width - 4, 72));
  const displaySource = formatAcpContentSummary(line);

  return (
    <Box flexDirection="column" marginTop={line.spaceBefore ? 1 : 0} width={width}>
      {line.role === "plan" || line.role === "handoff" || line.role === "debug" ? (
        <Box
          flexDirection="column"
          borderLeft
          borderStyle="single"
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={highlighted ? theme.focus : theme.accent}
          paddingLeft={1}
        >
          <Text color={highlighted ? theme.focus : theme.accent} bold>
            {expanded ? "▾" : "▸"}{" "}
            {line.role === "plan"
              ? "Execution plan"
              : line.role === "handoff"
                ? "Scout handoff · full report sent to completion"
                : "Local debug trace"}{" "}
            · Ctrl+O {expanded ? "collapse" : "expand"}
          </Text>
          {line.role === "plan" ? (() => {
            const normalized = trimBlankLines(line.text);
            const planLines = normalized.split("\n");
            return (
              <>
                <MarkdownText source={expanded ? normalized : planLines.slice(0, 9).join("\n")} width={Math.max(1, width - 2)} />
                {!expanded && planLines.length > 9 ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
              </>
            );
          })() : (
            <>
              <WrappedText
                text={expanded ? line.text : line.role === "handoff" ? handoffSummary(line.text) : trimBlankLines(line.text).split("\n")[0] ?? ""}
                width={Math.max(1, width - 2)}
                color={theme.muted}
              />
              {!expanded ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
            </>
          )}
        </Box>
      ) : line.role === "you" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={highlighted ? theme.focus : theme.primary} bold>
              ❯ You
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText source={displaySource} color={undefined} width={Math.max(1, width - 6)} />
          </Box>
        </Box>
      ) : line.role === "verify-actions" ? (
        <Box marginLeft={1} paddingLeft={1} borderLeft borderStyle="round" borderColor={theme.accent} width={Math.max(10, width - 1)}>
          <Text color={theme.muted} bold>◇ Weryfikacja </Text>
          <Text color={theme.muted}>{line.text}</Text>
          {line.action ? <Text color={theme.accent} bold> · [A] Zastosuj poprawki · użyj `v &lt;wiadomość&gt;` dla verifiera</Text> : null}
        </Box>
      ) : line.role === "codex" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={highlighted ? theme.focus : theme.secondary} bold>
              ◆ Pace
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText source={displaySource} width={Math.max(1, width - 7)} />
          </Box>
        </Box>
      ) : line.role === "side" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={theme.accent} bold>
              ◇ Btw{" "}
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText source={displaySource} color={theme.muted} width={Math.max(1, width - 7)} />
          </Box>
        </Box>
      ) : line.role === "divider" ? (
        <ThemedRule width={dividerLength} />
      ) : line.role === "meta" ? (
        <Box marginLeft={1} width={Math.max(1, width - 1)}>
          <WrappedText text={line.text} width={Math.max(1, width - 1)} color={theme.dim} />
        </Box>
      ) : line.role === "artifact" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={theme.accent} bold>
              📦 Artifact:
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <Text color={theme.muted} underline wrap="truncate">
              {terminalLink(line.text, line.text.replace(/^\[a-[a-f0-9]+\] /, ""))}
            </Text>
          </Box>
        </Box>
      ) : line.role === "error" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={theme.error} bold>
              ✖ Pace:
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <MarkdownText source={line.text} color={theme.error} width={Math.max(1, width - 8)} />
          </Box>
        </Box>
      ) : line.role === "question" || (line.role === "info" && line.text.includes("\nYou:")) ? (
        (() => {
          const newlineIdx = line.text.indexOf("\nYou:");
          const question = newlineIdx >= 0 ? line.text.slice(0, newlineIdx).trim() : line.text;
          const answer = newlineIdx >= 0 ? line.text.slice(newlineIdx + 5).trim() : undefined;
          return (
            <Box flexDirection="column" width={width}>
              <Box gap={1} width={width}>
                <Box flexShrink={0}>
                  <Text color={theme.accent} bold>? Clarification:</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  <WrappedText text={question} width={Math.max(1, width - 17)} color={theme.muted} />
                </Box>
              </Box>
              {answer ? (
                <Box gap={1} marginLeft={2} width={Math.max(1, width - 2)}>
                  <Box flexShrink={0}>
                    <Text color={theme.primary} bold>❯ You:</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1}>
                    <WrappedText text={answer} width={Math.max(1, width - 9)} color={undefined} />
                  </Box>
                </Box>
              ) : null}
            </Box>
          );
        })()
      ) : line.role === "system" ? (
        <Box gap={1} width={width}>
          <Box flexShrink={0}>
            <Text color={line.severity === "error" ? theme.error : line.severity === "warning" ? theme.warning : theme.accent} bold>
              ◆ System
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <WrappedText text={line.text} width={Math.max(1, width - 9)} color={theme.muted} />
          </Box>
        </Box>
      ) : (
        <Box width={width}>
          <WrappedText text={line.text} width={Math.max(1, width)} color={theme.dim} />
        </Box>
      )}
    </Box>
  );
}

export function TranscriptBlocksView({
  blocks,
  outputsExpanded,
  detailsExpanded,
  livePreview = false,
  width = 80,
  tick = 0,
  expandedActionKeys,
  focusedTargetKey,
  highlightedBlockKeys,
}: {
  blocks: readonly TranscriptBlock[];
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview?: boolean;
  width?: number;
  tick?: number;
  expandedActionKeys?: ReadonlySet<string>;
  focusedTargetKey?: string;
  highlightedBlockKeys?: ReadonlySet<string>;
}) {
  const expanded = outputsExpanded || detailsExpanded;
  const preview = livePreview && !expanded;

  return (
    <Box flexDirection="column" width={width}>
      {blocks.map(block =>
        block.kind === "activity-group" ? (
          <ActivityGroupView
            key={block.key}
            group={block}
            width={width}
            outputsExpanded={outputsExpanded}
            detailsExpanded={detailsExpanded}
            livePreview={preview}
            tick={tick}
            expandedActionKeys={expandedActionKeys}
            focusedTargetKey={focusedTargetKey}
          />
        ) : (
          <EntryRow
            key={block.key}
            line={block.line}
            width={width}
            expanded={expanded || !!expandedActionKeys?.has(block.key)}
            highlighted={focusedTargetKey === block.key || !!highlightedBlockKeys?.has(block.key)}
          />
        ),
      )}
    </Box>
  );
}

export function Transcript({
  lines,
  outputsExpanded,
  detailsExpanded,
  livePreview = false,
  width = 80,
  tick = 0,
  expandedGroupKeys,
  expandedActionKeys,
}: {
  lines: Line[];
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview?: boolean;
  width?: number;
  tick?: number;
  expandedGroupKeys?: ReadonlySet<string>;
  expandedActionKeys?: ReadonlySet<string>;
}) {
  const blocks = projectTranscript(lines, { expandedGroupKeys, outputsExpanded: outputsExpanded || detailsExpanded });
  return (
    <TranscriptBlocksView
      blocks={blocks}
      outputsExpanded={outputsExpanded}
      detailsExpanded={detailsExpanded}
      livePreview={livePreview}
      width={width}
      tick={tick}
      expandedActionKeys={expandedActionKeys}
    />
  );
}

function WrappedText({ text, width, color }: { text: string; width: number; color?: string }) {
  const lines = wrapDisplayText(trimBlankLines(text).replace(/\t/g, "  "), Math.max(1, width), { allowOverflow: true });
  return <Text color={color}>{lines.join("\n") || " "}</Text>;
}

function handoffSummary(text: string): string {
  try { return (JSON.parse(text) as { summary: string }).summary; } catch { return "Saved scout report"; }
}
