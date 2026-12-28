import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { AuthAccount } from "@agentclientprotocol/sdk/unstable";
import type { Progress } from "../../core/agent.js";
import type { AcpConnectionState, AgentAuthState } from "../../shared/acp-contracts.js";
import type { McpSessionAttachment } from "../../core/mcp/types.js";
import type { Config, OperationIntent, QueuedOperation, Session, UiMode } from "../../shared/types.js";
import type { Skill } from "../../core/system/skills.js";
import type { RunningProcess } from "../../ui/features/live-tasks.js";
import type { PendingApproval, PendingQuestion, TurnJob } from "../turn-runner.js";
import type { Line } from "../Transcript.js";
import type { RunningShell, ShellDirectory } from "../shell-runner.js";
import { createTranscriptViewportState, type TranscriptViewportState } from "../../ui/layouts/TranscriptViewport.js";
import { safeDefaultApprovalOptionIndex } from "../ApprovalPanel.js";
import type { ApprovalMenuStep } from "../approval-menu.js";
import {
  defaultNoticeDurationMs,
  MAX_TRANSIENT_NOTICE_QUEUE,
  type NotifyOptions,
  type TransientNotice,
} from "../../ui/features/TransientNoticeBar.js";
import type { SettingsCategoryId } from "../SettingsManager.js";
import { CompletionNotifier } from "../../core/completion-events.js";
import type { DockPanelKind } from "../BottomPanel.js";

