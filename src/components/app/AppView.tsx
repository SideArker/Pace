import { useTheme } from "../../shared/colors.js";
import { retiredOperation } from "../../core/operations.js";
import { useFocusScope } from "../../ui/input/index.js";
import { ShortcutHelpModal } from "../../ui/features/ShortcutHelpModal.js";
import { StaticGroupDetailPanel } from "../../ui/features/StaticGroupDetailPanel.js";
import { TransientNoticeBar, type TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import { extractPlanTasks } from "../../ui/features/live-tasks.js";
import { queuedOperationBlockReason } from "../queue-steering.js";
import { computeFullscreenLayoutBudget, FullscreenShell, rightSidebarLayout } from "../../ui/layouts/FullscreenShell.js";
import { foregroundPanel, consumePanelInput } from "../foreground-panel.js";
import { useMemo } from "react";
import { Box, Static, Text } from "ink";
import { join } from "node:path";
import { ApprovalPanel } from "../ApprovalPanel.js";
import { availableDockPanels, BottomPanel } from "../BottomPanel.js";
import { TasksDockCard } from "../../ui/features/TasksDockCard.js";
import { Composer } from "../Composer.js";
import { ComposerFrame } from "../ComposerFrame.js";
import { FileDiffPanel } from "../FileDiffPanel.js";
import { PlanReaderPanel } from "../PlanReaderPanel.js";
import { openLink } from "../../core/system/links.js";
import { HeaderLogo, HeaderStatus } from "../Header.js";
import { BenchmarkManager } from "../BenchmarkManager.js";
import { McpManager } from "../McpManager.js";
import { RemoteManager } from '../RemoteManager.js';
import { MemoryManager } from '../MemoryManager.js';
import { RulesManager } from '../RulesManager.js';
import { ApprovalModeMenu, CommandMenu, ConversationPicker, ConvoMenu, ManualWorkflowMenu, ModelMenu, QueueMenu, UsageMenu } from "../Menus.js";
import { readClipboardText, saveClipboardImage } from "../pasted-images.js";
import { QuestionPanel } from "../QuestionPanel.js";
import { ThemeManager } from "../ThemeManager.js";
import { Transcript, type Line } from "../Transcript.js";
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
    lines, staticHistory, session, transcriptRevision, showHeader, vexState, terminalDimensions, busy,
    liveUsage, workingTip, diffOpen, setDiffOpen, onClear, setTranscriptRevision, setSession,
    rememberSession, mcpOpen, setMcpOpen, outputsExpanded, modelMenu, menuModels, availableModels,
    menuEfforts, modelCatalogStatus, menuModel, menuIndex, config, approvalMenu, usageMenu, manualMenu, manualWizard,
    manualStage, manualOptions, convoMenu, queueMenu, queued, status, runningIds, shellJobs, tick,
    backgroundApprovals, backgroundQuestions, approval, question, pickerFocused, cancelArmed,
    shellMode, draft, setDraft, setSelection, submit, history, add, historyChanging, resumeMenu,
    registeredCommands, matches, selection, commandArgsWithSkills, token, selectedAutoSkill,
    changeAutoLaunch, focusPicker, focusQueueMenu, handleQueueDelete,
    commandDescriptionsWithSkills, skillCommands, pickerChoices, missingProjectPaths, activeSessionId,
    pickerIndex, pickerSearch, showConversationsTab, sortedSessions, usageProviders,
    sessionLiveTasks, activeConnection,
  } = model;
  const staticState = staticHistory.current;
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
  const transcriptHistory = useMemo(() => new TranscriptHistory(), [staticKey]);
  const { history: settledLines, live: liveLines } = transcriptHistory.update(lines, outputsExpanded);
  const staticItems: ({ kind: "logo" } | { kind: "status" } | { kind: "lines"; group: Line[] })[] = [
    ...(showHeader && config ? [{ kind: "logo" as const }] : []),
    ...(showHeader && config && vexState !== "connecting" ? [{ kind: "status" as const }] : []),
    ...settledLines.map(group => ({ kind: "lines" as const, group })),
  ];
  const isFullscreen = model.uiMode === "fullscreen";
  const terminalColumns = terminalDimensions.columns;
  const terminalRows = terminalDimensions.rows;
  const compact = terminalRows < 16;
  const dockMode = config?.dockMode ?? "auto";
  const planTasksSummary = useMemo(() => extractPlanTasks(session), [session]);
  const dockPanels = availableDockPanels({
    showConversations: showConversationsTab || sortedSessions.length > 1 || pickerFocused,
    hasConversationsData: true,
    tasksCount: planTasksSummary?.items.length ?? 0,
    queuedCount: queued.length,
    usageDisplay: config?.usageDisplay,
  });
  const dockPanel = dockPanels.includes(model.dockPanel) ? model.dockPanel : (dockPanels[0] ?? "conversations");
  const hasSidebarCards = dockPanels.length > 0;
  const fullscreenLayout = rightSidebarLayout(terminalColumns, terminalRows, hasSidebarCards, dockMode);
  const chatWidth = isFullscreen ? fullscreenLayout.leftWidth : terminalLayout(terminalColumns, terminalRows).contentWidth;
  const contentWidth = terminalLayout(terminalColumns, terminalRows).contentWidth;
  const composerChromeRows = compact
    ? (model.editingQueueItem && model.editingQueueItem.sessionId === session?.id ? 4 : 3)
    : (chatWidth >= 112 ? 5 : chatWidth < 50 || chatWidth >= 72 ? 7 : 6) +
      (model.memoryStatus.enabled ? 1 : 0) +
      (model.editingQueueItem && model.editingQueueItem.sessionId === session?.id ? 1 : 0);
  const extraWorkingRows = (busy && session && liveUsage[session.id] ? 1 : 0) + (busy && workingTip ? 1 : 0);
  const wrappedDraftRows = Math.max(1, draft.split("\n").reduce((rows, line) => rows + Math.max(1, Math.ceil((line.length + 3) / Math.max(12, chatWidth - 2))), 0));
  const maxComposerRows = Math.max(1, Math.min(6, terminalRows - composerChromeRows - extraWorkingRows - (compact ? 3 : 5)));

  const foreground = model.foreground ?? foregroundPanel(model);
  const passive = foreground === "passive";
  const showChat = passive || foreground === "picker";
  const compactPicker = terminalLayout(terminalColumns, terminalRows).short && foreground === "picker";
  const blocksComposer = ["question", "approval", "resume"].includes(foreground);
  const hasVisibleActivity = liveLines.some(line => line.activity && !line.activity.completed);

  const activeUsageRoute = sessionUsageRoute(session);
  const tooSmall = terminalTooSmall(terminalColumns, terminalRows);
  const overlayOpen = (model.helpOpen || model.inlineDetailsOpen) && !tooSmall;
  const fullScreen = tooSmall || model.helpOpen || model.inlineDetailsOpen || model.themeOpen || model.remoteOpen || model.benchmarkOpen ||
    !!(session && (diffOpen || model.planReaderTarget || mcpOpen || model.memoryOpen || model.rulesOpen));
  const inlineMenuOpen = !fullScreen && ["model", "approvalMode", "usage", "manual", "conversation", "queue", "resume"].includes(foreground);
  const inlineReviewOpen = !fullScreen && (foreground === "approval" || foreground === "question");
  const helpInitialScope = (model.themeOpen || model.remoteOpen || model.benchmarkOpen || diffOpen || model.planReaderTarget || mcpOpen || model.memoryOpen || model.rulesOpen)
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
  const screen = (() => {
  if (tooSmall) return <Box width={Math.max(1, terminalColumns)} height={Math.max(1, terminalRows)} alignItems="center" justifyContent="center">
    <Text color={theme.warning} wrap="truncate">Resize terminal to at least 40 × 10.</Text>
  </Box>;

  if (model.themeOpen) return <ThemeManager scheme={config?.colorScheme ?? "default"}
    width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onClose={() => { model.setThemeOpen(false); onClear(); setTranscriptRevision(value => value + 1); }}
    onSave={async scheme => {
      await model.saveTheme(scheme);
      model.setThemeOpen(false); onClear(); setTranscriptRevision(value => value + 1);
      model.notify("success", `Color scheme: ${scheme}.`, session?.id);
    }} />;

  if (model.remoteOpen) return <RemoteManager width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    status={model.remoteStatus} logs={model.remoteLogs} pairing={model.remotePairing} conflict={model.remoteConflict} error={model.remoteError}
    onStart={model.startRemote} onStop={model.stopRemote} onPair={model.renewRemotePairing}
    onClose={() => { model.setRemoteOpen(false); onClear(); setTranscriptRevision(value => value + 1); }} />;

  if (model.benchmarkOpen) return <BenchmarkManager width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    canStart={() => model.jobs.current.size || model.titleAborts.current.size || model.shells.current.size || model.remoteHost.current || model.remoteStatus === 'Starting…' || [...model.sessionRecords.current.values()].some(record => record.deferredTurn || record.queuedPrompts?.length || model.promptQueue.current.operations(record.id).length)
      ? "Wait for main jobs, title jobs, shells, remote host and queued/deferred work to finish before Start. Results remain available." : undefined}
    onClose={() => { model.setBenchmarkOpen(false); onClear(); setTranscriptRevision(value => value + 1); }} />;

  if (diffOpen && session) return <FileDiffPanel store={store} session={session} width={terminalColumns} height={Math.max(1, terminalRows - 1)}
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
    onExecute={() => { void model.handleExecutePlan(model.planReaderTarget?.path); }}
    onVerify={() => { void model.handleVerifyPlan(model.planReaderTarget?.path); }}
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
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      onClose={() => { setMcpOpen(false); onClear(); setTranscriptRevision(value => value + 1); }}
    />;
  }

  if (model.memoryOpen && session) return <MemoryManager key={session.projectPath} project={session.projectPath} baseDir={store.baseDir} width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onRules={() => { model.setMemoryOpen(false); model.setRulesOpen(true); }}
    onClose={() => { model.setMemoryOpen(false); onClear(); setTranscriptRevision(value => value + 1); }} />;

  if (model.rulesOpen && session) return <RulesManager key={session.projectPath} project={session.projectPath} width={terminalColumns} height={Math.max(1, terminalRows - 1)}
    onMemory={() => { model.setRulesOpen(false); model.setMemoryOpen(true); }}
    onNewConversation={async () => { await submit('/new'); model.setRulesOpen(false); }}
    onClose={() => { model.setRulesOpen(false); onClear(); setTranscriptRevision(value => value + 1); }} />;

  const menusSlot = <>
    {foreground === "model" ? <ModelMenu agentSetup={model.agentSetup} nativeModes={model.nativeModes} mode={modelMenu!} models={menuModels} availableModels={availableModels.map(modelKey)} efforts={menuEfforts} catalogStatus={modelCatalogStatus} selectedModel={menuModel} selectedIndex={menuIndex} config={config} /> : null}
    {foreground === "approvalMode" ? <ApprovalModeMenu selectedIndex={menuIndex} currentMode={config?.approvalMode ?? "request-approval"} /> : null}
    {foreground === "usage" ? <UsageMenu providers={usageProviders} display={config?.usageDisplay} activeRoute={activeUsageRoute} selectedIndex={menuIndex} width={chatWidth} maxVisible={Math.max(4, Math.min(10, terminalRows - 14))} /> : null}
    {foreground === "manual" ? <ManualWorkflowMenu title={manualWizard.step === "workflow" ? "Manual workflow" : `${manualWizard.shape} · ${manualStage} · ${manualWizard.step}`} options={manualOptions} selectedIndex={menuIndex} /> : null}
    {foreground === "conversation" && session ? <ConvoMenu turns={session.turns} selectedIndex={menuIndex} /> : null}
    {foreground === "queue" && session ? <QueueMenu prompts={queued} selectedIndex={model.resolvedQueueMenuIndex} /> : null}
  </>;

  const hasLiveStatus = !blocksComposer && !compactPicker && (
    busy ||
    runningIds.length > 0 ||
    shellJobs > 0 ||
    sessionLiveTasks.length > 0 ||
    activeConnection?.state === "waiting_for_user" ||
    activeConnection?.state === "stalled" ||
    activeConnection?.state === "reconnecting" ||
    activeConnection?.state === "interrupted" ||
    activeConnection?.state === "disconnected"
  );
  const effectiveLiveStatusFocused = model.liveStatusFocused && hasLiveStatus;
  const dockShowsConversationPicker =
    !compactPicker &&
    dockMode !== "hidden" &&
    dockPanel === "conversations" &&
    dockPanels.includes("conversations");
  const hasCompactDockOverlay = foreground === "picker" && model.compactDockOpen === "tasks" && !!planTasksSummary;
  const draftExtraRows = blocksComposer ? 0 : Math.max(0, Math.min(maxComposerRows, wrappedDraftRows) - 1);
  const hasRecoveryBanner =
    activeConnection?.state === "waiting_for_user" ||
    activeConnection?.state === "stalled" ||
    activeConnection?.state === "reconnecting" ||
    activeConnection?.state === "interrupted" ||
    activeConnection?.state === "disconnected";
  const minStatusRows = hasLiveStatus ? (1 + (hasRecoveryBanner ? 1 : 0)) : 0;
  const visibleLiveCount = Math.min(4, sessionLiveTasks.length);
  const detailLineCount = sessionLiveTasks.slice(0, 4).reduce((sum, item) => sum + item.detailLines.length, 0);
  const naturalStatusRows = hasLiveStatus
    ? minStatusRows + (model.liveStatusExpanded ? 2 + Math.max(1, visibleLiveCount + detailLineCount) + (sessionLiveTasks.length > 4 ? 1 : 0) + 1 : extraWorkingRows)
    : 0;
  const approvalRows = foreground === "approval" && approval
    ? 4 + (approval.cwd ? 1 : 0) + (approval.reason ? 1 : 0) + (approval.options?.length ?? 0)
    : 0;
  const extraBannerRows = (!compact && backgroundApprovals.length ? 1 : 0) +
    (!compact && backgroundQuestions.length ? 1 : 0) +
    (cancelArmed ? 1 : 0) +
    (session?.deferredTurn && !busy ? 1 : 0) +
    approvalRows;
  const menuOverlayRows = foreground === "search"
    ? Math.min(8, Math.max(1, matches.length))
    : inlineMenuOpen
      ? Math.min(10, Math.max(4, terminalRows - 10))
      : hasCompactDockOverlay
        ? Math.min(8, 3 + (planTasksSummary?.items.length ?? 0))
        : (foreground === "resume" || (foreground === "picker" && dockPanel === "conversations" && !dockShowsConversationPicker))
          ? (compactPicker ? 3 : 7)
          : 0;
  const fullscreenBudget = isFullscreen
    ? computeFullscreenLayoutBudget({
        width: terminalColumns,
        height: terminalRows,
        hasSidebarCards,
        dockMode,
        passive,
        dockFocused: pickerFocused && !fullScreen,
        hasCompactDockOverlay,
        showChat,
        composerRows: blocksComposer ? 0 : composerChromeRows + draftExtraRows,
        bannerBaseRows: extraBannerRows,
        hasQuestion: foreground === "question" && !!question,
        noticeRows: effectiveLiveNotice ? 1 : 0,
        menuOverlayRows,
        hasLiveStatus,
        liveStatusExpanded: model.liveStatusExpanded,
        naturalStatusRows,
        minStatusRows,
        dockPanels,
        conversationCount: pickerChoices.length,
        tasksCount: planTasksSummary?.items.length ?? 0,
        queuedCount: queued.length,
        usageProvidersCount: usageProviders?.length ?? 1,
        usageDisplay: config?.usageDisplay,
        pendingInteraction: !!question || !!approval,
      })
    : undefined;
  const workingStatusSlot = hasLiveStatus ? (
    <WorkingStatus
      hasActivity={hasVisibleActivity}
      busy={busy}
      status={status}
      runningCount={runningIds.length}
      backgroundTurns={runningIds.filter(id => id !== session?.id).length}
      shellJobs={shellJobs}
      tick={tick}
      usage={busy && session && !model.liveStatusExpanded ? liveUsage[session.id] : undefined}
      tip={model.liveStatusExpanded ? undefined : workingTip}
      waitingSince={session ? model.questionAnsweredAt.current.get(session.id) : undefined}
      liveTasks={sessionLiveTasks}
      connectionState={activeConnection?.state}
      expanded={model.liveStatusExpanded}
      focused={effectiveLiveStatusFocused}
      selectedTaskKey={model.liveStatusTaskKey}
      width={chatWidth}
      maxHeight={fullscreenBudget?.statusMaxHeight}
    />
  ) : null;

  const bannerSlot = <>
    {!compact && backgroundApprovals.length ? <Text color={theme.warning} bold>⚠ {backgroundApprovals.length} background approval{backgroundApprovals.length === 1 ? "" : "s"} waiting · ↓ select conversation · Enter open</Text> : null}
    {!compact && backgroundQuestions.length ? <Text color={theme.accent} bold>◆ {backgroundQuestions.length} background question{backgroundQuestions.length === 1 ? "" : "s"} waiting · {question ? "Shift+Tab" : "↓"} select conversation · Enter open</Text> : null}
    {foreground === "approval" && approval ? <ApprovalPanel approval={approval} /> : null}
    {foreground === "question" && question ? <QuestionPanel key={`${session?.id}-${question.id}`} questions={question.questions} message={question.message} draftState={question.draft} width={chatWidth} height={fullscreenBudget?.questionHeight ?? Math.max(7, terminalRows - (compact ? 1 : 5))} onSubmit={answers => { consumePanelInput(model.inputConsumed); question.respond(answers); }} acceptInput={() => !model.inputConsumed?.current && (!model.inputForeground || model.inputForeground.current === "question")} isActive={foreground === "question"} /> : null}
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

  const composerSlot = !blocksComposer ? (
    <ComposerFrame compact={compact} width={chatWidth} session={session} shellMode={shellMode} shellCwd={model.shellDirectories.current.get(session?.id ?? "")?.cwd} approvalMode={config?.approvalMode} memoryEnabled={model.memoryStatus.enabled} memoryUnavailable={model.memoryStatus.unavailable} editingQueueLabel={editingQueueLabel}>
      <Composer key={session?.id} cursorRef={model.composerCursorRef} acceptInput={() => !model.transcriptFocused && !effectiveLiveStatusFocused && !model.inputConsumed?.current && (!model.inputForeground || ["passive", "search"].includes(model.inputForeground.current))} value={draft} width={chatWidth} maxRows={maxComposerRows} onChange={value => { setDraft(value); setSelection(0); }} onSubmit={(value, opts) => { void submit(value, opts); }} history={history}
        onImagePaste={async () => {
          try {
            const targetDir = session ? store.conversationDir(session.projectPath, session.id) : join(store.sessionDir(project), "pasted-images");
            const path = await saveClipboardImage(targetDir);
            if (path) return `[Pace image: ${path}]`;
            return await readClipboardText();
          } catch (error) {
            add("error", `Could not paste: ${String(error)}`);
            return undefined;
          }
        }}
        disabled={!session || !config || historyChanging || model.transcriptFocused || effectiveLiveStatusFocused || !["passive", "search"].includes(foreground)} shellMode={shellMode} registeredCommands={registeredCommands}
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
        skillNames={skillCommands}
        autoLaunchSkills={session?.autoLaunchSkills}
      />
    ) : null}
    {foreground === "search" && !matches.length ? <Text dimColor>No matching commands or skills.</Text> : null}
    {hasCompactDockOverlay ? (
      <TasksDockCard summary={planTasksSummary} width={chatWidth} maxItems={Math.max(2, terminalRows - 7)} focused selectedIndex={model.dockTaskIndex} />
    ) : foreground === "resume" || (foreground === "picker" && dockPanel === "conversations" && !dockShowsConversationPicker) ? <Box flexDirection="column">
      <ConversationPicker choices={foreground === "resume" ? model.resumeChoices.map(item => ({ state: "done" as const, id: item.id, projectPath: item.projectPath, title: item.title, prompt: item.turns[0]?.prompt ?? "", updatedAt: item.updatedAt })) : pickerChoices}
        activeId={activeSessionId.current} selectedIndex={foreground === "resume" ? menuIndex : pickerIndex} focused width={chatWidth}
        compact={compactPicker} maxItems={compactPicker ? 1 : Math.max(1, Math.min(8, foreground === "resume" ? terminalRows - 8 : Math.floor((terminalRows - 12) / 3)))} missingProjectPaths={missingProjectPaths} searchQuery={foreground === "picker" ? pickerSearch : undefined} />
      {compact || compactPicker ? <Text dimColor>Enter switch · Esc back</Text> : null}
    </Box> : null}
  </>;

  if (isFullscreen) {
    const bottomChromeRows = (blocksComposer ? 0 : composerChromeRows + draftExtraRows) + (fullscreenBudget?.statusMaxHeight ?? 0) + extraBannerRows + (fullscreenBudget?.questionHeight ?? 0) + menuOverlayRows;

    return (
      <FullscreenShell
        width={terminalColumns}
        height={terminalRows}
        project={project}
        session={session}
        sessionTitle={resolvedSessionTitle}
        vexState={vexState}
        lines={lines}
        tick={tick}
        outputsExpanded={outputsExpanded}
        transcriptFocused={model.transcriptFocused && !pickerFocused && !fullScreen}
        transcriptInputActive={passive && !fullScreen && !inlineMenuOpen && !inlineReviewOpen}
        viewportState={model.viewportState}
        onViewportStateChange={model.updateViewportState}
        onReturnToComposer={() => model.setTranscriptFocused(false)}
        showChat={showChat}
        liveNotice={effectiveLiveNotice}
        emptyState={
          <Box flexDirection="column" gap={1}>
            <Text color={theme.muted}>Ask Pace anything, run a skill (`/`), or press `Ctrl+F` to search transcript history.</Text>
            <Text color={theme.dim}>PgUp/PgDn scroll · F6 cycle focus · Ctrl+O toggle details · Alt+O group drawer · ? help</Text>
          </Box>
        }
        menusSlot={menusSlot}
        workingStatusSlot={workingStatusSlot}
        bannerSlot={bannerSlot}
        composerSlot={composerSlot}
        bottomOverlaySlot={bottomOverlaySlot}
        bottomChromeRows={bottomChromeRows}
        dockMaxHeight={fullscreenBudget?.dockMaxHeight}
        viewportHeight={fullscreenBudget?.viewportHeight}
        sidebar={{
          dockMode,
          dockFocused: pickerFocused && !fullScreen,
          activeDockPanel: dockPanel,
          dockTaskIndex: model.dockTaskIndex,
          dockQueueIndex: model.resolvedDockQueueIndex,
          hasCompactDockOverlay,
          showConversations: showConversationsTab || sortedSessions.length > 1 || pickerFocused,
          conversations: {
            choices: pickerChoices,
            missingProjectPaths,
            activeId: activeSessionId.current,
            selectedIndex: pickerIndex,
            focused: pickerFocused,
            searchQuery: pickerSearch,
          },
          tasksSummary: planTasksSummary,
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
      <Box flexDirection="column" flexShrink={1} minHeight={0} overflowY="hidden">
        {passive && liveLines.length ? <Text dimColor>Live update · Ctrl+O {outputsExpanded ? "collapse" : "expand"} details · Alt+O group drawer</Text> : null}
        {showChat ? <Transcript tick={tick} lines={liveLines} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} livePreview width={contentWidth} /> : null}
      </Box>
      {menusSlot}
      {workingStatusSlot}
      <TransientNoticeBar notice={effectiveLiveNotice} width={contentWidth} />
      {bannerSlot}
      </Box>
      {composerSlot}
      {bottomOverlaySlot}
      {(passive || (foreground === "picker" && !compactPicker && model.compactDockOpen !== "tasks")) && hasSidebarCards ? (
        dockMode === "hidden" ? (
          <Text color={theme.dim} wrap="truncate">Dock hidden · Alt+D restore or /dock [auto|right|bottom]</Text>
        ) : (
          <BottomPanel
            width={contentWidth}
            height={terminalRows}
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
            showConversations={showConversationsTab || sortedSessions.length > 1 || pickerFocused}
            tasksSummary={planTasksSummary}
            queuedPrompts={queued}
            usageProviders={usageProviders}
            usageDisplay={config?.usageDisplay}
            activeRoute={activeUsageRoute}
          />
        )
      ) : null}
    </Box>
  );
  })();
  // Ink can retain a freed descendant Static node when an entire screen is removed.
  // Keep history mounted at a stable root position across manager transitions.
  return <>
    {!isFullscreen ? <Box width={terminalColumns} paddingX={1}>
      <Static key={staticKey} items={fullScreen ? [] : staticItems} style={{ width: contentWidth }}>
        {(item, index) => item.kind === "logo"
          ? <HeaderLogo key="logo" width={contentWidth} />
          : item.kind === "status"
            ? <HeaderStatus key="status" project={session?.projectPath ?? project} vexState={vexState} sessionKind={session?.kind} width={contentWidth} />
            : <Transcript key={index} lines={item.group} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} width={contentWidth} />}
      </Static>
    </Box> : null}
    {model.helpOpen && !tooSmall ? <ShortcutHelpModal
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      initialScope={helpInitialScope}
      onClose={() => { model.setHelpOpen(false); onClear(); setTranscriptRevision(value => value + 1); }}
    /> : null}
    {model.inlineDetailsOpen && !tooSmall ? <StaticGroupDetailPanel
      lines={lines}
      width={terminalColumns}
      height={Math.max(10, terminalRows - 2)}
      onClose={() => { model.setInlineDetailsOpen(false); if (!isFullscreen) { onClear(); setTranscriptRevision(value => value + 1); } }}
    /> : null}
    <Box display={overlayOpen ? "none" : "flex"} flexDirection="column">
      {screen}
    </Box>
  </>;
}
