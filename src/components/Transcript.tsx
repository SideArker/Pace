import { terminalLink } from "../core/system/links.js";
import { ColorSweep, WorkSpinner } from "./WorkingStatus.js";
import { useTheme } from "../shared/colors.js";
import { ThemedRule } from "./ThemedRule.js";
import { Box, Text } from "ink";
import { stripVTControlCharacters } from "node:util";
import { MarkdownText, trimBlankLines } from "./TranscriptMarkdown.js";
import { wrapDisplayText } from "./display-wrap.js";
import { summarizeCommand } from "./shell-runner.js";
import { parseDiffRows } from "./diff-rows.js";
export { Header } from "./Header.js";
export { letterGradients } from "./Header.js";

export type Line = {
  id: number;
  role:
    | "plan"
    | "handoff"
    | "debug"
    | "you"
    | "codex"
    | "side"
    | "info"
    | "question"
    | "system"
    | "meta"
    | "error"
    | "artifact"
    | "divider"
    | "activity"
    | "verify-actions";
  text: string;
  spaceBefore: boolean;
  content?: unknown[];
  activity?: {
    data?: unknown;
    category: "thinking" | "command" | "files" | "tool" | "search" | "plan";
    toolKind?: string;
    detail?: string;
    completed: boolean;
    outcome?: "success" | "failure";
    startedAt?: number;
    durationMs?: number;
    tokens?: number;
  };
  action?: "revise-plan" | "continue-verifier";
  sourceId?: string;
  streaming?: boolean;
};

