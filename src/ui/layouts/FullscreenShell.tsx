import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { basename } from "node:path";
import { getGitBranch } from "../../core/system/git.js";
import type { AgentUsage } from "../../integrations/usage.js";
import { useTheme } from "../../shared/colors.js";
import type { DockMode, Route, Session, UsageDisplayConfig } from "../../shared/types.js";
import type { Line } from "../../components/Transcript.js";
import { availableDockPanels, BottomPanel, estimateBottomPanelRows, type DockPanelKind } from "../../components/BottomPanel.js";
import { ConversationPicker, type ConversationChoice } from "../../components/ConversationMenus.js";
import { QueuedMessages } from "../../components/QueuedMessages.js";
import { ThemedRule } from "../../components/ThemedRule.js";
import { UsageBar } from "../../components/UsageBar.js";
import { terminalLayout } from "../../components/layout.js";
import { StatusBadge } from "../primitives/index.js";
import { TransientNoticeBar, type TransientNotice } from "../features/TransientNoticeBar.js";
import { TasksDockCard } from "../features/TasksDockCard.js";
import type { PlanTaskSummary } from "../features/live-tasks.js";
import { TranscriptViewport, type TranscriptViewportState } from "./TranscriptViewport.js";

export type FullscreenShellProps = {
  width: number;
  height: number;
  project: string;
  session?: Session;
  sessionTitle?: string;
  vexState: "connecting" | "connected" | "failed";
  lines: readonly Line[];
  tick: number;
  outputsExpanded: boolean;
  transcriptFocused: boolean;
  transcriptInputActive: boolean;
  viewportState: TranscriptViewportState;
  onViewportStateChange: (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => void;
  onReturnToComposer: () => void;
  showChat: boolean;
  liveNotice?: TransientNotice;
  emptyState?: React.ReactNode;
  menusSlot?: React.ReactNode;
  workingStatusSlot?: React.ReactNode;
  bannerSlot?: React.ReactNode;
  composerSlot?: React.ReactNode;
  bottomOverlaySlot?: React.ReactNode;
  bottomChromeRows: number;
  sidebar: {
    dockMode?: DockMode;
    dockFocused?: boolean;
    activeDockPanel?: DockPanelKind;
    dockTaskIndex?: number;
    dockQueueIndex?: number;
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
    queuedPrompts: readonly string[];
    usageProviders?: AgentUsage[];
    usageDisplay?: UsageDisplayConfig;
    activeRoute?: Pick<Route, "agent" | "model">;
    pendingInteraction: boolean;
    passive: boolean;
  };
};

export function useRightSidebarLayout(width: number, height: number, hasSidebarCards: boolean, dockMode: DockMode = "auto") {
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

export function FullscreenShell({
  width,
  height,
  project,
  session,
  sessionTitle,
  vexState,
  lines,
  tick,
  outputsExpanded,
  transcriptFocused,
  transcriptInputActive,
  viewportState,
  onViewportStateChange,
  onReturnToComposer,
  showChat,
  liveNotice,
  emptyState,
  menusSlot,
  workingStatusSlot,
  bannerSlot,
  composerSlot,
  bottomOverlaySlot,
  bottomChromeRows,
  sidebar,
}: FullscreenShellProps) {
  const theme = useTheme(session?.kind);
  const branch = useMemo(() => getGitBranch(session?.projectPath ?? project), [session?.projectPath, project]);
  const dockPanels = availableDockPanels({
    showConversations: sidebar.showConversations,
    hasConversationsData: true,
    tasksCount: sidebar.tasksSummary?.items.length ?? 0,
    queuedCount: sidebar.queuedPrompts.length,
    usageDisplay: sidebar.usageDisplay,
  });
  const hasSidebarCards = dockPanels.length > 0;
  const dockMode = sidebar.dockMode ?? "auto";
  const dockFocused = !!sidebar.dockFocused;
  const activeDockPanel = dockFocused
    ? (sidebar.activeDockPanel && dockPanels.includes(sidebar.activeDockPanel) ? sidebar.activeDockPanel : dockPanels[0])
    : undefined;
  const { contentWidth, compact, placement, useRightSidebar, sidebarWidth, leftWidth } = useRightSidebarLayout(
    width,
    height,
    hasSidebarCards,
    dockMode,
  );

  const frameHeight = Math.max(10, height - 1);
  const showHeaderRule = height >= 14;
  const headerRows = showHeaderRule ? 2 : 1;
  const bodyHeight = Math.max(4, frameHeight - headerRows);
  const noticeRows = liveNotice ? 1 : 0;
  const dockActive = sidebar.passive || (dockFocused && placement !== "hidden");
  const fallbackDockRows = !useRightSidebar && dockActive && hasSidebarCards
    ? estimateBottomPanelRows({
        width: leftWidth,
        height: bodyHeight,
        compact,
        placement,
        panels: dockPanels,
        conversationCount: sidebar.conversations.choices.length,
        tasksCount: sidebar.tasksSummary?.items.length ?? 0,
        queuedCount: sidebar.queuedPrompts.length,
        usageProvidersCount: sidebar.usageProviders?.length ?? 1,
        usageDisplay: sidebar.usageDisplay,
        pendingInteraction: sidebar.pendingInteraction,
      })
    : !useRightSidebar && placement === "hidden" && hasSidebarCards && (sidebar.passive || dockFocused)
      ? 1
      : 0;
  const viewportHeight = Math.max(4, bodyHeight - bottomChromeRows - noticeRows - fallbackDockRows);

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
          {showChat ? (
            <Box flexDirection="column" flexGrow={1} minHeight={0} overflowY="hidden">
              <TranscriptViewport
                lines={lines}
                width={leftWidth}
                height={viewportHeight}
                tick={tick}
                outputsExpanded={outputsExpanded}
                focused={transcriptFocused}
                inputActive={transcriptInputActive}
                state={viewportState}
                onStateChange={onViewportStateChange}
                onReturnToComposer={onReturnToComposer}
                emptyState={emptyState}
              />
            </Box>
          ) : (
            <Box flexGrow={1} minHeight={0} />
          )}

          <Box flexDirection="column" flexShrink={0}>
            {menusSlot}
            {workingStatusSlot}
            <TransientNoticeBar notice={liveNotice} width={leftWidth} />
            {bannerSlot}
            {composerSlot}
            {bottomOverlaySlot}
            {!useRightSidebar && (sidebar.passive || dockFocused) && hasSidebarCards ? (
              placement === "hidden" ? (
                <Text color={theme.dim} wrap="truncate">Dock hidden · Alt+D restore or /dock [auto|right|bottom]</Text>
              ) : (
                <BottomPanel
                  width={leftWidth}
                  height={bodyHeight}
                  compact={compact}
                  dockFocused={dockFocused}
                  activeDockPanel={activeDockPanel}
                  dockTaskIndex={sidebar.dockTaskIndex}
                  dockQueueIndex={sidebar.dockQueueIndex}
                  pendingInteraction={sidebar.pendingInteraction}
                  conversations={sidebar.conversations}
                  showConversations={sidebar.showConversations}
                  tasksSummary={sidebar.tasksSummary}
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
          <Box flexDirection="column" width={sidebarWidth} height={bodyHeight} gap={1} flexShrink={0} overflowY="hidden">
            {sidebar.showConversations ? (
              <ConversationPicker
                choices={sidebar.conversations.choices}
                activeId={sidebar.conversations.activeId}
                selectedIndex={sidebar.conversations.selectedIndex}
                focused={dockFocused && activeDockPanel === "conversations"}
                missingProjectPaths={sidebar.conversations.missingProjectPaths}
                searchQuery={sidebar.conversations.searchQuery}
                width={sidebarWidth}
                maxItems={Math.max(2, Math.min(5, Math.floor((bodyHeight - 10) / 2)))}
              />
            ) : null}
            {sidebar.tasksSummary?.items.length ? (
              <TasksDockCard
                summary={sidebar.tasksSummary}
                width={sidebarWidth}
                maxItems={4}
                focused={dockFocused && activeDockPanel === "tasks"}
                selectedIndex={sidebar.dockTaskIndex}
              />
            ) : null}
            {sidebar.queuedPrompts.length > 0 ? (
              <QueuedMessages
                prompts={sidebar.queuedPrompts}
                width={sidebarWidth}
                maxItems={3}
                focused={dockFocused && activeDockPanel === "queue"}
                selectedIndex={sidebar.dockQueueIndex}
              />
            ) : null}
            {sidebar.usageDisplay?.mode !== "off" ? (
              <UsageBar
                providers={sidebar.usageProviders}
                width={sidebarWidth}
                height={bodyHeight}
                display={sidebar.usageDisplay}
                activeRoute={sidebar.activeRoute}
                focused={dockFocused && activeDockPanel === "usage"}
              />
            ) : null}
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}
