import { sanitizeTerminalOutput } from "../../core/prompt-trace.js";
import { publicText } from "../../core/public-transcript.js";
import type { ApprovalMode, DockMode, UsageDisplayConfig } from "../../shared/types.js";
import { artifactActionsFor, type ArtifactActionKind, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { availableDockPanels } from "../BottomPanel.js";
import { extractPlanTasks, type LiveTaskItem } from "../../ui/features/live-tasks.js";
import { selectUsageBars, sessionUsageRoute, type AgentUsage } from "../../integrations/usage.js";
import { usageMenuItems } from "../UsageMenu.js";
import { useAppInput } from "../useAppInput.js";
import { resolveQueueSelectionIndex, steerQueuedPrompt } from "../queue-steering.js";
import { resolveConversationSelectionIndex } from "../conversation-menu-utils.js";
import { isAnyOverlayOpen } from "./overlay-state.js";
import { store } from "./runtime.js";
import type { useModelRouting } from "./useModelRouting.js";
import type { useSessionActions } from "./useSessionActions.js";
import type { createPlanningActions } from "./planning-actions.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";
import type { useConversations } from "./useConversations.js";
import { approvalMenuItems as buildApprovalMenuItems, type ApprovalMenuItem } from "../approval-menu.js";
import { acpModelKey } from "../../integrations/acp-permissions.js";

export function useAppKeyboard({ state, transcript, queue, conversations, routing, sessions, planning, openPlanReader, onClear, foreground, usageProviders, saveUsageDisplay, sessionLiveTasks, liveStatusFocused, statusLayoutRef, sessionArtifacts = [], onArtifactAction }: {
  foreground: ReturnType<typeof import("../foreground-panel.js").foregroundPanel>;
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
  conversations: ReturnType<typeof useConversations>;
  routing: ReturnType<typeof useModelRouting>;
  sessions: ReturnType<typeof useSessionActions>;
  planning: ReturnType<typeof createPlanningActions>;
  openPlanReader: (path?: string) => void;
  onClear: () => void;
  usageProviders?: AgentUsage[];
  saveUsageDisplay: (display: UsageDisplayConfig) => Promise<void>;
  sessionLiveTasks: readonly LiveTaskItem[];
  liveStatusFocused: boolean;
  statusLayoutRef: { current: { hasLiveStatus: boolean; expandedVisible: boolean; canExpand: boolean; visiblySelectedTask?: LiveTaskItem } };
  sessionArtifacts?: readonly ArtifactCardMeta[];
  onArtifactAction?: (meta: ArtifactCardMeta, action: ArtifactActionKind) => void;
}) {
  const { uiMode, pickerFocused, setPickerFocused, pickerIndex, setPickerIndex, pickerSelectedId, pickerSearch, setPickerSearch,
    approval, approvalDetailsOffset, setApprovalDetailsOffset, approvalSelectedIndex, setApprovalSelectedIndex, question, pendingApprovals, pendingQuestions, activeSessionId, jobs, outputsExpanded, setOutputsExpanded,
    setTranscriptRevision, approvalMenu, setApprovalMenu, approvalMenuStep, setApprovalMenuStep, usageMenu, setUsageMenu, usageMenuTab, setUsageMenuTab, latestConfig, setConfig, resumeMenu, setResumeMenu,
    resumeChoices, missingProjectPaths, convoMenu, setConvoMenu, session, setSession, draft, setDraft,
    setHistory, queueMenu, setQueueMenu, setQueueVersion, diffOpen, mcpOpen, notify,
    transcriptFocused, setTranscriptFocused,
    inlineArtifactFocused, setInlineArtifactFocused, inlineArtifactIndex, setInlineArtifactIndex,
    inlineArtifactActionIndex, setInlineArtifactActionIndex,
    inlineDetailsOpen, setInlineDetailsOpen, liveStatusExpanded, setLiveStatusExpanded,
    setLiveStatusFocused, liveStatusTaskKey, setLiveStatusTaskKey,
    dockPanel, setDockPanel, dockTaskIndex, setDockTaskIndex, dockQueueIndex, setDockQueueIndex,
    dockQueueOpId, setDockQueueOpId, queueMenuOpId, setQueueMenuOpId,
    compactDockOpen, setCompactDockOpen, editingQueueItem, setEditingQueueItem } = state;
  const { modelMenu, setModelMenu, menuModels, menuEfforts, manualMenu, setManualMenu,
    manualRoutes, selectManualRoute, manualOptions, selectManualOption, menuIndex, setMenuIndex,
    setMenuModel, toggleModel, toggleEffort } = routing;
  const approvalItems = buildApprovalMenuItems(approvalMenuStep, latestConfig.current, routing.agentSetups, routing.availableModels, state.session?.route);
  const { add, addFor, renderSessionTurns } = transcript;
  const { promptQueue, queued } = queue;
  const { sortedSessions } = conversations;
  const { interrupt, cancelRetry, activateSession, stopShellJob } = sessions;
  const { startOrTogglePlanning, handleExecutePlan, applyVerification } = planning;
  const queueOps = session ? promptQueue.current.operations(session.id) : [];
  const resolvedDockQueueIndex = resolveQueueSelectionIndex(queueOps, dockQueueOpId, dockQueueIndex);
  const resolvedQueueMenuIndex = resolveQueueSelectionIndex(queueOps, queueMenuOpId, menuIndex);
  const planTasks = extractPlanTasks(session);
  const dockPanels = availableDockPanels({
    showConversations: true,
    hasConversationsData: true,
    tasksCount: planTasks?.items.length ?? 0,
    activeTasksCount: sessionLiveTasks.length,
    queuedCount: queued.length,
    usageDisplay: latestConfig.current?.usageDisplay,
  });
  const focusPicker = (allowReview = false) => {
    if (!dockPanels.length && sortedSessions.length < 2) return false;
    if ((!allowReview && (question || approval)) || modelMenu || convoMenu || queueMenu || approvalMenu || usageMenu || manualMenu) return false;
    const pendingIndex = sortedSessions.findIndex(item => item.id !== activeSessionId.current && (pendingApprovals.current.has(item.id) || pendingQuestions.current.has(item.id)));
    const current = sortedSessions.findIndex(item => item.id === activeSessionId.current);
    const nextIdx = pendingIndex >= 0 ? pendingIndex : sortedSessions.length > 1 && current >= 0 ? (current + 1) % sortedSessions.length : Math.max(0, current);
    setPickerIndex(nextIdx);
    state.setPickerSelectedId(sortedSessions[nextIdx]?.id);
    setDockPanel(dockPanels.includes("conversations") ? "conversations" : (dockPanels[0] ?? "conversations"));
    setLiveStatusFocused(false);
    setPickerFocused(true);
    return true;
  };
  const usageItems = usageMenuItems(usageProviders);
  const selectUsageMenuItem = async (selectedIndex: number) => {
    const item = usageItems[selectedIndex];
    const current = latestConfig.current?.usageDisplay;
    if (!item || !latestConfig.current) return;
    try {
      if (item.kind === "mode") {
        await saveUsageDisplay({
          mode: item.mode,
          ...(current?.pinned?.length ? { pinned: current.pinned } : {}),
        });
        setUsageMenu(false);
        if (state.settingsReturnPendingRef.current) {
          state.settingsReturnPendingRef.current = false;
          state.setSettingsOpen(true);
          if (uiMode === "inline") { onClear(); setTranscriptRevision(v => v + 1); }
        }
        notify(
          "info",
          item.mode === "off"
            ? "Usage dock hidden. Run /usage anytime."
            : `Usage dock: smart (fits available space, follows active conversation + low quotas).`,
          session?.id,
        );
        return;
      }
      const base = current?.mode === "pinned"
        ? (current.pinned ?? [])
        : selectUsageBars(usageProviders, {
            display: { mode: "smart" },
            activeRoute: sessionUsageRoute(session),
          }).bars.map(bar => bar.key);
      const nextPinned = base.includes(item.bar.key)
        ? base.filter(key => key !== item.bar.key)
        : [...base, item.bar.key];
      await saveUsageDisplay({
        mode: "pinned",
        ...(nextPinned.length ? { pinned: nextPinned } : {}),
      });
    } catch (error) {
      add("error", `Could not save usage display: ${String(error)}`);
    }
  };
  const overlayOpen = isAnyOverlayOpen({
    helpOpen: state.helpOpen,
    contextOpen: state.contextOpen,
    inlineDetailsOpen,
    settingsOpen: state.settingsOpen,
    modelsOpen: state.modelsOpen,
    themeOpen: state.themeOpen,
    agentsOpen: state.agentsOpen,
    diffOpen,
    planReaderTarget: state.planReaderTarget,
    mcpOpen,
    memoryOpen: state.memoryOpen,
    rulesOpen: state.rulesOpen,
    hasSession: Boolean(state.session),
  });
  const cycleFocus = () => {
    if (overlayOpen) return false;
    if (question || approval || modelMenu || convoMenu || queueMenu || approvalMenu || usageMenu || manualMenu || resumeMenu) return false;
    if (!liveStatusExpanded && !transcriptFocused && !inlineArtifactFocused && !pickerFocused && statusLayoutRef.current.hasLiveStatus && statusLayoutRef.current.canExpand) {
      setLiveStatusExpanded(true);
      setLiveStatusFocused(true);
      setLiveStatusTaskKey(sessionLiveTasks[0]?.key);
      return true;
    }
    if (liveStatusExpanded && !liveStatusFocused && !transcriptFocused && !inlineArtifactFocused && !pickerFocused && statusLayoutRef.current.canExpand) {
      setLiveStatusFocused(true);
      if (!liveStatusTaskKey && sessionLiveTasks.length) setLiveStatusTaskKey(sessionLiveTasks[0]!.key);
      return true;
    }
    if (liveStatusFocused) {
      setLiveStatusFocused(false);
      setLiveStatusExpanded(false);
      setLiveStatusTaskKey(undefined);
    }
    if (uiMode === "inline" && sessionArtifacts.length > 0 && !inlineArtifactFocused && !pickerFocused) {
      setInlineArtifactFocused(true);
      setInlineArtifactIndex(sessionArtifacts.length - 1);
      setInlineArtifactActionIndex(0);
      return true;
    }
    if (inlineArtifactFocused) {
      setInlineArtifactFocused(false);
      if (dockPanels.length > 0 || sortedSessions.length > 0) {
        const pendingIndex = sortedSessions.findIndex(item => item.id !== activeSessionId.current && (pendingApprovals.current.has(item.id) || pendingQuestions.current.has(item.id)));
        const current = sortedSessions.findIndex(item => item.id === activeSessionId.current);
        setPickerIndex(pendingIndex >= 0 ? pendingIndex : sortedSessions.length > 1 && current >= 0 ? (current + 1) % sortedSessions.length : Math.max(0, current));
        if (!dockPanels.includes(dockPanel)) setDockPanel(dockPanels[0] ?? "conversations");
        setPickerFocused(true);
      }
      return true;
    }
    if (uiMode === "fullscreen") {
      if (!transcriptFocused && !pickerFocused) {
        setTranscriptFocused(true);
        return true;
      }
      if (transcriptFocused) {
        setTranscriptFocused(false);
        if (dockPanels.length > 0 || sortedSessions.length > 0) {
          const pendingIndex = sortedSessions.findIndex(item => item.id !== activeSessionId.current && (pendingApprovals.current.has(item.id) || pendingQuestions.current.has(item.id)));
          const current = sortedSessions.findIndex(item => item.id === activeSessionId.current);
          setPickerIndex(pendingIndex >= 0 ? pendingIndex : sortedSessions.length > 1 && current >= 0 ? (current + 1) % sortedSessions.length : Math.max(0, current));
          if (!dockPanels.includes(dockPanel)) setDockPanel(dockPanels[0] ?? "conversations");
          setPickerFocused(true);
        }
        return true;
      }
    }
    if (pickerFocused) {
      setCompactDockOpen(undefined);
      setPickerFocused(false);
      return true;
    }
    const pendingIndex = sortedSessions.findIndex(item => item.id !== activeSessionId.current && (pendingApprovals.current.has(item.id) || pendingQuestions.current.has(item.id)));
    const current = sortedSessions.findIndex(item => item.id === activeSessionId.current);
    const nextIdx = pendingIndex >= 0 ? pendingIndex : sortedSessions.length > 1 && current >= 0 ? (current + 1) % sortedSessions.length : Math.max(0, current);
    setPickerIndex(nextIdx);
    state.setPickerSelectedId(sortedSessions[nextIdx]?.id);
    if (!dockPanels.includes(dockPanel)) setDockPanel(dockPanels[0] ?? "conversations");
    setPickerFocused(true);
    return true;
  };
  const cancelArmed = useAppInput({
    foreground, inputConsumed: state.inputConsumed,
    interrupt, cancelRetry, pickerFocused, setPickerFocused, pickerIndex: pickerSearch.trim() ? pickerIndex : resolveConversationSelectionIndex(conversations.pickerChoices, pickerSelectedId, pickerIndex), setPickerIndex, setPickerSelectedId: state.setPickerSelectedId,
    pickerSearch, setPickerSearch,
    openSessions: sortedSessions, pickerChoices: conversations.pickerChoices, activateSession, approval, setApprovalDetailsOffset, approvalSelectedIndex, setApprovalSelectedIndex, question, focusPicker, pendingApprovals,
    activeSessionId, jobs, outputsExpanded, setOutputsExpanded,
    redrawTranscript: () => { onClear(); setTranscriptRevision(value => value + 1); },
    modelMenu, setModelMenu, menuModels, menuEfforts, nativeModes: routing.nativeModes, selectNativeMode: routing.selectNativeMode,
    approvalMenu, setApprovalMenu: (value) => {
      const next = typeof value === "function" ? value(approvalMenu) : value;
      setApprovalMenu(next);
      if (!next && state.settingsReturnPendingRef.current) {
        state.settingsReturnPendingRef.current = false;
        state.setSettingsOpen(true);
        if (uiMode === "inline") { onClear(); setTranscriptRevision(v => v + 1); }
      }
    }, approvalMenuStep, setApprovalMenuStep, approvalMenuItems: approvalItems,
    selectApprovalMenuItem: async (item: ApprovalMenuItem) => {
      const current = latestConfig.current;
      if (!current) return;
      let updated: typeof current;
      let notice: string;
      let parent: "scope" | "acp-list" | "model-list" = "scope";
      if (approvalMenuStep === "global") {
        if (!("request-approval" === item.key || "limited" === item.key || "full-access" === item.key)) return;
        updated = { ...current, approvalMode: item.key as ApprovalMode };
        notice = `Global approval default saved: ${item.label}.`;
      } else if (approvalMenuStep.startsWith("acp:")) {
        const agent = approvalMenuStep.slice(4);
        const byAgent = { ...current.acpApprovalPolicy?.byAgent };
        if (item.key === "__inherit__") delete byAgent[agent]; else byAgent[agent] = item.key;
        const byModel = current.acpApprovalPolicy?.byModel;
        const acpApprovalPolicy = { ...(Object.keys(byAgent).length ? { byAgent } : {}), ...(byModel && Object.keys(byModel).length ? { byModel } : {}) };
        updated = { ...current, acpApprovalPolicy: Object.keys(acpApprovalPolicy).length ? acpApprovalPolicy : undefined };
        notice = item.key === "__inherit__" ? `${agent} now inherits the global approval default.` : `${agent} native mode saved: ${item.label}; it is applied before the next turn.`;
        parent = "acp-list";
      } else if (approvalMenuStep.startsWith("model:")) {
        const key = approvalMenuStep.slice(6);
        const byModel = { ...current.acpApprovalPolicy?.byModel };
        if (item.key === "__inherit__") delete byModel[key]; else byModel[key] = item.key;
        const byAgent = current.acpApprovalPolicy?.byAgent;
        const acpApprovalPolicy = { ...(byAgent && Object.keys(byAgent).length ? { byAgent } : {}), ...(Object.keys(byModel).length ? { byModel } : {}) };
        updated = { ...current, acpApprovalPolicy: Object.keys(acpApprovalPolicy).length ? acpApprovalPolicy : undefined };
        notice = item.key === "__inherit__" ? "Model now inherits its ACP approval default." : `Model native mode saved: ${item.label}; it is applied before the next turn.`;
        parent = "model-list";
        if (session?.route.backend === "acp" && acpModelKey(session.route) === key && session.route.settings?.modeId) {
          await routing.clearNativeMode();
        }
      } else return;
      try {
        await store.saveConfig(updated);
        setConfig(updated);
        latestConfig.current = updated;
        setApprovalMenuStep(parent);
        setMenuIndex(0);
        notify("success", notice, session?.id);
      } catch (error) { add("error", `Could not save approval policy: ${String(error)}`); }
    },
    usageMenu, setUsageMenu: (value) => {
      const next = typeof value === "function" ? value(usageMenu) : value;
      setUsageMenu(next);
      if (!next) setUsageMenuTab("quota");
      if (!next && state.settingsReturnPendingRef.current) {
        state.settingsReturnPendingRef.current = false;
        state.setSettingsOpen(true);
        if (uiMode === "inline") { onClear(); setTranscriptRevision(v => v + 1); }
      }
    }, usageMenuTab, setUsageMenuTab, usageMenuLength: usageItems.length, selectUsageMenuItem,
    manualMenu, setManualMenu, manualRoutes, selectManualRoute, manualOptions, selectManualOption,
    menuIndex, setMenuIndex, setMenuModel, toggleModel, toggleEffort,
    resumeMenu, setResumeMenu, resumeChoices, missingProjectPaths, add,
    convoMenu, setConvoMenu, session, store, setSession, renderSessionTurns,
    draft, setDraft, setHistory, queueMenu, setQueueMenu, promptQueue, setQueueVersion,
    dockPanels, dockPanel, setDockPanel, dockTaskIndex, setDockTaskIndex, tasksCount: planTasks?.items.length ?? 0,
    dockQueueIndex: resolvedDockQueueIndex, setDockQueueIndex, queuedCount: queued.length,
    resolvedQueueMenuIndex, setDockQueueOpId, setQueueMenuOpId,
    compactDockOpen, setCompactDockOpen,
    onOpenQueueFromDock: (index: number) => {
      if (!queueOps.length) return;
      const targetIndex = resolveQueueSelectionIndex(queueOps, dockQueueOpId, index);
      setCompactDockOpen(undefined);
      setPickerFocused(false);
      setQueueMenu(true);
      setMenuIndex(targetIndex);
      setQueueMenuOpId(queueOps[targetIndex]?.id);
    },
    onOpenUsageFromDock: () => {
      setCompactDockOpen(undefined);
      setPickerFocused(false);
      setUsageMenu(true);
      setMenuIndex(0);
    },
    editingQueueItem, setEditingQueueItem,
    draftAttachments: state.draftAttachments,
    setDraftAttachments: state.setDraftAttachments,
    draftAttachmentsRef: state.draftAttachmentsRef,
    sessionAttachments: state.sessionAttachments,
    setAttachmentsFocused: state.setAttachmentsFocused,
    draftVersion: state.draftVersion,
    onQueueSteer: (sessionId, targetIdOrIndex) => {
      void steerQueuedPrompt(sessionId, targetIdOrIndex, jobs.current, promptQueue.current).then(prompt => {
        addFor(sessionId, "you", `Steering: ${prompt}`);
        setQueueVersion(value => value + 1);
        if (activeSessionId.current === sessionId) setQueueMenu(false);
      }).catch(error => addFor(sessionId, "error", `Could not steer: ${error instanceof Error ? error.message : String(error)}`));
    },
    onTogglePlan: () => { void startOrTogglePlanning(); },
    onExecutePlan: () => { void handleExecutePlan(); },
    onOpenPlanReader: () => { openPlanReader(); },
    onApplyVerification: applyVerification,
    onToggleHelp: () => {
      if (uiMode === "inline") onClear();
      state.setHelpOpen(prev => {
        if (prev && uiMode === "inline") setTranscriptRevision(value => value + 1);
        if (prev && state.settingsReturnPendingRef.current) {
          state.settingsReturnPendingRef.current = false;
          state.setSettingsOpen(true);
        }
        return !prev;
      });
    },
    onToggleContext: () => {
      if (!state.session) return;
      if (uiMode === "inline") onClear();
      state.setContextOpen(prev => {
        if (prev && uiMode === "inline") setTranscriptRevision(value => value + 1);
        return !prev;
      });
    },
    onOpenInlineDetails: () => {
      if (overlayOpen) return;
      setInlineDetailsOpen(prev => !prev);
    },
    liveStatusExpanded,
    liveStatusFocused,
    isLiveStatusVisible: () => statusLayoutRef.current.expandedVisible,
    onCloseLiveStatus: () => {
      setLiveStatusExpanded(false);
      setLiveStatusFocused(false);
      setLiveStatusTaskKey(undefined);
    },
    onBlurLiveStatus: () => setLiveStatusFocused(false),
    onNavigateLiveStatus: (delta: -1 | 1) => {
      if (!sessionLiveTasks.length) {
        setLiveStatusTaskKey(undefined);
        return;
      }
      setLiveStatusTaskKey(prevKey => {
        const currentIdx = prevKey
          ? sessionLiveTasks.findIndex(item => item.key === prevKey)
          : -1;
        const nextIdx = currentIdx < 0
          ? (delta > 0 ? 0 : sessionLiveTasks.length - 1)
          : (currentIdx + delta + sessionLiveTasks.length) % sessionLiveTasks.length;
        return sessionLiveTasks[nextIdx]!.key;
      });
    },
    onStopShellJob: () => {
      if (!liveStatusExpanded || !liveStatusFocused || !statusLayoutRef.current.expandedVisible) return false;
      const id = activeSessionId.current;
      if (!id) return false;
      const selectedTask = statusLayoutRef.current.visiblySelectedTask;
      if (!selectedTask || (liveStatusTaskKey && selectedTask.key !== liveStatusTaskKey)) {
        notify("info", "No live task visibly selected.", id);
        return false;
      }
      if (selectedTask.sessionId !== id) return false;
      if (selectedTask.entityKind !== "pace_shell" || !selectedTask.capabilities.canStopTask) {
        notify("info", "Selected task is read-only (ACP); use Esc×2 to cancel turn.", id);
        return false;
      }
      const stopped = stopShellJob(selectedTask.id, id);
      if (stopped) {
        const safeLabel = sanitizeTerminalOutput(publicText({ id }, selectedTask.title)).replace(/\s+/g, " ").trim().slice(0, 48);
        notify("info", `Stopping shell job: ${safeLabel}`, id);
      }
      return stopped;
    },
    onCycleDockMode: () => {
      if (!latestConfig.current) return;
      const order: DockMode[] = ["auto", "right", "bottom", "hidden"];
      const current = latestConfig.current.dockMode ?? "auto";
      const next = order[(order.indexOf(current) + 1) % order.length]!;
      const updated = { ...latestConfig.current, dockMode: next };
      void store.saveConfig(updated).then(() => {
        setConfig(updated);
        latestConfig.current = updated;
        if (uiMode === "inline") { onClear(); setTranscriptRevision(value => value + 1); }
        notify("success", `Dock layout: ${next}.`, session?.id);
      }).catch(error => add("error", `Could not save dock layout: ${String(error)}`));
    },
    onDismissNotice: state.dismissNotice,
    notify,
    onCycleFocus: cycleFocus,
    inlineArtifactFocused: uiMode === "inline" && inlineArtifactFocused && sessionArtifacts.length > 0,
    onCloseInlineArtifacts: () => setInlineArtifactFocused(false),
    onNavigateInlineArtifact: (delta: -1 | 1) => {
      if (!sessionArtifacts.length) return;
      setInlineArtifactIndex(prev => (prev + delta + sessionArtifacts.length) % sessionArtifacts.length);
      setInlineArtifactActionIndex(0);
    },
    onNavigateInlineArtifactAction: (delta: -1 | 1) => {
      const meta = sessionArtifacts[Math.min(Math.max(0, inlineArtifactIndex), Math.max(0, sessionArtifacts.length - 1))];
      const actions = meta ? artifactActionsFor(meta) : [];
      if (actions.length > 1) {
        setInlineArtifactActionIndex(prev => (prev + delta + actions.length) % actions.length);
      }
    },
    onTriggerInlineArtifactAction: (explicit?: ArtifactActionKind) => {
      const meta = sessionArtifacts[Math.min(Math.max(0, inlineArtifactIndex), Math.max(0, sessionArtifacts.length - 1))];
      if (!meta || !onArtifactAction) return false;
      const actions = artifactActionsFor(meta);
      const action = explicit
        ? (actions.includes(explicit) ? explicit : undefined)
        : actions[Math.max(0, Math.min(inlineArtifactActionIndex, actions.length - 1))];
      if (!action) return false;
      setInlineArtifactFocused(false);
      onArtifactAction(meta, action);
      return true;
    },
    inlineMode: uiMode === "inline",
    diffOpen, modalOpen: state.helpOpen || state.contextOpen || inlineDetailsOpen || state.settingsOpen || state.modelsOpen || mcpOpen || state.agentsOpen || !!state.planReaderTarget || state.memoryOpen || state.rulesOpen || state.themeOpen,
  });
  const focusQueueMenu = () => {
    if (!queueOps.length || modelMenu || convoMenu || queueMenu || approvalMenu || usageMenu || manualMenu) return false;
    setQueueMenu(true);
    setMenuIndex(0);
    setQueueMenuOpId(queueOps[0]?.id);
    return true;
  };

  return { cancelArmed, focusQueueMenu, focusPicker, resolvedDockQueueIndex, resolvedQueueMenuIndex };
}