export function useAppState(uiMode: UiMode = "inline") {
  const inputConsumed = useRef(false);
  const inputForeground = useRef<ReturnType<typeof import("../foreground-panel.js").foregroundPanel>>("passive");
  const [config, setConfig] = useState<Config>();
  const latestConfig = useRef<Config | undefined>(undefined);
  if (config) latestConfig.current = config;
  const [skills, setSkills] = useState<Skill[]>([]);
  const [session, setSession] = useState<Session>();
  const sessionRef = useRef<Session | undefined>(undefined);
  sessionRef.current = session;
  const sessionRecords = useRef(new Map<string, Session>());
  const [openSessions, setOpenSessions] = useState<Session[]>([]);
  const thisPaceIds = useRef(new Set<string>());
  const [pickerFocused, setPickerFocused] = useState(false);
  const [pickerIndex, setPickerIndex] = useState(0);
  const [pickerSelectedId, setPickerSelectedId] = useState<string | undefined>(undefined);
  const [pickerSearch, setPickerSearch] = useState("");
  const [lineState, setLineState] = useState<{ lines: Line[]; revision: number; changedFrom: number }>({ lines: [], revision: 0, changedFrom: 0 });
  const lines = lineState.lines;
  const lineRevision = lineState.revision;
  const lineChangedFrom = lineState.changedFrom;
  const committedLineRevision = useRef(lineRevision);
  committedLineRevision.current = lineRevision;
  const setLines = useCallback((action: SetStateAction<Line[]>, changedFrom = 0) => setLineState(previous => {
    const changed = Math.max(0, changedFrom);
    return {
      lines: typeof action === "function" ? action(previous.lines) : action,
      revision: previous.revision + 1,
      changedFrom: previous.revision === committedLineRevision.current
        ? changed
        : Math.min(previous.changedFrom, changed),
    };
  }), []);
  const [status, setStatus] = useState("Loading…");
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [outputsExpanded, setOutputsExpanded] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [planReaderTarget, setPlanReaderTarget] = useState<{ path?: string; fallback?: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategoryId>("appearance");
  const [modelsOpen, setModelsOpen] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [historyChanging, setHistoryChanging] = useState(false);
  const historyBusy = useRef(false);
  const [transcriptRevision, setTranscriptRevision] = useState(0);
  const [showHeader, setShowHeader] = useState(true);
  const [selection, setSelection] = useState(0);
  const [shellMode, setShellMode] = useState(false);
  const [shellJobs, setShellJobs] = useState(0);
  const [processes, setProcesses] = useState<RunningProcess[]>([]);
  const [liveUsage, setLiveUsage] = useState<Record<string, string>>({});
  const [liveAuthBySession, setLiveAuthBySession] = useState<Record<string, { state: AgentAuthState; accounts: AuthAccount[] }>>({});
  const [connectionBySession, setConnectionBySession] = useState<Record<string, { state: AcpConnectionState; detail?: string }>>({});
  const [sessionMcpBySession, setSessionMcpBySession] = useState<Record<string, Partial<Record<"codex" | "agy", McpSessionAttachment>>>>({});
  const [approval, setApproval] = useState<Extract<Progress, { kind: "approval" }>>();
  const [approvalDetailsOffset, setApprovalDetailsOffset] = useState(0);
  const [approvalSelectedIndex, setApprovalSelectedIndex] = useState(-1);
  useEffect(() => {
    setApprovalDetailsOffset(0);
    setApprovalSelectedIndex(safeDefaultApprovalOptionIndex(approval?.options));
  }, [approval?.id]);
  const [question, setQuestion] = useState<PendingQuestion>();
  const [pendingRevision, setPendingRevision] = useState(0);
  const runTurnRef = useRef<((text: string, turnSession: Session, turnConfig: Config, intent?: OperationIntent, displayPrompt?: string, automaticRetry?: boolean, operation?: QueuedOperation) => Promise<boolean>) | undefined>(undefined);
  const [approvalMenu, setApprovalMenu] = useState(false);
  const [approvalMenuStep, setApprovalMenuStep] = useState<ApprovalMenuStep>("scope");
  const [usageMenu, setUsageMenu] = useState(false);
  const [vexState, setVexState] = useState<
    "connecting" | "connected" | "failed"
  >("connecting");
  const [resumeMenu, setResumeMenu] = useState(false);
  const [convoMenu, setConvoMenu] = useState(false);
  const [queueMenu, setQueueMenu] = useState(false);
  const [resumeChoices, setResumeChoices] = useState<Session[]>([]);
  const [resumeProcessIds, setResumeProcessIds] = useState<string[]>([]);
  const [missingProjectPaths, setMissingProjectPaths] = useState<string[]>([]);
  const nextId = useRef(0);
  const turnSequence = useRef(0);
  const jobs = useRef(new Map<string, TurnJob>());
  const queueSaves = useRef(new Map<string, Promise<void>>());
  const [, setQueueVersion] = useState(0);
  const activeSessionId = useRef<string | undefined>(undefined);
  const sessionLines = useRef(new Map<string, Line[]>());
  const lineSourceIndexes = useRef(new Map<string, { lines: Line[]; indexes: Map<string, number> }>());
  const hydratedTranscripts = useRef(new Set<string>());
  const lastReasoningTokens = useRef(new Map<string, number>());
  const sessionDrafts = useRef(new Map<string, string>());
  const preSessionLines = useRef<Line[]>([]);
  const sessionStatuses = useRef(new Map<string, string>());
  const questionAnsweredAt = useRef(new Map<string, number>());
  const unreadCompletions = useRef(new Set<string>());
  const pendingApprovals = useRef(new Map<string, PendingApproval>());
  const pendingQuestions = useRef(new Map<string, PendingQuestion>());
  const titleAborts = useRef(new Map<string, AbortController>());
  const shells = useRef(new Set<RunningShell>());
  const shellDirectories = useRef(new Map<string, ShellDirectory>());
  const lastInterruptAt = useRef(0);
  const switchingSession = useRef(false);
  const staticHistory = useRef<{ sessionId?: string; firstId?: number; key: number }>({ key: 0 });
  const busy = !!session && runningIds.includes(session.id);
  const [showConversationsTab, setShowConversationsTab] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [inlineDetailsOpen, setInlineDetailsOpen] = useState(false);
  const [liveStatusExpanded, setLiveStatusExpanded] = useState(false);
  const [liveStatusFocused, setLiveStatusFocused] = useState(false);
  const [liveStatusTaskKey, setLiveStatusTaskKey] = useState<string | undefined>(undefined);
  const [dockPanel, setDockPanel] = useState<DockPanelKind>("conversations");
  const [dockTaskIndex, setDockTaskIndex] = useState(0);
  const [dockQueueIndex, setDockQueueIndex] = useState(0);
  const [dockQueueOpId, setDockQueueOpId] = useState<string | undefined>(undefined);
  const [queueMenuOpId, setQueueMenuOpId] = useState<string | undefined>(undefined);
  const [compactDockOpen, setCompactDockOpen] = useState<DockPanelKind | undefined>(undefined);
  const [editingQueueItem, setEditingQueueItem] = useState<{ sessionId: string; operationId: string; originalDraft: string } | undefined>(undefined);
  const [transcriptFocused, setTranscriptFocused] = useState(false);
  const [liveNotice, setLiveNotice] = useState<TransientNotice | undefined>(undefined);
  const [noticeQueueCount, setNoticeQueueCount] = useState(0);
  const noticeQueueRef = useRef<TransientNotice[]>([]);
  const notifyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nextNoticeId = useRef(1);
  const scheduleHeadTimer = useCallback((head: TransientNotice | undefined, durationMs?: number) => {
    if (notifyTimer.current) {
      clearTimeout(notifyTimer.current);
      notifyTimer.current = undefined;
    }
    if (!head || head.persistent) return;
    const ms = durationMs ?? defaultNoticeDurationMs(head.severity);
    notifyTimer.current = setTimeout(() => {
      const next = noticeQueueRef.current.shift();
      setNoticeQueueCount(noticeQueueRef.current.length);
      setLiveNotice(next);
      scheduleHeadTimer(next);
    }, ms);
  }, []);
  const dismissNotice = useCallback(() => {
    if (notifyTimer.current) {
      clearTimeout(notifyTimer.current);
      notifyTimer.current = undefined;
    }
    const next = noticeQueueRef.current.shift();
    setNoticeQueueCount(noticeQueueRef.current.length);
    setLiveNotice(next);
    scheduleHeadTimer(next);
  }, [scheduleHeadTimer]);
  const notify = useCallback((severity: TransientNotice["severity"], text: string, sessionId?: string, options?: NotifyOptions) => {
    const key = options?.dedupeKey ?? `${sessionId ?? ""}:${severity}:${text}`;
    const persistent = options?.persistent ?? (severity === "error" && options?.durationMs === undefined);
    setLiveNotice(current => {
      if (current && (current.dedupeKey ?? `${current.sessionId ?? ""}:${current.severity}:${current.text}`) === key) {
        const coalesced: TransientNotice = { ...current, text, persistent, count: (current.count ?? 1) + 1 };
        scheduleHeadTimer(coalesced, options?.durationMs);
        return coalesced;
      }
      const queuedMatch = noticeQueueRef.current.find(
        item => (item.dedupeKey ?? `${item.sessionId ?? ""}:${item.severity}:${item.text}`) === key,
      );
      if (queuedMatch) {
        queuedMatch.text = text;
        queuedMatch.persistent = persistent;
        queuedMatch.count = (queuedMatch.count ?? 1) + 1;
        return current;
      }
      const nextNotice: TransientNotice = {
        id: nextNoticeId.current++,
        severity,
        text,
        sessionId,
        dedupeKey: key,
        count: 1,
        persistent,
      };
      if (!current) {
        scheduleHeadTimer(nextNotice, options?.durationMs);
        return nextNotice;
      }
      // Persistent errors preempt lower-priority transient info/success toasts.
      if (persistent && !current.persistent) {
        noticeQueueRef.current.unshift(current);
        if (noticeQueueRef.current.length > MAX_TRANSIENT_NOTICE_QUEUE) noticeQueueRef.current.pop();
        setNoticeQueueCount(noticeQueueRef.current.length);
        scheduleHeadTimer(nextNotice, options?.durationMs);
        return nextNotice;
      }
      // Newer transient feedback replaces an older non-persistent toast immediately so actions stay responsive.
      if (!persistent && !current.persistent) {
        scheduleHeadTimer(nextNotice, options?.durationMs);
        return nextNotice;
      }
      if (noticeQueueRef.current.length >= MAX_TRANSIENT_NOTICE_QUEUE) {
        const dropIdx = noticeQueueRef.current.findIndex(item => !item.persistent);
        if (dropIdx >= 0) noticeQueueRef.current.splice(dropIdx, 1);
        else noticeQueueRef.current.shift();
      }
      noticeQueueRef.current.push(nextNotice);
      setNoticeQueueCount(noticeQueueRef.current.length);
      return current;
    });
  }, [scheduleHeadTimer]);
  useEffect(() => () => { if (notifyTimer.current) clearTimeout(notifyTimer.current); }, []);
  const sessionViewports = useRef(new Map<string, TranscriptViewportState>());
  const [, setViewportRevision] = useState(0);
  const systemDedupeKeys = useRef(new Map<string, Set<string>>());
  const completionNotifier = useRef(new CompletionNotifier());
  const composerCursorRef = useRef(0);

  return {
    uiMode, inputConsumed, inputForeground, config, setConfig, latestConfig, skills, setSkills,
    session, setSession, sessionRef, sessionRecords, openSessions,
    setOpenSessions, thisPaceIds, pickerFocused, setPickerFocused, pickerIndex,
    setPickerIndex, pickerSelectedId, setPickerSelectedId, pickerSearch, setPickerSearch, lines, setLines,
    status, setStatus, runningIds, setRunningIds, draft, setDraft, history, setHistory,
    outputsExpanded, setOutputsExpanded, diffOpen, setDiffOpen, planReaderTarget, setPlanReaderTarget,
    settingsOpen, setSettingsOpen, settingsCategory, setSettingsCategory, modelsOpen, setModelsOpen,
    themeOpen, setThemeOpen, mcpOpen,
    setMcpOpen, agentsOpen, setAgentsOpen, historyChanging, setHistoryChanging, historyBusy, transcriptRevision,
    memoryOpen, setMemoryOpen, rulesOpen, setRulesOpen,
    setTranscriptRevision, lineRevision, lineChangedFrom, showHeader, setShowHeader, selection, setSelection,
    shellMode, setShellMode, shellJobs,
    setShellJobs, processes, setProcesses, liveUsage, setLiveUsage,
    liveAuthBySession, setLiveAuthBySession, connectionBySession, setConnectionBySession, sessionMcpBySession, setSessionMcpBySession,
    approval, setApproval, approvalDetailsOffset, setApprovalDetailsOffset, approvalSelectedIndex, setApprovalSelectedIndex, question, setQuestion, pendingRevision,
    setPendingRevision, runTurnRef, approvalMenu, setApprovalMenu, approvalMenuStep, setApprovalMenuStep, usageMenu, setUsageMenu,
    vexState, setVexState, resumeMenu, setResumeMenu, convoMenu,
    setConvoMenu, queueMenu, setQueueMenu, resumeChoices, setResumeChoices,
    resumeProcessIds, setResumeProcessIds, missingProjectPaths, setMissingProjectPaths, nextId,
    turnSequence, jobs, queueSaves, setQueueVersion, activeSessionId,
    sessionLines, lineSourceIndexes, hydratedTranscripts, lastReasoningTokens, sessionDrafts, preSessionLines, sessionStatuses, questionAnsweredAt,
    unreadCompletions, pendingApprovals, pendingQuestions, titleAborts,
    shells, shellDirectories, lastInterruptAt, switchingSession, staticHistory, busy,
    showConversationsTab, setShowConversationsTab, helpOpen, setHelpOpen,
    inlineDetailsOpen, setInlineDetailsOpen, liveStatusExpanded, setLiveStatusExpanded, liveStatusFocused, setLiveStatusFocused, liveStatusTaskKey, setLiveStatusTaskKey,
    dockPanel, setDockPanel, dockTaskIndex, setDockTaskIndex, dockQueueIndex, setDockQueueIndex,
    dockQueueOpId, setDockQueueOpId, queueMenuOpId, setQueueMenuOpId,
    compactDockOpen, setCompactDockOpen, editingQueueItem, setEditingQueueItem, transcriptFocused, setTranscriptFocused,
    liveNotice, setLiveNotice, noticeQueueCount, dismissNotice, notify, sessionViewports, setViewportRevision, systemDedupeKeys, completionNotifier,
    composerCursorRef,
  };
}

export type AppState = ReturnType<typeof useAppState>;
