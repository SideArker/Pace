import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AuthAccount } from "@agentclientprotocol/sdk/unstable";
import type { Progress } from "../../core/agent.js";
import type { AcpConnectionState, AgentAuthState } from "../../shared/acp-contracts.js";
import type { McpConsentCandidate, McpSessionAttachment, McpVerificationState } from "../../core/mcp/types.js";
import type { Config, ImageAttachment, OperationIntent, QueuedOperation, Session, UiMode } from "../../shared/types.js";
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
import type { SettingsCategoryId, SettingsDraftPatch, SettingsViewSnapshot } from "../SettingsManager.js";
import type { FileReviewViewState } from "../diff-rows.js";
import type { TranscriptExpansionLevel } from "../../ui/features/transcript-projection.js";
import { CompletionNotifier } from "../../core/completion-events.js";
import type { DockPanelKind } from "../BottomPanel.js";

export type PromptHistoryEntry = { text: string; attachments?: ImageAttachment[] };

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
  const [draftAttachments, setDraftAttachments] = useState<ImageAttachment[]>([]);
  const draftAttachmentsRef = useRef<ImageAttachment[]>(draftAttachments);
  draftAttachmentsRef.current = draftAttachments;
  const sessionAttachments = useRef(new Map<string, ImageAttachment[]>());
  const nextImageSeq = useRef(new Map<string, number>());
  const draftVersion = useRef(0);
  const [attachmentsFocused, setAttachmentsFocused] = useState(false);
  const [attachmentIndex, setAttachmentIndex] = useState(0);
  const [previewAttachment, setPreviewAttachment] = useState<ImageAttachment | undefined>(undefined);
  const [history, setHistory] = useState<PromptHistoryEntry[]>([]);
  const [expansionLevel, setExpansionLevel] = useState<TranscriptExpansionLevel>(0);
  const outputsExpanded = expansionLevel === 2;
  const expandAllGroups = expansionLevel >= 1;
  const setOutputsExpanded: Dispatch<SetStateAction<boolean>> = value => {
    setExpansionLevel(prev => {
      const next = typeof value === "function" ? value(prev === 2) : value;
      return next ? 2 : 0;
    });
  };
  const [diffOpen, setDiffOpen] = useState(false);
  const fileReviewBySession = useRef(new Map<string, FileReviewViewState>());
  const [planReaderTarget, setPlanReaderTarget] = useState<{ path?: string; fallback?: string; sessionId?: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState<SettingsCategoryId>("appearance");
  const settingsSnapshotRef = useRef<SettingsViewSnapshot | undefined>(undefined);
  const settingsReturnPendingRef = useRef(false);
  const settingsPatchRef = useRef<SettingsDraftPatch | undefined>(undefined);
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
  const [pendingMcpConsent, setPendingMcpConsent] = useState<McpConsentCandidate[]>([]);
  const dismissedMcpConsentKeys = useRef(new Set<string>());
  const mcpVerifications = useRef(new Map<string, McpVerificationState>());
  const [approval, setApproval] = useState<Extract<Progress, { kind: "approval" }>>();
  const [approvalDetailsOffset, setApprovalDetailsOffset] = useState(0);
  const [approvalSelectedIndex, setApprovalSelectedIndex] = useState(-1);
  useEffect(() => {
    setApprovalDetailsOffset(0);
    setApprovalSelectedIndex(safeDefaultApprovalOptionIndex(approval?.options));
  }, [approval?.id]);
  const [question, setQuestion] = useState<PendingQuestion>();
  const [pendingRevision, setPendingRevision] = useState(0);
  const runTurnRef = useRef<((text: string, turnSession: Session, turnConfig: Config, intent?: OperationIntent, displayPrompt?: string, automaticRetry?: boolean, operation?: QueuedOperation, alreadyClaimed?: boolean, attachments?: readonly ImageAttachment[]) => Promise<boolean>) | undefined>(undefined);
  const [approvalMenu, setApprovalMenu] = useState(false);
  const [approvalMenuStep, setApprovalMenuStep] = useState<ApprovalMenuStep>("scope");
  const [usageMenu, setUsageMenu] = useState(false);
  const [usageMenuTab, setUsageMenuTab] = useState<"quota" | "accounting">("quota");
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
  const [contextOpen, setContextOpen] = useState(false);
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
  const [editingQueueItem, setEditingQueueItem] = useState<{ sessionId: string; operationId: string; originalDraft: string; originalAttachments?: ImageAttachment[] } | undefined>(undefined);
  const editingQueueItemRef = useRef(editingQueueItem);
  editingQueueItemRef.current = editingQueueItem;
  const [transcriptFocused, setTranscriptFocused] = useState(false);
  const [inlineArtifactFocused, setInlineArtifactFocused] = useState(false);
  const [inlineArtifactIndex, setInlineArtifactIndex] = useState(0);
  const [inlineArtifactActionIndex, setInlineArtifactActionIndex] = useState(0);
  const [noticeView, setNoticeView] = useState<{ notice?: TransientNotice; queueCount: number }>({ queueCount: 0 });
  const liveNotice = noticeView.notice;
  const noticeQueueCount = noticeView.queueCount;
  const noticesRef = useRef<TransientNotice[]>([]);
  const notifyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notifyTimerNoticeId = useRef<number | undefined>(undefined);
  const nextNoticeId = useRef(1);
  const pickVisible = (list: readonly TransientNotice[], sid: string | undefined) => {
    const eligible = list.filter(item => !item.sessionId || item.sessionId === sid);
    if (!eligible.length) return { notice: undefined, queueCount: 0 };
    const head = eligible.find(item => item.persistent) ?? eligible[0]!;
    return { notice: head, queueCount: Math.max(0, eligible.length - 1) };
  };
  const syncVisibleNotice = useCallback((sidOverride?: string, durationOverride?: number, resetTimer = false) => {
    const sid = sidOverride ?? sessionRef.current?.id ?? activeSessionId.current;
    const picked = pickVisible(noticesRef.current, sid);
    setNoticeView(prev => {
      if (prev.notice?.id === picked.notice?.id && prev.notice?.count === picked.notice?.count && prev.notice?.text === picked.notice?.text && prev.queueCount === picked.queueCount) {
        return prev;
      }
      return picked;
    });
    const head = picked.notice;
    if (!head || head.persistent) {
      if (notifyTimer.current) {
        clearTimeout(notifyTimer.current);
        notifyTimer.current = undefined;
        notifyTimerNoticeId.current = undefined;
      }
      return;
    }
    if (resetTimer || notifyTimerNoticeId.current !== head.id || !notifyTimer.current) {
      if (notifyTimer.current) clearTimeout(notifyTimer.current);
      notifyTimerNoticeId.current = head.id;
      const ms = durationOverride ?? defaultNoticeDurationMs(head.severity);
      notifyTimer.current = setTimeout(() => {
        notifyTimer.current = undefined;
        notifyTimerNoticeId.current = undefined;
        noticesRef.current = noticesRef.current.filter(item => item.id !== head.id);
        syncVisibleNotice();
      }, ms);
    }
  }, []);
  const setLiveNotice = useCallback((action: SetStateAction<TransientNotice | undefined>) => {
    const sid = sessionRef.current?.id ?? activeSessionId.current;
    const current = pickVisible(noticesRef.current, sid).notice;
    const next = typeof action === "function" ? action(current) : action;
    if (!next) {
      if (current) noticesRef.current = noticesRef.current.filter(item => item.id !== current.id);
    } else {
      noticesRef.current = [next, ...noticesRef.current.filter(item => item.id !== next.id)];
    }
    syncVisibleNotice(sid, undefined, true);
  }, [syncVisibleNotice]);
  const dismissNotice = useCallback((sidOverride?: string) => {
    const sid = sidOverride ?? sessionRef.current?.id ?? activeSessionId.current;
    const current = pickVisible(noticesRef.current, sid).notice;
    if (!current) return;
    noticesRef.current = noticesRef.current.filter(item => item.id !== current.id);
    syncVisibleNotice(sid, undefined, true);
  }, [syncVisibleNotice]);
  const notify = useCallback((severity: TransientNotice["severity"], text: string, sessionId?: string, options?: NotifyOptions) => {
    const key = options?.dedupeKey ?? `${sessionId ?? ""}:${severity}:${text}`;
    const persistent = options?.persistent ?? (severity === "error" && options?.durationMs === undefined);
    const list = noticesRef.current;
    const existing = list.find(item => (item.dedupeKey ?? `${item.sessionId ?? ""}:${item.severity}:${item.text}`) === key);
    if (existing) {
      const updated: TransientNotice = { ...existing, text, persistent, count: (existing.count ?? 1) + 1 };
      noticesRef.current = list.map(item => (item.id === existing.id ? updated : item));
      syncVisibleNotice(undefined, options?.durationMs, true);
      return;
    }
    // Newer transient feedback replaces an older non-persistent toast for the same scope immediately.
    const nextList = persistent
      ? [...list]
      : list.filter(item => !(item.sessionId === sessionId && !item.persistent));
    const nextNotice: TransientNotice = {
      id: nextNoticeId.current++,
      severity,
      text,
      sessionId,
      dedupeKey: key,
      count: 1,
      persistent,
    };
    nextList.push(nextNotice);
    // Bound per-scope queue size (max 5) and overall storage (max 15).
    const sameScope = nextList.filter(item => item.sessionId === sessionId);
    if (sameScope.length > MAX_TRANSIENT_NOTICE_QUEUE) {
      const victim = sameScope.find(item => !item.persistent) ?? sameScope[0]!;
      const dropIdx = nextList.indexOf(victim);
      if (dropIdx >= 0) nextList.splice(dropIdx, 1);
    }
    while (nextList.length > 15) {
      const dropIdx = nextList.findIndex(item => !item.persistent);
      nextList.splice(dropIdx >= 0 ? dropIdx : 0, 1);
    }
    noticesRef.current = nextList;
    syncVisibleNotice(undefined, options?.durationMs, nextNotice.id === pickVisible(nextList, sessionRef.current?.id ?? activeSessionId.current).notice?.id);
  }, [syncVisibleNotice]);
  useEffect(() => {
    syncVisibleNotice(session?.id);
  }, [session?.id, syncVisibleNotice]);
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
    status, setStatus, runningIds, setRunningIds, draft, setDraft,
    draftAttachments, setDraftAttachments, draftAttachmentsRef, sessionAttachments, nextImageSeq, draftVersion,
    attachmentsFocused, setAttachmentsFocused, attachmentIndex, setAttachmentIndex,
    previewAttachment, setPreviewAttachment,
    history, setHistory,
    expansionLevel, setExpansionLevel, expandAllGroups, outputsExpanded, setOutputsExpanded, diffOpen, setDiffOpen, fileReviewBySession, planReaderTarget, setPlanReaderTarget,
    settingsOpen, setSettingsOpen, settingsCategory, setSettingsCategory,
    settingsSnapshotRef, settingsReturnPendingRef, settingsPatchRef, modelsOpen, setModelsOpen,
    themeOpen, setThemeOpen, mcpOpen,
    setMcpOpen, agentsOpen, setAgentsOpen, historyChanging, setHistoryChanging, historyBusy, transcriptRevision,
    memoryOpen, setMemoryOpen, rulesOpen, setRulesOpen,
    setTranscriptRevision, lineRevision, lineChangedFrom, showHeader, setShowHeader, selection, setSelection,
    shellMode, setShellMode, shellJobs,
    setShellJobs, processes, setProcesses, liveUsage, setLiveUsage,
    liveAuthBySession, setLiveAuthBySession, connectionBySession, setConnectionBySession, sessionMcpBySession, setSessionMcpBySession, mcpVerifications,
    pendingMcpConsent, setPendingMcpConsent, dismissedMcpConsentKeys,
    approval, setApproval, approvalDetailsOffset, setApprovalDetailsOffset, approvalSelectedIndex, setApprovalSelectedIndex, question, setQuestion, pendingRevision,
    setPendingRevision, runTurnRef, approvalMenu, setApprovalMenu, approvalMenuStep, setApprovalMenuStep, usageMenu, setUsageMenu, usageMenuTab, setUsageMenuTab,
    vexState, setVexState, resumeMenu, setResumeMenu, convoMenu,
    setConvoMenu, queueMenu, setQueueMenu, resumeChoices, setResumeChoices,
    resumeProcessIds, setResumeProcessIds, missingProjectPaths, setMissingProjectPaths, nextId,
    turnSequence, jobs, queueSaves, setQueueVersion, activeSessionId,
    sessionLines, lineSourceIndexes, hydratedTranscripts, lastReasoningTokens, sessionDrafts, preSessionLines, sessionStatuses, questionAnsweredAt,
    unreadCompletions, pendingApprovals, pendingQuestions, titleAborts,
    shells, shellDirectories, lastInterruptAt, switchingSession, staticHistory, busy,
    showConversationsTab, setShowConversationsTab, helpOpen, setHelpOpen, contextOpen, setContextOpen,
    inlineDetailsOpen, setInlineDetailsOpen, liveStatusExpanded, setLiveStatusExpanded, liveStatusFocused, setLiveStatusFocused, liveStatusTaskKey, setLiveStatusTaskKey,
    dockPanel, setDockPanel, dockTaskIndex, setDockTaskIndex, dockQueueIndex, setDockQueueIndex,
    dockQueueOpId, setDockQueueOpId, queueMenuOpId, setQueueMenuOpId,
    compactDockOpen, setCompactDockOpen, editingQueueItem, setEditingQueueItem, editingQueueItemRef, transcriptFocused, setTranscriptFocused,
    inlineArtifactFocused, setInlineArtifactFocused, inlineArtifactIndex, setInlineArtifactIndex,
    inlineArtifactActionIndex, setInlineArtifactActionIndex,
    liveNotice, setLiveNotice, noticeQueueCount, dismissNotice, notify, sessionViewports, setViewportRevision, systemDedupeKeys, completionNotifier,
    composerCursorRef,
  };
}

export type AppState = ReturnType<typeof useAppState>;
