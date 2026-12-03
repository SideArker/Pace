import { ColorSchemeContext, useTheme } from "../shared/colors.js";
import { useContext, useMemo } from "react";
import { Box, Text } from "ink";
import { basename } from "node:path";
import { getGitBranch } from "../core/system/git.js";

const paceShadowLetters = [
  ["  ██████╗ ", "  █████╗ ", "  ██████╗ ", "███████╗"],
  ["  ██╔══██╗", " ██╔══██╗", " ██╔════╝ ", "██╔════╝"],
  ["  ██████╔╝", " ███████║", " ██║      ", "█████╗  "],
  ["  ██╔═══╝ ", " ██╔══██║", " ██║      ", "██╔══╝  "],
  ["  ██║     ", " ██║  ██║", " ╚██████╗ ", "███████╗"],
  ["  ╚═╝     ", " ╚═╝  ╚═╝", "  ╚═════╝ ", "╚══════╝"],
] as const;

const paceMicroLetters = [
  ["  █▀█ ", "▄▀█ ", "█▀▀ ", "█▀▀"],
  ["  █▀▀ ", "█▀█ ", "█▄▄ ", "██▄"],
] as const;

export const letterGradients = ["#59E6A7", "#4ADE80", "#2DD4BF", "#38BDF8"] as const;

const christmasTree = [
  { text: "   ★   ", ornament: "accent" as const },
  { text: "  ▲▲▲  ", ornament: "tree" as const },
  { text: " ▲●▲▲▲ ", ornament: "tree" as const },
  { text: "▲▲▲▲●▲▲", ornament: "tree" as const },
  { text: "▲▲●▲▲▲▲", ornament: "tree" as const },
  { text: "   ║   ", ornament: "trunk" as const },
] as const;

const flyingReindeer = [
  "         \\ /    \\ /    *  ",
  "   *     (o)>   (o)>      ",
  "    ____/ /____/ /     .  ",
  "   /____/ /____/ /        ",
  "    //  \\\\ //  \\\\     *   ",
  "   ^    ^ ^    ^          ",
] as const;

function ChristmasTreeRow({ row }: { row: typeof christmasTree[number] }) {
  const theme = useTheme();
  if (row.ornament === "accent") return <Text color={theme.accent} bold>{row.text}</Text>;
  if (row.ornament === "trunk") return <Text color={theme.warning}>{row.text}</Text>;
  return (
    <Text>
      {[...row.text].map((ch, idx) => (
        <Text
          key={idx}
          color={ch === "●" ? (idx % 2 === 0 ? theme.primary : theme.accent) : theme.success}
          bold={ch === "●"}
        >
          {ch}
        </Text>
      ))}
    </Text>
  );
}

function ReindeerRow({ row }: { row: string }) {
  const theme = useTheme();
  return (
    <Text>
      {[...row].map((ch, idx) => {
        const color = ch === "o"
          ? theme.primary
          : ch === "*"
            ? theme.accent
            : ch === "."
              ? theme.secondary
              : theme.dim;
        return (
          <Text key={idx} color={color} bold={ch === "o" || ch === "*"}>
            {ch}
          </Text>
        );
      })}
    </Text>
  );
}

export function HeaderLogo({ width }: { width: number }) {
  const scheme = useContext(ColorSchemeContext);
  const theme = useTheme();
  const isChristmas = scheme === "christmas";

  if (isChristmas) {
    const showTree = width >= 52;
    const showReindeer = width >= 82;
    return (
      <Box flexDirection="column">
        {width >= 42 ? (
          <Box flexDirection="column">
            {paceShadowLetters.map((row, rIdx) => (
              <Box key={rIdx}>
                {showTree ? (
                  <Box marginRight={1}>
                    <ChristmasTreeRow row={christmasTree[rIdx]!} />
                  </Box>
                ) : null}
                {row.map((letter, lIdx) => (
                  <Text key={lIdx} color={lIdx % 2 === 0 ? theme.primary : theme.secondary} bold>
                    {letter}
                  </Text>
                ))}
                {showReindeer ? (
                  <Box marginLeft={2}>
                    <ReindeerRow row={flyingReindeer[rIdx]!} />
                  </Box>
                ) : null}
              </Box>
            ))}
          </Box>
        ) : width >= 24 ? (
          <Box flexDirection="column">
            {paceMicroLetters.map((row, rIdx) => (
              <Box key={rIdx}>
                {row.map((letter, lIdx) => (
                  <Text key={lIdx} color={lIdx % 2 === 0 ? theme.primary : theme.secondary} bold>
                    {letter}
                  </Text>
                ))}
                {rIdx === 0 && width >= 28 ? <Text color={theme.accent}> *</Text> : null}
                {rIdx === 1 && width >= 28 ? <Text color={theme.primary}> *</Text> : null}
              </Box>
            ))}
          </Box>
        ) : (
          <Text color={theme.primary} bold>
            * <Text color={theme.secondary}>PACE</Text> *
          </Text>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {width >= 42 ? (
        <Box flexDirection="column">
          {paceShadowLetters.map((row, rIdx) => (
            <Box key={rIdx}>
              {row.map((letter, lIdx) => (
                <Text key={lIdx} color={[theme.secondary, theme.success, theme.accent, theme.primary][lIdx]} bold>
                  {letter}
                </Text>
              ))}
            </Box>
          ))}
        </Box>
      ) : width >= 24 ? (
        <Box flexDirection="column">
          {paceMicroLetters.map((row, rIdx) => (
            <Box key={rIdx}>
              {row.map((letter, lIdx) => (
                <Text key={lIdx} color={[theme.secondary, theme.success, theme.accent, theme.primary][lIdx]} bold>
                  {letter}
                </Text>
              ))}
            </Box>
          ))}
        </Box>
      ) : (
        <Text color={theme.secondary} bold>
          ⚡ PACE
        </Text>
      )}
    </Box>
  );
}

export function HeaderStatus({
  project,
  vexState,
  sessionKind,
}: {
  project: string;
  vexState: "connecting" | "connected" | "failed";
  sessionKind?: "normal" | "planning";
  width?: number;
}) {
  const scheme = useContext(ColorSchemeContext);
  const theme = useTheme();
  const branch = useMemo(() => getGitBranch(project), [project]);

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box gap={1} flexWrap="wrap">
        <Text color={theme.secondary} bold>
          📁 {basename(project)}
        </Text>
        {branch ? <Text color={theme.primary}>⎇ {branch}</Text> : null}
        {sessionKind === "planning" ? <Text color={theme.accent} bold>◈ PLANNING</Text> : null}
        <Text
          color={
            vexState === "connected"
              ? theme.success
              : vexState === "failed"
                ? theme.error
                : theme.warning
          }
        >
          {vexState === "connected"
            ? "● Vex MCP connected"
            : vexState === "failed"
              ? "⨯ Vex MCP unavailable"
              : "◌ Vex MCP connecting..."}
        </Text>
        {scheme === "christmas" ? <Text color={theme.primary}>*</Text> : null}
      </Box>
    </Box>
  );
}

export function Header(props: Parameters<typeof HeaderStatus>[0]) {
  return <Box flexDirection="column"><HeaderLogo width={props.width ?? 80} /><HeaderStatus {...props} /></Box>;
}
