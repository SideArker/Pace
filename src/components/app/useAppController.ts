import { foregroundPanel, foregroundShowsChat } from "../foreground-panel.js";
import { useEffect, useMemo, useRef } from "react";
import { useApp } from "ink";
import { sessionUsageRoute, type AgentUsage } from "../../integrations/usage.js";
import type { ColorScheme } from "../../shared/colors.js";
import type { Config, UiMode, UsageDisplayConfig } from "../../shared/types.js";
import { activeLiveTaskCounts, buildSessionLiveTasks, extractPlanTasks, type LiveTaskItem } from "../../ui/features/live-tasks.js";
import { computeFullscreenLayoutBudget, rightSidebarLayout } from "../../ui/layouts/FullscreenShell.js";
import { createTranscriptViewportState, type TranscriptViewportState } from "../../ui/layouts/TranscriptViewport.js";
import { measureApprovalDialogHeight } from "../ApprovalPanel.js";
import { measureQuestionPanelHeight } from "../QuestionPanel.js";
import { measureApprovalModeMenuRows } from "../ConversationMenus.js";
import { availableDockPanels } from "../BottomPanel.js";
import { measureCommandMenuLayout } from "../CommandMenu.js";
import { measureModelMenuLayout } from "../ModelMenu.js";
import { composerInputWidth, visibleInputRows } from "../composer-display.js";
import { computeAttachmentStripRows } from "../../ui/features/ImagePreview.js";
import { resolveConversationSelectionIndex } from "../conversation-menu-utils.js";
import { terminalLayout, terminalTooSmall } from "../layout.js";
import { resolveWorkingStatusView } from "../WorkingStatus.js";
import { artifactPath, inspectArtifactSync, parseArtifactLineFallback, resolveSafeArtifactPath, type ArtifactActionKind, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { openLink } from "../../core/system/links.js";
import { ActiveActivityIndex } from "../active-activity-index.js";
import { useAppState } from "./useAppState.js";
import { useTerminalDimensions } from "./useTerminalDimensions.js";
import { useWorkingTip } from "./useWorkingTip.js";
import { useMemoryStatus } from './useMemoryStatus.js';
import { useConversations } from "./useConversations.js";
import { createTranscriptActions } from "./transcript-actions.js";
import { usePromptQueue } from "./usePromptQueue.js";
import { useModelRouting } from "./useModelRouting.js";
import { createInteractionActions } from "./interaction-actions.js";
import { createCommandCompletion } from "./command-completion.js";
import { useAppLifecycle } from "./useAppLifecycle.js";
import { useSessionActions } from "./useSessionActions.js";
import { createPlanningActions } from "./planning-actions.js";
import { useAppKeyboard } from "./useAppKeyboard.js";
import { createExecutionActions } from "./execution-actions.js";
import { approvalMenuItems as buildApprovalMenuItems } from "../approval-menu.js";
import { confirmedAcpModeId, resolvePermissionStatus } from "../../integrations/acp-permissions.js";
import { createSubmit } from "./submit.js";
import { useDeferredTurns } from "./useDeferredTurns.js";
import { isAnyOverlayOpen, isFullscreenManagerActive } from "./overlay-state.js";
import { applySettingsPatch, type SettingsDraftPatch } from "../SettingsManager.js";
import { store, project } from "./runtime.js";

export function useAppController(onClear: () => void, uiMode: UiMode = "inline") {
  const { exit } = useApp();
  const modeClear = uiMode === "inline" ? onClear : () => {};
  const state = useAppState(uiMode);
  const activeActivityIndex = useRef<ActiveActivityIndex | undefined>(undefined);
  activeActivityIndex.current ??= new ActiveActivityIndex();
  const activitySummary = activeActivityIndex.current.update(state.lines, state.lineRevision, state.lineChangedFrom);
  const saveTheme = async (scheme: ColorScheme) => {
    const updated = { ...state.latestConfig.current!, colorScheme: scheme };
    await store.saveConfig(updated);
    state.latestConfig.current = updated;
    state.setConfig(updated);
  };
  const saveUsageDisplay = async (usageDisplay: UsageDisplayConfig) => {
    const updated = { ...state.latestConfig.current!, usageDisplay };
    await store.saveConfig(updated);
    state.latestConfig.current = updated;
    state.setConfig(updated);
  };
  const saveConfig = async (updated: Config, patch?: SettingsDraftPatch) => {
    const base = state.latestConfig.current ?? updated;
    const merged = patch ? applySettingsPatch(base, patch) : updated;
    await store.saveConfig(merged);
    state.latestConfig.current = merged;
    state.setConfig(merged);
    if (merged.transcript?.expandOutputs !== undefined) {
      state.setExpansionLevel(merged.transcript.expandOutputs ? 2 : 0);
    }
  };
  const terminalDimensions = useTerminalDimensions(() => {
    modeClear();
    state.setTranscriptRevision(value => value + 1);
  });
  const workingTip = useWorkingTip(state.busy, state.session?.id);
  const memoryStatus = useMemoryStatus(state.session?.projectPath, store.baseDir, state.memoryOpen, state.busy);
  const conversations = useConversations(state);
  const transcript = useMemo(() => createTranscriptActions({ ...state, store }), [
    state.activeSessionId, state.hydratedTranscripts, state.lastReasoningTokens,
    state.lineSourceIndexes, state.nextId, state.notify, state.preSessionLines,
    state.sessionLines, state.setLines, state.setProcesses, state.systemDedupeKeys, store,
  ]);
  const queue = usePromptQueue({ state, transcript });
  const routing = useModelRouting({
    ...state, store, rememberSession: conversations.rememberSession, add: transcript.add, notify: state.notify,
  });
  const interactions = createInteractionActions({ state, transcript });
  const completion = createCommandCompletion({
    state, transcript, rememberSession: conversations.rememberSession,
  });
  const usage = useAppLifecycle({ state, transcript, queue });
  const latestUsage = useRef<AgentUsage[] | undefined>(undefined);
  latestUsage.current = usage.usageProviders;
  const getUsage = () => latestUsage.current;
  const sessions = useSessionActions({
    state, transcript, queue, conversations, onClear: modeClear, exit,
    setStatusFor: interactions.setStatusFor,
  });
  const planning = createPlanningActions({
    ...state, store, project, onClear: modeClear,
    promptQueue: queue.promptQueue,
    showFreshSession: sessions.showFreshSession,
    rememberSession: conversations.rememberSession,
    add: transcript.add,
    notify: state.notify,
  });
  const openPlanReader = (explicitPath?: string, explicitFallback?: string, targetSessionId?: string) => {
    const active = state.sessionRef.current;
    if (!active) return;
    const owningSessionId = targetSessionId ?? active.id;
    if (state.activeSessionId.current && state.activeSessionId.current !== owningSessionId) return;
    if (explicitPath) {
      state.setPlanReaderTarget({ path: explicitPath, ...(explicitFallback ? { fallback: explicitFallback } : {}), sessionId: owningSessionId });
      modeClear();
      return;
    }
    if (active.planArtifact) {
      state.setPlanReaderTarget({ path: artifactPath(store, active, active.planArtifact), fallback: active.plan, sessionId: active.id });
      modeClear();
      return;
    }
    if (active.plan) {
      state.setPlanReaderTarget({ fallback: active.plan, sessionId: active.id });
      modeClear();
      return;
    }
    transcript.add("info", "No saved plan in this conversation yet. Use /plan to draft one.");
  };
  const handleArtifactAction = (meta: ArtifactCardMeta, action: ArtifactActionKind) => {
    const active = state.sessionRef.current;
    if (!active) return;
    const expectedSessionId = active.id;
    const stillSameSession = () =>
      state.sessionRef.current?.id === expectedSessionId &&
      (!state.activeSessionId.current || state.activeSessionId.current === expectedSessionId);
    void (async () => {
      try {
        const safePath = await resolveSafeArtifactPath(store, active, meta);
        if (!stillSameSession()) return;
        const isActivePlan = active.planArtifact === meta.reference;
        if (action === "view") {
          openPlanReader(safePath, isActivePlan ? active.plan : undefined, expectedSessionId);
        } else if (action === "review") {
          await planning.handleVerifyPlan(safePath, { explicitTarget: true, expectedSessionId });
        } else if (action === "execute") {
          await planning.handleExecutePlan(meta.id && !meta.legacy ? meta.id : safePath, { explicitTarget: true, expectedSessionId });
        } else if (action === "open") {
          await openLink(safePath);
          if (stillSameSession()) state.notify("info", `Opened artifact: ${meta.name}`, expectedSessionId);
        }
      } catch (error) {
        if (!stillSameSession()) return;
        const refreshed = inspectArtifactSync(store, active, meta.reference);
        transcript.updateArtifactMeta(expectedSessionId, meta.reference, refreshed);
        if (action === "view" && refreshed.status === "snapshot" && active.plan?.trim()) {
          openPlanReader(refreshed.resolvedPath, active.plan, expectedSessionId);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        state.notify(
          "error",
          refreshed.status === "missing"
            ? `Artifact missing (deleted or moved): ${meta.name}`
            : refreshed.status === "unsafe"
              ? `Blocked unsafe artifact path: ${meta.name}`
              : message,
          expectedSessionId,
        );
      }
    })();
  };
  const foreground = foregroundPanel({ ...state, ...routing, token: completion.token });
  const approvalMenuItems = useMemo(
    () => buildApprovalMenuItems(state.approvalMenuStep, state.config, routing.agentSetups, routing.availableModels, state.session?.route),
    [state.approvalMenuStep, state.config, routing.agentSetups, routing.availableModels, state.session?.route],
  );
  const approvalStatus = (() => {
    const route = state.session?.route;
    if (!route || route.backend !== "acp") return undefined;
    const setup = routing.agentSetups.find(item => item.agent === route.agent);
    const modes = setup?.modes ?? [];
    const observedModeId = confirmedAcpModeId(
      routing.sessionAgentState?.modes.currentModeId,
      routing.sessionAgentState?.modes.source,
      state.session ? state.connectionBySession[state.session.id]?.state : undefined,
    );
    return resolvePermissionStatus(route, state.config?.approvalMode ?? "request-approval", state.config?.acpApprovalPolicy, modes, {
      observedModeId,
      turnActive: state.busy,
      routingMode: state.session?.routingMode,
    });
  })();
  const approvalLabel = approvalStatus?.label;
  const approvalTone = approvalStatus?.tone;
  const approvalSummaryLines = approvalStatus?.details ?? [];
  state.inputForeground.current = foreground;
  const activeConnection = state.session ? state.connectionBySession[state.session.id] : undefined;
  const sessionProcesses = useMemo(
    () => state.processes.filter(process => process.sessionId === state.session?.id),
    [state.processes, state.session?.id],
  );
  const sessionLiveTasks = useMemo(
    () => buildSessionLiveTasks({
      session: state.session,
      processes: sessionProcesses,
      lines: state.lines,
      lineSourceIndex: state.session ? state.lineSourceIndexes.current.get(state.session.id) : undefined,
      connectionState: activeConnection?.state,
      turnActive: state.busy,
    }),
    [state.session, sessionProcesses, state.lines, activeConnection?.state, state.busy],
  );
  const overlayFlags = {
    helpOpen: state.helpOpen,
    contextOpen: state.contextOpen,
    inlineDetailsOpen: state.inlineDetailsOpen,
    settingsOpen: state.settingsOpen,
    modelsOpen: state.modelsOpen,
    themeOpen: state.themeOpen,
    agentsOpen: state.agentsOpen,
    diffOpen: state.diffOpen,
    planReaderTarget: state.planReaderTarget,
    previewAttachment: state.previewAttachment,
    mcpOpen: state.mcpOpen,
    memoryOpen: state.memoryOpen,
    rulesOpen: state.rulesOpen,
    hasSession: Boolean(state.session),
  };
  const modalOrOverlayOpen = isAnyOverlayOpen(overlayFlags);
  useEffect(() => {
    if (!state.draftAttachments.length && state.attachmentsFocused) {
      state.setAttachmentsFocused(false);
    } else if (state.attachmentIndex >= state.draftAttachments.length) {
      state.setAttachmentIndex(Math.max(0, state.draftAttachments.length - 1));
    }
  }, [state.draftAttachments.length, state.attachmentsFocused, state.attachmentIndex]);
  const statusLayoutRef = useRef<{ hasLiveStatus: boolean; expandedVisible: boolean; canExpand: boolean; visiblySelectedTask?: LiveTaskItem }>({
    hasLiveStatus: false,
    expandedVisible: false,
    canExpand: false,
  });
  const sessionArtifacts = useMemo(() => {
    const seen = new Map<string, ArtifactCardMeta>();
    for (const line of state.lines) {
      if (line.role !== "artifact") continue;
      const meta = line.artifact ?? parseArtifactLineFallback(line.text);
      seen.set(meta.reference, meta);
    }
    return [...seen.values()];
  }, [state.lines]);
  useEffect(() => {
    if (!sessionArtifacts.length && state.inlineArtifactFocused) {
      state.setInlineArtifactFocused(false);
    } else if (state.inlineArtifactIndex >= sessionArtifacts.length) {
      state.setInlineArtifactIndex(Math.max(0, sessionArtifacts.length - 1));
    }
  }, [sessionArtifacts.length, state.inlineArtifactFocused, state.inlineArtifactIndex]);
  const activeTaskCounts = useMemo(() => activeLiveTaskCounts(sessionLiveTasks), [sessionLiveTasks]);
  const liveStatusFocused = state.liveStatusExpanded && state.liveStatusFocused && !modalOrOverlayOpen &&
    !state.pickerFocused && !state.transcriptFocused && !state.inlineArtifactFocused && ["passive", "search"].includes(foreground);
  const keyboard = useAppKeyboard({
    foreground,
    state, transcript, queue, conversations, routing, sessions, planning, openPlanReader, onClear: modeClear,
    usageProviders: usage.usageProviders, saveUsageDisplay, sessionLiveTasks, liveStatusFocused, statusLayoutRef,
    sessionArtifacts, onArtifactAction: handleArtifactAction,
  });

  const isFullscreen = uiMode === "fullscreen";
  const terminalColumns = terminalDimensions.columns;
  const terminalRows = terminalDimensions.rows;
  const compact = terminalRows < 16;
  const dockMode = state.config?.dockMode ?? "auto";
  const planTasksSummary = useMemo(() => extractPlanTasks(state.session), [state.session]);
  const dockPanels = availableDockPanels({
    showConversations: true,
    hasConversationsData: true,
    tasksCount: planTasksSummary?.items.length ?? 0,
    activeTasksCount: activeTaskCounts.total,
    queuedCount: queue.queued.length,
    usageDisplay: state.config?.usageDisplay,
  });
  const dockPanel = dockPanels.includes(state.dockPanel) ? state.dockPanel : (dockPanels[0] ?? "conversations");
  const hasSidebarCards = dockPanels.length > 0;
  const sidebarLayout = rightSidebarLayout(terminalColumns, terminalRows, hasSidebarCards, isFullscreen ? dockMode : (dockMode === "right" ? "bottom" : dockMode));
  const chatWidth = isFullscreen && sidebarLayout.useRightSidebar ? sidebarLayout.leftWidth : terminalLayout(terminalColumns, terminalRows).contentWidth;
  const passive = foreground === "passive";
  const blocksComposer = ["question", "approval", "resume"].includes(foreground);
  const compactPicker = terminalLayout(terminalColumns, terminalRows).short && foreground === "picker";
  const showChat = foregroundShowsChat(foreground);
  const attachmentStripLayout = computeAttachmentStripRows({
    count: state.shellMode ? 0 : state.draftAttachments.length,
    terminalHeight: terminalRows,
    isFullscreen,
    previewMode: state.config?.transcript?.imagePreview ?? "auto",
    isTTY: Boolean(process.stdout.isTTY),
    hasGraphicsPosition: isFullscreen && !modalOrOverlayOpen && !blocksComposer,
  });
  const editingQueueActive = !!(state.editingQueueItem && state.editingQueueItem.sessionId === state.session?.id);
  const composerChromeRows = (compact
    ? (editingQueueActive ? 4 : 3)
    : (chatWidth >= 50 ? 5 : 6) +
      (memoryStatus.enabled ? 1 : 0) +
      (editingQueueActive ? 1 : 0)) + attachmentStripLayout.rows;
  const extraWorkingRows = (state.busy && state.session && state.liveUsage[state.session.id] ? 1 : 0) + (state.busy && workingTip ? 1 : 0);
  const hasLiveStatus = !blocksComposer && !compactPicker && (
    state.busy ||
    state.runningIds.length > 0 ||
    state.shellJobs > 0 ||
    sessionLiveTasks.length > 0 ||
    activeConnection?.state === "waiting_for_user" ||
    activeConnection?.state === "stalled" ||
    activeConnection?.state === "reconnecting" ||
    activeConnection?.state === "interrupted" ||
    activeConnection?.state === "disconnected"
  );
  const dockShowsConversationPicker =
    !compactPicker &&
    dockMode !== "hidden" &&
    dockPanel === "conversations" &&
    dockPanels.includes("conversations");
  const hasCompactDockOverlay = foreground === "picker" && state.compactDockOpen === "tasks" && !!planTasksSummary;
  const effectiveLiveNotice = state.liveNotice && (!state.liveNotice.sessionId || state.liveNotice.sessionId === state.session?.id)
    ? state.liveNotice
    : undefined;
  const effectiveHasActivity = activitySummary.hasActivity;
  const hasRecoveryBanner =
    activeConnection?.state === "waiting_for_user" ||
    activeConnection?.state === "stalled" ||
    activeConnection?.state === "reconnecting" ||
    activeConnection?.state === "interrupted" ||
    activeConnection?.state === "disconnected";
  const minStatusRows = hasLiveStatus ? (1 + (hasRecoveryBanner ? 1 : 0)) : 0;
  const visibleLiveCount = Math.min(4, sessionLiveTasks.length);
  const detailLineCount = sessionLiveTasks.slice(0, 4).reduce((sum, item) => sum + item.detailLines.length, 0);
  const expandedStatusRows = minStatusRows + 2 + Math.max(1, visibleLiveCount + detailLineCount) + (sessionLiveTasks.length > 4 ? 1 : 0) + 1;
  const naturalStatusRows = hasLiveStatus
    ? (state.liveStatusExpanded ? expandedStatusRows : minStatusRows + extraWorkingRows)
    : 0;
  const nonApprovalBannerRows = (!compact && conversations.backgroundApprovals.length ? 1 : 0) +
    (!compact && conversations.backgroundQuestions.length ? 1 : 0) +
    (keyboard.cancelArmed ? 1 : 0) +
    (state.session?.deferredTurn && !state.busy ? 1 : 0);
  const totalNoticeRows = effectiveLiveNotice ? 1 : 0;
  const wrappedDraftRows = Math.max(
    1,
    visibleInputRows(state.draft, state.draft.length, composerInputWidth(chatWidth, state.shellMode), Number.MAX_SAFE_INTEGER).length,
  );
  const maxComposerRows = Math.max(
    1,
    Math.min(
      10,
      terminalRows - composerChromeRows - minStatusRows - extraWorkingRows - nonApprovalBannerRows - totalNoticeRows - (compact ? 3 : 5),
    ),
  );
  const draftExtraRows = blocksComposer ? 0 : Math.max(0, Math.min(maxComposerRows, wrappedDraftRows) - 1);
  const preliminaryBodyHeight = isFullscreen
    ? Math.max(4, Math.min(terminalRows, Math.max(9, terminalRows - 1)) - (terminalRows >= 14 ? 2 : 1))
    : Math.max(4, terminalRows - 1);
  const commandMenuMaxHeight = foreground === "search"
    ? Math.max(5, preliminaryBodyHeight - composerChromeRows - draftExtraRows - minStatusRows - nonApprovalBannerRows - totalNoticeRows - 1)
    : undefined;
  const approvalMenuMaxHeight = foreground === "approvalMode"
    ? Math.max(5, preliminaryBodyHeight - composerChromeRows - draftExtraRows - minStatusRows - nonApprovalBannerRows - totalNoticeRows - 1)
    : undefined;
  const modelMenuMaxHeight = foreground === "model"
    ? Math.max(5, preliminaryBodyHeight - composerChromeRows - draftExtraRows - minStatusRows - nonApprovalBannerRows - totalNoticeRows - 1)
    : undefined;
  const menuOverlayRows = foreground === "search"
    ? (completion.matches.length > 0
        ? measureCommandMenuLayout({
            matches: completion.matches,
            selectedIndex: state.selection,
            maxHeight: commandMenuMaxHeight,
            skillNames: completion.skillCommands,
          }).rows
        : 1)
    : foreground === "approvalMode"
      ? measureApprovalModeMenuRows(approvalMenuItems.length, approvalSummaryLines.length, approvalMenuMaxHeight ?? 10)
    : foreground === "model" && !terminalTooSmall(terminalColumns, terminalRows)
      ? measureModelMenuLayout({
          mode: routing.modelMenu ?? "models",
          models: routing.filteredMenuModels,
          efforts: routing.menuEfforts,
          activeFilter: routing.modelMenuFilter,
          tabs: routing.modelMenuTabs,
          catalogStatus: routing.modelCatalogStatus,
          selectedIndex: routing.menuIndex,
          maxHeight: modelMenuMaxHeight,
        }).rows
    : !terminalTooSmall(terminalColumns, terminalRows) && ["usage", "manual", "conversation", "queue", "resume"].includes(foreground)
      ? Math.min(10, Math.max(4, terminalRows - 10))
      : hasCompactDockOverlay
        ? Math.min(8, 3 + (planTasksSummary?.items.length ?? 0))
        : (foreground === "resume" || (foreground === "picker" && dockPanel === "conversations" && !dockShowsConversationPicker))
          ? (compactPicker ? 3 : 7)
          : 0;
  const approvalMaxHeight = foreground === "approval" && state.approval
    ? Math.max(5, preliminaryBodyHeight - nonApprovalBannerRows - totalNoticeRows - menuOverlayRows)
    : undefined;
  const approvalRows = foreground === "approval" && state.approval
    ? measureApprovalDialogHeight(state.approval, chatWidth, approvalMaxHeight, state.approvalSelectedIndex)
    : 0;
  const extraBannerRows = nonApprovalBannerRows + approvalRows;
  const questionMaxHeight = foreground === "question" && state.question
    ? (preliminaryBodyHeight >= 11
        ? Math.max(7, Math.min(Math.floor(preliminaryBodyHeight * 0.55), 14, preliminaryBodyHeight - 4))
        : Math.max(5, Math.min(Math.max(5, preliminaryBodyHeight - 2), preliminaryBodyHeight - nonApprovalBannerRows - totalNoticeRows)))
    : undefined;
  const questionNaturalRows = foreground === "question" && state.question && questionMaxHeight
    ? measureQuestionPanelHeight(state.question.questions, state.question.message, chatWidth, state.question.draft, questionMaxHeight)
    : undefined;
  const tooSmall = terminalTooSmall(terminalColumns, terminalRows);
  const fullScreen = isFullscreenManagerActive(overlayFlags, tooSmall);
  const layoutShowChat = isFullscreen ? showChat : (showChat && state.lines.length > 0);
  const layoutDockMode = isFullscreen ? dockMode : (dockMode === "right" ? "bottom" : dockMode);
  const activeUsageRoute = sessionUsageRoute(state.session);
  const layoutBudget = computeFullscreenLayoutBudget({
    width: terminalColumns,
    height: terminalRows,
    hasSidebarCards,
    dockMode: layoutDockMode,
    includeHeader: isFullscreen,
    allowRightSidebar: isFullscreen,
    passive,
    dockFocused: state.pickerFocused && !fullScreen,
    hasCompactDockOverlay,
    showChat: layoutShowChat,
    composerRows: blocksComposer ? 0 : composerChromeRows + draftExtraRows,
    bannerBaseRows: extraBannerRows,
    hasQuestion: foreground === "question" && !!state.question,
    questionNaturalRows,
    noticeRows: totalNoticeRows,
    menuOverlayRows,
    hasLiveStatus,
    liveStatusExpanded: state.liveStatusExpanded,
    naturalStatusRows,
    minStatusRows,
    dockPanels,
    conversationCount: conversations.pickerChoices.length,
    tasksCount: planTasksSummary?.items.length ?? 0,
    hasActiveTasks: activeTaskCounts.total > 0,
    queuedCount: queue.queued.length,
    usageProviders: usage.usageProviders,
    usageDisplay: state.config?.usageDisplay,
    pendingInteraction: !!state.question || !!state.approval,
    activeRoute: activeUsageRoute,
    conversationsChoices: conversations.pickerChoices,
    conversationFocused: state.pickerFocused && !fullScreen,
    conversationActiveId: state.activeSessionId.current,
    conversationSelectedIndex: state.pickerIndex,
  });
  const statusBaseProps = {
    hasActivity: effectiveHasActivity,
    busy: state.busy,
    status: state.status,
    runningCount: state.runningIds.length,
    backgroundTurns: state.runningIds.filter(id => id !== state.session?.id).length,
    shellJobs: state.shellJobs,
    usage: state.busy && state.session && !state.liveStatusExpanded ? state.liveUsage[state.session.id] : undefined,
    tip: state.liveStatusExpanded ? undefined : workingTip,
    waitingSince: state.session ? state.questionAnsweredAt.current.get(state.session.id) : undefined,
    liveTasks: sessionLiveTasks,
    connectionState: activeConnection?.state,
    selectedTaskKey: state.liveStatusTaskKey,
    width: chatWidth,
  };
  const statusView = hasLiveStatus
    ? resolveWorkingStatusView({
        ...statusBaseProps,
        expanded: state.liveStatusExpanded,
        focused: liveStatusFocused,
        maxHeight: layoutBudget.statusMaxHeight,
      })
    : undefined;
  const expandCheckBudget = hasLiveStatus
    ? state.liveStatusExpanded
      ? layoutBudget
      : computeFullscreenLayoutBudget({
          width: terminalColumns,
          height: terminalRows,
          hasSidebarCards,
          dockMode: layoutDockMode,
          includeHeader: isFullscreen,
          allowRightSidebar: isFullscreen,
          passive,
          dockFocused: state.pickerFocused && !fullScreen,
          hasCompactDockOverlay,
          showChat: layoutShowChat,
          composerRows: blocksComposer ? 0 : composerChromeRows + draftExtraRows,
          bannerBaseRows: extraBannerRows,
          hasQuestion: foreground === "question" && !!state.question,
          questionNaturalRows,
          noticeRows: totalNoticeRows,
          menuOverlayRows,
          hasLiveStatus,
          liveStatusExpanded: true,
          naturalStatusRows: expandedStatusRows,
          minStatusRows,
          dockPanels,
          conversationCount: conversations.pickerChoices.length,
          tasksCount: planTasksSummary?.items.length ?? 0,
          hasActiveTasks: activeTaskCounts.total > 0,
          queuedCount: queue.queued.length,
          usageProviders: usage.usageProviders,
          usageDisplay: state.config?.usageDisplay,
          pendingInteraction: !!state.question || !!state.approval,
          activeRoute: activeUsageRoute,
          conversationsChoices: conversations.pickerChoices,
          conversationFocused: state.pickerFocused && !fullScreen,
          conversationActiveId: state.activeSessionId.current,
          conversationSelectedIndex: state.pickerIndex,
        })
    : undefined;
  const expandedStatusView = hasLiveStatus && expandCheckBudget ? resolveWorkingStatusView({
    ...statusBaseProps,
    expanded: true,
    focused: true,
    selectedTaskKey: state.liveStatusTaskKey ?? sessionLiveTasks[0]?.key,
    maxHeight: expandCheckBudget.statusMaxHeight,
  }) : undefined;
  const canExpandStatus = !!expandedStatusView?.showDetailsToggle && !!expandedStatusView.expandedVisible;
  statusLayoutRef.current = {
    hasLiveStatus,
    expandedVisible: !!statusView?.expandedVisible,
    canExpand: canExpandStatus,
    visiblySelectedTask: statusView?.visiblySelectedTask,
  };
  const effectiveLiveStatusFocused = liveStatusFocused && !!hasLiveStatus && !!statusView?.expandedVisible;
  const prevHasLiveStatusRef = useRef(hasLiveStatus);

  useEffect(() => {
    const disappeared = prevHasLiveStatusRef.current && !hasLiveStatus;
    prevHasLiveStatusRef.current = hasLiveStatus;
    if (disappeared) {
      state.setLiveStatusExpanded(false);
      state.setLiveStatusFocused(false);
      state.setLiveStatusTaskKey(undefined);
      return;
    }
    if (state.liveStatusFocused && (!hasLiveStatus || !statusView?.expandedVisible)) {
      state.setLiveStatusFocused(false);
    }
  }, [hasLiveStatus, statusView?.expandedVisible, state.liveStatusFocused]);
  const execution = createExecutionActions({
    state, transcript, queue, interactions,
    rememberSession: conversations.rememberSession,
    refreshUsage: usage.refreshUsage,
    getUsage,
  });
  const { submit, submitReviewComment } = createSubmit({
    state, transcript, queue, routing, completion, sessions, planning, execution, openPlanReader, exit, onClear: modeClear, saveTheme, saveUsageDisplay,
    refreshUsage: usage.refreshUsage,
    usageProviders: usage.usageProviders,
  });
  useDeferredTurns({
    state, transcript, queue,
    rememberSession: conversations.rememberSession,
    runTurn: execution.runTurn,
  });

  const activeId = state.session?.id ?? "__default__";
  const viewportState = state.sessionViewports.current.get(activeId) ?? createTranscriptViewportState();
  const updateViewportState = (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => {
    const prev = state.sessionViewports.current.get(activeId) ?? createTranscriptViewportState();
    state.sessionViewports.current.set(activeId, updater(prev));
    state.setViewportRevision(v => v + 1);
  };

  const resolvedPickerIndex = state.pickerSearch.trim()
    ? state.pickerIndex
    : resolveConversationSelectionIndex(conversations.pickerChoices, state.pickerSelectedId, state.pickerIndex);
  return {
    ...state, ...routing, ...conversations, ...queue, ...completion, ...transcript, ...keyboard, ...usage,
    pickerIndex: resolvedPickerIndex, foreground, terminalDimensions, workingTip, memoryStatus, submit, submitReviewComment,
    openPlanReader, handleArtifactAction, sessionArtifacts, activeTaskCounts, handleExecutePlan: planning.handleExecutePlan, handleVerifyPlan: planning.handleVerifyPlan, compactSession: execution.compact, onClear: modeClear, saveTheme, saveUsageDisplay, saveConfig,
    viewportState, updateViewportState, sessionLiveTasks, liveStatusFocused: effectiveLiveStatusFocused, activeConnection,
    layoutBudget, approvalMaxHeight, hasLiveStatus, composerChromeRows, draftExtraRows, maxComposerRows, extraBannerRows, menuOverlayRows, commandMenuMaxHeight, attachmentStripLayout,
    approvalMenuItems, approvalMenuMaxHeight, modelMenuMaxHeight, approvalLabel, approvalTone, approvalSummaryLines,
    hasVisibleActivity: activitySummary.hasActivity,
    hasActiveThinking: activitySummary.hasThinking,
  };
}

export type AppController = ReturnType<typeof useAppController>;
