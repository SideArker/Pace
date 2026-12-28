import { Box, Text } from "ink";
import { ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { parseDiffRows } from "./FileDiffPanel.js";
import { Transcript, type Line } from "./Transcript.js";

const SAMPLE_PATCH = parseDiffRows(
  '@@ -1,3 +1,3 @@\n export function greet() {\n-  return "Hello";\n+  return "Hello, world!";\n }',
);

const SAMPLE_CONVERSATION: Line[] = [
  { id: 0, role: "you", text: "Update the greeting.", spaceBefore: false },
  { id: 1, role: "codex", text: "Updated `greet()` and checked the result.", spaceBefore: true },
  { id: 2, role: "info", text: "Checks passed · 1 file changed", spaceBefore: true },
];

/** Reusable live color-scheme preview shared by /theme, /settings Appearance, and setup. */
export function ThemePreview({
  scheme,
  width,
  compact = false,
}: {
  scheme: ColorScheme;
  width: number;
  compact?: boolean;
}) {
  const theme = getTheme(undefined, scheme);
  const safeWidth = Math.max(12, width);
  return (
    <ColorSchemeContext value={scheme}>
      <Box flexDirection="column" width={safeWidth} minHeight={0} overflowY="hidden">
        <Box flexShrink={0}><Text color={theme.accent} bold wrap="truncate-end">Live preview · {scheme}</Text></Box>
        <Box flexShrink={0}><Text color={theme.secondary} bold>Git diff · sample</Text></Box>
        {!compact ? <Box flexShrink={0}><Text color={theme.muted} wrap="truncate-end">src/greet.ts · Modified</Text></Box> : null}
        {SAMPLE_PATCH.map((row, position) => (
          <Box key={position} flexShrink={0}>
            <Text wrap="truncate-end">
              <Text color={theme.dim}>{String(row.oldLine ?? "").padStart(2)} {String(row.newLine ?? "").padStart(2)} │ </Text>
              <Text color={row.kind === "addition" ? theme.success : row.kind === "deletion" ? theme.error : row.kind === "hunk" ? theme.accent : undefined}>
                {row.text}
              </Text>
            </Text>
          </Box>
        ))}
        <Box marginTop={compact ? 0 : 1} flexDirection="column" minHeight={0} flexShrink={1} overflowY="hidden">
          <Box flexShrink={0}><Text color={theme.secondary} bold>Conversation · sample</Text></Box>
          <Box flexShrink={0} flexDirection="column">
            <Transcript
              lines={compact ? SAMPLE_CONVERSATION.slice(0, 2).map(line => ({ ...line, spaceBefore: false })) : SAMPLE_CONVERSATION}
              outputsExpanded={false}
              detailsExpanded={false}
              width={safeWidth}
            />
          </Box>
          {!compact ? (
            <Box flexShrink={0} borderStyle="round" borderColor={theme.border} paddingX={1} width={safeWidth}>
              <Text color={theme.primary} wrap="truncate-end">› <Text color={theme.muted}>Ask Pace or type /</Text></Text>
            </Box>
          ) : null}
        </Box>
      </Box>
    </ColorSchemeContext>
  );
}
