import { useTheme } from "../../shared/colors.js";
import { retiredOperation } from "../../core/operations.js";
import { useFocusScope } from "../../ui/input/index.js";
import { ShortcutHelpModal } from "../../ui/features/ShortcutHelpModal.js";
import { foregroundPanel, consumePanelInput } from "../foreground-panel.js";
import { useMemo } from "react";
import { Box, Static, Text } from "ink";
import { join } from "node:path";
import { ApprovalPanel } from "../ApprovalPanel.js";
import { BottomPanel } from "../BottomPanel.js";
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
import { RunningProcesses } from "../RunningProcesses.js";
import { TaskPanel } from "../TaskPanel.js";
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
    backgroundApprovals, backgroundQuestions, processes, approval, question, pickerFocused, cancelArmed,
    shellMode, draft, setDraft, setSelection, submit, history, add, historyChanging, resumeMenu,
    registeredCommands, matches, selection, commandArgsWithSkills, token, selectedAutoSkill,
    changeAutoLaunch, focusPicker, focusQueueMenu, handleQueueDelete,
    commandDescriptionsWithSkills, skillCommands, pickerChoices, missingProjectPaths, activeSessionId,
    pickerIndex, pickerSearch, showConversationsTab, sortedSessions, usageProviders,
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
  const terminalColumns = terminalDimensions.columns;
  const terminalRows = terminalDimensions.rows;
  const compact = terminalRows < 16;
  const contentWidth = terminalLayout(terminalColumns, terminalRows).contentWidth;
  const composerChromeRows = (contentWidth < 50 || (contentWidth >= 72 && contentWidth < 112) ? 6 : 5) + (model.memoryStatus.enabled ? 1 : 0);
  const extraWorkingRows = (busy && session && liveUsage[session.id] ? 1 : 0) + (busy && workingTip ? 1 : 0);
  const maxComposerRows = Math.max(1, terminalRows - composerChromeRows - extraWorkingRows - 1);

  const foreground = model.foreground ?? foregroundPanel(model);
  const passive = foreground === "passive";
  const showChat = passive || foreground === "picker";
  const compactPicker = terminalLayout(terminalColumns, terminalRows).short && foreground === "picker";
  const blocksComposer = ["question", "approval", "resume"].includes(foreground);
  const hasVisibleActivity = liveLines.some(line => line.activity && !line.activity.completed);

  const activeUsageRoute = sessionUsageRoute(session);
  const tooSmall = terminalTooSmall(terminalColumns, terminalRows);
  const fullScreen = tooSmall || model.helpOpen || model.themeOpen || model.remoteOpen || model.benchmarkOpen ||
    !!(session && (diffOpen || model.planReaderTarget || mcpOpen || model.memoryOpen || model.rulesOpen));
  const inlineMenuOpen = !fullScreen && ["model", "approvalMode", "usage", "manual", "conversation", "queue", "resume"].includes(foreground);
  const inlineReviewOpen = !fullScreen && (foreground === "approval" || foreground === "question");
  const helpInitialScope = (model.themeOpen || model.remoteOpen || model.benchmarkOpen || diffOpen || model.planReaderTarget || mcpOpen || model.memoryOpen || model.rulesOpen)
    ? "manager"
    : pickerFocused
      ? "dock"
      : (foreground === "approval" || foreground === "question")
        ? "review"
        : "all";
  useFocusScope("dock", pickerFocused && !fullScreen);
  useFocusScope("review", inlineReviewOpen);
  useFocusScope("modal", inlineMenuOpen);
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
      add("info", `Color scheme: ${scheme}.`);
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

  return (
    // Ink clears the terminal on every update when the live frame exceeds the viewport.
    <Box flexDirection="column" paddingX={1} width={terminalColumns} maxHeight={Math.max(1, terminalRows - 1)} overflowY="hidden">
      <Box flexDirection="column" flexShrink={1} minHeight={0} overflowY="hidden">
      <Box flexDirection="column" flexShrink={1} minHeight={0} overflowY="hidden">
        {passive && liveLines.length ? <Text dimColor>Live update · Ctrl+O {outputsExpanded ? "collapse" : "expand"} details</Text> : null}
        {showChat ? <Transcript tick={tick} lines={liveLines} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} livePreview width={contentWidth} /> : null}
      </Box>
      {foreground === "model" ? <ModelMenu agentSetup={model.agentSetup} nativeModes={model.nativeModes} mode={modelMenu!} models={menuModels} availableModels={availableModels.map(modelKey)} efforts={menuEfforts} catalogStatus={modelCatalogStatus} selectedModel={menuModel} selectedIndex={menuIndex} config={config} /> : null}
      {foreground === "approvalMode" ? <ApprovalModeMenu selectedIndex={menuIndex} currentMode={config?.approvalMode ?? "request-approval"} /> : null}
      {foreground === "usage" ? <UsageMenu providers={usageProviders} display={config?.usageDisplay} activeRoute={activeUsageRoute} selectedIndex={menuIndex} width={contentWidth} maxVisible={Math.max(4, Math.min(10, terminalRows - 14))} /> : null}
      {foreground === "manual" ? <ManualWorkflowMenu title={manualWizard.step === "workflow" ? "Manual workflow" : `${manualWizard.shape} · ${manualStage} · ${manualWizard.step}`} options={manualOptions} selectedIndex={menuIndex} /> : null}
      {foreground === "conversation" && session ? <ConvoMenu turns={session.turns} selectedIndex={menuIndex} /> : null}
      {foreground === "queue" && session ? <QueueMenu prompts={queued} selectedIndex={menuIndex} /> : null}
      {!blocksComposer && !compactPicker ? <WorkingStatus hasActivity={hasVisibleActivity} busy={busy} status={status} runningCount={runningIds.length} shellJobs={shellJobs} tick={tick}
        usage={busy && session ? liveUsage[session.id] : undefined} tip={workingTip}
        waitingSince={session ? model.questionAnsweredAt.current.get(session.id) : undefined} /> : null}
      {!compact && backgroundApprovals.length ? <Text color={theme.warning} bold>⚠ {backgroundApprovals.length} background approval{backgroundApprovals.length === 1 ? "" : "s"} waiting · ↓ select conversation · Enter open</Text> : null}
      {!compact && backgroundQuestions.length ? <Text color={theme.accent} bold>◆ {backgroundQuestions.length} background question{backgroundQuestions.length === 1 ? "" : "s"} waiting · {question ? "Shift+Tab" : "↓"} select conversation · Enter open</Text> : null}
      {!compact && passive ? <RunningProcesses processes={processes.filter(process => process.sessionId === session?.id)} lines={lines} now={Date.now()} /> : null}
      {!compact && passive ? <TaskPanel tasks={session?.tasks ?? []} /> : null}
      {foreground === "approval" && approval ? <ApprovalPanel approval={approval} /> : null}
      {foreground === "question" && question ? <QuestionPanel key={`${session?.id}-${question.id}`} questions={question.questions} message={question.message} draftState={question.draft} width={contentWidth} height={Math.max(7, terminalRows - (compact ? 1 : 5))} onSubmit={answers => { consumePanelInput(model.inputConsumed); question.respond(answers); }} acceptInput={() => !model.inputConsumed?.current && (!model.inputForeground || model.inputForeground.current === "question")} isActive={foreground === "question"} /> : null}
      {cancelArmed ? <Text color={theme.warning}>Press Esc again to cancel the turn</Text> : null}
      {session?.deferredTurn && !busy ? <Text color={theme.warning}>{retiredOperation(session.deferredTurn) ? "Retired operation blocked · remove with /cancelretry" : `Automatic retry (${session.deferredTurn.reason ?? "usage"}):`} {session.deferredTurn.reason === "network" ? "checking connection" : `after ${new Date(session.deferredTurn.retryAt).toLocaleString()}`} · Esc cancels</Text> : null}
      </Box>
      {!blocksComposer ? <ComposerFrame compact={compact} width={contentWidth} session={session} shellMode={shellMode} shellCwd={model.shellDirectories.current.get(session?.id ?? "")?.cwd} approvalMode={config?.approvalMode} memoryEnabled={model.memoryStatus.enabled} memoryUnavailable={model.memoryStatus.unavailable}>
        <Composer key={session?.id} cursorRef={model.composerCursorRef} acceptInput={() => !model.inputConsumed?.current && (!model.inputForeground || ["passive", "search"].includes(model.inputForeground.current))} value={draft} width={contentWidth} maxRows={maxComposerRows} onChange={value => { setDraft(value); setSelection(0); }} onSubmit={(value, opts) => { void submit(value, opts); }} history={history}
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
          disabled={!session || !config || historyChanging || !["passive", "search"].includes(foreground)} shellMode={shellMode} registeredCommands={registeredCommands}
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
      </ComposerFrame> : null}
      {foreground === "search" && matches.length > 0 ? (
        <CommandMenu
          matches={matches}
          descriptions={commandDescriptionsWithSkills}
          args={commandArgsWithSkills}
          selectedIndex={selection}
          width={contentWidth}
          skillNames={skillCommands}
          autoLaunchSkills={session?.autoLaunchSkills}
        />
      ) : null}
      {foreground === "search" && !matches.length ? <Text dimColor>No matching commands or skills.</Text> : null}
      {foreground === "picker" || foreground === "resume" ? <Box flexDirection="column">
        <ConversationPicker choices={foreground === "resume" ? model.resumeChoices.map(item => ({ state: "done" as const, id: item.id, projectPath: item.projectPath, title: item.title, prompt: item.turns[0]?.prompt ?? "", updatedAt: item.updatedAt })) : pickerChoices}
          activeId={activeSessionId.current} selectedIndex={foreground === "resume" ? menuIndex : pickerIndex} focused width={contentWidth}
          compact={compactPicker} maxItems={compactPicker ? 1 : Math.max(1, Math.min(8, foreground === "resume" ? terminalRows - 8 : Math.floor((terminalRows - 12) / 3)))} missingProjectPaths={missingProjectPaths} searchQuery={foreground === "picker" ? pickerSearch : undefined} />
        {compact || compactPicker ? <Text dimColor>Enter switch · Esc back</Text> : null}
      </Box> : null}
      {!compact && passive ? <BottomPanel
        width={contentWidth}
        height={terminalRows}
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
        queuedPrompts={queued}
        usageProviders={usageProviders}
        usageDisplay={config?.usageDisplay}
        activeRoute={activeUsageRoute}
      /> : null}
    </Box>
  );
  })();
  // Ink can retain a freed descendant Static node when an entire screen is removed.
  // Keep history mounted at a stable root position across manager transitions.
  return <>
    <Box width={terminalColumns} paddingX={1}>
      <Static key={staticKey} items={fullScreen ? [] : staticItems} style={{ width: contentWidth }}>
        {(item, index) => item.kind === "logo"
          ? <HeaderLogo key="logo" width={contentWidth} />
          : item.kind === "status"
            ? <HeaderStatus key="status" project={session?.projectPath ?? project} vexState={vexState} sessionKind={session?.kind} width={contentWidth} />
            : <Transcript key={index} lines={item.group} outputsExpanded={outputsExpanded} detailsExpanded={outputsExpanded} width={contentWidth} />}
      </Static>
    </Box>
    {model.helpOpen && !tooSmall ? <ShortcutHelpModal
      width={terminalColumns}
      height={Math.max(1, terminalRows - 1)}
      initialScope={helpInitialScope}
      onClose={() => { model.setHelpOpen(false); onClear(); setTranscriptRevision(value => value + 1); }}
    /> : null}
    <Box display={model.helpOpen && !tooSmall ? "none" : "flex"} flexDirection="column">
      {screen}
    </Box>
  </>;
}
