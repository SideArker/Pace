import { Box, Text } from "ink";
import { ColorSchemeContext, getTheme, type ColorScheme, type ThemePalette } from "../shared/colors.js";
import { parseDiffRows, type DiffRow } from "./diff-rows.js";
import { HeaderLogo } from "./Header.js";
import { createHighlightState, highlightCodeLine } from "./markdown/code-highlight.js";
import { MarkdownText } from "./TranscriptMarkdown.js";

const SAMPLE_PATCH = parseDiffRows(
  '@@ -1,3 +1,3 @@\n export function greet(name: string) {\n-  return "Hello";\n+  return `Hello, ${name}!`;\n }',
);

const SAMPLE_MARKDOWN = [
  "## Summary",
  "Updated `greet()` and verified [tests](https://example.com).",
  "- Preserved existing exports",
  "```ts",
  "const msg = greet(\"Pace\");",
  "return msg;",
  "```",
].join("\n");

function highlightPreviewDiff(rows: readonly DiffRow[], theme: ThemePalette) {
  const state = createHighlightState();
  let seenHunk = false;
  return rows.flatMap((row, idx) => {
    if (row.kind === "hunk") {
      state.inBlockComment = false;
      state.quote = undefined;
      if (!seenHunk) {
        seenHunk = true;
        return [];
      }
      return [
        <Box key={idx} flexShrink={0}>
          <Text color={theme.dim} wrap="truncate-end">     │ ⋯</Text>
        </Box>,
      ];
    }
    const tokens = highlightCodeLine(row.text.slice(1), "ts", state);
    const marker = row.text[0] ?? " ";
    const markerColor = row.kind === "addition" ? theme.diffAdd : row.kind === "deletion" ? theme.diffRemove : theme.dim;
    const bg = row.kind === "addition" ? theme.diffAddBg : row.kind === "deletion" ? theme.diffRemoveBg : theme.codeBg;
    return [
      <Box key={idx} flexShrink={0} backgroundColor={bg}>
        <Text wrap="truncate-end">
          <Text color={theme.dim}>{String(row.oldLine ?? "").padStart(2)} {String(row.newLine ?? "").padStart(2)} │ </Text>
          <Text color={markerColor}>{marker}</Text>
          {tokens.map((token, ti) => (
            <Text key={ti} color={token.color ? theme[token.color] : theme.foreground}>{token.text}</Text>
          ))}
        </Text>
      </Box>,
    ];
  });
}

/** Reusable live color-scheme preview shared by /theme, /settings Appearance, and setup. */
export function ThemePreview({
  scheme,
  width,
  height,
  compact = false,
}: {
  scheme: ColorScheme;
  width: number;
  height?: number;
  compact?: boolean;
}) {
  const theme = getTheme(undefined, scheme);
  const safeWidth = Math.max(12, width);
  const tightHeight = !compact && height !== undefined && height < 28;
  const logoWidth = Math.min(safeWidth, compact || tightHeight ? 24 : 44);
  const showComposer = !compact && (height === undefined || height >= 18);
  const markdownLines = tightHeight
    ? [
        "## Summary",
        "Updated `greet()` and [tests](https://example.com).",
        "```ts",
        "const msg = greet(\"Pace\");",
        "```",
      ].join("\n")
    : SAMPLE_MARKDOWN;
  return (
    <ColorSchemeContext value={scheme}>
      <Box flexDirection="column" width={safeWidth} minHeight={0} overflowY="hidden">
        <Box flexDirection="row" justifyContent="space-between" width={safeWidth} flexShrink={0}>
          <Text color={theme.accent} bold wrap="truncate-end">Live preview · {scheme}</Text>
          <Text wrap="truncate-end">
            <Text color={theme.primary}>●</Text>
            <Text color={theme.secondary}>●</Text>
            <Text color={theme.accent}>●</Text>
            <Text color={theme.success}>●</Text>
          </Text>
        </Box>
        {!compact ? (
          <Box flexShrink={0} marginBottom={tightHeight ? 0 : 1}>
            <HeaderLogo width={logoWidth} />
          </Box>
        ) : null}
        <Box flexShrink={0}>
          <Text color={theme.primary} bold>❯ You </Text>
          <Text wrap="truncate-end">Update the greeting helper.</Text>
        </Box>
        <Box flexShrink={0}>
          <Text color={theme.success}>✓ </Text>
          <Text color={theme.muted} wrap="truncate-end">Read(greet.ts) · Tests passed</Text>
        </Box>
        <Box flexDirection="column" flexShrink={0} marginTop={compact || tightHeight ? 0 : 1}>
          {compact ? (
            <Text wrap="truncate-end">
              <Text color={theme.secondary} bold>◆ Pace </Text>
              <Text color={theme.foreground} backgroundColor={theme.codeBg}>greet()</Text>
              <Text> updated.</Text>
            </Text>
          ) : (
            <MarkdownText source={markdownLines} width={safeWidth} />
          )}
        </Box>
        <Box flexDirection="column" flexShrink={0} marginTop={compact || tightHeight ? 0 : 1}>
          {!compact ? <Text color={theme.muted} wrap="truncate-end">src/greet.ts · Modified</Text> : null}
          {highlightPreviewDiff(compact ? SAMPLE_PATCH.slice(1, 4) : SAMPLE_PATCH, theme)}
        </Box>
        {showComposer ? (
          <Box flexShrink={0} marginTop={tightHeight ? 0 : 1} borderStyle="round" borderColor={theme.border} paddingX={1} width={safeWidth}>
            <Text color={theme.primary} wrap="truncate-end">› <Text color={theme.muted}>Ask Pace or type /</Text></Text>
          </Box>
        ) : null}
      </Box>
    </ColorSchemeContext>
  );
}
