import { useTheme } from "../shared/colors.js";
import React from "react";
import { Box, Text } from "ink";
import { menuWindow, type ConversationChoice } from "./conversation-menu-utils.js";

export function estimateConversationPickerRows({
  choices,
  focused = false,
  compact = false,
  maxItems = 5,
  maxHeight,
  missingProjectPaths = [],
  searchQuery = "",
  activeId,
}: {
  choices: readonly ConversationChoice[];
  focused?: boolean;
  compact?: boolean;
  maxItems?: number;
  maxHeight?: number;
  missingProjectPaths?: readonly string[];
  searchQuery?: string;
  activeId?: string;
}): number {
  const query = searchQuery.trim().toLowerCase();
  const filtered = query
    ? choices.filter(choice =>
        (choice.title ?? "").toLowerCase().includes(query) ||
        (choice.prompt ?? "").toLowerCase().includes(query) ||
        choice.id.toLowerCase().includes(query) ||
        (choice.projectPath ?? "").toLowerCase().includes(query) ||
        (choice.sectionTitle ?? "").toLowerCase().includes(query))
    : choices;
  const pace = filtered.filter(choice => (choice.section ?? "pace") === "pace");
  const saved = filtered.filter(choice => choice.section === "saved");
  const distinctSavedHeaders = new Set(saved.map(item => item.sectionTitle || "Saved conversations")).size;
  const hasMissing = saved.some(item => item.projectPath && missingProjectPaths.includes(item.projectPath));
  const baseOverhead = (compact ? 1 : 3) + (focused ? 1 : 0);
  const potentialSummary = !compact && filtered.length > maxItems ? 1 : 0;
  const extraSectionHeaders = !compact
    ? (pace.length > 0 && (!focused || !activeId || pace[0]?.id === activeId || filtered.length <= maxItems) ? 1 : 0) + distinctSavedHeaders + (hasMissing ? 1 : 0)
    : 0;
  const rawRows = baseOverhead + extraSectionHeaders + Math.min(maxItems, Math.max(0, filtered.length)) + potentialSummary;
  return maxHeight !== undefined ? Math.min(maxHeight, rawRows) : rawRows;
}

