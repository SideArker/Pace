import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { basename } from "node:path";
import { getGitBranch } from "../../core/system/git.js";
import type { AgentUsage } from "../../integrations/usage.js";
import { useTheme } from "../../shared/colors.js";
import type { DockMode, Route, Session, UsageDisplayConfig } from "../../shared/types.js";
import type { Line } from "../../components/Transcript.js";
import { availableDockPanels, BottomPanel, estimateBottomPanelRows, type DockPanelKind } from "../../components/BottomPanel.js";
import { type ConversationChoice } from "../../components/conversation-menu-utils.js";
import { ConversationPicker, estimateConversationPickerRows, MAX_DOCK_CONVERSATIONS } from "../../components/ConversationPicker.js";
import { QueuedMessages } from "../../components/QueuedMessages.js";
import { ThemedRule } from "../../components/ThemedRule.js";
import { resolveUsageLayout, UsageBar } from "../../components/UsageBar.js";
import { terminalLayout } from "../../components/layout.js";
import { StatusBadge } from "../primitives/index.js";
import { TransientNoticeBar, type TransientNotice } from "../features/TransientNoticeBar.js";
import { TasksDockCard } from "../features/TasksDockCard.js";
import type { ArtifactActionKind, ArtifactCardMeta } from "../../core/system/artifacts.js";
import type { ClipboardResult } from "../../core/system/clipboard.js";
import type { ActiveTaskCounts, PlanTaskSummary } from "../features/live-tasks.js";
import { TranscriptViewport, type TranscriptViewportState } from "./TranscriptViewport.js";

