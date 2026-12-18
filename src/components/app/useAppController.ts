import { foregroundPanel } from "../foreground-panel.js";
import { useMemo, useRef } from "react";
import { useApp } from "ink";
import type { AgentUsage } from "../../integrations/usage.js";
import type { ColorScheme } from "../../shared/colors.js";
import type { UiMode, UsageDisplayConfig } from "../../shared/types.js";
import { buildSessionLiveTasks } from "../../ui/features/live-tasks.js";
import { createTranscriptViewportState, type TranscriptViewportState } from "../../ui/layouts/TranscriptViewport.js";
import { artifactPath } from "../../core/system/artifacts.js";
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
import { createAuxiliaryActions } from "./auxiliary-actions.js";
import { useRemoteHost } from './useRemoteHost.js';
import { createSubmit } from "./submit.js";
import { useDeferredTurns } from "./useDeferredTurns.js";
import { store, project } from "./runtime.js";

export function useAppController(onClear: () => void, uiMode: UiMode = "inline") {
  const { exit } = useApp();
  const modeClear = uiMode === "inline" ? onClear : () => {};
  const state = useAppState(uiMode);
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
  const terminalDimensions = useTerminalDimensions(() => {
    modeClear();
    state.setTranscriptRevision(value => value + 1);
  });
  const workingTip = useWorkingTip(state.busy, state.session?.id);
  const memoryStatus = useMemoryStatus(state.session?.projectPath, store.baseDir, state.memoryOpen, state.busy);
  const conversations = useConversations(state);
  const transcript = createTranscriptActions({ ...state, store });
  const queue = usePromptQueue({ state, transcript });
  const routing = useModelRouting({
    ...state, store, rememberSession: conversations.rememberSession, add: transcript.add,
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
  const openPlanReader = (explicitPath?: string) => {
    const active = state.sessionRef.current;
    if (!active) return;
    if (explicitPath) {
      state.setPlanReaderTarget({ path: explicitPath });
      modeClear();
      return;
    }
    if (active.planArtifact) {
      state.setPlanReaderTarget({ path: artifactPath(store, active, active.planArtifact), fallback: active.plan });
      modeClear();
      return;
    }
    if (active.plan) {
      state.setPlanReaderTarget({ fallback: active.plan });
      modeClear();
      return;
    }
    transcript.add("info", "No saved plan in this conversation yet. Use /plan to draft one, or /artifacts view <id>.");
  };
  const foreground = foregroundPanel({ ...state, ...routing, token: completion.token });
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
      connectionState: activeConnection?.state,
      turnActive: state.busy,
    }),
    [state.session, sessionProcesses, state.lines, activeConnection?.state, state.busy],
  );
  const modalOrOverlayOpen = state.helpOpen || state.inlineDetailsOpen || state.diffOpen || state.mcpOpen ||
    !!state.planReaderTarget || state.benchmarkOpen || state.memoryOpen || state.rulesOpen ||
    state.remoteOpen || state.themeOpen;
  const liveStatusFocused = state.liveStatusExpanded && state.liveStatusFocused && !modalOrOverlayOpen &&
    !state.pickerFocused && !state.transcriptFocused && ["passive", "search"].includes(foreground);
  const keyboard = useAppKeyboard({
    foreground,
    state, transcript, queue, conversations, routing, sessions, planning, openPlanReader, onClear: modeClear,
    usageProviders: usage.usageProviders, saveUsageDisplay, sessionLiveTasks, liveStatusFocused,
  });
  const execution = createExecutionActions({
    state, transcript, queue, interactions,
    rememberSession: conversations.rememberSession,
    refreshUsage: usage.refreshUsage,
    getUsage,
  });
  const remote = useRemoteHost({ state, promptQueue: queue.promptQueue,
    rememberSession: conversations.rememberSession, add: transcript.add });
  const auxiliary = createAuxiliaryActions({
    handleRemote: remote.handleRemote,
  });
  const { submit, submitReviewComment } = createSubmit({
    state, transcript, queue, routing, completion, sessions, planning, auxiliary, execution, openPlanReader, exit, onClear: modeClear, saveTheme, saveUsageDisplay,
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

  return {
    ...state, ...routing, ...conversations, ...queue, ...completion, ...transcript, ...keyboard, ...usage,
    ...remote, foreground, terminalDimensions, workingTip, memoryStatus, submit, submitReviewComment,
    openPlanReader, handleExecutePlan: planning.handleExecutePlan, handleVerifyPlan: planning.handleVerifyPlan, onClear: modeClear, saveTheme, saveUsageDisplay,
    viewportState, updateViewportState, sessionLiveTasks, liveStatusFocused, activeConnection,
  };
}

export type AppController = ReturnType<typeof useAppController>;
