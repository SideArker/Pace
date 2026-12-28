import { useTheme } from "../shared/colors.js";
import React from "react";
import { Box, Text } from "ink";
import { menuWindow, truncateWithEllipsis } from "./conversation-menu-utils.js";

export const MAX_COMMAND_MENU_RESULTS = 8;

function isSkillCommand(cmd: string, skillSet: ReadonlySet<string>): boolean {
  return (cmd.startsWith("/skills auto ") && (skillSet.has(`/${cmd.slice("/skills auto ".length)}`) || skillSet.has(cmd.slice("/skills auto ".length)))) ||
    cmd.startsWith("/@") ||
    cmd.startsWith("@") ||
    skillSet.has(cmd) ||
    skillSet.has(cmd.replace(/^[/@]/, ""));
}

export function measureCommandMenuLayout({
  matches,
  selectedIndex,
  maxHeight,
  skillNames,
}: {
  matches: readonly string[];
  selectedIndex: number;
  maxHeight?: number;
  skillNames?: ReadonlySet<string> | readonly string[];
}): { start: number; end: number; maxVisible: number; rows: number; hasCommands: boolean; hasSkillDivider: boolean } {
  if (!matches.length) {
    return { start: 0, end: 0, maxVisible: 0, rows: 0, hasCommands: false, hasSkillDivider: false };
  }
  const skillSet = skillNames instanceof Set ? skillNames : new Set(skillNames ?? []);
  const isSkill = (cmd: string) => isSkillCommand(cmd, skillSet);
  const capacity = Math.min(MAX_COMMAND_MENU_RESULTS, matches.length);

  const compute = (count: number) => {
    const { start, end } = menuWindow(matches.length, selectedIndex, count);
    const window = matches.slice(start, end);
    const hasCommands = window.some(match => !isSkill(match));
    const hasSkillDivider = hasCommands && window.some((match, offset) => isSkill(match) && offset > 0 && !isSkill(window[offset - 1]!));
    const rows = 4 + window.length + (matches.length > window.length ? 1 : 0) + (hasSkillDivider ? 1 : 0);
    return { start, end, maxVisible: count, rows, hasCommands, hasSkillDivider };
  };

  if (maxHeight === undefined) return compute(capacity);
  for (let count = capacity; count >= 1; count--) {
    const candidate = compute(count);
    if (candidate.rows <= maxHeight) return candidate;
  }
  return compute(1);
}

export function CommandMenu({
  matches,
  descriptions = {},
  args = {},
  selectedIndex,
  width,
  maxHeight,
  skillNames,
  autoLaunchSkills = [],
}: {
  matches: string[];
  descriptions?: Record<string, string>;
  args?: Record<string, string>;
  selectedIndex: number;
  width?: number;
  maxHeight?: number;
  skillNames?: ReadonlySet<string> | readonly string[];
  autoLaunchSkills?: readonly string[];
}) {
  const theme = useTheme();
  const skillSet = skillNames instanceof Set ? skillNames : new Set(skillNames ?? []);
  const isSkill = (cmd: string) => isSkillCommand(cmd, skillSet);

  const termWidth = width ?? 80;
  const maxColWidth = Math.max(12, Math.min(32, Math.floor(termWidth * 0.4)));
  const commandDisplayLength = (command: string) =>
    command.length + (args[command] ? args[command]!.length + 1 : 0);
  const maxMatchLength = matches.length > 0 ? Math.max(...matches.map(commandDisplayLength)) : 14;
  const commandColWidth = Math.max(12, Math.min(maxColWidth, maxMatchLength));
  const maxDescWidth = Math.max(15, termWidth - commandColWidth - 8);

  const layout = measureCommandMenuLayout({ matches, selectedIndex, maxHeight, skillNames: skillSet });
  const { start, end, hasCommands } = layout;

  const visibleMatches = matches.slice(start, end);
  const allVisibleAreSkills = visibleMatches.length > 0 && visibleMatches.every(isSkill);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1} width={width} maxHeight={maxHeight} overflowY="hidden">
      <Text color={allVisibleAreSkills ? theme.accent : theme.primary} bold>
        {allVisibleAreSkills ? "◈ Skills" : "◈ Commands"}
      </Text>
      {visibleMatches.map((match, offset) => {
        const selected = start + offset === selectedIndex;
        const argText = args[match];
        const rawDesc = descriptions[match] ?? "";
        const firstLine = rawDesc.split(/\r?\n/)[0]?.trim() ?? "";
        const displayDescription = truncateWithEllipsis(firstLine, maxDescWidth);
        const matchIsSkill = isSkill(match);
        const autoSkillName = match.startsWith("/skills auto ") ? match.slice("/skills auto ".length) : match.replace(/^[/@]/, "");
        const onLaunch = matchIsSkill && autoLaunchSkills.includes(autoSkillName);
        const isFirstSkillInWindow = hasCommands && matchIsSkill && (offset === 0 ? false : !isSkill(visibleMatches[offset - 1]!));

        return (
          <React.Fragment key={match}>
            {isFirstSkillInWindow ? (
              <Box marginTop={0}>
                <Text color={theme.accent} bold>◈ Skills</Text>
              </Box>
            ) : null}
            <Box gap={1}>
              <Text color={selected ? theme.secondary : theme.dim} bold={selected}>
                {selected ? "▶" : " "}
              </Text>
              <Box width={commandColWidth} flexShrink={0}>
                <Text wrap="truncate">
                  <Text color={matchIsSkill ? theme.accent : theme.primary} bold>
                    {match}
                  </Text>
                  {argText ? <Text color={theme.muted}> {argText}</Text> : null}
                </Text>
              </Box>
              <Box flexGrow={1} flexShrink={1}>
                <Text color={selected ? theme.muted : theme.dim} wrap="truncate">
                  {onLaunch ? "ON-LAUNCH · " : ""}{truncateWithEllipsis(displayDescription, Math.max(4, maxDescWidth - (onLaunch ? 12 : 0)))}
                </Text>
              </Box>
            </Box>
          </React.Fragment>
        );
      })}
      {matches.length > visibleMatches.length ? <Text color={theme.dim}>{start + 1}–{end} of {matches.length}</Text> : null}
      <Box marginTop={0}>
        <Text color={theme.dim}>↑/↓ select · Tab complete · Alt+A toggle skill</Text>
      </Box>
    </Box>
  );
}
