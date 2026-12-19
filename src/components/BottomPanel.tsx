import { Box, Text } from "ink";
import { type ConversationChoice } from "./conversation-menu-utils.js";
import { ConversationPicker, estimateConversationPickerRows } from "./ConversationPicker.js";
import { QueuedMessages } from "./QueuedMessages.js";
import { resolveUsageLayout, UsageBar } from "./UsageBar.js";
import type { AgentUsage, UsageLimits } from "../integrations/usage.js";
import type { Route, UsageDisplayConfig } from "../shared/types.js";
import { useTheme } from "../shared/colors.js";
import { TasksDockCard } from "../ui/features/TasksDockCard.js";
import type { PlanTaskSummary } from "../ui/features/live-tasks.js";

export type DockPanelKind = "conversations" | "tasks" | "queue" | "usage";

export type BottomPanelProps = {
  width: number;
  height: number;
  maxHeight?: number;
  compact?: boolean;
  dockFocused?: boolean;
  activeDockPanel?: DockPanelKind;
  dockTaskIndex?: number;
  dockQueueIndex?: number;
  conversations?: {
    choices: ConversationChoice[];
    activeId?: string;
    selectedIndex: number;
    focused: boolean;
    missingProjectPaths?: string[];
    searchQuery?: string;
  };
  showConversations?: boolean;
  tasksSummary?: PlanTaskSummary;
  pendingInteraction?: boolean;
  queuedPrompts?: readonly string[];
  usageProviders?: AgentUsage[];
  usageLimits?: UsageLimits;
  usageError?: string;
  usageDisplay?: UsageDisplayConfig;
  activeRoute?: Pick<Route, "agent" | "model">;
};

export { TWO_COLUMN_MIN_WIDTH, THREE_COLUMN_MIN_WIDTH } from "./layout.js";
import { terminalLayout } from "./layout.js";

export function availableDockPanels({
  showConversations,
  hasConversationsData,
  tasksCount,
  queuedCount,
  usageDisplay,
}: {
  showConversations: boolean;
  hasConversationsData: boolean;
  tasksCount: number;
  queuedCount: number;
  usageDisplay?: UsageDisplayConfig;
}): DockPanelKind[] {
  const panels: DockPanelKind[] = [];
  if (showConversations && hasConversationsData) panels.push("conversations");
  if (tasksCount > 0) panels.push("tasks");
  if (queuedCount > 0) panels.push("queue");
  if (usageDisplay?.mode !== "off") panels.push("usage");
  return panels;
}

export function estimateBottomPanelRows({
  width,
  height,
  compact,
  placement,
  panels,
  conversationCount,
  tasksCount,
  queuedCount,
  usageProvidersCount,
  usageProviders,
  usageDisplay,
  pendingInteraction,
  activeRoute,
  conversationsChoices,
  conversationFocused = false,
}: {
  width: number;
  height: number;
  compact: boolean;
  placement: "right" | "bottom" | "hidden";
  panels: readonly DockPanelKind[];
  conversationCount: number;
  tasksCount: number;
  queuedCount: number;
  usageProvidersCount: number;
  usageProviders?: readonly AgentUsage[];
  usageDisplay?: UsageDisplayConfig;
  pendingInteraction: boolean;
  activeRoute?: Pick<Route, "agent" | "model">;
  conversationsChoices?: readonly ConversationChoice[];
  conversationFocused?: boolean;
}): number {
  if (placement === "right" || !panels.length) return 0;
  if (placement === "hidden" || compact) return 1;
  const layout = terminalLayout(width, height);
  const queuedItems = layout.short ? 2 : 4;
  const conversationItems = pendingInteraction ? 2 : Math.max(2, Math.min(8, Math.floor((height - 12) / 3)));
  const panelHeight = (panel: DockPanelKind): number => {
    switch (panel) {
      case "conversations":
        return conversationsChoices
          ? estimateConversationPickerRows({
              choices: conversationsChoices,
              focused: conversationFocused,
              maxItems: conversationItems,
            })
          : 4 + Math.max(1, Math.min(conversationItems, Math.max(1, conversationCount)));
      case "tasks":
        return 3 + Math.min(queuedItems, tasksCount) + (tasksCount > queuedItems ? 1 : 0);
      case "queue":
        return 3 + Math.min(queuedItems, queuedCount) + (queuedCount > queuedItems ? 1 : 0);
      case "usage": {
        const readings: AgentUsage[] = usageProviders && usageProviders.length
          ? [...usageProviders]
          : Array.from({ length: Math.max(1, usageProvidersCount) }, (_, i) => ({
              agent: i === 0 ? "codex" : "agy",
              limits: { primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: { usedPercent: 0, windowDurationMins: 10080 } },
            }));
        return resolveUsageLayout(readings, { width, display: usageDisplay, activeRoute }).estimatedRows;
      }
    }
  };
  const heights = panels.map(panelHeight);
  if (panels.length === 1) return 1 + heights[0]!;
  if (panels.length === 2) {
    return 1 + (layout.columns >= 2 ? Math.max(heights[0]!, heights[1]!) : heights[0]! + heights[1]!);
  }
  if (layout.columns >= 3 && panels.length === 3) {
    return 1 + Math.max(...heights);
  }
  if (layout.columns >= 2) {
    const row1 = Math.max(heights[0]!, heights[1]!);
    const row2 = panels.length === 4 ? Math.max(heights[2]!, heights[3]!) : heights[2]!;
    return 1 + row1 + row2;
  }
  return 1 + heights.reduce((sum, h) => sum + h, 0);
}