export type FullscreenShellProps = {
  width: number;
  height: number;
  project: string;
  session?: Session;
  sessionTitle?: string;
  vexState: "connecting" | "connected" | "failed";
  lines: readonly Line[];
  linesRevision?: number;
  linesChangedFrom?: number;
  sessionKey?: string;
  tick?: number;
  outputsExpanded: boolean;
  expandAllGroups?: boolean;
  transcriptFocused: boolean;
  transcriptInputActive: boolean;
  viewportState: TranscriptViewportState;
  onViewportStateChange: (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => void;
  onReturnToComposer: () => void;
  onArtifactAction?: (meta: ArtifactCardMeta, action: ArtifactActionKind) => void;
  copyOnSelect?: boolean;
  onCopyResult?: (result: ClipboardResult, text: string) => void;
  onLinkResult?: (ok: boolean, label: string, error?: string) => void;
  showChat: boolean;
  liveNotice?: TransientNotice;
  noticeQueueCount?: number;
  emptyState?: React.ReactNode;
  menusSlot?: React.ReactNode;
  workingStatusSlot?: React.ReactNode;
  bannerSlot?: React.ReactNode;
  composerSlot?: React.ReactNode;
  bottomOverlaySlot?: React.ReactNode;
  bottomChromeRows: number;
  statusMaxHeight?: number;
  dockMaxHeight?: number;
  viewportHeight?: number;
  sidebar: {
    dockMode?: DockMode;
    dockFocused?: boolean;
    activeDockPanel?: DockPanelKind;
    dockTaskIndex?: number;
    dockQueueIndex?: number;
    hasCompactDockOverlay?: boolean;
    showConversations: boolean;
    conversations: {
      choices: ConversationChoice[];
      activeId?: string;
      selectedIndex: number;
      focused: boolean;
      missingProjectPaths?: string[];
      searchQuery?: string;
    };
    tasksSummary?: PlanTaskSummary;
    activeTaskCounts?: ActiveTaskCounts;
    queuedPrompts: readonly string[];
    usageProviders?: AgentUsage[];
    usageDisplay?: UsageDisplayConfig;
    activeRoute?: Pick<Route, "agent" | "model">;
    pendingInteraction: boolean;
    passive: boolean;
  };
};

export function rightSidebarLayout(width: number, height: number, hasSidebarCards: boolean, dockMode: DockMode = "auto") {
  const layout = terminalLayout(width, height);
  const compact = height < 16;
  const placement: "right" | "bottom" | "hidden" = !hasSidebarCards || dockMode === "hidden"
    ? "hidden"
    : dockMode === "bottom"
      ? "bottom"
      : dockMode === "right"
        ? (width >= 84 && height >= 16 ? "right" : "bottom")
        : (width >= 106 && height >= 20 ? "right" : "bottom");
  const useRightSidebar = placement === "right";
  const sidebarWidth = useRightSidebar ? Math.max(30, Math.min(36, Math.floor(width * 0.28))) : 0;
  const leftWidth = useRightSidebar ? Math.max(40, layout.contentWidth - sidebarWidth - 1) : layout.contentWidth;
  return {
    contentWidth: layout.contentWidth,
    compact,
    placement,
    useRightSidebar,
    sidebarWidth,
    leftWidth,
  };
}

export type FullscreenLayoutBudget = {
  frameHeight: number;
  headerRows: number;
  bodyHeight: number;
  questionHeight: number;
  statusMaxHeight: number;
  liveStatusGapRows: number;
  dockMaxHeight: number;
  viewportHeight: number;
};

export function computeFullscreenLayoutBudget({
  width,
  height,
  hasSidebarCards,
  dockMode,
  includeHeader = true,
  allowRightSidebar = true,
  passive,
  dockFocused,
  hasCompactDockOverlay = false,
  showChat,
  composerRows,
  bannerBaseRows,
  hasQuestion,
  questionNaturalRows,
  noticeRows,
  menuOverlayRows,
  hasLiveStatus,
  liveStatusExpanded,
  naturalStatusRows,
  minStatusRows,
  dockPanels,
  conversationCount,
  tasksCount,
  hasActiveTasks = false,
  queuedCount,
  usageProviders,
  usageDisplay,
  pendingInteraction,
  activeRoute,
  conversationsChoices,
  conversationFocused,
  conversationActiveId,
  conversationSelectedIndex,
}: {
  width: number;
  height: number;
  hasSidebarCards: boolean;
  dockMode: DockMode;
  includeHeader?: boolean;
  allowRightSidebar?: boolean;
  passive: boolean;
  dockFocused: boolean;
  hasCompactDockOverlay?: boolean;
  showChat: boolean;
  composerRows: number;
  bannerBaseRows: number;
  hasQuestion: boolean;
  questionNaturalRows?: number;
  noticeRows: number;
  menuOverlayRows: number;
  hasLiveStatus: boolean;
  liveStatusExpanded: boolean;
  naturalStatusRows: number;
  minStatusRows: number;
  dockPanels: readonly DockPanelKind[];
  conversationCount: number;
  tasksCount: number;
  hasActiveTasks?: boolean;
  queuedCount: number;
  usageProviders?: readonly AgentUsage[];
  usageDisplay?: UsageDisplayConfig;
  pendingInteraction: boolean;
  activeRoute?: Pick<Route, "agent" | "model">;
  conversationsChoices?: readonly ConversationChoice[];
  conversationFocused?: boolean;
  conversationActiveId?: string;
  conversationSelectedIndex?: number;
}): FullscreenLayoutBudget {
  const sidebarLayout = rightSidebarLayout(width, height, hasSidebarCards, dockMode);
  const compact = sidebarLayout.compact;
  const useRightSidebar = allowRightSidebar && sidebarLayout.useRightSidebar;
  const leftWidth = useRightSidebar ? sidebarLayout.leftWidth : sidebarLayout.contentWidth;
  const placement = !useRightSidebar && sidebarLayout.placement === "right" ? "bottom" : sidebarLayout.placement;
  const frameHeight = includeHeader ? Math.min(height, Math.max(9, height - 1)) : Math.max(4, height - 1);
  const headerRows = includeHeader ? (height >= 14 ? 2 : 1) : 0;
  const bodyHeight = Math.max(4, frameHeight - headerRows);
  const maxQuestionRows = bodyHeight >= 11
    ? Math.max(7, Math.min(Math.floor(bodyHeight * 0.55), 14, bodyHeight - 4))
    : Math.max(5, Math.min(Math.max(5, bodyHeight - 2), bodyHeight - bannerBaseRows - noticeRows));
  const questionHeight = hasQuestion
    ? Math.max(5, Math.min(maxQuestionRows, bodyHeight - bannerBaseRows - noticeRows, questionNaturalRows ?? maxQuestionRows))
    : 0;
  const priorityRows = composerRows + bannerBaseRows + questionHeight + noticeRows + menuOverlayRows;
  const remainingAfterPriority = Math.max(0, bodyHeight - priorityRows);
  const dockActive = !useRightSidebar && (passive || (dockFocused && placement !== "hidden")) && hasSidebarCards && !hasCompactDockOverlay;
  const minDockRows = dockActive ? 1 : 0;
  const effectiveMinStatusRows = hasLiveStatus ? minStatusRows : 0;
  const minTranscriptRows = showChat
    ? Math.min(liveStatusExpanded ? 2 : 4, Math.max(0, remainingAfterPriority - effectiveMinStatusRows - minDockRows))
    : 0;
  const footerExtraBudget = Math.max(0, remainingAfterPriority - minTranscriptRows);
  const statusMaxHeight = hasLiveStatus
    ? Math.min(naturalStatusRows, Math.max(effectiveMinStatusRows, footerExtraBudget - minDockRows))
    : 0;
  const dockRemaining = dockActive ? Math.max(minDockRows, footerExtraBudget - statusMaxHeight) : 0;
  const fullDockRows = dockActive && placement !== "hidden"
    ? estimateBottomPanelRows({
        width: leftWidth,
        height: bodyHeight,
        compact,
        placement,
        panels: dockPanels,
        conversationCount,
        tasksCount,
        hasActiveTasks,
        queuedCount,
        usageProviders,
        usageDisplay,
        pendingInteraction,
        activeRoute,
        conversationsChoices,
        conversationFocused,
        conversationActiveId,
        conversationSelectedIndex,
      })
    : dockActive
      ? 1
      : 0;
  const dockMaxHeight = !dockActive
    ? 0
    : placement === "hidden" || compact || dockRemaining < 5
      ? 1
      : Math.min(dockRemaining, fullDockRows);
  const remainingBeforeGap = Math.max(0, bodyHeight - priorityRows - statusMaxHeight - dockMaxHeight);
  const liveStatusGapRows = hasLiveStatus && showChat
    ? (height >= 24 && leftWidth >= 100 && remainingBeforeGap >= 10
        ? 2
        : !compact && height >= 16 && remainingBeforeGap >= 6
          ? 1
          : 0)
    : 0;
  const viewportHeight = showChat
    ? Math.max(0, bodyHeight - priorityRows - statusMaxHeight - dockMaxHeight - liveStatusGapRows)
    : 0;
  return {
    frameHeight,
    headerRows,
    bodyHeight,
    questionHeight,
    statusMaxHeight,
    liveStatusGapRows,
    dockMaxHeight,
    viewportHeight,
  };
}

export function FullscreenShell({
  width,
  height,
  project,
  session,
  sessionTitle,
  vexState,
  lines,
  linesRevision = 0,
  linesChangedFrom = 0,
  sessionKey,
  tick,
  outputsExpanded,
  expandAllGroups = false,
  transcriptFocused,
  transcriptInputActive,
  viewportState,
  onViewportStateChange,
  onReturnToComposer,
  onArtifactAction,
  copyOnSelect,
  onCopyResult,
  onLinkResult,
  showChat,
  liveNotice,
  noticeQueueCount = 0,
  emptyState,
  menusSlot,
  workingStatusSlot,
  bannerSlot,
  composerSlot,
  bottomOverlaySlot,
  bottomChromeRows,
  dockMaxHeight: explicitDockMaxHeight,
  viewportHeight: explicitViewportHeight,
  sidebar,
}: FullscreenShellProps) {
  const theme = useTheme(session?.kind);
  const branch = useMemo(() => getGitBranch(session?.projectPath ?? project), [session?.projectPath, project]);
  const dockPanels = availableDockPanels({
    showConversations: sidebar.showConversations,
    hasConversationsData: true,
    tasksCount: sidebar.tasksSummary?.items.length ?? 0,
    activeTasksCount: sidebar.activeTaskCounts?.total ?? 0,
    queuedCount: sidebar.queuedPrompts.length,
    usageDisplay: sidebar.usageDisplay,
  });
  const hasSidebarCards = dockPanels.length > 0;
  const dockMode = sidebar.dockMode ?? "auto";
  const dockFocused = !!sidebar.dockFocused;
  const activeDockPanel = dockFocused
    ? (sidebar.activeDockPanel && dockPanels.includes(sidebar.activeDockPanel) ? sidebar.activeDockPanel : dockPanels[0])
    : undefined;
  const { contentWidth, compact, placement, useRightSidebar, sidebarWidth, leftWidth } = rightSidebarLayout(
    width,
    height,
    hasSidebarCards,
    dockMode,
  );

  const frameHeight = Math.min(height, Math.max(9, height - 1));
  const showHeaderRule = height >= 14;
  const headerRows = showHeaderRule ? 2 : 1;
  const bodyHeight = Math.max(4, frameHeight - headerRows);
  const noticeRows = liveNotice ? 1 : 0;
  const dockActive = (sidebar.passive || (dockFocused && placement !== "hidden")) && hasSidebarCards && !sidebar.hasCompactDockOverlay;
  const fallbackDockRows = !useRightSidebar && dockActive
    ? estimateBottomPanelRows({
        width: leftWidth,
        height: bodyHeight,
        compact,
        placement,
        panels: dockPanels,
        conversationCount: sidebar.conversations.choices.length,
        tasksCount: sidebar.tasksSummary?.items.length ?? 0,
        hasActiveTasks: (sidebar.activeTaskCounts?.total ?? 0) > 0,
        queuedCount: sidebar.queuedPrompts.length,
        usageProviders: sidebar.usageProviders,
        usageDisplay: sidebar.usageDisplay,
        pendingInteraction: sidebar.pendingInteraction,
        activeRoute: sidebar.activeRoute,
        conversationsChoices: sidebar.conversations.choices,
        conversationFocused: dockFocused && activeDockPanel === "conversations",
        conversationActiveId: sidebar.conversations.activeId,
        conversationSelectedIndex: sidebar.conversations.selectedIndex,
      })
    : 0;
  const dockMaxHeight = explicitDockMaxHeight ?? (
    !useRightSidebar && dockActive
      ? (placement === "hidden" || compact ? 1 : Math.max(1, Math.min(fallbackDockRows, bodyHeight - bottomChromeRows - noticeRows)))
      : 0
  );
  const viewportHeight = explicitViewportHeight ?? (
    showChat ? Math.max(0, bodyHeight - bottomChromeRows - noticeRows - dockMaxHeight) : 0
  );
  const footerMaxHeight = Math.max(0, bodyHeight - viewportHeight);
  const rightTasksCount = sidebar.tasksSummary?.items.length ?? 0;
  const rightHasActiveTasks = (sidebar.activeTaskCounts?.total ?? 0) > 0;
  const rightShowTasks = rightTasksCount > 0 || rightHasActiveTasks;
  const rightQueuedCount = sidebar.queuedPrompts.length;
  const rightHasUsage = sidebar.usageDisplay?.mode !== "off";
  const rightCardCount = (sidebar.showConversations ? 1 : 0)
    + (rightShowTasks ? 1 : 0)
    + (rightQueuedCount > 0 ? 1 : 0)
    + (rightHasUsage ? 1 : 0);
  const rightTight = rightCardCount * 5 > bodyHeight;
  const rightGapRows = 0;
  const rightTasksMaxItems = rightTight ? 1 : 4;
  const rightTasksRows = rightShowTasks ? 3 + Math.min(rightTasksMaxItems, rightTasksCount) + (rightTasksCount > rightTasksMaxItems ? 1 : 0) + (rightHasActiveTasks ? 1 : 0) : 0;
  const rightQueuedMaxItems = rightTight ? 1 : 3;
  const rightQueuedRows = rightQueuedCount > 0 ? 3 + Math.min(rightQueuedMaxItems, rightQueuedCount) + (rightQueuedCount > rightQueuedMaxItems ? 1 : 0) : 0;
  const rightConversationReserve = sidebar.showConversations ? 5 : 0;
  const rightUsageHeight = rightHasUsage
    ? Math.max(0, bodyHeight - rightTasksRows - rightQueuedRows - rightConversationReserve - rightGapRows)
    : 0;
  const rightUsageLayout = rightHasUsage
    ? resolveUsageLayout(sidebar.usageProviders ?? [], {
        width: sidebarWidth,
        height: rightUsageHeight,
        display: sidebar.usageDisplay,
        activeRoute: sidebar.activeRoute,
      })
    : undefined;
  const rightConvMaxHeight = Math.max(0, bodyHeight - rightTasksRows - rightQueuedRows - rightGapRows - (rightUsageLayout?.estimatedRows ?? 0));
  const rightConvMaxItems = Math.min(MAX_DOCK_CONVERSATIONS, sidebar.conversations.choices.length);
  const rightConvRows = sidebar.showConversations && rightConvMaxHeight > 0
    ? estimateConversationPickerRows({
        choices: sidebar.conversations.choices,
        activeId: sidebar.conversations.activeId,
        focused: dockFocused && activeDockPanel === "conversations",
        maxItems: rightConvMaxItems,
        maxHeight: rightConvMaxHeight,
        missingProjectPaths: sidebar.conversations.missingProjectPaths,
        searchQuery: sidebar.conversations.searchQuery,
        selectedIndex: sidebar.conversations.selectedIndex,
      })
    : 0;
  const rightOverflow = (rightHasUsage && rightUsageHeight < 4) ||
    (sidebar.showConversations && rightConvMaxHeight < 4) ||
    rightTasksRows + rightQueuedRows + rightGapRows + (rightUsageLayout?.estimatedRows ?? 0) + rightConvRows > bodyHeight;

  const vexTone = vexState === "connected" ? "success" : vexState === "failed" ? "error" : "warning";
  const vexLabel = vexState === "connected" ? "● Vex" : vexState === "failed" ? "⨯ Vex" : "◌ Vex";
  const projectLabel = basename(session?.projectPath ?? project) || (session?.projectPath ?? project);

  return (
    <Box flexDirection="column" paddingX={1} width={width} height={frameHeight} overflowY="hidden">
      <Box flexDirection="row" justifyContent="space-between" gap={2} width={contentWidth} height={1} flexShrink={0}>
        <Box gap={1} flexShrink={1} paddingRight={1}>
          <Text color={theme.primary} bold>pace</Text>
          <Text color={theme.secondary} wrap="truncate">~/{projectLabel}{branch ? ` · ${branch}` : ""}</Text>
          {sessionTitle ? <Text color={theme.muted} wrap="truncate">· {sessionTitle}</Text> : null}
          {session?.kind === "planning" ? <StatusBadge label="◈ PLANNING" tone="accent" /> : null}
        </Box>
        <Box flexShrink={0}>
          <StatusBadge label={vexLabel} tone={vexTone} />
        </Box>
      </Box>
      {showHeaderRule ? <ThemedRule width={contentWidth} /> : null}

      <Box flexDirection="row" width={contentWidth} height={bodyHeight} gap={useRightSidebar ? 1 : 0} overflowY="hidden">
        <Box flexDirection="column" width={leftWidth} height={bodyHeight} justifyContent="space-between" overflowY="hidden">
          {showChat && viewportHeight > 0 ? (
            <Box flexDirection="column" flexGrow={1} minHeight={0} overflowY="hidden">
              <TranscriptViewport
                lines={lines}
                linesRevision={linesRevision}
                linesChangedFrom={linesChangedFrom}
                sessionKey={sessionKey ?? session?.id}
                width={leftWidth}
                height={viewportHeight}
                tick={tick}
                outputsExpanded={outputsExpanded}
                expandAllGroups={expandAllGroups}
                focused={transcriptFocused}
                inputActive={transcriptInputActive}
                state={viewportState}
                onStateChange={onViewportStateChange}
                onReturnToComposer={onReturnToComposer}
                onArtifactAction={onArtifactAction}
                originCol={2}
                originRow={headerRows + 1}
                copyOnSelect={copyOnSelect}
                onCopyResult={onCopyResult}
                baseDir={session?.projectPath ?? project}
                onLinkResult={onLinkResult}
                emptyState={emptyState}
              />
            </Box>
          ) : (
            <Box flexGrow={1} minHeight={0} />
          )}

          <Box flexDirection="column" flexShrink={0} maxHeight={footerMaxHeight} overflowY="hidden">
            {menusSlot}
            {workingStatusSlot}
            <TransientNoticeBar notice={liveNotice} queueCount={noticeQueueCount} width={leftWidth} />
            {bannerSlot}
            {composerSlot}
            {bottomOverlaySlot}
            {!useRightSidebar && dockActive ? (
              placement === "hidden" ? (
                <Text color={theme.dim} wrap="truncate">Dock hidden · Alt+D restore or /dock [auto|right|bottom]</Text>
              ) : (
                <BottomPanel
                  width={leftWidth}
                  height={bodyHeight}
                  maxHeight={dockMaxHeight}
                  compact={compact}
                  dockFocused={dockFocused}
                  activeDockPanel={activeDockPanel}
                  dockTaskIndex={sidebar.dockTaskIndex}
                  dockQueueIndex={sidebar.dockQueueIndex}
                  pendingInteraction={sidebar.pendingInteraction}
                  conversations={sidebar.conversations}
                  showConversations={sidebar.showConversations}
                  tasksSummary={sidebar.tasksSummary}
                  activeTaskCounts={sidebar.activeTaskCounts}
                  queuedPrompts={sidebar.queuedPrompts}
                  usageProviders={sidebar.usageProviders}
                  usageDisplay={sidebar.usageDisplay}
                  activeRoute={sidebar.activeRoute}
                />
              )
            ) : null}
          </Box>
        </Box>

        {useRightSidebar ? (
          <Box flexDirection="column" width={sidebarWidth} height={bodyHeight} gap={0} flexShrink={0} overflowY="hidden">
            {rightOverflow ? (
              <BottomPanel
                width={sidebarWidth}
                height={bodyHeight}
                maxHeight={bodyHeight}
                compact={compact}
                dockFocused={dockFocused}
                activeDockPanel={activeDockPanel}
                dockTaskIndex={sidebar.dockTaskIndex}
                dockQueueIndex={sidebar.dockQueueIndex}
                pendingInteraction={sidebar.pendingInteraction}
                conversations={sidebar.conversations}
                showConversations={sidebar.showConversations}
                tasksSummary={sidebar.tasksSummary}
                activeTaskCounts={sidebar.activeTaskCounts}
                queuedPrompts={sidebar.queuedPrompts}
                usageProviders={sidebar.usageProviders}
                usageDisplay={sidebar.usageDisplay}
                activeRoute={sidebar.activeRoute}
              />
            ) : dockPanels.map(panel => {
              switch (panel) {
                case "usage": return rightHasUsage ? (
                  <UsageBar
                    key={panel}
                    providers={sidebar.usageProviders}
                    width={sidebarWidth}
                    height={rightUsageHeight}
                    display={sidebar.usageDisplay}
                    activeRoute={sidebar.activeRoute}
                    focused={dockFocused && activeDockPanel === panel}
                  />
                ) : null;
                case "tasks": return rightShowTasks ? (
                  <TasksDockCard
                    key={panel}
                    summary={sidebar.tasksSummary}
                    activeCounts={sidebar.activeTaskCounts}
                    width={sidebarWidth}
                    maxItems={rightTasksMaxItems}
                    focused={dockFocused && activeDockPanel === panel}
                    selectedIndex={sidebar.dockTaskIndex}
                  />
                ) : null;
                case "queue": return sidebar.queuedPrompts.length ? (
                  <QueuedMessages
                    key={panel}
                    prompts={sidebar.queuedPrompts}
                    width={sidebarWidth}
                    maxItems={rightQueuedMaxItems}
                    focused={dockFocused && activeDockPanel === panel}
                    selectedIndex={sidebar.dockQueueIndex}
                  />
                ) : null;
                case "conversations": return sidebar.showConversations ? (
                  <ConversationPicker
                    key={panel}
                    choices={sidebar.conversations.choices}
                    activeId={sidebar.conversations.activeId}
                    selectedIndex={sidebar.conversations.selectedIndex}
                    focused={dockFocused && activeDockPanel === panel}
                    missingProjectPaths={sidebar.conversations.missingProjectPaths}
                    searchQuery={sidebar.conversations.searchQuery}
                    width={sidebarWidth}
                    maxItems={rightConvMaxItems}
                    maxHeight={rightConvRows}
                  />
                ) : null;
              }
            })}
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}
