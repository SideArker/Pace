import { Box, Text } from "ink";
import { ConversationPicker, type ConversationChoice } from "./ConversationMenus.js";
import { QueuedMessages } from "./QueuedMessages.js";
import { UsageBar } from "./UsageBar.js";
import type { AgentUsage, UsageLimits } from "../integrations/usage.js";
import type { Route, UsageDisplayConfig } from "../shared/types.js";
import { useTheme } from "../shared/colors.js";
import { TasksDockCard } from "../ui/features/TasksDockCard.js";
import type { PlanTaskSummary } from "../ui/features/live-tasks.js";

export type BottomPanelProps = {
  width: number;
  height: number;
  compact?: boolean;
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

export function BottomPanel({
  width,
  height,
  compact = false,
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
  const hasConversations = showConversations ?? (!!conversations && (conversations.choices.length > 1 || conversations.focused));
  const hasTasks = !!tasksSummary?.items.length;
  const hasQueued = queuedPrompts.length > 0;
  const showUsage = usageDisplay?.mode !== "off";
  const queuedItems = layout.short ? 2 : 4;
  // Reserve space for composer, status, panel borders and section headers.
  const conversationItems = pendingInteraction ? 2 : Math.max(2, Math.min(8, Math.floor((height - 12) / 3)));

  const panels: ("conversations" | "tasks" | "queued" | "usage")[] = [];
  if (hasConversations && conversations) panels.push("conversations");
  if (hasTasks) panels.push("tasks");
  if (hasQueued) panels.push("queued");
  if (showUsage) panels.push("usage");
  if (!panels.length) return null;

  if (compact) {
    const pills: string[] = [];
    if (hasConversations && conversations) pills.push(`▸ Conversations (${conversations.choices.length})`);
    if (hasTasks && tasksSummary) pills.push(`▸ Tasks (${tasksSummary.doneCount}/${tasksSummary.totalCount})`);
    if (hasQueued) pills.push(`▸ Queue (${queuedPrompts.length})`);
    if (showUsage) pills.push("▸ Usage");
    return (
      <Text color={theme.dim} wrap="truncate">
        {pills.join("   ")}
      </Text>
    );
  }

  const renderPanel = (type: "conversations" | "tasks" | "queued" | "usage", panelWidth: number) => {
    switch (type) {
      case "conversations":
        return conversations ? (
          <ConversationPicker
            key="conversations"
            choices={conversations.choices}
            activeId={conversations.activeId}
            selectedIndex={conversations.selectedIndex}
            focused={conversations.focused}
            missingProjectPaths={conversations.missingProjectPaths}
            searchQuery={conversations.searchQuery}
            width={panelWidth}
            maxItems={conversationItems}
          />
        ) : null;
      case "tasks":
        return <TasksDockCard key="tasks" summary={tasksSummary} width={panelWidth} maxItems={queuedItems} />;
      case "queued":
        return (
          <QueuedMessages
            key="queued"
            prompts={queuedPrompts}
            width={panelWidth}
            maxItems={queuedItems}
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
            height={height}
            display={usageDisplay}
            activeRoute={activeRoute}
          />
        );
    }
  };

  if (panels.length === 1) {
    return (
      <Box flexDirection="column" width={width} marginTop={1}>
        {renderPanel(panels[0]!, width)}
      </Box>
    );
  }

  if (panels.length === 2) {
    if (layout.columns >= 2) {
      const gap = 1;
      const col1Width = Math.floor((width - gap) / 2);
      const col2Width = width - col1Width - gap;
      return (
        <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap} marginTop={1}>
          {renderPanel(panels[0]!, col1Width)}
          {renderPanel(panels[1]!, col2Width)}
        </Box>
      );
    }
    return (
      <Box flexDirection="column" width={width} marginTop={1}>
        {renderPanel(panels[0]!, width)}
        {renderPanel(panels[1]!, width)}
      </Box>
    );
  }

  if (layout.columns >= 3 && panels.length === 3) {
    const gap = 1;
    const colWidth = Math.floor((width - gap * 2) / 3);
    const lastWidth = width - colWidth * 2 - gap * 2;
    return (
      <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap} marginTop={1}>
        {renderPanel(panels[0]!, colWidth)}
        {renderPanel(panels[1]!, colWidth)}
        {renderPanel(panels[2]!, lastWidth)}
      </Box>
    );
  }

  if (layout.columns >= 2) {
    const gap = 1;
    const col1Width = Math.floor((width - gap) / 2);
    const col2Width = width - col1Width - gap;
    return (
      <Box flexDirection="column" width={width} marginTop={1}>
        <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap}>
          {renderPanel(panels[0]!, col1Width)}
          {renderPanel(panels[1]!, col2Width)}
        </Box>
        {panels.length === 4 ? (
          <Box flexDirection="row" alignItems="flex-start" width={width} gap={gap}>
            {renderPanel(panels[2]!, col1Width)}
            {renderPanel(panels[3]!, col2Width)}
          </Box>
        ) : (
          renderPanel(panels[2]!, width)
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      {panels.map(panel => renderPanel(panel, width))}
    </Box>
  );
}