export function ConversationPicker({
  choices,
  activeId,
  selectedIndex,
  focused,
  width,
  maxItems = 5,
  maxHeight,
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
  maxHeight?: number;
  marginTop?: number;
  missingProjectPaths?: string[];
  searchQuery?: string;
  compact?: boolean;
}) {
  const theme = useTheme();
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

  let effectiveMaxItems = maxItems;
  if (maxHeight !== undefined && !compact) {
    const chrome = 3 + (focused ? 1 : 0); // border(2) + title(1) + optional search(1)
    for (let candidate = Math.max(1, maxItems); candidate >= 1; candidate--) {
      const cMenu = menuWindow(filteredChoices.length, anchor, candidate);
      const cVisiblePace = focused ? pace.filter(({ index }) => index >= cMenu.start && index < cMenu.end) : windowFor(pace, saved.length ? Math.min(pace.length, Math.max(1, candidate - saved.length, Math.ceil(candidate / 2))) : candidate);
      const cVisibleSaved = focused ? saved.filter(({ index }) => index >= cMenu.start && index < cMenu.end) : windowFor(saved, pace.length ? Math.max(1, candidate - (saved.length ? Math.min(pace.length, Math.max(1, candidate - saved.length, Math.ceil(candidate / 2))) : candidate)) : candidate);
      const paceHdr = cVisiblePace.length > 0 && (!focused || cVisiblePace[0]?.index === pace[0]?.index) ? 1 : 0;
      let savedHdrs = 0;
      let missingHdrs = 0;
      let prevSaved: string | undefined;
      for (const { choice } of cVisibleSaved) {
        const sTitle = choice.sectionTitle || "Saved conversations";
        if (sTitle !== prevSaved) {
          savedHdrs++;
          if (choice.projectPath && missingProjectPaths.includes(choice.projectPath)) missingHdrs++;
          prevSaved = sTitle;
        }
      }
      const shown = cVisiblePace.length + cVisibleSaved.length;
      const summaryRow = filteredChoices.length > shown ? 1 : 0;
      const needed = chrome + paceHdr + savedHdrs + missingHdrs + shown + summaryRow;
      effectiveMaxItems = candidate;
      if (needed <= maxHeight) break;
    }
  }

  const boundedPaceLimit = saved.length ? Math.min(pace.length, Math.max(1, effectiveMaxItems - saved.length, Math.ceil(effectiveMaxItems / 2))) : effectiveMaxItems;
  const boundedSavedLimit = pace.length ? Math.max(1, effectiveMaxItems - boundedPaceLimit) : effectiveMaxItems;
  const boundedWindow = menuWindow(filteredChoices.length, anchor, effectiveMaxItems);
  const finalVisiblePace = focused ? pace.filter(({ index }) => index >= boundedWindow.start && index < boundedWindow.end) : windowFor(pace, boundedPaceLimit);
  const finalVisibleSaved = focused ? saved.filter(({ index }) => index >= boundedWindow.start && index < boundedWindow.end) : windowFor(saved, boundedSavedLimit);

  return (
    <Box flexDirection="column" borderStyle={compact ? undefined : "round"} borderColor={focused ? theme.primary : theme.border} paddingX={compact ? 0 : 1} width={width} maxHeight={maxHeight} overflowY="hidden" marginTop={marginTop} flexShrink={compact ? 0 : 1}>
      <Text color={theme.muted} bold wrap="truncate">
        Conversations {showHints ? <Text dimColor>· ↓ to select · Enter switch · Esc back</Text> : null}
      </Text>
      {focused ? (
        <Box gap={1} marginY={0} flexShrink={0}>
          <Text color={theme.primary}>Search repo/convo:</Text>
          <Text color={undefined} bold>{searchQuery || ""}</Text>
          <Text color={theme.primary}>█</Text>
          {query && filteredChoices.length === 0 ? <Text color={theme.error}>(no matches)</Text> : null}
        </Box>
      ) : null}
      {(["pace", "saved"] as const).map(section => {
        const visible = section === "pace" ? finalVisiblePace : finalVisibleSaved;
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
              const prompt = (choice.title || choice.prompt).replace(/\s+/g, " ").trim();
              const stateColor = choice.state === "approval" ? theme.warning : choice.state === "question" ? theme.accent : choice.state === "running" ? theme.primary : choice.state === "done" ? theme.secondary : current ? currentColor : theme.dim;
              const stateLabel = choice.state === "approval" ? "approve" : choice.state === "question" ? "answer" : choice.state === "running" ? "running" : choice.state === "done" ? "done" : current ? "current" : "ready";

              const sectionTitle = choice.sectionTitle || "Saved conversations";
              const prevSectionTitle = position > 0 ? (visible[position - 1]?.choice.sectionTitle || "Saved conversations") : undefined;
              const isFirstInSavedSection = section === "saved" && (position === 0 || sectionTitle !== prevSectionTitle);
              const count = sectionCounts.get(sectionTitle) ?? visible.length;

              return (
                <React.Fragment key={choice.id}>
                  {!compact && isFirstInSavedSection ? (
                    <Text color={theme.dim} bold wrap="truncate">{sectionTitle} ({count})</Text>
                  ) : null}
                  {isFirstInSavedSection && choice.projectPath && missingProjectPaths.includes(choice.projectPath)
                    ? <Text color={theme.error} wrap="truncate">(missing; use pace reconnect)</Text>
                    : null}
                  <Box gap={1} width={width && !compact ? Math.max(10, width - 4) : width}>
                    <Box flexShrink={0}><Text color={selected || current ? currentColor : theme.dim} bold={selected || current}>{selected ? "▶" : current ? "●" : " "}</Text></Box>
                    {choice.kind === "planning" ? <Box flexShrink={0}><Text color={theme.accent} bold>[plan]</Text></Box> : null}
                    <Box flexGrow={1} flexShrink={1}>
                      <Text color={current ? currentColor : selected ? undefined : theme.muted} bold={current || selected} wrap="truncate">
                        {prompt || (choice.kind === "planning" ? "New plan" : "New conversation")}
                      </Text>
                    </Box>
                    <Box flexShrink={0}><Text color={stateColor}>{stateLabel}</Text></Box>
                  </Box>
                </React.Fragment>
              );
            })}
          </React.Fragment>
        );
      })}
      {!compact && filteredChoices.length > finalVisiblePace.length + finalVisibleSaved.length ? <Text color={theme.dim} wrap="truncate">Showing {finalVisiblePace.length + finalVisibleSaved.length} of {filteredChoices.length}</Text> : null}
    </Box>
  );
}
