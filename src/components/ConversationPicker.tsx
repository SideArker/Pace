import { useTheme } from "../shared/colors.js";
import React from "react";
import { Box, Text } from "ink";
import { menuWindow, type ConversationChoice } from "./conversation-menu-utils.js";

export function ConversationPicker({
  choices,
  activeId,
  selectedIndex,
  focused,
  width,
  maxItems = 5,
  marginTop = 0,
  missingProjectPaths = [],
  searchQuery = "",
  compact = false,
}: {
  choices: ConversationChoice[];
  activeId?: string;
  selectedIndex: number;
  focused: boolean;
  width?: number;
  maxItems?: number;
  marginTop?: number;
  missingProjectPaths?: string[];
  searchQuery?: string;
  compact?: boolean;
}) {
  const theme = useTheme();
  const planningTheme = useTheme("planning");
  const query = searchQuery.trim().toLowerCase();
  const filteredChoices = query
    ? choices.filter(choice => {
        const title = (choice.title ?? "").toLowerCase();
        const prompt = (choice.prompt ?? "").toLowerCase();
        const id = choice.id.toLowerCase();
        const path = (choice.projectPath ?? "").toLowerCase();
        const sectionTitle = (choice.sectionTitle ?? "").toLowerCase();
        return (
          title.includes(query) ||
          prompt.includes(query) ||
          id.includes(query) ||
          path.includes(query) ||
          sectionTitle.includes(query)
        );
      })
    : choices;

  const anchor = focused ? selectedIndex : Math.max(0, filteredChoices.findIndex(choice => choice.id === activeId));
  const pace = filteredChoices.map((choice, index) => ({ choice, index })).filter(({ choice }) => (choice.section ?? "pace") === "pace");
  const saved = filteredChoices.map((choice, index) => ({ choice, index })).filter(({ choice }) => choice.section === "saved");
  const paceLimit = saved.length ? Math.min(pace.length, Math.max(1, maxItems - saved.length, Math.ceil(maxItems / 2))) : maxItems;
  const savedLimit = pace.length ? Math.max(1, maxItems - paceLimit) : maxItems;
  const windowFor = (items: typeof pace, limit: number) => {
    const selected = items.findIndex(item => item.index === anchor);
    const waiting = !focused ? items.findIndex(item => (item.choice.state === "approval" || item.choice.state === "question") && item.choice.id !== activeId) : -1;
    const { start } = menuWindow(items.length, Math.max(0, waiting >= 0 ? waiting : selected), limit);
    return items.slice(start, start + limit);
  };
  // Browse one continuous list; reserve separate previews only while unfocused.
  const { start, end } = menuWindow(filteredChoices.length, anchor, maxItems);
  const visiblePace = focused ? pace.filter(({ index }) => index >= start && index < end) : windowFor(pace, paceLimit);
  const visibleSaved = focused ? saved.filter(({ index }) => index >= start && index < end) : windowFor(saved, savedLimit);
  const showHints = width === undefined || width >= 50;

  // Group counts for headers
  const sectionCounts = new Map<string, number>();
  for (const choice of filteredChoices) {
    const title = choice.sectionTitle || (choice.section === "pace" ? "This pace" : "Saved conversations");
    sectionCounts.set(title, (sectionCounts.get(title) ?? 0) + 1);
  }

  return (
    <Box flexDirection="column" borderStyle={compact ? undefined : "round"} borderColor={focused ? theme.primary : theme.border} paddingX={compact ? 0 : 1} width={width} marginTop={marginTop} flexShrink={compact ? 0 : 1}>
      <Text color={theme.muted} bold wrap="truncate">
        Conversations {showHints ? <Text dimColor>· ↓ to select · Enter switch · Esc back</Text> : null}
      </Text>
      {focused ? (
        <Box gap={1} marginY={0}>
          <Text color={theme.primary}>Search repo/convo:</Text>
          <Text color={undefined} bold>{searchQuery || ""}</Text>
          <Text color={theme.primary}>█</Text>
          {query && filteredChoices.length === 0 ? <Text color={theme.error}>(no matches)</Text> : null}
        </Box>
      ) : null}
      {(["pace", "saved"] as const).map(section => {
        const visible = section === "pace" ? visiblePace : visibleSaved;
        if (!visible.length) return null;
        return (
          <React.Fragment key={section}>
            {!compact && section === "pace" && (!focused || visible[0]?.index === pace[0]?.index) ? (
              <Text color={theme.dim} bold>This pace ({pace.length})</Text>
            ) : null}
            {visible.map(({ choice, index }, position) => {
              const selected = focused && index === selectedIndex;
              const current = choice.id === activeId;
              const currentColor = choice.kind === "planning" ? theme.accent : theme.primary;
              const rowTheme = choice.kind === "planning" ? planningTheme : theme;
              const rowBg = current ? rowTheme.badgeBg : undefined;
              const currentFg = rowTheme.badgeText ?? currentColor;
              const prompt = (choice.title || choice.prompt).replace(/\s+/g, " ").trim();
              const stateColor = current && rowBg
                ? (choice.state === "approval" ? theme.warning : currentFg)
                : choice.state === "approval" ? theme.warning
                : choice.state === "question" ? theme.accent
                : choice.state === "running" ? theme.primary
                : choice.state === "done" ? theme.secondary
                : current ? currentFg : theme.dim;
              const stateLabel = choice.state === "approval" ? "approve" : choice.state === "question" ? "answer" : choice.state === "running" ? "running" : choice.state === "done" ? "done" : current ? "current" : "ready";

              const sectionTitle = choice.sectionTitle || "Saved conversations";
              const prevSectionTitle = position > 0 ? (visible[position - 1]?.choice.sectionTitle || "Saved conversations") : undefined;
              const isFirstInSavedSection = section === "saved" && (position === 0 || sectionTitle !== prevSectionTitle);
              const count = sectionCounts.get(sectionTitle) ?? visible.length;

              return (
                <React.Fragment key={choice.id}>
                  {!compact && isFirstInSavedSection ? (
                    <Text color={theme.dim} bold>{sectionTitle} ({count})</Text>
                  ) : null}
                  {isFirstInSavedSection && choice.projectPath && missingProjectPaths.includes(choice.projectPath)
                    ? <Text color={theme.error}>(missing; use pace reconnect)</Text>
                    : null}
                  <Box gap={1} backgroundColor={rowBg}>
                    <Box flexShrink={0}><Text color={current ? currentFg : selected ? currentColor : theme.dim} bold={selected || current}>{selected ? "▶" : current ? "●" : " "}</Text></Box>
                    <Box flexShrink={0}><Text color={current ? currentFg : theme.muted} bold={current}>{choice.id.slice(0, 8)}</Text></Box>
                    {choice.kind === "planning" ? <Box flexShrink={0}><Text color={current && rowBg ? currentFg : theme.accent} bold>[plan]</Text></Box> : null}
                    <Box flexShrink={0}><Text color={stateColor}>{stateLabel}</Text></Box>
                    <Text color={current ? currentFg : selected ? undefined : theme.muted} bold={current || selected} wrap="truncate">{prompt.slice(0, 60) || (choice.kind === "planning" ? "New plan" : "New conversation")}</Text>
                  </Box>
                </React.Fragment>
              );
            })}
          </React.Fragment>
        );
      })}
      {!compact && filteredChoices.length > visiblePace.length + visibleSaved.length ? <Text color={theme.dim}>Showing {visiblePace.length + visibleSaved.length} of {filteredChoices.length}</Text> : null}
    </Box>
  );
}
