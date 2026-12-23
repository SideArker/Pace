import { useTheme } from "../shared/colors.js";
import React, { memo } from "react";
import { Box, Text } from "ink";
import { menuWindow, type ConversationChoice } from "./conversation-menu-utils.js";

export const MAX_DOCK_CONVERSATIONS = 10;

type ChoicesCache = {
  sectionCounts: Map<string, number>;
  haystacks: string[];
};

const choicesCache = new WeakMap<readonly ConversationChoice[], ChoicesCache>();

function getChoicesCache(choices: readonly ConversationChoice[]): ChoicesCache {
  const existing = choicesCache.get(choices);
  if (existing) return existing;
  const sectionCounts = new Map<string, number>();
  const haystacks: string[] = new Array(choices.length);
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i]!;
    const title = choice.section !== "saved" ? "This pace" : choice.sectionTitle || "Saved conversations";
    sectionCounts.set(title, (sectionCounts.get(title) ?? 0) + 1);
    haystacks[i] = [choice.title, choice.prompt, choice.id, choice.projectPath, choice.sectionTitle]
      .filter((value): value is string => !!value)
      .join("\n")
      .toLowerCase();
  }
  const built = { sectionCounts, haystacks };
  choicesCache.set(choices, built);
  return built;
}

type PickerItem = { choice: ConversationChoice; index: number };
type PickerLayout = {
  visible: PickerItem[];
  filteredCount: number;
  rows: number;
  border: boolean;
  title: boolean;
  search: boolean;
  sectionHeaders: boolean;
  missingLabels: boolean;
  summary: boolean;
  firstPaceId?: string;
};

function conversationPickerLayout({
  choices, activeId, selectedIndex, focused, compact, maxItems, maxHeight, missingProjectPaths, searchQuery,
}: {
  choices: readonly ConversationChoice[];
  activeId?: string;
  selectedIndex: number;
  focused: boolean;
  compact: boolean;
  maxItems: number;
  maxHeight?: number;
  missingProjectPaths: readonly string[];
  searchQuery: string;
}): PickerLayout {
  const query = searchQuery.trim().toLowerCase();
  const cache = getChoicesCache(choices);
  const filtered: ConversationChoice[] = [];
  if (!query) {
    for (let i = 0; i < choices.length; i++) filtered.push(choices[i]!);
  } else {
    for (let i = 0; i < choices.length; i++) {
      if (cache.haystacks[i]!.includes(query)) filtered.push(choices[i]!);
    }
  }
  const firstPaceId = filtered.find(choice => choice.section !== "saved")?.id;
  const indexFor = (id?: string) => id ? filtered.findIndex(choice => choice.id === id) : -1;
  const waitingIndex = !focused ? filtered.findIndex(choice => choice.id !== activeId && (choice.state === "approval" || choice.state === "question")) : -1;
  const anchor = focused
    ? Math.max(0, Math.min(selectedIndex, filtered.length - 1))
    : Math.max(0, waitingIndex >= 0 ? waitingIndex : indexFor(activeId));
  const cappedMaxItems = Math.max(1, Math.min(maxItems, MAX_DOCK_CONVERSATIONS));

  const assess = (count: number, dense: number): PickerLayout => {
    const window = menuWindow(filtered.length, anchor, count);
    const visible = filtered.slice(window.start, window.end).map((choice, index) => ({ choice, index: window.start + index }));
    const border = !compact && dense < 4;
    const title = dense < 5;
    const search = focused && dense < 3;
    const sectionHeaders = !compact && dense < 1;
    const missingLabels = !compact && dense < 0;
    const summary = !compact && dense < 2 && filtered.length > visible.length;
    const chrome = (border ? 2 : 0) + (title ? 1 : 0) + (search ? 1 : 0);
    let sectionRows = 0;
    let missingRows = 0;
    let prevTitle: string | undefined;
    for (let index = 0; index < visible.length; index++) {
      const choice = visible[index]!.choice;
      const isPace = choice.section !== "saved";
      const title = isPace ? "This pace" : choice.sectionTitle || "Saved conversations";
      const newSection = index === 0 || prevTitle !== title;
      prevTitle = title;
      if (sectionHeaders && newSection && (!isPace || choice.id === firstPaceId)) sectionRows += 1;
      if (missingLabels && newSection && choice.projectPath && missingProjectPaths.includes(choice.projectPath)) missingRows += 1;
    }
    const summaryRows = summary ? 1 : 0;
    return {
      visible,
      filteredCount: filtered.length,
      rows: chrome + sectionRows + missingRows + visible.length + summaryRows,
      border,
      title,
      search,
      sectionHeaders,
      missingLabels,
      summary,
      firstPaceId,
    };
  };

  if (maxHeight === undefined) return assess(cappedMaxItems, 0);
  for (let dense = -1; dense <= 5; dense++) {
    const border = !compact && dense < 4;
    const title = dense < 5;
    const search = focused && dense < 3;
    const chrome = (border ? 2 : 0) + (title ? 1 : 0) + (search ? 1 : 0);
    const upper = Math.max(1, Math.min(cappedMaxItems, filtered.length || 1, Math.max(1, maxHeight - chrome)));
    for (let count = upper; count >= 1; count--) {
      const layout = assess(count, dense);
      if (layout.rows <= maxHeight) return layout;
    }
  }
  // A one-row terminal can still show the keyboard-selected conversation.
  return assess(1, 5);
}

