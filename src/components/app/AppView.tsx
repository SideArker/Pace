import { BatchedStatic } from "../BatchedStatic.js";
import { useTheme } from "../../shared/colors.js";
import { retiredOperation } from "../../core/operations.js";
import { useFocusScope } from "../../ui/input/index.js";
import { ShortcutHelpModal, type HelpCommandEntry } from "../../ui/features/ShortcutHelpModal.js";
import { ContextInspector } from "../../ui/features/ContextInspector.js";
import { StaticGroupDetailPanel } from "../../ui/features/StaticGroupDetailPanel.js";
import { TransientNoticeBar, type TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import { extractPlanTasks } from "../../ui/features/live-tasks.js";
import { queuedOperationBlockReason } from "../queue-steering.js";
import { FullscreenShell, rightSidebarLayout } from "../../ui/layouts/FullscreenShell.js";
import { foregroundPanel, foregroundShowsChat, consumePanelInput } from "../foreground-panel.js";
import { useMemo } from "react";
import { Box, Text } from "ink";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { ApprovalPanel } from "../ApprovalPanel.js";
import { availableDockPanels, BottomPanel } from "../BottomPanel.js";
import { ArtifactCard } from "../../ui/features/ArtifactCard.js";
import { TasksDockCard } from "../../ui/features/TasksDockCard.js";
import { Composer } from "../Composer.js";
import { ComposerFrame } from "../ComposerFrame.js";
import { approvalMenuTitle } from "../approval-menu.js";
import { FileDiffPanel } from "../FileDiffPanel.js";
import { PlanReaderPanel } from "../PlanReaderPanel.js";
import { openLink } from "../../core/system/links.js";
import { HeaderLogo, HeaderStatus } from "../Header.js";
import { McpManager } from "../McpManager.js";
import { McpConsentDialog } from "../McpConsentDialog.js";
import { adoptDiscoveredMcpCandidates, recordMcpDiscoveryDecisions } from "../../core/mcp/index.js";
import { AgentManager } from "../AgentManager.js";
import { MemoryManager } from '../MemoryManager.js';
import { RulesManager } from '../RulesManager.js';
import { ApprovalModeMenu, CommandMenu, ConversationPicker, ConvoMenu, ManualWorkflowMenu, ModelMenu, QueueMenu, UsageMenu } from "../Menus.js";
import { readClipboardText, saveClipboardImageAttachment } from "../pasted-images.js";
import { nextImageNumber } from "../../shared/attachments.js";
import { AttachmentStrip, ImagePreviewModal } from "../../ui/features/ImagePreview.js";
import { removeImageBlockByAttachmentId, syncImageBlocksFromText } from "../composer-editing.js";
import { QuestionPanel } from "../QuestionPanel.js";
import { ThemeManager } from "../ThemeManager.js";
import { SettingsManager } from "../SettingsManager.js";
import { ModelsManager } from "../ModelsManager.js";
import { isFullscreenManagerActive } from "./overlay-state.js";
import { Transcript } from "../Transcript.js";
import { TranscriptHistory } from "../transcript-history.js";
import { terminalLayout, terminalTooSmall } from "../layout.js";
import { WorkingStatus } from "../WorkingStatus.js";
import { modelKey } from "../../integrations/models.js";
import { sessionUsageRoute } from "../../integrations/usage.js";
import type { AppController } from './useAppController.js';
import { store, project } from './runtime.js';

export function AppView({ model }: { model: AppController }) {
  const theme = useTheme();
  const {
    lines, lineRevision, lineChangedFrom, staticHistory, session, transcriptRevision, showHeader, vexState, terminalDimensions, busy,
    liveUsage, workingTip, diffOpen, setDiffOpen, onClear, setTranscriptRevision, setSession,
    rememberSession, mcpOpen, setMcpOpen, agentsOpen, setAgentsOpen, outputsExpanded, modelMenu, menuModels, filteredMenuModels, availableModels,
    menuEfforts, modelCatalogStatus, menuModel, menuIndex, config, approvalMenu, usageMenu, manualMenu, manualWizard,
    manualStage, manualOptions, convoMenu, queueMenu, queued, status, runningIds, shellJobs,
    backgroundApprovals, backgroundQuestions, approval, approvalDetailsOffset, question, pickerFocused, cancelArmed,
    shellMode, draft, setDraft, setSelection, submit, history, add, historyChanging, resumeMenu,
    registeredCommands, matches, selection, commandArgsWithSkills, token, selectedAutoSkill,
    changeAutoLaunch, focusPicker, focusQueueMenu, handleQueueDelete,
    commandDescriptionsWithSkills, skillCommands, pickerChoices, missingProjectPaths, activeSessionId,
    pickerIndex, pickerSearch, showConversationsTab, sortedSessions, usageProviders,
    sessionLiveTasks, activeConnection, layoutBudget, approvalMaxHeight, hasLiveStatus,
    composerChromeRows, draftExtraRows, maxComposerRows, extraBannerRows, menuOverlayRows, approvalMenuItems, approvalMenuMaxHeight,
  } = model;
  const staticState = staticHistory.current;
  const pendingRoutePreview = model.pendingRoutePreview;
  if (session?.id && staticState.sessionId && session.id !== staticState.sessionId) {
    staticState.key++;
    staticState.firstId = lines[0]?.id;
  } else if (staticState.firstId !== undefined && staticState.firstId !== lines[0]?.id) {
    staticState.key++;
    staticState.firstId = lines[0]?.id;
  } else if (staticState.firstId === undefined) {
    staticState.firstId = lines[0]?.id;
  }
  staticState.sessionId = session?.id ?? staticState.sessionId;
  const staticKey = `${staticState.key}-${transcriptRevision}`;
  const isFullscreen = model.uiMode === "fullscreen";
  const transcriptHistory = useMemo(() => new TranscriptHistory(), [staticKey]);
  const { history: settledLines, live: liveLines, liveChangedFrom } = isFullscreen
    ? { history: [], live: lines, liveChangedFrom: lineChangedFrom }
    : transcriptHistory.update(lines, outputsExpanded, lineChangedFrom);
  const staticItems = useMemo(() => isFullscreen ? [] : [
    ...(showHeader && config ? [{ kind: "logo" as const }] : []),
    ...(showHeader && config && vexState !== "connecting" ? [{ kind: "status" as const }] : []),
    ...settledLines.map(group => ({ kind: "lines" as const, group })),
  ], [isFullscreen, showHeader, config, vexState, settledLines]);
  const terminalColumns = terminalDimensions.columns;
  const terminalRows = terminalDimensions.rows;
  const compact = terminalRows < 16;
  const dockMode = config?.dockMode ?? "auto";
  const planTasksSummary = useMemo(() => extractPlanTasks(session), [session]);
  const dockPanels = availableDockPanels({
    showConversations: true,
    hasConversationsData: true,
    tasksCount: planTasksSummary?.items.length ?? 0,
    activeTasksCount: model.activeTaskCounts.total,
    queuedCount: queued.length,
    usageDisplay: config?.usageDisplay,
  });
  const dockPanel = dockPanels.includes(model.dockPanel) ? model.dockPanel : (dockPanels[0] ?? "conversations");
  const hasSidebarCards = dockPanels.length > 0;
  const fullscreenLayout = rightSidebarLayout(terminalColumns, terminalRows, hasSidebarCards, dockMode);
  const chatWidth = isFullscreen ? fullscreenLayout.leftWidth : terminalLayout(terminalColumns, terminalRows).contentWidth;
  const contentWidth = terminalLayout(terminalColumns, terminalRows).contentWidth;

  const foreground = model.foreground ?? foregroundPanel(model);
  const passive = foreground === "passive";
  const showChat = foregroundShowsChat(foreground);
  const compactPicker = terminalLayout(terminalColumns, terminalRows).short && foreground === "picker";
  const blocksComposer = ["question", "approval", "resume"].includes(foreground);
  const hasVisibleActivity = model.hasVisibleActivity;

  const activeUsageRoute = sessionUsageRoute(session);
  const tooSmall = terminalTooSmall(terminalColumns, terminalRows);
  const overlayOpen = (model.helpOpen || model.contextOpen || model.inlineDetailsOpen || Boolean(model.previewAttachment)) && !tooSmall;
  const overlayFlags = {
    helpOpen: model.helpOpen,
    contextOpen: model.contextOpen,
    inlineDetailsOpen: model.inlineDetailsOpen,
    settingsOpen: model.settingsOpen,
    modelsOpen: model.modelsOpen,
    themeOpen: model.themeOpen,
    agentsOpen,
    diffOpen,
    planReaderTarget: model.planReaderTarget,
    previewAttachment: model.previewAttachment,
    mcpOpen,
    memoryOpen: model.memoryOpen,
    rulesOpen: model.rulesOpen,
    hasSession: Boolean(session),
  };
  const fullScreen = isFullscreenManagerActive(overlayFlags, tooSmall);
  const inlineMenuOpen = !fullScreen && ["model", "approvalMode", "usage", "manual", "conversation", "queue", "resume"].includes(foreground);
  const inlineReviewOpen = !fullScreen && (foreground === "approval" || foreground === "question");
  const helpInitialScope = (model.settingsOpen || model.modelsOpen || model.themeOpen || diffOpen || model.planReaderTarget || mcpOpen || agentsOpen || model.memoryOpen || model.rulesOpen)
    ? "manager"
    : pickerFocused
      ? "dock"
      : model.transcriptFocused && isFullscreen
        ? "transcript"
        : (foreground === "approval" || foreground === "question")
          ? "review"
          : "all";
  useFocusScope("dock", pickerFocused && !fullScreen);
  useFocusScope("review", inlineReviewOpen);
  useFocusScope("modal", inlineMenuOpen);

  const effectiveLiveNotice: TransientNotice | undefined = model.liveNotice && (!model.liveNotice.sessionId || model.liveNotice.sessionId === session?.id)
    ? model.liveNotice
    : undefined;
  const resolvedSessionTitle = session
    ? (session.title
      || (session.threadId ? session.acpSessions?.[session.threadId]?.info?.title : undefined)
      || Object.values(session.acpSessions ?? {}).find(item => typeof item.info?.title === "string" && item.info.title.trim())?.info?.title
      || undefined)
    : undefined;
  const removeAttachment = (attId: string) => {
    const remaining = model.draftAttachmentsRef.current.filter(item => item.id !== attId);
    const blocks = syncImageBlocksFromText(draft, model.draftAttachmentsRef.current, []);
    const nextDraft = removeImageBlockByAttachmentId(draft, draft.length, attId, blocks);
    model.draftAttachmentsRef.current = remaining;
    model.setDraftAttachments(remaining);
    if (session && model.activeSessionId.current === session.id) {
      if (remaining.length) model.sessionAttachments.current.set(session.id, remaining);
      else model.sessionAttachments.current.delete(session.id);
    }
    if (nextDraft.removed) setDraft(nextDraft.value);
    model.draftVersion.current += 1;
    if (!remaining.length) model.setAttachmentsFocused(false);
    else model.setAttachmentIndex(idx => Math.max(0, Math.min(idx, remaining.length - 1)));
    model.setPreviewAttachment(prev => (prev?.id === attId ? undefined : prev));
  };
  const screen = (() => {
  if (tooSmall) return <Box width={Math.max(1, terminalColumns)} height={Math.max(1, terminalRows)} alignItems="center" justifyContent="center">
    <Text color={theme.warning} wrap="truncate">Resize terminal to at least 40 × 10.</Text>
  </Box>;

  const closeToSettingsOrChat = (close: () => void) => {
    close();
    if (model.settingsReturnPendingRef.current) {
      model.settingsReturnPendingRef.current = false;
      model.setSettingsOpen(true);
    }
    onClear();
    setTranscriptRevision(value => value + 1);
  };

  if (model.settingsOpen && config) return <SettingsManager
    config={config}
    project={session?.projectPath ?? project}
    baseDir={store.baseDir}
    activeAgent={session?.route.agent}
    agentSetups={model.agentSetups}
    session={session}
    store={store}
    initialCategory={model.settingsCategory}
    initialSnapshot={model.settingsSnapshotRef.current}
    initialPatch={model.settingsPatchRef.current}
    width={terminalColumns}
    height={Math.max(1, terminalRows - 1)}
    onSave={async (updated, patch) => {
      await model.saveConfig(updated, patch);
      model.settingsPatchRef.current = undefined;
      model.notify("success", "Settings saved.", session?.id);
    }}
    onClose={() => {
      model.settingsSnapshotRef.current = undefined;
      model.settingsPatchRef.current = undefined;
      model.settingsReturnPendingRef.current = false;
      model.setSettingsOpen(false);
      onClear();
      setTranscriptRevision(value => value + 1);
    }}
    onOpenManager={(target, snap, pendingPatch) => {
      model.settingsSnapshotRef.current = snap;
      model.settingsPatchRef.current = Object.keys(pendingPatch).length ? pendingPatch : undefined;
      model.settingsReturnPendingRef.current = true;
      model.setSettingsOpen(false);
      if (target === "theme") model.setThemeOpen(true);
      else if (target === "agents") setAgentsOpen(true);
      else if (target === "models") model.setModelsOpen(true);
      else if (target === "mcp" && session) setMcpOpen(true);
      else if (target === "memory" && session) model.setMemoryOpen(true);
      else if (target === "rules" && session) model.setRulesOpen(true);
      else if (target === "usage") { model.refreshUsage(); model.setMenuIndex(0); model.setUsageMenu(true); }
      else if (target === "approval") { model.setApprovalMenuStep("scope"); model.setApprovalMenu(true); model.setMenuIndex(0); }
      else if (target === "help") model.setHelpOpen(true);
      else {
        model.settingsReturnPendingRef.current = false;
        model.setSettingsOpen(true);
      }
      onClear();
      setTranscriptRevision(value => value + 1);
    }}
  />;

  if (model.modelsOpen && config) return <ModelsManager
    config={config}
    currentRoute={session?.route}
    routingMode={session?.routingMode}
    agentSetups={model.agentSetups}
    agentCatalogStatus={model.agentCatalogStatus}
    availableModelKeys={availableModels.map(modelKey)}
    effortsByModel={model.effortsByModel}
    models={menuModels}
    width={terminalColumns}
    height={Math.max(1, terminalRows - 1)}
    onToggleModel={model.toggleModel}
    onToggleEffort={(key, effort) => model.toggleEffort(effort, key)}
    onUseNativeDefaults={key => { void model.applyNativeDefaultsForModel(key); }}
    onSelectManualRoute={route => { void model.selectManualRoute(route); }}
    onOpenAgents={() => { model.setModelsOpen(false); setAgentsOpen(true); onClear(); setTranscriptRevision(value => value + 1); }}
    onClose={() => closeToSettingsOrChat(() => model.setModelsOpen(false))}
  />;

  if (model.themeOpen) return <ThemeManager scheme={config?.colorScheme ?? "default"}
    width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onClose={() => closeToSettingsOrChat(() => model.setThemeOpen(false))}
    onSave={async scheme => {
      await model.saveTheme(scheme);
      closeToSettingsOrChat(() => model.setThemeOpen(false));
      model.notify("success", `Color scheme: ${scheme}.`, session?.id);
    }} />;

  if (agentsOpen) return <AgentManager
    agents={model.agentSetups}
    catalogStatus={model.agentCatalogStatus}
    project={session?.projectPath ?? project}
    baseDir={store.baseDir}
    width={terminalColumns}
    height={Math.max(1, terminalRows - 1)}
    onClose={() => closeToSettingsOrChat(() => setAgentsOpen(false))}
    onRefresh={agent => model.refreshModelCatalog(true, [agent])}
    onSetup={model.publishAgentSetup}
  />;

  if (diffOpen && session) return <FileDiffPanel
    key={session.id}
    store={store}
    session={session}
    width={terminalColumns}
    height={Math.max(1, terminalRows - 1)}
    initialState={model.fileReviewBySession.current.get(session.id)}
    onStateChange={next => { model.fileReviewBySession.current.set(session.id, next); }}
    onClose={() => { setDiffOpen(false); onClear(); setTranscriptRevision(value => value + 1); }}
    onChange={updated => { setSession({ ...updated }); rememberSession(updated); }}
    onBusyChange={value => { model.historyBusy.current = value; model.setHistoryChanging(value); }}
    isActive={() => [...model.jobs.current.values()].some(job => job.session.projectPath === session.projectPath) || !!shellJobs}
    onComment={model.submitReviewComment} />;

  if (model.planReaderTarget && session) return <PlanReaderPanel
    filePath={model.planReaderTarget.path}
    fallbackContent={model.planReaderTarget.fallback}
    sessionKind={session.kind}
    active={busy}
    width={terminalColumns}
    height={Math.max(1, terminalRows - 1)}
    onClose={() => { model.setPlanReaderTarget(undefined); onClear(); setTranscriptRevision(value => value + 1); }}
    onComment={model.submitReviewComment}
    onExecute={() => {
      const target = model.planReaderTarget;
      void model.handleExecutePlan(target?.path, {
        explicitTarget: Boolean(target?.path),
        expectedSessionId: target?.sessionId ?? session.id,
      });
    }}
    onVerify={() => {
      const target = model.planReaderTarget;
      void model.handleVerifyPlan(target?.path, {
        explicitTarget: Boolean(target?.path),
        expectedSessionId: target?.sessionId ?? session.id,
      });
    }}
    onOpenExternal={openLink} />;

  if (mcpOpen && session) {
    const capabilitiesByAgent = Object.fromEntries(
      model.agentSetups
        .filter(setup => setup.mcpCapabilities !== undefined)
        .map(setup => [setup.agent, setup.mcpCapabilities!]),
    );
    return <McpManager
      key={`${session.id}:${session.projectPath}`}
      project={session.projectPath}
      sessionId={session.id}
      initialAgent={session.route.agent === "agy" ? "agy" : "codex"}
      capabilitiesByAgent={capabilitiesByAgent}
      sessionMcp={model.sessionMcpBySession[session.id]}
      verificationsCache={model.mcpVerifications.current}
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      onClose={() => closeToSettingsOrChat(() => setMcpOpen(false))}
    />;
  }

  if (model.memoryOpen && session) return <MemoryManager key={session.projectPath} project={session.projectPath} baseDir={store.baseDir} width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onRules={() => { model.setMemoryOpen(false); model.setRulesOpen(true); }}
    onClose={() => closeToSettingsOrChat(() => model.setMemoryOpen(false))} />;

  if (model.rulesOpen && session) return <RulesManager key={session.projectPath} project={session.projectPath} width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onMemory={() => { model.setRulesOpen(false); model.setMemoryOpen(true); }}
    onNewConversation={async () => { await submit('/new'); model.setRulesOpen(false); }}
    onClose={() => closeToSettingsOrChat(() => model.setRulesOpen(false))} />;

  const menusSlot = <>
    {foreground === "model" ? <ModelMenu mode={modelMenu!} models={filteredMenuModels} availableModels={availableModels.map(modelKey)} efforts={menuEfforts} catalogStatus={modelCatalogStatus} agentCatalogStatus={model.agentCatalogStatus} selectedModel={menuModel} selectedIndex={menuIndex} activeFilter={model.modelMenuFilter} tabs={model.modelMenuTabs} maxHeight={model.modelMenuMaxHeight} config={config} /> : null}
    {foreground === "approvalMode" ? <ApprovalModeMenu selectedIndex={menuIndex} items={approvalMenuItems} title={approvalMenuTitle(model.approvalMenuStep)} summaryLines={model.approvalSummaryLines} width={chatWidth} maxHeight={approvalMenuMaxHeight} /> : null}
    {foreground === "usage" ? <UsageMenu providers={usageProviders} display={config?.usageDisplay} activeRoute={activeUsageRoute} session={session} tab={model.usageMenuTab} selectedIndex={menuIndex} width={chatWidth} maxVisible={Math.max(4, Math.min(10, terminalRows - 14))} /> : null}
    {foreground === "manual" ? <ManualWorkflowMenu title={manualWizard.step === "workflow" ? "Manual workflow" : `${manualWizard.shape} · ${manualStage} · ${manualWizard.step}`} options={manualOptions} selectedIndex={menuIndex} /> : null}
    {foreground === "conversation" && session ? <ConvoMenu turns={session.turns} selectedIndex={menuIndex} /> : null}
    {foreground === "queue" && session ? <QueueMenu prompts={queued} selectedIndex={model.resolvedQueueMenuIndex} /> : null}
  </>;

  const effectiveLiveStatusFocused = model.liveStatusFocused && hasLiveStatus;
  const dockShowsConversationPicker =
    !compactPicker &&
    dockMode !== "hidden" &&
    dockPanel === "conversations" &&
    dockPanels.includes("conversations");
  const hasCompactDockOverlay = foreground === "picker" && model.compactDockOpen === "tasks" && !!planTasksSummary;
  const workingStatusSlot = hasLiveStatus ? (
    <WorkingStatus
      hasActivity={hasVisibleActivity}
      busy={busy}
      status={status}
      runningCount={runningIds.length}
      backgroundTurns={runningIds.filter(id => id !== session?.id).length}
      shellJobs={shellJobs}
      usage={busy && session && !model.liveStatusExpanded ? liveUsage[session.id] : undefined}
      tip={model.liveStatusExpanded ? undefined : workingTip}
      waitingSince={session ? model.questionAnsweredAt.current.get(session.id) : undefined}
      liveTasks={sessionLiveTasks}
      connectionState={activeConnection?.state}
      expanded={model.liveStatusExpanded}
      focused={effectiveLiveStatusFocused}
      selectedTaskKey={model.liveStatusTaskKey}
      width={chatWidth}
      maxHeight={layoutBudget.statusMaxHeight}
    />
  ) : null;

  const bannerSlot = <>
    {!compact && backgroundApprovals.length ? <Text color={theme.warning} bold>⚠ {backgroundApprovals.length} background approval{backgroundApprovals.length === 1 ? "" : "s"} waiting · ↓ select conversation · Enter open</Text> : null}
    {!compact && backgroundQuestions.length ? <Text color={theme.accent} bold>◆ {backgroundQuestions.length} background question{backgroundQuestions.length === 1 ? "" : "s"} waiting · {question ? "Shift+Tab" : "↓"} select conversation · Enter open</Text> : null}
    {foreground === "approval" && approval ? <ApprovalPanel approval={approval} width={chatWidth} maxHeight={approvalMaxHeight} detailOffset={approvalDetailsOffset} selectedOptionIndex={model.approvalSelectedIndex} /> : null}
    {foreground === "question" && question ? <QuestionPanel key={`${session?.id}-${question.id}`} questions={question.questions} message={question.message} draftState={question.draft} width={chatWidth} height={layoutBudget.questionHeight || Math.max(6, Math.min(12, Math.floor(terminalRows * 0.45)))} onSubmit={answers => { consumePanelInput(model.inputConsumed); question.respond(answers); }} acceptInput={() => !model.inputConsumed?.current && (!model.inputForeground || model.inputForeground.current === "question")} isActive={foreground === "question"} /> : null}
    {cancelArmed ? <Text color={theme.warning}>Press Esc again to cancel the turn</Text> : null}
    {session?.deferredTurn && !busy ? <Text color={theme.warning}>{retiredOperation(session.deferredTurn) ? "Retired operation blocked · remove with /cancelretry" : `Automatic retry (${session.deferredTurn.reason ?? "usage"}):`} {session.deferredTurn.reason === "network" ? "checking connection" : `after ${new Date(session.deferredTurn.retryAt).toLocaleString()}`} · Esc cancels</Text> : null}
  </>;

  const editingOps = model.editingQueueItem && model.editingQueueItem.sessionId === session?.id
    ? model.promptQueue.current.operations(session!.id)
    : [];
  const editingIdx = model.editingQueueItem && model.editingQueueItem.sessionId === session?.id
    ? editingOps.findIndex(op => op.id === model.editingQueueItem?.operationId)
    : -1;
  const editingBlocked = editingIdx >= 0
    ? queuedOperationBlockReason(editingOps[editingIdx]!, session, model.jobs.current.get(session!.id))
    : undefined;
  const editingQueueLabel = editingIdx >= 0
    ? (editingBlocked
        ? `Queued #${editingIdx + 1} is no longer editable (${editingBlocked}) · Enter keeps draft as new prompt · Esc restores draft`
        : `Editing queued #${editingIdx + 1} in place · Enter saves · Esc cancels`)
    : model.editingQueueItem && model.editingQueueItem.sessionId === session?.id
      ? "Original queued item was removed · Enter sends as new prompt · Esc restores draft"
      : undefined;

  const activeInlineArtifact = !isFullscreen && model.inlineArtifactFocused && model.sessionArtifacts.length > 0
    ? model.sessionArtifacts[Math.min(Math.max(0, model.inlineArtifactIndex), model.sessionArtifacts.length - 1)]
    : undefined;
  const inlineArtifactStrip = activeInlineArtifact ? (
    <Box flexDirection="column" flexShrink={0} width={chatWidth}>
      <ArtifactCard
        meta={activeInlineArtifact}
        width={chatWidth}
        focused
        focusedActionIndex={model.inlineArtifactActionIndex}
      />
      <Text color={theme.muted} wrap="truncate-end">
        {`Artifact ${Math.min(model.inlineArtifactIndex, model.sessionArtifacts.length - 1) + 1}/${model.sessionArtifacts.length} · ↑/↓ switch · ←/→ action · Enter open · Esc chat`}
      </Text>
    </Box>
  ) : null;
  const fullscreenDockActive = !fullscreenLayout.useRightSidebar && (passive || (pickerFocused && fullscreenLayout.placement !== "hidden")) && hasSidebarCards && !hasCompactDockOverlay;
  const fullscreenFrameHeight = Math.min(terminalRows, Math.max(9, terminalRows - 1));
  const editingQueueActive = !!(model.editingQueueItem && model.editingQueueItem.sessionId === session?.id);
  const rowsBelowStrip = (1 + draftExtraRows) + (editingQueueActive ? 1 : 0) + (compact ? 1 : (chatWidth >= 50 ? 2 : 3) + (model.memoryStatus.enabled ? 1 : 0));
  const footerAfterComposer = fullscreenDockActive ? layoutBudget.dockMaxHeight : 0;
  const stripOriginRow = isFullscreen && !fullScreen && !overlayOpen && !blocksComposer && model.attachmentStripLayout.showThumbnails
    ? fullscreenFrameHeight - footerAfterComposer - rowsBelowStrip - model.attachmentStripLayout.rows + 1
    : undefined;
  const stripOriginCol = stripOriginRow !== undefined ? 2 : undefined;

  const composerSlot = !blocksComposer ? (
    <ComposerFrame
      compact={compact}
      width={chatWidth}
      session={session}
      shellMode={shellMode}
      shellCwd={model.shellDirectories.current.get(session?.id ?? "")?.cwd}
      approvalMode={config?.approvalMode}
      approvalLabel={model.approvalLabel}
      approvalTone={model.approvalTone}
      memoryEnabled={model.memoryStatus.enabled}
      memoryUnavailable={model.memoryStatus.unavailable}
      editingQueueLabel={editingQueueLabel}
      transcriptFocused={model.transcriptFocused && !pickerFocused && !fullScreen}
      transcriptScrolled={!model.viewportState.autoFollow}
      contextOpen={model.contextOpen}
      routingOverride={pendingRoutePreview && pendingRoutePreview.sessionId === session?.id && pendingRoutePreview.sessionId === model.activeSessionId.current ? pendingRoutePreview : undefined}
    >
      {!shellMode && model.draftAttachments.length > 0 ? (
        <AttachmentStrip
          attachments={model.draftAttachments}
          width={chatWidth - 2}
          terminalHeight={terminalRows}
          isFullscreen={isFullscreen}
          previewMode={config?.transcript?.imagePreview ?? "auto"}
          focused={model.attachmentsFocused && !fullScreen && !overlayOpen}
          selectedIndex={model.attachmentIndex}
          graphicOriginRow={stripOriginRow}
          graphicOriginCol={stripOriginCol}
          active={isFullscreen && !fullScreen && !overlayOpen && !model.previewAttachment && !blocksComposer}
          onSelectIndex={model.setAttachmentIndex}
          onPreview={att => model.setPreviewAttachment(att)}
          onOpenExternal={att => {
            void openLink(att.path).catch(err => model.notify("error", `Could not open image: ${String(err)}`, session?.id));
          }}
          onRemove={att => {
            removeAttachment(att.id);
            model.notify("info", `Removed Image #${att.number}.`, session?.id);
          }}
          onBlur={() => model.setAttachmentsFocused(false)}
        />
      ) : null}
      <Composer key={session?.id} cursorRef={model.composerCursorRef} acceptInput={() => !model.transcriptFocused && !model.inlineArtifactFocused && !model.attachmentsFocused && !model.previewAttachment && !effectiveLiveStatusFocused && !model.inputConsumed?.current && (!model.inputForeground || ["passive", "search"].includes(model.inputForeground.current))} value={draft} width={chatWidth} maxRows={maxComposerRows} onChange={value => { setDraft(value); setSelection(0); }} onSubmit={(value, opts) => { void submit(value, opts); }} history={history}
        attachments={shellMode ? undefined : model.draftAttachments}
        onAttachmentsRemoved={removedIds => {
          const drop = new Set(removedIds);
          const ownerSessionId = session?.id;
          model.draftVersion.current += 1;
          model.setDraftAttachments(prev => {
            const remaining = prev.filter(item => !drop.has(item.id));
            model.draftAttachmentsRef.current = remaining;
            if (ownerSessionId && model.activeSessionId.current === ownerSessionId) {
              if (remaining.length) model.sessionAttachments.current.set(ownerSessionId, remaining);
              else model.sessionAttachments.current.delete(ownerSessionId);
            }
            if (!remaining.length) {
              model.setAttachmentsFocused(false);
              model.setAttachmentIndex(0);
            } else {
              model.setAttachmentIndex(idx => Math.max(0, Math.min(idx, remaining.length - 1)));
            }
            return remaining;
          });
          model.setPreviewAttachment(prev => (prev && drop.has(prev.id) ? undefined : prev));
        }}
        onHistoryAttachments={nextAttachments => {
          const copied = nextAttachments.map(item => ({ ...item }));
          model.draftVersion.current += 1;
          model.draftAttachmentsRef.current = copied;
          model.setDraftAttachments(copied);
          if (session && model.activeSessionId.current === session.id) {
            if (copied.length) model.sessionAttachments.current.set(session.id, copied);
            else model.sessionAttachments.current.delete(session.id);
          }
          model.setAttachmentsFocused(false);
          if (copied.length) model.setAttachmentIndex(idx => Math.max(0, Math.min(idx, copied.length - 1)));
          else model.setAttachmentIndex(0);
        }}
        onFocusAttachments={() => {
          if (!model.draftAttachments.length) return false;
          model.setAttachmentIndex(idx => Math.max(0, Math.min(idx, model.draftAttachments.length - 1)));
          model.setAttachmentsFocused(true);
          return true;
        }}
        onImagePaste={async () => {
          const originSession = session;
          const originSessionId = originSession?.id;
          const originDraftVersion = model.draftVersion.current;
          const originEditingOpId = model.editingQueueItemRef.current?.operationId;
          const seqKey = originSessionId ?? "__default__";
          const priorNum = Math.max(
            model.nextImageSeq.current.get(seqKey) ?? 0,
            ...model.draftAttachmentsRef.current.map(item => item.number),
            ...(originSession?.turns.flatMap(turn => turn.attachments?.map(item => item.number) ?? []) ?? []),
            ...(originSession?.queuedPrompts?.flatMap(item => typeof item === "string" ? [] : (item.attachments?.map(att => att.number) ?? [])) ?? []),
            ...(originSession?.deferredTurn?.attachments?.map(att => att.number) ?? []),
            ...(originSession?.deferredTurn?.operation?.attachments?.map(att => att.number) ?? []),
            ...model.promptQueue.current.operations(seqKey).flatMap(op => op.attachments?.map(att => att.number) ?? []),
          );
          const reservedNumber = nextImageNumber([{ number: priorNum }]);
          model.nextImageSeq.current.set(seqKey, reservedNumber);
          const stillOwnsDraft = () =>
            model.activeSessionId.current === originSessionId &&
            model.sessionRef.current?.id === originSessionId &&
            model.draftVersion.current === originDraftVersion &&
            model.editingQueueItemRef.current?.operationId === originEditingOpId;
          try {
            const targetDir = originSession
              ? store.conversationDir(originSession.projectPath, originSession.id)
              : join(store.sessionDir(project), "pasted-images");
            const attachment = await saveClipboardImageAttachment(targetDir, reservedNumber);
            if (attachment) {
              if (!stillOwnsDraft()) {
                void unlink(attachment.path).catch(() => {});
                model.notify("info", "Ignored pasted image after changing conversations or draft.", originSessionId);
                return undefined;
              }
              let accepted = true;
              model.setDraftAttachments(prev => {
                if (prev.some(item => item.id === attachment.id || item.number === attachment.number)) {
                  accepted = false;
                  return prev;
                }
                const updated = [...prev, attachment];
                model.draftAttachmentsRef.current = updated;
                if (originSessionId && model.activeSessionId.current === originSessionId) {
                  model.sessionAttachments.current.set(originSessionId, updated);
                }
                return updated;
              });
              if (!accepted) {
                void unlink(attachment.path).catch(() => {});
                return undefined;
              }
              return attachment;
            }
            if (model.nextImageSeq.current.get(seqKey) === reservedNumber) {
              model.nextImageSeq.current.set(seqKey, priorNum);
            }
            const pastedText = await readClipboardText();
            if (!stillOwnsDraft()) return undefined;
            return pastedText;
          } catch (error) {
            if (model.nextImageSeq.current.get(seqKey) === reservedNumber) {
              model.nextImageSeq.current.set(seqKey, priorNum);
            }
            if (stillOwnsDraft()) add("error", `Could not paste: ${String(error)}`);
            else model.notify("error", `Could not paste: ${String(error)}`, originSessionId);
            return undefined;
          }
        }}
        disabled={!session || !config || historyChanging || model.transcriptFocused || model.inlineArtifactFocused || model.attachmentsFocused || Boolean(model.previewAttachment) || effectiveLiveStatusFocused || !["passive", "search"].includes(foreground)} shellMode={shellMode} registeredCommands={registeredCommands}
        completion={matches[selection] ? (commandArgsWithSkills[matches[selection]!] ? `${matches[selection]} ` : matches[selection]) : matches[0] ? (commandArgsWithSkills[matches[0]!] ? `${matches[0]} ` : matches[0]) : undefined} completionStart={token?.start}
        onComplete={() => {
          const chosen = matches[selection] ?? matches[0];
          const completed = chosen ? (commandArgsWithSkills[chosen] ? `${chosen} ` : chosen) : token?.prefix;
          setDraft(token ? draft.slice(0, token.start) + (completed ?? token.prefix) : draft);
        }}
        onAutoLaunchToggle={matches.length && selectedAutoSkill() ? () => { void changeAutoLaunch(selectedAutoSkill()!.name, true); } : undefined}
        onHistory={direction => {
          if (!matches.length) return false;
          setSelection(value => (value + (direction === "up" ? -1 : 1) + matches.length) % matches.length);
          return true;
        }}
        onMoveDown={focusPicker}
        onMoveRight={focusQueueMenu}
        onMoveLeft={() => { setDiffOpen(true); onClear(); }}
        onDeleteQueued={handleQueueDelete}
        placeholder={modelMenu || approvalMenu || usageMenu || resumeMenu || convoMenu || queueMenu || manualMenu ? "Close menu to type" : shellMode ? "Bash command; ! returns to Pace" : vexState !== "connected" ? "Vex unavailable; manual turns work" : busy ? "Type next prompt to queue it" : "Ask Pace or type /"}
      />
    </ComposerFrame>
  ) : null;

  const bottomOverlaySlot = <>
    {foreground === "search" && matches.length > 0 ? (
      <CommandMenu
        matches={matches}
        descriptions={commandDescriptionsWithSkills}
        args={commandArgsWithSkills}
        selectedIndex={selection}
        width={chatWidth}
        maxHeight={model.commandMenuMaxHeight}
        skillNames={skillCommands}
        autoLaunchSkills={session?.autoLaunchSkills}
      />
    ) : null}
    {foreground === "search" && !matches.length ? <Text dimColor>No matching commands or skills.</Text> : null}
    {hasCompactDockOverlay ? (
      <TasksDockCard summary={planTasksSummary} activeCounts={model.activeTaskCounts} width={chatWidth} maxItems={Math.max(2, terminalRows - 7)} focused selectedIndex={model.dockTaskIndex} />
    ) : foreground === "resume" || (foreground === "picker" && dockPanel === "conversations" && !dockShowsConversationPicker) ? <Box flexDirection="column">
      <ConversationPicker choices={foreground === "resume" ? model.resumeChoices.map(item => ({ state: "done" as const, id: item.id, projectPath: item.projectPath, title: item.title, prompt: item.turns[0]?.prompt ?? "", updatedAt: item.updatedAt })) : pickerChoices}
        activeId={activeSessionId.current} selectedIndex={foreground === "resume" ? menuIndex : pickerIndex} focused width={chatWidth}
        compact={compactPicker} maxItems={compactPicker ? 1 : Math.max(1, foreground === "resume" ? terminalRows - 8 : Math.floor((terminalRows - 12) / 3))} missingProjectPaths={missingProjectPaths} searchQuery={foreground === "picker" ? pickerSearch : undefined} />
      {compact || compactPicker ? <Text dimColor>Enter switch · Esc back</Text> : null}
    </Box> : null}
  </>;

  const workingStatusWithGap = hasLiveStatus ? (
    <>
      {layoutBudget.liveStatusGapRows > 0 ? <Box height={layoutBudget.liveStatusGapRows} flexShrink={0} /> : null}
      {workingStatusSlot}
    </>
  ) : null;

  if (isFullscreen) {
    const bottomChromeRows = (blocksComposer ? 0 : composerChromeRows + draftExtraRows) + layoutBudget.statusMaxHeight + layoutBudget.liveStatusGapRows + extraBannerRows + layoutBudget.questionHeight + menuOverlayRows;

    return (
      <FullscreenShell
        width={terminalColumns}
        height={terminalRows}
        project={project}
        session={session}
        sessionTitle={resolvedSessionTitle}
        vexState={vexState}
        lines={lines}
        linesRevision={lineRevision}
        linesChangedFrom={lineChangedFrom}
        sessionKey={session?.id}
        outputsExpanded={outputsExpanded}
        expandAllGroups={model.expandAllGroups}
        transcriptFocused={model.transcriptFocused && !pickerFocused && !fullScreen}
        transcriptInputActive={passive && !fullScreen && !inlineMenuOpen && !inlineReviewOpen}
        viewportState={model.viewportState}
        onViewportStateChange={model.updateViewportState}
        onReturnToComposer={() => model.setTranscriptFocused(false)}
        onArtifactAction={model.handleArtifactAction}
        copyOnSelect={config?.transcript?.copyOnSelect ?? true}
        onCopyResult={(result, text) => {
          if (result.ok) {
            const linesCount = text ? text.split("\n").length : 0;
            const summary = result.backend === "osc52"
              ? `Sent ${text.length} char${text.length === 1 ? "" : "s"} to terminal clipboard (OSC 52)`
              : linesCount > 1
                ? `Copied ${linesCount} lines to clipboard`
                : `Copied ${text.length} char${text.length === 1 ? "" : "s"} to clipboard`;
            model.notify("success", summary, session?.id);
          } else {
            model.notify("error", result.reason ?? "Clipboard unavailable.", session?.id);
          }
        }}
        onLinkResult={(ok, label, error) => {
          if (ok) model.notify("info", `Opened ${label}`, session?.id);
          else model.notify("error", `Could not open link: ${error ?? label}`, session?.id);
        }}
        showChat={showChat}
        liveNotice={effectiveLiveNotice}
        noticeQueueCount={model.noticeQueueCount}
        emptyState={
          <Text color={theme.muted}>Ask Pace anything, or type / for commands.</Text>
        }
        menusSlot={menusSlot}
        workingStatusSlot={workingStatusWithGap}
        bannerSlot={bannerSlot}
        composerSlot={composerSlot}
        bottomOverlaySlot={bottomOverlaySlot}
        bottomChromeRows={bottomChromeRows}
        dockMaxHeight={layoutBudget.dockMaxHeight}
        viewportHeight={layoutBudget.viewportHeight}
        sidebar={{
          dockMode,
          dockFocused: pickerFocused && !fullScreen,
          activeDockPanel: dockPanel,
          dockTaskIndex: model.dockTaskIndex,
          dockQueueIndex: model.resolvedDockQueueIndex,
          hasCompactDockOverlay,
          showConversations: true,
          conversations: {
            choices: pickerChoices,
            missingProjectPaths,
            activeId: activeSessionId.current,
            selectedIndex: pickerIndex,
            focused: pickerFocused,
            searchQuery: pickerSearch,
          },
          tasksSummary: planTasksSummary,
          activeTaskCounts: model.activeTaskCounts,
          queuedPrompts: queued,
          usageProviders,
          usageDisplay: config?.usageDisplay,
          activeRoute: activeUsageRoute,
          pendingInteraction: !!question || !!approval,
          passive,
        }}
      />
    );
  }

  return (
    // Ink clears the terminal on every update when the live frame exceeds the viewport.
    <Box flexDirection="column" paddingX={1} width={terminalColumns} maxHeight={Math.max(1, terminalRows - 1)} overflowY="hidden">
      <Box flexDirection="column" flexShrink={1} minHeight={0} overflowY="hidden">
        {showChat ? <Transcript lines={liveLines} linesRevision={lineRevision} linesChangedFrom={liveChangedFrom} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} expandAllGroups={model.expandAllGroups} livePreview width={contentWidth} maxRows={Math.max(1, layoutBudget.viewportHeight)} activitySpacingRows={terminalRows >= 20 && contentWidth >= 100 ? 2 : 1} baseDir={session?.projectPath ?? project} /> : null}
      </Box>
      <Box flexDirection="column" flexShrink={0} overflowY="hidden">
        {menusSlot}
        {workingStatusWithGap}
        <TransientNoticeBar notice={effectiveLiveNotice} queueCount={model.noticeQueueCount} width={contentWidth} />
        {bannerSlot}
      </Box>
      <Box flexDirection="column" flexShrink={0}>
        {inlineArtifactStrip}
        {composerSlot}
        {bottomOverlaySlot}
        {(passive || (foreground === "picker" && !compactPicker && model.compactDockOpen !== "tasks")) && hasSidebarCards ? (
          dockMode === "hidden" ? (
            <Text color={theme.dim} wrap="truncate">Dock hidden · Alt+D restore or /dock [auto|right|bottom]</Text>
          ) : (
            <BottomPanel
              width={contentWidth}
              height={terminalRows}
              maxHeight={layoutBudget.dockMaxHeight}
              compact={compact}
              dockFocused={pickerFocused && !fullScreen}
              activeDockPanel={dockPanel}
              dockTaskIndex={model.dockTaskIndex}
              dockQueueIndex={model.resolvedDockQueueIndex}
              pendingInteraction={!!question || !!approval}
              conversations={{
                choices: pickerChoices,
                missingProjectPaths,
                activeId: activeSessionId.current,
                selectedIndex: pickerIndex,
                focused: pickerFocused,
                searchQuery: pickerSearch,
              }}
              showConversations
              tasksSummary={planTasksSummary}
              activeTaskCounts={model.activeTaskCounts}
              queuedPrompts={queued}
              usageProviders={usageProviders}
              usageDisplay={config?.usageDisplay}
              activeRoute={activeUsageRoute}
            />
          )
        ) : null}
      </Box>
    </Box>
  );
  })();
  // Ink can retain a freed descendant Static node when an entire screen is removed.
  // Keep history mounted at a stable root position across manager transitions.
  return <>
    {!isFullscreen ? <Box width={terminalColumns} paddingX={1}>
      <BatchedStatic key={staticKey} items={fullScreen ? [] : staticItems} width={contentWidth}>
        {(item, index) => item.kind === "logo"
          ? <HeaderLogo key="logo" width={contentWidth} />
          : item.kind === "status"
            ? <HeaderStatus key="status" project={session?.projectPath ?? project} vexState={vexState} sessionKind={session?.kind} width={contentWidth} />
            : <Transcript key={index} lines={item.group} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} expandAllGroups={model.expandAllGroups} width={contentWidth} activitySpacingRows={terminalRows >= 20 && contentWidth >= 100 ? 2 : 1} baseDir={session?.projectPath ?? project} />}
      </BatchedStatic>
    </Box> : null}
    {model.helpOpen && !tooSmall ? <ShortcutHelpModal
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      initialScope={helpInitialScope}
      commands={registeredCommands
        .filter(cmd => !cmd.startsWith("@"))
        .map((cmd): HelpCommandEntry => ({
          command: cmd,
          args: commandArgsWithSkills[cmd] || undefined,
          description: commandDescriptionsWithSkills[cmd] ?? "",
          source: skillCommands.includes(cmd) ? "skill" : model.nativeCommands.includes(cmd) ? "acp" : "pace",
        }))}
      onClose={() => {
        model.setHelpOpen(false);
        if (model.settingsReturnPendingRef.current) {
          model.settingsReturnPendingRef.current = false;
          model.setSettingsOpen(true);
        }
        onClear();
        setTranscriptRevision(value => value + 1);
      }}
    /> : null}
    {model.contextOpen && session && !tooSmall ? (
      <Box width={terminalColumns} height={Math.max(1, terminalRows - 1)} alignItems="center" justifyContent="center">
        <ContextInspector
          session={session}
          busy={busy}
          width={Math.min(terminalColumns, 72)}
          onClose={() => {
            model.setContextOpen(false);
            if (!isFullscreen) { onClear(); setTranscriptRevision(value => value + 1); }
          }}
          onCompact={model.compactSession}
        />
      </Box>
    ) : null}
    {model.inlineDetailsOpen && !tooSmall ? <StaticGroupDetailPanel
      lines={lines}
      width={terminalColumns}
      height={Math.max(10, terminalRows - 2)}
      onClose={() => { model.setInlineDetailsOpen(false); if (!isFullscreen) { onClear(); setTranscriptRevision(value => value + 1); } }}
    /> : null}
    {model.previewAttachment && !tooSmall ? <ImagePreviewModal
      attachment={model.previewAttachment}
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      previewMode={config?.transcript?.imagePreview ?? "auto"}
      onClose={() => { model.setPreviewAttachment(undefined); }}
      onRemove={() => {
        const target = model.previewAttachment!;
        removeAttachment(target.id);
        model.setPreviewAttachment(undefined);
        model.notify("info", `Removed Image #${target.number}.`, session?.id);
      }}
      onOpenExternal={openLink}
    /> : null}
    {(() => {
      const candidates = (!busy && !overlayOpen && !tooSmall && foreground === "passive")
        ? model.pendingMcpConsent.filter(c => !model.dismissedMcpConsentKeys.current.has(`${c.key}:${c.fingerprint}`))
        : [];
      if (!candidates.length) return null;
      return (
        <Box width={terminalColumns} height={Math.max(1, terminalRows - 1)} alignItems="center" justifyContent="center">
          <McpConsentDialog
            candidates={candidates}
            width={Math.min(Math.max(44, terminalColumns - 4), 76)}
            onAdopt={(selectedItems, declinedItems) => {
              void (async () => {
                try {
                  const notes: string[] = [];
                  if (selectedItems.length) {
                    const res = await adoptDiscoveredMcpCandidates(selectedItems, store.baseDir);
                    if (res.added.length) notes.push(`Added: ${res.added.join(", ")}`);
                    if (res.updated.length) notes.push(`Updated: ${res.updated.join(", ")}`);
                    if (res.warnings.length) notes.push(...res.warnings);
                  }
                  if (declinedItems.length) {
                    await recordMcpDiscoveryDecisions(declinedItems, "native_only", store.baseDir);
                    notes.push(`Kept native-only: ${declinedItems.map(c => c.name).join(", ")}`);
                  }
                  model.setPendingMcpConsent(prev => prev.filter(c => !candidates.some(done => done.key === c.key && done.fingerprint === c.fingerprint)));
                  model.notify("info", notes.join(" · ") || "MCP preferences saved.", session?.id);
                } catch (error) {
                  model.notify("error", `Could not save MCP choices: ${String(error)}`, session?.id);
                }
              })();
            }}
            onKeepNative={declinedItems => {
              void (async () => {
                try {
                  await recordMcpDiscoveryDecisions(declinedItems, "native_only", store.baseDir);
                  model.setPendingMcpConsent(prev => prev.filter(c => !candidates.some(done => done.key === c.key && done.fingerprint === c.fingerprint)));
                  model.notify("info", `Kept native-only: ${declinedItems.map(c => c.name).join(", ")}`, session?.id);
                } catch (error) {
                  model.notify("error", `Could not save MCP choices: ${String(error)}`, session?.id);
                }
              })();
            }}
            onLater={() => {
              for (const c of candidates) model.dismissedMcpConsentKeys.current.add(`${c.key}:${c.fingerprint}`);
              model.setPendingMcpConsent(prev => [...prev]);
            }}
          />
        </Box>
      );
    })()}
    <Box display={overlayOpen || (!busy && !tooSmall && foreground === "passive" && model.pendingMcpConsent.some(c => !model.dismissedMcpConsentKeys.current.has(`${c.key}:${c.fingerprint}`))) ? "none" : "flex"} flexDirection="column">
      {screen}
    </Box>
  </>;
}