export function settleTurnActivities(lines: Line[], turnId: number, now = Date.now()): Line[] {
  const prefix = `turn-${turnId}-`;
  return lines.map(line => line.sourceId?.startsWith(prefix) && line.activity && !line.activity.completed
    ? { ...line, activity: { ...line.activity, completed: true,
      durationMs: line.activity.startedAt === undefined ? undefined : now - line.activity.startedAt } }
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

const toolKindLabels: Record<string, string> = {
  read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Search",
  execute: "Execute", think: "Think", fetch: "Fetch", switch_mode: "Switch mode", other: "Tool",
};

function activityTitle(line: Line, width: number, full = false): string {
  const activity = line.activity!;
  // ACP titles are human-readable prose; their category comes only from protocol metadata.
  if (activity.toolKind) {
    const label = Object.hasOwn(toolKindLabels, activity.toolKind) ? toolKindLabels[activity.toolKind] : "Tool";
    return `${label}(${line.text})`;
  }
  const text = line.text.replace(/^(?:Running|Ran|Failed): /, "");
  if (activity.category === "thinking") {
    const elapsed = activity.startedAt === undefined ? undefined : Date.now() - activity.startedAt;
    const duration = activity.completed ? activity.durationMs ?? elapsed
      : activity.durationMs === undefined ? elapsed : activity.durationMs + (elapsed ?? 0);
    return `${activity.completed ? "Thought" : "Thinking"}${duration === undefined ? "" : ` for ${Math.max(0, Math.round(duration / 100) / 10)} seconds`}${activity.tokens === undefined ? "" : `, ${activity.tokens} tokens`}`;
  }
  if (activity.category === "command") {
    const command = text.replace(/ \(exit [^)]+\)$/, "");
    const shell = /^(?:PS \(PowerShell\)|PS): ([\s\S]*)$/.exec(command);
    const bash = /^Bash: ([\s\S]*)$/.exec(command);
    const body = shell?.[1] ?? bash?.[1] ?? command;
    const read = /^(?:cat|head|tail)[ \t]+([^\n|;&]+)$/.exec(body);
    if (body.includes("\n") && !full) return `${shell ? "PS" : "Bash"}(${summarizeCommand(body, Math.max(24, Math.min(45, width - 12)))}) ...`;
    const maxCmdLen = 45;
    const trimmed = (read && !read[1]!.trim().startsWith("-") ? read[1]! : body).trim().replace(/\s+/g, " ");
    const shortBody = !full && trimmed.length > maxCmdLen ? `${trimmed.slice(0, maxCmdLen).trimEnd()}…` : trimmed;
    const prefix = read && !read[1]!.trim().startsWith("-") ? "Read" : shell ? "PS" : "Bash";
    return `${prefix}(${shortBody}) ...`;
  }
  if (activity.category === "files") return `Edit(${text.replace(/^(?:Edited|Failed to edit)\s+/, "")})`;
  if (activity.category === "search") return `Search(${text.replace(/^Web search:\s*/, "")})`;
  if (activity.category === "tool") return /^(?:Read|Edit|Bash|Search|Tool)\(/.test(text) ? text : `Tool(${text.replace(/^Tool\s+/, "").replace(/:\s*(?:in_progress|completed|failed)$/, "")})`;
  return text;
}

function DiffDetail({ detail, livePreview }: { detail: string; livePreview: boolean }) {
  const theme = useTheme();
  const rows = parseDiffRows(detail);
  // Older saved activities may contain bare +/- lines without hunk headers.
  const bare = !rows.some(row => row.kind === "hunk");
  return <Box flexDirection="column">{(livePreview ? rows.slice(-2) : rows).map((row, index) => (
    <Text key={index} color={row.kind === "addition" || (bare && row.text.startsWith("+") && !row.text.startsWith("+++")) ? theme.success
      : row.kind === "deletion" || (bare && row.text.startsWith("-") && !row.text.startsWith("---")) ? theme.error : theme.muted} wrap={livePreview ? "truncate" : "wrap"}>{row.text || " "}</Text>
  ))}</Box>;
}

function ShellOutput({ line, width, preview, tick }: { line: Line; width: number; preview: boolean; tick: number }) {
  const theme = useTheme();
  const activity = line.activity!;
  const plainText = (text: string) => stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  const output = plainText(activity.detail ?? "Waiting for output…").split("\n");
  const hidden = preview ? Math.max(0, output.length - 6) : 0;
  return <Box flexDirection="column" width={width}>
    <Text color={activity.outcome === "failure" ? theme.error : theme.primary} bold wrap={preview ? "truncate" : "wrap"}>
      {activity.completed ? "■" : <WorkSpinner tick={tick} />} {plainText(line.text.replace(": Bash: ", ": $ "))}
    </Text>
    {hidden ? <Text color={theme.muted}>[{hidden} earlier lines · Ctrl+O shows retained output]</Text> : null}
    <Box paddingLeft={2} flexDirection="column">
      <Text wrap={preview ? "truncate" : "wrap"}>{output.slice(hidden).join("\n")}</Text>
    </Box>
    {!activity.completed ? <Text color={theme.muted}>Ctrl+C stops Bash</Text> : null}
  </Box>;
}

export function Transcript({
  lines,
  outputsExpanded,
  detailsExpanded,
  livePreview = false,
  width = 80,
  tick = 0,
}: {
  lines: Line[];
  outputsExpanded: boolean;
  detailsExpanded: boolean;
  livePreview?: boolean;
  width?: number;
  tick?: number;
}) {
  const theme = useTheme();
  const displayLines: (Line & { thinkingCount?: number })[] = [];
  for (const line of lines) {
    const previous = displayLines.at(-1);
    if (line.activity?.category === "thinking" && previous?.activity?.category === "thinking") {
      displayLines[displayLines.length - 1] = {
        ...previous,
        sourceId: line.sourceId,
        thinkingCount: (previous.thinkingCount ?? 1) + 1,
        activity: {
          ...line.activity,
          detail: [previous.activity.detail, line.activity.detail].filter(Boolean).join("\n\n") || undefined,
          startedAt: line.activity.completed ? previous.activity.startedAt : line.activity.startedAt,
          durationMs: previous.activity.durationMs === undefined && line.activity.durationMs === undefined ? undefined : (previous.activity.durationMs ?? 0) + (line.activity.durationMs ?? 0),
          tokens: previous.activity.tokens === undefined && line.activity.tokens === undefined ? undefined : (previous.activity.tokens ?? 0) + (line.activity.tokens ?? 0),
        },
      };
    } else {
      displayLines.push(line);
    }
  }
  const dividerLength = Math.max(20, Math.min(width - 4, 72));
  const expanded = outputsExpanded || detailsExpanded;
  const preview = livePreview && !expanded;

  return (
    <Box flexDirection="column" width={width}>
      {displayLines.map((line) => (
        <Box
          key={line.id}
          flexDirection="column"
          marginTop={line.spaceBefore ? 1 : 0}
          width={width}
        >
          {line.role === "plan" || line.role === "handoff" || line.role === "debug" ? (
            <Box flexDirection="column" borderLeft borderStyle="single" borderTop={false} borderRight={false} borderBottom={false} borderColor={theme.accent} paddingLeft={1}>
              <Text color={theme.accent} bold>{expanded ? "▾" : "▸"} {line.role === "plan" ? "Execution plan" : line.role === "handoff" ? "Scout handoff · full report sent to completion" : "Local debug trace"} · Ctrl+O {expanded ? "collapse" : "expand"}</Text>
              {line.role === "plan" ? (() => {
                const normalized = trimBlankLines(line.text);
                const planLines = normalized.split("\n");
                return <>
                  <MarkdownText source={expanded ? normalized : planLines.slice(0, 9).join("\n")} width={Math.max(1, width - 2)} />
                  {!expanded && planLines.length > 9 ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
                </>;
              })() : <>
                <WrappedText text={expanded ? line.text : line.role === "handoff" ? handoffSummary(line.text) : trimBlankLines(line.text).split("\n")[0] ?? ""} width={Math.max(1, width - 2)} color={theme.muted} />
                {!expanded ? <Text dimColor>More content folded · Ctrl+O to reveal</Text> : null}
              </>}
            </Box>
          ) : line.role === "you" ? (
            <Box gap={1} width={width}>
              <Box flexShrink={0}>
                <Text color={theme.primary} bold>
                  ❯ You
                </Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <MarkdownText source={line.text} color={undefined} width={Math.max(1, width - 6)} />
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
                <Text color={theme.secondary} bold>
                  ◆ Pace
                </Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <MarkdownText source={line.text} width={Math.max(1, width - 7)} />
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
                <MarkdownText source={line.text} color={theme.muted} width={Math.max(1, width - 7)} />
              </Box>
            </Box>
          ) : line.role === "activity" && line.activity?.category === "command" && line.sourceId?.startsWith("shell-") ? (
            <ShellOutput line={line} width={width} preview={preview} tick={tick} />
          ) : line.role === "activity" && line.activity ? (
            <Box flexDirection="column" width={width}>
              <Box gap={1} width={width}>
                <Box flexShrink={0}>
                  <Text color={!line.activity.completed ? theme.dim : line.activity.outcome === "failure" ? theme.error : theme.secondary}>{line.activity.completed ? "■" : <WorkSpinner tick={tick} />}</Text>
                </Box>
                <Box flexShrink={1}>
                  <Text wrap={preview ? "truncate" : "wrap"} color={theme[activityColors[line.activity.category]]} bold={line.activity.category === "command"}>
                    {!line.activity.completed && !expanded ? <ColorSweep text={activityTitle(line, width)} tick={tick} /> : <>◆ {activityTitle(line, width, expanded)}</>}
                  </Text>
                </Box>
                {line.activity.detail ? (
                  <Box flexShrink={0}>
                    <Text dimColor>
                      {expanded ? "▾" : "▸"}
                    </Text>
                  </Box>
                ) : null}
              </Box>
              {line.activity.detail &&
              expanded ? (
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
                  {line.activity.category === "files"
                    ? <DiffDetail detail={line.activity.detail} livePreview={preview} />
                    : <Text color={theme.dim} wrap={preview ? "truncate" : "wrap"}>{preview
                      ? line.activity.detail.slice(-500).split("\n").slice(-2).join("\n")
                      : line.activity.detail}</Text>}
                </Box>
              ) : null}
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
                <Text color={theme.accent} bold>◆ System</Text>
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
      ))}
    </Box>
  );
}

function WrappedText({ text, width, color }: { text: string; width: number; color?: string }) {
  const lines = wrapDisplayText(trimBlankLines(text).replace(/\t/g, "  "), Math.max(1, width), { allowOverflow: true });
  return <Text color={color}>{lines.join("\n") || " "}</Text>;
}

function handoffSummary(text: string): string {
  try { return (JSON.parse(text) as { summary: string }).summary; } catch { return "Saved scout report"; }
}