export function estimateConversationPickerRows({
  choices,
  focused = false,
  compact = false,
  maxItems,
  maxHeight,
  missingProjectPaths = [],
  searchQuery = "",
  activeId,
  selectedIndex = 0,
}: {
  choices: readonly ConversationChoice[];
  focused?: boolean;
  compact?: boolean;
  maxItems?: number;
  maxHeight?: number;
  missingProjectPaths?: readonly string[];
  searchQuery?: string;
  activeId?: string;
  selectedIndex?: number;
}): number {
  return conversationPickerLayout({
    choices,
    focused,
    compact,
    maxItems: Math.min(maxItems ?? MAX_DOCK_CONVERSATIONS, MAX_DOCK_CONVERSATIONS),
    maxHeight,
    missingProjectPaths,
    searchQuery,
    activeId,
    selectedIndex,
  }).rows;
}

export const ConversationPicker = memo(function ConversationPicker({
  choices,
  activeId,
  selectedIndex,
  focused,
  width,
  maxItems,
  maxHeight,
  marginTop = 0,
  missingProjectPaths = [],
  searchQuery = "",
  compact = false,
}: {
  choices: readonly ConversationChoice[];
  activeId?: string;
  selectedIndex: number;
  focused: boolean;
  width?: number;
  maxItems?: number;
  maxHeight?: number;
  marginTop?: number;
  missingProjectPaths?: readonly string[];
  searchQuery?: string;
  compact?: boolean;
}) {
  const theme = useTheme();
  const cache = getChoicesCache(choices);
  const layout = conversationPickerLayout({
    choices,
    activeId,
    selectedIndex,
    focused,
    compact,
    maxItems: Math.min(maxItems ?? MAX_DOCK_CONVERSATIONS, MAX_DOCK_CONVERSATIONS),
    maxHeight,
    missingProjectPaths,
    searchQuery,
  });
  const filteredCount = layout.filteredCount;
  const sectionCounts = cache.sectionCounts;
  const showHints = width === undefined || width >= 50;
  const dense = maxHeight !== undefined && layout.rows <= maxHeight && !layout.border;
  return (
    <Box flexDirection="column" borderStyle={layout.border ? "round" : undefined} borderColor={focused ? theme.primary : theme.border} paddingX={layout.border ? 1 : 0} width={width} maxHeight={maxHeight} overflowY="hidden" marginTop={marginTop} flexShrink={compact ? 0 : 1}>
      {layout.title ? <Text color={theme.muted} bold wrap="truncate">Conversations{showHints && !dense ? <Text dimColor> · ↓ select · Enter switch · Esc back</Text> : null}</Text> : null}
      {layout.search ? (
        <Text wrap="truncate"><Text color={theme.primary}>Search repo/convo: </Text><Text bold>{searchQuery || ""}</Text><Text color={theme.primary}>█</Text>{searchQuery && filteredCount === 0 ? <Text color={theme.error}> (no matches)</Text> : null}</Text>
      ) : null}
      {layout.visible.map(({ choice, index }, position) => {
        const selected = focused && index === selectedIndex;
        const current = choice.id === activeId;
        const currentColor = choice.kind === "planning" ? theme.accent : theme.primary;
        const prompt = (choice.title || choice.prompt).replace(/\s+/g, " ").trim();
        const stateColor = choice.state === "approval" ? theme.warning : choice.state === "question" ? theme.accent : choice.state === "running" ? theme.primary : choice.state === "failed" ? theme.error : choice.state === "done" ? theme.secondary : current ? currentColor : theme.dim;
        const stateLabel = choice.state === "approval" ? "approve" : choice.state === "question" ? "answer" : choice.state === "running" ? "running" : choice.state === "failed" ? "failed" : choice.state === "interrupted" ? "interrupted" : choice.state === "done" ? "done" : current ? "current" : "ready";
        const isPace = choice.section !== "saved";
        const sectionTitle = isPace ? "This pace" : choice.sectionTitle || "Saved conversations";
        const previousTitle = position > 0 ? (layout.visible[position - 1]!.choice.section !== "saved" ? "This pace" : layout.visible[position - 1]!.choice.sectionTitle || "Saved conversations") : undefined;
        const newSection = position === 0 || previousTitle !== sectionTitle;
        return <React.Fragment key={choice.id}>
          {layout.sectionHeaders && newSection && (!isPace || choice.id === layout.firstPaceId) ? <Text color={theme.dim} bold wrap="truncate">{sectionTitle} ({sectionCounts.get(sectionTitle) ?? 1})</Text> : null}
          {layout.missingLabels && newSection && choice.projectPath && missingProjectPaths.includes(choice.projectPath) ? <Text color={theme.error} wrap="truncate">(missing; use pace reconnect)</Text> : null}
          <Box gap={1} width={width && layout.border ? Math.max(10, width - 4) : width}>
            <Box flexShrink={0}><Text color={selected || current ? currentColor : theme.dim} bold={selected || current}>{selected ? "▶" : current ? "●" : " "}</Text></Box>
            {choice.kind === "planning" ? <Box flexShrink={0}><Text color={theme.accent} bold>[plan]</Text></Box> : null}
            <Box flexGrow={1} flexShrink={1}><Text color={current ? currentColor : selected ? undefined : theme.muted} bold={current || selected} wrap="truncate">{prompt || (choice.kind === "planning" ? "New plan" : "New conversation")}</Text></Box>
            <Box flexShrink={0}><Text color={stateColor}>{stateLabel}</Text></Box>
          </Box>
        </React.Fragment>;
      })}
      {layout.summary ? <Text color={theme.dim} wrap="truncate">Showing {layout.visible.length} of {filteredCount}</Text> : null}
    </Box>
  );
});