export function BottomPanel({
  width,
  height,
  maxHeight,
  compact = false,
  dockFocused = false,
  activeDockPanel = "conversations",
  dockTaskIndex = 0,
  dockQueueIndex = 0,
  conversations,
  showConversations,
  tasksSummary,
  pendingInteraction = false,
  queuedPrompts = [],
  usageProviders,
  usageLimits,
  usageError,
  usageDisplay,
  activeRoute,
}: BottomPanelProps) {
  const theme = useTheme();
  const layout = terminalLayout(width, height);
  const hasConversations = showConversations ?? !!conversations;
  const queuedItems = layout.short ? 2 : 4;
  // Reserve space for composer, status, panel borders and section headers.
  const conversationItems = pendingInteraction ? 2 : Math.max(2, Math.min(8, Math.floor((height - 12) / 3)));

  const panels = availableDockPanels({
    showConversations: hasConversations,
    hasConversationsData: !!conversations,
    tasksCount: tasksSummary?.items.length ?? 0,
    queuedCount: queuedPrompts.length,
    usageDisplay,
  });
  if (!panels.length) return null;

  const focusedPanel = dockFocused ? (panels.includes(activeDockPanel) ? activeDockPanel : panels[0]) : undefined;
  const effectiveMaxHeight = maxHeight ?? height;
  const fullEstimatedRows = estimateBottomPanelRows({
    width,
    height,
    compact,
    placement: "bottom",
    panels,
    conversationCount: conversations?.choices.length ?? 0,
    tasksCount: tasksSummary?.items.length ?? 0,
    queuedCount: queuedPrompts.length,
    usageProvidersCount: usageProviders?.length ?? 1,
    usageProviders,
    usageDisplay,
    pendingInteraction,
    activeRoute,
    conversationsChoices: conversations?.choices,
    conversationFocused: Boolean(conversations?.focused) && (!dockFocused || focusedPanel === "conversations"),
  });

  const renderCompactPills = (highlighted?: DockPanelKind) => {
    const pills: { kind: DockPanelKind; text: string }[] = [];
    if (panels.includes("conversations") && conversations) pills.push({ kind: "conversations", text: `▸ Conversations (${conversations.choices.length})` });
    if (panels.includes("tasks") && tasksSummary) pills.push({ kind: "tasks", text: `▸ Tasks (${tasksSummary.doneCount}/${tasksSummary.totalCount})` });
    if (panels.includes("queue")) pills.push({ kind: "queue", text: `▸ Queue (${queuedPrompts.length})` });
    if (panels.includes("usage")) pills.push({ kind: "usage", text: "▸ Usage" });
    return (
      <Box justifyContent="space-between" width={width} height={1} gap={1} overflowY="hidden">
        <Box gap={2} flexShrink={1} minWidth={0}>
          {pills.map(pill => {
            const active = highlighted === pill.kind;
            return (
              <Text key={pill.kind} color={active ? (dockFocused ? theme.focus : theme.primary) : theme.dim} bold={active} wrap="truncate">
                {active ? `[${pill.text}]` : pill.text}
              </Text>
            );
          })}
        </Box>
        {dockFocused ? <Box flexShrink={0}><Text color={theme.dim} wrap="truncate">←→ switch · Enter open · Esc</Text></Box> : null}
      </Box>
    );
  };

  if (compact || (maxHeight !== undefined && effectiveMaxHeight < 5)) {
    return renderCompactPills(focusedPanel);
  }

  const renderPanel = (type: DockPanelKind, panelWidth: number, overrides?: { convMaxItems?: number; convMaxHeight?: number; itemMaxItems?: number; usageHeight?: number }) => {
    switch (type) {
      case "conversations":
        return conversations ? (
          <ConversationPicker
            key="conversations"
            choices={conversations.choices}
            activeId={conversations.activeId}
            selectedIndex={conversations.selectedIndex}
            focused={Boolean(conversations.focused) && (!dockFocused || focusedPanel === "conversations")}
            missingProjectPaths={conversations.missingProjectPaths}
            searchQuery={conversations.searchQuery}
            width={panelWidth}
            maxItems={overrides?.convMaxItems ?? conversationItems}
            maxHeight={overrides?.convMaxHeight}
          />
        ) : null;
      case "tasks":
        return (
          <TasksDockCard
            key="tasks"
            summary={tasksSummary}
            width={panelWidth}
            maxItems={overrides?.itemMaxItems ?? queuedItems}
            focused={focusedPanel === "tasks"}
            selectedIndex={dockTaskIndex}
          />
        );
      case "queue":
        return (
          <QueuedMessages
            key="queued"
            prompts={queuedPrompts}
            width={panelWidth}
            maxItems={overrides?.itemMaxItems ?? queuedItems}
            focused={focusedPanel === "queue"}
            selectedIndex={dockQueueIndex}
          />
        );
      case "usage":
        return (
          <UsageBar
            key="usage"
            providers={usageProviders}
            limits={usageLimits}
            error={usageError}
            width={panelWidth}
            height={overrides?.usageHeight}
            display={usageDisplay}
            activeRoute={activeRoute}
            focused={focusedPanel === "usage"}
          />
        );
    }
  };

  const singleCardOverrides = (budget: number) =>
    maxHeight !== undefined
      ? {
          convMaxItems: Math.max(1, Math.min(conversationItems, budget - (conversations?.focused ? 5 : 4))),
          convMaxHeight: budget,
          itemMaxItems: Math.max(1, Math.min(queuedItems, budget - 4)),
          usageHeight: budget,
        }
      : {
          convMaxItems: conversationItems,
          convMaxHeight: undefined,
          itemMaxItems: queuedItems,
          usageHeight: layout.short && width < 78 ? Math.min(budget, 7) : undefined,
        };

  if (maxHeight !== undefined && fullEstimatedRows > effectiveMaxHeight) {
    const selectedPanel = focusedPanel ?? (panels.includes(activeDockPanel) ? activeDockPanel : panels[0]!);
    const cardBudget = Math.max(4, effectiveMaxHeight - 1);
    return (
      <Box flexDirection="column" width={width} maxHeight={effectiveMaxHeight} overflowY="hidden">
        {renderCompactPills(selectedPanel)}
        {renderPanel(selectedPanel, width, singleCardOverrides(cardBudget))}
      </Box>
    );
  }

  const availBody = Math.max(4, effectiveMaxHeight - 1);
  const singleRowOverrides = singleCardOverrides(availBody);

  const boxMaxHeight = maxHeight !== undefined ? effectiveMaxHeight : undefined;
  const boxOverflow = maxHeight !== undefined ? "hidden" as const : undefined;

  if (panels.length === 1) {
    return (
      <Box flexDirection="column" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} marginTop={1}>
        {renderPanel(panels[0]!, width, singleRowOverrides)}
      </Box>
    );
  }

  if (panels.length === 2) {
    if (layout.columns >= 2) {
      const gap = 1;
      const col1Width = Math.floor((width - gap) / 2);
      const col2Width = width - col1Width - gap;
      return (
        <Box flexDirection="row" alignItems="flex-start" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} gap={gap} marginTop={1}>
          {renderPanel(panels[0]!, col1Width, singleRowOverrides)}
          {renderPanel(panels[1]!, col2Width, singleRowOverrides)}
        </Box>
      );
    }
    const row1Budget = Math.max(4, Math.floor(availBody / 2));
    const row2Budget = Math.max(4, availBody - row1Budget);
    return (
      <Box flexDirection="column" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} marginTop={1}>
        {renderPanel(panels[0]!, width, singleCardOverrides(row1Budget))}
        {renderPanel(panels[1]!, width, singleCardOverrides(row2Budget))}
      </Box>
    );
  }

  if (layout.columns >= 3 && panels.length === 3) {
    const gap = 1;
    const colWidth = Math.floor((width - gap * 2) / 3);
    const lastWidth = width - colWidth * 2 - gap * 2;
    return (
      <Box flexDirection="row" alignItems="flex-start" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} gap={gap} marginTop={1}>
        {renderPanel(panels[0]!, colWidth, singleRowOverrides)}
        {renderPanel(panels[1]!, colWidth, singleRowOverrides)}
        {renderPanel(panels[2]!, lastWidth, singleRowOverrides)}
      </Box>
    );
  }

  if (layout.columns >= 2) {
    const gap = 1;
    const col1Width = Math.floor((width - gap) / 2);
    const col2Width = width - col1Width - gap;
    const row1Budget = Math.max(4, Math.floor(availBody / 2));
    const row2Budget = Math.max(4, availBody - row1Budget);
    return (
      <Box flexDirection="column" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} marginTop={1}>
        <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap}>
          {renderPanel(panels[0]!, col1Width, singleCardOverrides(row1Budget))}
          {renderPanel(panels[1]!, col2Width, singleCardOverrides(row1Budget))}
        </Box>
        {panels.length === 4 ? (
          <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap}>
            {renderPanel(panels[2]!, col1Width, singleCardOverrides(row2Budget))}
            {renderPanel(panels[3]!, col2Width, singleCardOverrides(row2Budget))}
          </Box>
        ) : (
          renderPanel(panels[2]!, width, singleCardOverrides(row2Budget))
        )}
      </Box>
    );
  }

  const perPanelBudget = Math.max(4, Math.floor(availBody / panels.length));
  return (
    <Box flexDirection="column" width={width} maxHeight={boxMaxHeight} overflowY={boxOverflow} marginTop={1}>
      {panels.map(panel => renderPanel(panel, width, singleCardOverrides(perPanelBudget)))}
    </Box>
  );
}
