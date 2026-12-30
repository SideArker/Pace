import { foregroundPanel, consumePanelInput } from "./foreground-panel.js";
import { nextExpansionLevel, type TranscriptExpansionLevel } from "../ui/features/transcript-projection.js";
import { matchesKeybinding, useScopedInput, type ScopedKey } from "../ui/input/index.js";
import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ArtifactActionKind } from "../core/system/artifacts.js";
import type { Progress } from "../core/agent.js";
import type { Route, Session } from "../shared/types.js";
import type { ApprovalMenuItem, ApprovalMenuStep } from "./approval-menu.js";
import { PaceStore, rewindConversation, deleteConversationTurn } from "../core/sessions.js";
import type { PromptQueue } from "../core/prompt-queue.js";
import type { DockPanelKind } from "./BottomPanel.js";
import { isAltDeleteKey, isSteerShortcut } from "./Composer.js";
import { queuedOperationBlockReason, queuedOperationDeleteBlockReason } from "./queue-steering.js";
import type { Line } from "./Transcript.js";
import type { PendingApproval, PendingQuestion, TurnJob } from "./turn-runner.js";
import type { ConversationChoice } from "./conversation-menu-utils.js";

const DOUBLE_ESCAPE_MS = 750;

export function isSecondEscape(previous: { sessionId: string; at: number } | undefined, sessionId: string, now: number): boolean {
  return !!previous && previous.sessionId === sessionId && now - previous.at >= 0 && now - previous.at <= DOUBLE_ESCAPE_MS;
}

export function useAppInput(options: {
  foreground?: ReturnType<typeof foregroundPanel>;
  inputConsumed?: { current: boolean };
  historyBusy?: MutableRefObject<boolean>;
  interrupt: () => void;
  cancelRetry: () => void;
  pickerFocused: boolean;
  setPickerFocused: Dispatch<SetStateAction<boolean>>;
  pickerIndex: number;
  setPickerIndex: Dispatch<SetStateAction<number>>;
  setPickerSelectedId?: Dispatch<SetStateAction<string | undefined>>;
  openSessions: Session[];
  pickerChoices?: readonly ConversationChoice[];
  activateSession: (session: Session) => Promise<void>;
  approval: Extract<Progress, { kind: "approval" }> | undefined;
  setApprovalDetailsOffset: Dispatch<SetStateAction<number>>;
  approvalSelectedIndex?: number;
  setApprovalSelectedIndex?: Dispatch<SetStateAction<number>>;
  question: PendingQuestion | undefined;
  focusPicker: (allowReview?: boolean) => boolean;
  pendingApprovals: MutableRefObject<Map<string, PendingApproval>>;
  activeSessionId: MutableRefObject<string | undefined>;
  jobs: MutableRefObject<Map<string, TurnJob>>;
  outputsExpanded: boolean;
  setOutputsExpanded: Dispatch<SetStateAction<boolean>>;
  setExpansionLevel?: Dispatch<SetStateAction<TranscriptExpansionLevel>>;
  redrawTranscript: () => void;
  modelMenu: "models" | "efforts" | "functions" | undefined;
  approvalMenu: boolean;
  setApprovalMenu: Dispatch<SetStateAction<boolean>>;
  approvalMenuStep: ApprovalMenuStep;
  setApprovalMenuStep: Dispatch<SetStateAction<ApprovalMenuStep>>;
  approvalMenuItems: readonly ApprovalMenuItem[];
  selectApprovalMenuItem: (item: ApprovalMenuItem) => Promise<void>;
  usageMenu?: boolean;
  setUsageMenu?: Dispatch<SetStateAction<boolean>>;
  usageMenuTab?: "quota" | "accounting";
  setUsageMenuTab?: Dispatch<SetStateAction<"quota" | "accounting">>;
  usageMenuLength?: number;
  selectUsageMenuItem?: (index: number) => Promise<void>;
  manualMenu?: boolean;
  setManualMenu?: Dispatch<SetStateAction<boolean>>;
  manualRoutes?: Route[];
  selectManualRoute?: (route: Route | string) => Promise<void>;
  manualOptions?: string[];
  selectManualOption?: (index: number) => void;
  setModelMenu: Dispatch<SetStateAction<"models" | "efforts" | "functions" | undefined>>;
  nativeModes?: { id: string }[];
  selectNativeMode?: (id: string) => Promise<void>;
  menuModels: string[];
  menuEfforts: readonly string[];
  menuIndex: number;
  setMenuIndex: Dispatch<SetStateAction<number>>;
  setMenuModel: Dispatch<SetStateAction<string>>;
  toggleModel: (name: string) => void;
  toggleEffort: (effort: string) => void;
  resumeMenu: boolean;
  setResumeMenu: Dispatch<SetStateAction<boolean>>;
  resumeChoices: Session[];
  missingProjectPaths: string[];
  add: (role: Line["role"], text: string) => void;
  convoMenu: boolean;
  setConvoMenu: Dispatch<SetStateAction<boolean>>;
  session: Session | undefined;
  store: PaceStore;
  setSession: Dispatch<SetStateAction<Session | undefined>>;
  renderSessionTurns: (session: Session) => void;
  draft?: string;
  setDraft: Dispatch<SetStateAction<string>>;
  setHistory: Dispatch<SetStateAction<Array<{ text: string; attachments?: import("../shared/types.js").ImageAttachment[] }>>>;
  shellMode?: boolean;
  queueMenu?: boolean;
  setQueueMenu?: Dispatch<SetStateAction<boolean>>;
  promptQueue?: MutableRefObject<PromptQueue>;
  setQueueVersion?: Dispatch<SetStateAction<number>>;
  onQueueSteer?: (sessionId: string, targetIdOrIndex: string | number) => void;
  onTogglePlan?: () => void;
  onExecutePlan?: () => void;
  onOpenPlanReader?: () => void;
  onApplyVerification?: () => void;
  onToggleHelp?: () => void;
  onToggleContext?: () => void;
  onOpenInlineDetails?: () => void;
  liveStatusExpanded?: boolean;
  liveStatusFocused?: boolean;
  isLiveStatusVisible?: () => boolean;
  onCloseLiveStatus?: () => void;
  onBlurLiveStatus?: () => void;
  onNavigateLiveStatus?: (delta: -1 | 1) => void;
  onStopShellJob?: () => boolean;
  onCycleDockMode?: () => void;
  onDismissNotice?: () => void;
  notify?: (severity: "info" | "success" | "warning" | "error", text: string, sessionId?: string) => void;
  inlineArtifactFocused?: boolean;
  onCloseInlineArtifacts?: () => void;
  onNavigateInlineArtifact?: (delta: -1 | 1) => void;
  onNavigateInlineArtifactAction?: (delta: -1 | 1) => void;
  onTriggerInlineArtifactAction?: (explicit?: ArtifactActionKind) => boolean;
  inlineMode?: boolean;
  diffOpen?: boolean;
  modalOpen?: boolean;
  pickerSearch?: string;
  setPickerSearch?: Dispatch<SetStateAction<string>>;
  dockPanels?: readonly DockPanelKind[];
  dockPanel?: DockPanelKind;
  setDockPanel?: Dispatch<SetStateAction<DockPanelKind>>;
  dockTaskIndex?: number;
  setDockTaskIndex?: Dispatch<SetStateAction<number>>;
  tasksCount?: number;
  dockQueueIndex?: number;
  setDockQueueIndex?: Dispatch<SetStateAction<number>>;
  queuedCount?: number;
  resolvedQueueMenuIndex?: number;
  setDockQueueOpId?: Dispatch<SetStateAction<string | undefined>>;
  setQueueMenuOpId?: Dispatch<SetStateAction<string | undefined>>;
  compactDockOpen?: DockPanelKind;
  setCompactDockOpen?: Dispatch<SetStateAction<DockPanelKind | undefined>>;
  onOpenQueueFromDock?: (index: number) => void;
  onOpenUsageFromDock?: () => void;
  editingQueueItem?: { sessionId: string; operationId: string; originalDraft: string; originalAttachments?: import("../shared/types.js").ImageAttachment[] };
  setEditingQueueItem?: Dispatch<SetStateAction<{ sessionId: string; operationId: string; originalDraft: string; originalAttachments?: import("../shared/types.js").ImageAttachment[] } | undefined>>;
  draftAttachments?: readonly import("../shared/types.js").ImageAttachment[];
  setDraftAttachments?: Dispatch<SetStateAction<import("../shared/types.js").ImageAttachment[]>>;
  sessionAttachments?: MutableRefObject<Map<string, import("../shared/types.js").ImageAttachment[]>>;
  draftAttachmentsRef?: MutableRefObject<import("../shared/types.js").ImageAttachment[]>;
  setAttachmentsFocused?: Dispatch<SetStateAction<boolean>>;
  draftVersion?: MutableRefObject<number>;
}) {
  const {
    interrupt, cancelRetry, pickerFocused, setPickerFocused, pickerIndex, setPickerIndex,
    openSessions, activateSession, approval, setApprovalDetailsOffset, question, focusPicker, pendingApprovals,
    activeSessionId, jobs, setOutputsExpanded, redrawTranscript,
    modelMenu, setModelMenu, approvalMenu, setApprovalMenu, approvalMenuStep, setApprovalMenuStep, approvalMenuItems, selectApprovalMenuItem,
    usageMenu, setUsageMenu, usageMenuLength, selectUsageMenuItem,
    manualMenu, setManualMenu, manualRoutes, selectManualRoute, manualOptions, selectManualOption,
    menuModels, menuEfforts, menuIndex,
    setMenuIndex, setMenuModel, toggleModel, toggleEffort, resumeMenu,
    setResumeMenu, resumeChoices, missingProjectPaths, add, convoMenu,
    setConvoMenu, session, store, setSession, renderSessionTurns, draft, setDraft,
    setHistory, queueMenu, setQueueMenu, promptQueue, setQueueVersion,
    onTogglePlan, onExecutePlan, onOpenPlanReader, onApplyVerification, diffOpen, pickerSearch, setPickerSearch,
  } = options;
  const lastEscape = useRef<{ sessionId: string; at: number } | undefined>(undefined);
  const escapeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const approvalOptionDigits = useRef("");
  const approvalOptionSessionId = useRef<string | undefined>(undefined);
  const approvalOptionRequestId = useRef<string | undefined>(undefined);
  const [cancelArmed, setCancelArmed] = useState(false);
  const clearApprovalOptionSelection = () => {
    approvalOptionDigits.current = "";
    approvalOptionSessionId.current = undefined;
    approvalOptionRequestId.current = undefined;
  };
  const clearEscape = () => {
    lastEscape.current = undefined;
    if (escapeTimer.current) clearTimeout(escapeTimer.current);
    escapeTimer.current = undefined;
    setCancelArmed(false);
  };
  useEffect(() => () => {
    if (escapeTimer.current) clearTimeout(escapeTimer.current);
  }, []);
  useEffect(() => {
    clearApprovalOptionSelection();
  }, [approval?.id, activeSessionId.current]);
  const handleCancelEscape = () => {
    const id = activeSessionId.current;
    if (id && !jobs.current.has(id) && !approval && !question && session?.deferredTurn) {
      cancelRetry();
      return true;
    }
    if (id && jobs.current.get(id)?.automaticRetry) {
      interrupt();
      return true;
    }
    if (!(id && jobs.current.has(id)) && !approval && !question) return false;
    const sessionId = id ?? "";
    const now = Date.now();
    if (isSecondEscape(lastEscape.current, sessionId, now)) {
      clearEscape();
      interrupt();
    } else {
      clearEscape();
      lastEscape.current = { sessionId, at: now };
      setCancelArmed(true);
      escapeTimer.current = setTimeout(clearEscape, DOUBLE_ESCAPE_MS);
    }
    return true;
  };
  const showTransient = (severity: "info" | "success" | "warning" | "error", text: string, sid?: string) => {
    if (options.notify) options.notify(severity, text, sid ?? activeSessionId.current);
    else add(severity === "error" ? "error" : "info", text);
  };
  const historyWrite = useRef(false);
  useScopedInput((input, key: ScopedKey) => {
    if (options.inputConsumed?.current) return;
    if (options.onToggleHelp && matchesKeybinding("help.toggle", input, key)) {
      consumePanelInput(options.inputConsumed);
      clearEscape();
      options.onToggleHelp();
      return true;
    }
    if (options.onToggleContext && matchesKeybinding("context.inspect", input, key)) {
      consumePanelInput(options.inputConsumed);
      clearEscape();
      options.onToggleContext();
      return true;
    }
    if (diffOpen || options.modalOpen) return;
    const foreground = options.foreground ?? foregroundPanel(options);
    const activeQuestionItem = question?.draft ? question.questions[question.draft.index] : undefined;
    const questionInNote = foreground === "question" && !!activeQuestionItem?.noteField && question?.draft?.items[activeQuestionItem.id]?.focusArea === "note";
    if (!["passive", "search", "question"].includes(foreground) || (foreground === "question" && ((key.escape && !questionInNote) || (key.shift && key.tab)))) consumePanelInput(options.inputConsumed);
    if (!key.escape) clearEscape();
    else if (pickerFocused || modelMenu || approvalMenu || usageMenu || resumeMenu || convoMenu || queueMenu || manualMenu) clearEscape();
    if (matchesKeybinding("app.interrupt", input, key)) {
      if (options.editingQueueItem && options.editingQueueItem.sessionId === activeSessionId.current) {
        const restoredAttachments = options.editingQueueItem.originalAttachments?.map(att => ({ ...att })) ?? [];
        setDraft(options.editingQueueItem.originalDraft);
        if (options.draftAttachmentsRef) options.draftAttachmentsRef.current = restoredAttachments;
        options.setDraftAttachments?.(restoredAttachments);
        if (options.sessionAttachments) {
          if (restoredAttachments.length) options.sessionAttachments.current.set(options.editingQueueItem.sessionId, restoredAttachments);
          else options.sessionAttachments.current.delete(options.editingQueueItem.sessionId);
        }
        options.setAttachmentsFocused?.(false);
        if (options.draftVersion) options.draftVersion.current += 1;
        options.setEditingQueueItem?.(undefined);
        showTransient("info", "Cancelled queued edit; original item preserved.");
        return true;
      }
      if (draft || (!options.shellMode && options.draftAttachments?.length)) {
        setDraft("");
        if (!options.shellMode && options.draftAttachments?.length) {
          if (options.draftAttachmentsRef) options.draftAttachmentsRef.current = [];
          options.setDraftAttachments?.([]);
          if (session?.id) options.sessionAttachments?.current.delete(session.id);
          options.setAttachmentsFocused?.(false);
        }
        if (options.draftVersion) options.draftVersion.current += 1;
        return true;
      }
      interrupt();
      return true;
    }
    if (["question", "approval", "picker", "resume"].includes(foreground) && matchesKeybinding("transcript.toggleOutputs", input, key)) return true;
    if (matchesKeybinding("transcript.inlineDetails", input, key)) {
      consumePanelInput(options.inputConsumed);
      options.onOpenInlineDetails?.();
      return true;
    }
    if (matchesKeybinding("status.stopShell", input, key)) {
      if (options.liveStatusExpanded && options.liveStatusFocused && (options.isLiveStatusVisible?.() ?? true)) {
        consumePanelInput(options.inputConsumed);
        options.onStopShellJob?.();
        return true;
      }
      return false;
    }
    if (matchesKeybinding("notice.dismiss", input, key)) {
      if (options.onDismissNotice) {
        consumePanelInput(options.inputConsumed);
        options.onDismissNotice();
        return true;
      }
      return false;
    }
    if (matchesKeybinding("dock.cycleMode", input, key)) {
      consumePanelInput(options.inputConsumed);
      options.onCycleDockMode?.();
      return true;
    }
    if (matchesKeybinding("transcript.toggleOutputs", input, key)) {
      if (options.inlineMode !== false) redrawTranscript();
      if (options.setExpansionLevel) options.setExpansionLevel(nextExpansionLevel);
      else setOutputsExpanded(value => !value);
      return true;
    }
    if (options.inlineArtifactFocused && !pickerFocused && !approval && !question && !modelMenu && !approvalMenu && !usageMenu && !manualMenu && !resumeMenu && !convoMenu && !queueMenu) {
      if (key.escape || key.tab) {
        options.onCloseInlineArtifacts?.();
        return true;
      }
      if (key.upArrow || key.downArrow) {
        options.onNavigateInlineArtifact?.(key.upArrow ? -1 : 1);
        return true;
      }
      if (key.leftArrow || key.rightArrow) {
        options.onNavigateInlineArtifactAction?.(key.leftArrow ? -1 : 1);
        return true;
      }
      if (key.return || input === " ") {
        options.onTriggerInlineArtifactAction?.();
        return true;
      }
      if (!key.ctrl && !key.meta) {
        const quick: Record<string, ArtifactActionKind> = { v: "view", r: "review", e: "execute", o: "open" };
        const action = quick[input.toLowerCase()];
        if (action) {
          options.onTriggerInlineArtifactAction?.(action);
          return true;
        }
      }
      return true;
    }
    if (options.liveStatusExpanded && options.liveStatusFocused && (options.isLiveStatusVisible?.() ?? true) && !pickerFocused && !approval && !question && !modelMenu && !approvalMenu && !usageMenu && !manualMenu && !resumeMenu && !convoMenu && !queueMenu) {
      if (key.escape) {
        options.onCloseLiveStatus?.();
        return true;
      }
      if (key.tab) {
        options.onBlurLiveStatus?.();
        return true;
      }
      if (key.upArrow || key.downArrow) {
        options.onNavigateLiveStatus?.(key.upArrow ? -1 : 1);
        return true;
      }
      return false;
    }
    if (pickerFocused) {
      const dockPanels = options.dockPanels?.length ? options.dockPanels : (["conversations"] as DockPanelKind[]);
      const activeDock = options.dockPanel && dockPanels.includes(options.dockPanel) ? options.dockPanel : dockPanels[0]!;
      const query = (pickerSearch ?? "").trim().toLowerCase();
      const choices = options.pickerChoices ?? openSessions.map(session => ({
        id: session.id, title: session.title, prompt: session.turns[0]?.prompt ?? "", projectPath: session.projectPath,
        sectionTitle: undefined,
      }));
      const effectiveSessions = choices
        .filter(choice => !query || [choice.title, choice.prompt, choice.id, choice.projectPath, choice.sectionTitle]
          .some(value => value?.toLowerCase().includes(query)))
        .map(choice => openSessions.find(session => session.id === choice.id))
        .filter((session): session is Session => !!session);

      if (key.escape) {
        if (options.compactDockOpen) {
          options.setCompactDockOpen?.(undefined);
        } else if (pickerSearch && activeDock === "conversations") {
          setPickerSearch?.("");
          setPickerIndex(0);
        } else {
          setPickerFocused(false);
        }
      } else if (matchesKeybinding("dock.back", input, key)) {
        options.setCompactDockOpen?.(undefined);
        setPickerFocused(false);
      } else if (!pickerSearch && dockPanels.length > 1 && matchesKeybinding("dock.switchPanel", input, key)) {
        const currentIndex = dockPanels.indexOf(activeDock);
        const delta = key.leftArrow ? -1 : 1;
        const nextPanel = dockPanels[(currentIndex + delta + dockPanels.length) % dockPanels.length]!;
        options.setCompactDockOpen?.(undefined);
        options.setDockPanel?.(nextPanel);
        if (nextPanel === "queue") {
          const ops = session ? promptQueue?.current.operations(session.id) ?? [] : [];
          const idx = Math.max(0, Math.min(options.dockQueueIndex ?? 0, Math.max(0, ops.length - 1)));
          options.setDockQueueOpId?.(ops[idx]?.id);
        }
      } else if (activeDock === "tasks") {
        const maxTasks = Math.max(1, options.tasksCount ?? 1);
        if (matchesKeybinding("dock.prev", input, key)) {
          options.setDockTaskIndex?.(value => (value - 1 + maxTasks) % maxTasks);
        } else if (matchesKeybinding("dock.next", input, key)) {
          options.setDockTaskIndex?.(value => (value + 1) % maxTasks);
        } else if (matchesKeybinding("dock.select", input, key)) {
          options.setCompactDockOpen?.(prev => (prev === "tasks" ? undefined : "tasks"));
        }
      } else if (activeDock === "queue") {
        const ops = session ? promptQueue?.current.operations(session.id) ?? [] : [];
        const queueLen = ops.length || options.queuedCount || 0;
        const maxQueue = Math.max(1, queueLen);
        const currentDockQueueIndex = queueLen > 0
          ? Math.max(0, Math.min(options.dockQueueIndex ?? 0, queueLen - 1))
          : (options.dockQueueIndex ?? 0);
        if (matchesKeybinding("dock.prev", input, key)) {
          const nextIdx = (currentDockQueueIndex - 1 + maxQueue) % maxQueue;
          options.setDockQueueIndex?.(nextIdx);
          options.setDockQueueOpId?.(ops[nextIdx]?.id);
        } else if (matchesKeybinding("dock.next", input, key)) {
          const nextIdx = (currentDockQueueIndex + 1) % maxQueue;
          options.setDockQueueIndex?.(nextIdx);
          options.setDockQueueOpId?.(ops[nextIdx]?.id);
        } else if (matchesKeybinding("dock.select", input, key)) {
          options.onOpenQueueFromDock?.(currentDockQueueIndex);
        }
      } else if (activeDock === "usage") {
        if (matchesKeybinding("dock.select", input, key)) {
          options.onOpenUsageFromDock?.();
        }
      } else if (matchesKeybinding("dock.prev", input, key)) {
        if (pickerIndex === 0) setPickerFocused(false);
        else {
          const nextIdx = pickerIndex - 1;
          setPickerIndex(nextIdx);
          options.setPickerSelectedId?.(effectiveSessions[nextIdx]?.id);
        }
      } else if (matchesKeybinding("dock.next", input, key)) {
        const maxLen = effectiveSessions.length || 1;
        const nextIdx = (pickerIndex + 1) % maxLen;
        setPickerIndex(nextIdx);
        options.setPickerSelectedId?.(effectiveSessions[nextIdx]?.id);
      } else if (matchesKeybinding("dock.select", input, key)) {
        const chosen = effectiveSessions[pickerIndex];
        options.setCompactDockOpen?.(undefined);
        setPickerFocused(false);
        setPickerSearch?.("");
        if (chosen && missingProjectPaths.includes(chosen.projectPath))
          add("error", `Project folder is missing: ${chosen.projectPath}. Restore it here or run pace reconnect "${chosen.projectPath}" "<new path>" in a terminal, then reopen the conversation picker.`);
        else if (chosen && chosen.id !== activeSessionId.current) void activateSession(chosen);
      } else if (key.backspace || key.delete) {
        setPickerSearch?.(s => s.slice(0, -1));
        setPickerIndex(0);
        options.setPickerSelectedId?.(undefined);
      } else if (input && !key.ctrl && !key.meta && !key.pageUp && !key.pageDown && !key.f1 && !key.f6 && !key.fn) {
        setPickerSearch?.(s => s + input);
        setPickerIndex(0);
        options.setPickerSelectedId?.(undefined);
      }
      return true;
    }
    if (approval) {
      if (matchesKeybinding("review.switchApproval", input, key) && focusPicker(true)) {
        clearApprovalOptionSelection();
        return true;
      }
      const ownerSessionId = activeSessionId.current;
      const pending = ownerSessionId ? pendingApprovals.current.get(ownerSessionId) : undefined;
      const respondToDisplayed = (response: Parameters<NonNullable<typeof pending>["respond"]>[0] | "accept" | "decline") => {
        if (ownerSessionId && pending && pending.id === approval.id) pending.respond(response);
      };
      if (key.pageUp || key.pageDown) {
        clearApprovalOptionSelection();
        const step = 5;
        setApprovalDetailsOffset(offset => Math.max(0, offset + (key.pageUp ? -step : step)));
      } else if (approval.options) {
        if (key.upArrow || key.downArrow) {
          clearApprovalOptionSelection();
          const count = approval.options.length;
          if (count > 0 && options.setApprovalSelectedIndex) {
            options.setApprovalSelectedIndex(prev => {
              const base = prev < 0 ? (key.upArrow ? 0 : -1) : prev;
              return (base + (key.upArrow ? -1 : 1) + count) % count;
            });
          }
        } else if (/^\d+$/.test(input)) {
          if (approvalOptionSessionId.current !== ownerSessionId || approvalOptionRequestId.current !== approval.id)
            clearApprovalOptionSelection();
          approvalOptionSessionId.current = ownerSessionId;
          approvalOptionRequestId.current = approval.id;
          approvalOptionDigits.current += input;
          const typedIndex = Number(approvalOptionDigits.current) - 1;
          if (typedIndex >= 0 && typedIndex < approval.options.length) {
            options.setApprovalSelectedIndex?.(typedIndex);
          }
        } else if (key.return) {
          const hasDigits = approvalOptionDigits.current.length > 0;
          const digitSessionId = approvalOptionSessionId.current;
          const digitRequestId = approvalOptionRequestId.current;
          const chosenIndex = hasDigits
            ? (digitSessionId === ownerSessionId && digitRequestId === approval.id ? Number(approvalOptionDigits.current) - 1 : -1)
            : (options.approvalSelectedIndex ?? -1);
          const selected = chosenIndex >= 0 ? approval.options[chosenIndex] : undefined;
          const current = ownerSessionId ? pendingApprovals.current.get(ownerSessionId) : undefined;
          if (selected && current?.id === approval.id)
            current.respond({ outcome: "selected", optionId: selected.optionId });
          clearApprovalOptionSelection();
        } else if (matchesKeybinding("review.decline", input, key)) {
          clearApprovalOptionSelection();
          respondToDisplayed({ outcome: "cancelled" });
        } else if (key.backspace || key.delete) {
          approvalOptionDigits.current = approvalOptionDigits.current.slice(0, -1);
          if (!approvalOptionDigits.current) clearApprovalOptionSelection();
        } else if (key.escape) {
          clearApprovalOptionSelection();
          handleCancelEscape();
        } else if (input) {
          clearApprovalOptionSelection();
        }
      } else if (key.upArrow || key.downArrow) {
        setApprovalDetailsOffset(offset => Math.max(0, offset + (key.upArrow ? -1 : 1)));
      } else if (matchesKeybinding("review.approve", input, key)) respondToDisplayed("accept");
      else if (matchesKeybinding("review.decline", input, key)) respondToDisplayed("decline");
      else if (key.escape) handleCancelEscape();
      return true;
    }
    if (question) {
      if (matchesKeybinding("review.switchQuestion", input, key)) {
        focusPicker(true);
        return true;
      }
      if (key.escape) {
        if (questionInNote) return false;
        handleCancelEscape();
        return true;
      }
      return false;
    }
    if (!draft && !("alt" in key && key.alt) && matchesKeybinding("plan.applyVerification", input, key) && session?.turns.at(-1)?.intent === "verify_plan" && !jobs.current.has(session.id)) {
      onApplyVerification?.();
      return true;
    }
    if (key.escape && !modelMenu && !approvalMenu && !usageMenu && !resumeMenu && !convoMenu && !queueMenu && !manualMenu && !pickerFocused) {
      if (options.editingQueueItem) {
        const restoredAttachments = options.editingQueueItem.originalAttachments?.map(att => ({ ...att })) ?? [];
        setDraft(options.editingQueueItem.originalDraft);
        if (options.draftAttachmentsRef) options.draftAttachmentsRef.current = restoredAttachments;
        options.setDraftAttachments?.(restoredAttachments);
        if (options.sessionAttachments) {
          if (restoredAttachments.length) options.sessionAttachments.current.set(options.editingQueueItem.sessionId, restoredAttachments);
          else options.sessionAttachments.current.delete(options.editingQueueItem.sessionId);
        }
        options.setAttachmentsFocused?.(false);
        if (options.draftVersion) options.draftVersion.current += 1;
        options.setEditingQueueItem?.(undefined);
        showTransient("info", "Cancelled queued edit; original item preserved.");
        return true;
      }
      if (options.liveStatusExpanded && options.onCloseLiveStatus) {
        options.onCloseLiveStatus();
        return true;
      }
      if (handleCancelEscape()) return true;
    }
    if (modelMenu) {
      const size = Math.max(1, modelMenu === "models" ? menuModels.length : modelMenu === "functions" ? options.nativeModes?.length ?? 0 : menuEfforts.length);
      if (key.escape) {
        setModelMenu(modelMenu === "models" ? undefined : "models");
        setMenuIndex(0);
      } else if (input.toLowerCase() === "f" && modelMenu !== "functions") {
        if (modelMenu === "models" && menuModels[menuIndex]) setMenuModel(menuModels[menuIndex]!);
        setModelMenu("functions");
        setMenuIndex(0);
      }
      else if (key.return && modelMenu === "functions") {
        const mode = options.nativeModes?.[menuIndex]; if (mode) void options.selectNativeMode?.(mode.id);
      } else if (key.upArrow || key.downArrow || key.tab)
        setMenuIndex((value) => (value + (key.upArrow ? -1 : 1) + size) % size);
      else if (key.return && modelMenu === "models") {
        setMenuModel(menuModels[menuIndex]!);
        setModelMenu("efforts");
        setMenuIndex(0);
      } else if (input === " " || (key.return && modelMenu === "efforts")) {
        if (modelMenu === "models") toggleModel(menuModels[menuIndex]!);
        else if (modelMenu === "efforts") toggleEffort(menuEfforts[menuIndex]!);
      } else if (input.toLowerCase() === "m" && modelMenu === "efforts") {
        void selectManualRoute?.(menuEfforts[menuIndex]!);
      }
      return true;
    }
    if (approvalMenu) {
      const step = approvalMenuStep;
      if (key.escape) {
        if (step === "scope") setApprovalMenu(false);
        else setApprovalMenuStep(step === "global" || step === "acp-list" || step === "model-list" ? "scope" : step.startsWith("acp:") ? "acp-list" : "model-list");
        setMenuIndex(0);
      }
      else if (key.upArrow || key.downArrow || key.tab)
        setMenuIndex(value => (value + (key.upArrow ? -1 : 1) + Math.max(1, approvalMenuItems.length)) % Math.max(1, approvalMenuItems.length));
      else if (key.return) {
        const item = approvalMenuItems[menuIndex];
        if (!item) return true;
        if (step === "scope") setApprovalMenuStep(item.key as ApprovalMenuStep);
        else if (step === "acp-list") setApprovalMenuStep(`acp:${item.key}`);
        else if (step === "model-list") setApprovalMenuStep(`model:${item.key}`);
        else void selectApprovalMenuItem(item);
        setMenuIndex(0);
      }
      return true;
    }
    if (usageMenu) {
      const size = Math.max(1, usageMenuLength ?? 2);
      if (key.escape) setUsageMenu?.(false);
      else if (key.tab || (!key.ctrl && !key.meta && input.toLowerCase() === "a")) {
        options.setUsageMenuTab?.(prev => (prev === "quota" ? "accounting" : "quota"));
      }
      else if (options.usageMenuTab !== "accounting" && (key.upArrow || key.downArrow))
        setMenuIndex(value => (value + (key.upArrow ? -1 : 1) + size) % size);
      else if (options.usageMenuTab !== "accounting" && key.return) void selectUsageMenuItem?.(menuIndex);
      return true;
    }
    if (manualMenu) {
      const routes = manualOptions ?? manualRoutes ?? [];
      if (key.escape) setManualMenu?.(false);
      else if (key.upArrow || key.downArrow || key.tab)
        setMenuIndex(value => (value + (key.upArrow ? -1 : 1) + routes.length) % routes.length);
      else if (key.return) {
        if (manualOptions) selectManualOption?.(menuIndex);
        else {
          const chosen = (manualRoutes ?? [])[menuIndex];
          if (chosen) void selectManualRoute?.(chosen);
        }
      }
      return true;
    }
    if (resumeMenu) {
      if (key.escape) setResumeMenu(false);
      else if (key.upArrow || key.downArrow || key.tab)
        setMenuIndex(
          (value) =>
            (value + (key.upArrow ? -1 : 1) + resumeChoices.length) %
            resumeChoices.length,
        );
      else if (key.return) {
        const chosen = resumeChoices[menuIndex];
        if (chosen && missingProjectPaths.includes(chosen.projectPath))
          add("error", `Project folder is missing: ${chosen.projectPath}. Restore it here or run pace reconnect "${chosen.projectPath}" "<new path>" in a terminal, then reopen the conversation picker.`);
        else if (chosen) void activateSession(chosen);
      }
      return true;
    }
    if (convoMenu) {
      const turns = session?.turns ?? [];
      if (key.escape) setConvoMenu(false);
      else if (key.upArrow || key.downArrow || key.tab)
        setMenuIndex(
          (value) =>
            (value + (key.upArrow ? -1 : 1) + Math.max(1, turns.length)) %
            Math.max(1, turns.length),
        );
      else if (key.return) {
        if (!session) return true;
        const targetTurn = turns[menuIndex];
        if (!targetTurn) return true;
        if (jobs.current.has(session.id) || historyWrite.current || options.historyBusy?.current) { add("info", "Wait for this conversation to finish saving before changing history."); return true; }
        const selectedAt = targetTurn.at;
        historyWrite.current = true;
        if (options.historyBusy) options.historyBusy.current = true;
        void store.withIdleSession(session, async updated => {
          const at = updated.turns.findIndex(turn => turn.at === selectedAt);
          if (at < 0) throw new Error("Selected turn changed; reopen conversation history");
          rewindConversation(updated, at);
          await store.saveChanges(updated);
          return updated;
        }).then(updated => {
          Object.assign(session, updated);
          setSession({ ...session });
          renderSessionTurns(session);
          setDraft(targetTurn.prompt);
          const restored = targetTurn.attachments?.map(item => ({ ...item })) ?? [];
          if (options.draftAttachmentsRef) options.draftAttachmentsRef.current = restored;
          options.setDraftAttachments?.(restored);
          if (options.sessionAttachments) {
            if (restored.length) options.sessionAttachments.current.set(session.id, restored);
            else options.sessionAttachments.current.delete(session.id);
          }
          options.setAttachmentsFocused?.(false);
          if (options.draftVersion) options.draftVersion.current += 1;
          setHistory(session.turns.map(t => ({
            text: t.prompt,
            ...(t.attachments?.length ? { attachments: t.attachments.map(item => ({ ...item })) } : {}),
          })));
          setConvoMenu(false);
          showTransient("info", `Rewound to turn ${menuIndex + 1}. Prompt loaded into composer.`);
        }).catch(error => add("error", `Could not save history: ${String(error)}`)).finally(() => {
          historyWrite.current = false;
          if (options.historyBusy) options.historyBusy.current = false;
        });
      } else if (key.delete || key.backspace || input === "d") {
        if (!session) return true;
        if (jobs.current.has(session.id) || historyWrite.current || options.historyBusy?.current) { add("info", "Wait for this conversation to finish saving before changing history."); return true; }
        const selectedAt = session.turns[menuIndex]?.at;
        historyWrite.current = true;
        if (options.historyBusy) options.historyBusy.current = true;
        void store.withIdleSession(session, async updated => {
          const at = updated.turns.findIndex(turn => turn.at === selectedAt);
          if (at < 0) throw new Error("Selected turn changed; reopen conversation history");
          deleteConversationTurn(updated, at);
          await store.saveChanges(updated);
          return updated;
        }).then(updated => {
          Object.assign(session, updated);
          setSession({ ...session });
          renderSessionTurns(session);
          setHistory(session.turns.map(t => ({
            text: t.prompt,
            ...(t.attachments?.length ? { attachments: t.attachments.map(item => ({ ...item })) } : {}),
          })));
          if (session.turns.length === 0) setConvoMenu(false);
          else setMenuIndex(Math.min(menuIndex, session.turns.length - 1));
          showTransient("info", `Deleted turn ${menuIndex + 1}.`);
        }).catch(error => add("error", `Could not save history: ${String(error)}`)).finally(() => {
          historyWrite.current = false;
          if (options.historyBusy) options.historyBusy.current = false;
        });
      }
      return true;
    }
    if (queueMenu && promptQueue && setQueueMenu && setQueueVersion) {
      const sessionId = session?.id ?? activeSessionId.current ?? "";
      const ops = promptQueue.current.operations(sessionId);
      const currentQueueIndex = Math.max(0, Math.min(options.resolvedQueueMenuIndex ?? menuIndex, Math.max(0, ops.length - 1)));
      if (key.escape || !ops.length) {
        setQueueMenu(false);
        return true;
      }
      if (matchesKeybinding("queue.moveUp", input, key)) {
        if (currentQueueIndex > 0) {
          const activeJob = jobs.current.get(sessionId);
          const currentOp = ops[currentQueueIndex];
          const prevOp = ops[currentQueueIndex - 1];
          const blocked = (currentOp && queuedOperationBlockReason(currentOp, session, activeJob)) ??
            (prevOp && queuedOperationBlockReason(prevOp, session, activeJob));
          if (blocked) {
            add("info", blocked);
            return true;
          }
          if (currentOp && promptQueue.current.moveById(sessionId, currentOp.id, -1)) {
            setQueueVersion((v) => v + 1);
            setMenuIndex(currentQueueIndex - 1);
            options.setQueueMenuOpId?.(currentOp.id);
          }
        }
        return true;
      }
      if (matchesKeybinding("queue.moveDown", input, key)) {
        if (currentQueueIndex + 1 < ops.length) {
          const activeJob = jobs.current.get(sessionId);
          const currentOp = ops[currentQueueIndex];
          const nextOp = ops[currentQueueIndex + 1];
          const blocked = (currentOp && queuedOperationBlockReason(currentOp, session, activeJob)) ??
            (nextOp && queuedOperationBlockReason(nextOp, session, activeJob));
          if (blocked) {
            add("info", blocked);
            return true;
          }
          if (currentOp && promptQueue.current.moveById(sessionId, currentOp.id, 1)) {
            setQueueVersion((v) => v + 1);
            setMenuIndex(currentQueueIndex + 1);
            options.setQueueMenuOpId?.(currentOp.id);
          }
        }
        return true;
      }
      if (key.upArrow || key.downArrow || key.tab) {
        const nextIdx = (currentQueueIndex + (key.upArrow ? -1 : 1) + ops.length) % ops.length;
        setMenuIndex(nextIdx);
        options.setQueueMenuOpId?.(ops[nextIdx]?.id);
        return true;
      }
      if (matchesKeybinding("queue.steer", input, key) || matchesKeybinding("composer.steer", input, key) || isSteerShortcut(input, key)) {
        const targetOp = ops[currentQueueIndex];
        if (targetOp) options.onQueueSteer?.(sessionId, targetOp.id);
        return true;
      }
      if (matchesKeybinding("queue.edit", input, key) || key.return) {
        const targetOp = ops[currentQueueIndex];
        if (!targetOp) {
          setQueueMenu(false);
          return true;
        }
        const blocked = queuedOperationBlockReason(targetOp, session, jobs.current.get(sessionId));
        if (blocked) {
          add("info", blocked);
          return true;
        }
        setQueueMenu(false);
        const currentAttachments = options.draftAttachmentsRef?.current ?? options.draftAttachments ?? [];
        const queuedAttachments = targetOp.attachments?.map(att => ({ ...att })) ?? [];
        options.setEditingQueueItem?.({
          sessionId,
          operationId: targetOp.id,
          originalDraft: draft ?? "",
          ...(currentAttachments.length ? { originalAttachments: currentAttachments.map(att => ({ ...att })) } : {}),
        });
        if (options.draftAttachmentsRef) options.draftAttachmentsRef.current = queuedAttachments;
        options.setDraftAttachments?.(queuedAttachments);
        if (options.sessionAttachments) {
          if (queuedAttachments.length) options.sessionAttachments.current.set(sessionId, queuedAttachments);
          else options.sessionAttachments.current.delete(sessionId);
        }
        options.setAttachmentsFocused?.(false);
        if (options.draftVersion) options.draftVersion.current += 1;
        setDraft(targetOp.text);
        showTransient("info", `Editing queued message ${currentQueueIndex + 1} in place. Press Enter to save or Esc to cancel.`, sessionId);
        return true;
      }
      if (matchesKeybinding("queue.delete", input, key) || isAltDeleteKey(input, key)) {
        const targetOp = ops[currentQueueIndex];
        if (!targetOp) {
          setQueueMenu(false);
          return true;
        }
        const blocked = queuedOperationDeleteBlockReason(targetOp, session, jobs.current.get(sessionId));
        if (blocked) {
          add("info", blocked);
          return true;
        }
        const removed = promptQueue.current.removeById(sessionId, targetOp.id);
        setQueueVersion((v) => v + 1);
        const remaining = promptQueue.current.operations(sessionId);
        if (!remaining.length) {
          setQueueMenu(false);
          options.setQueueMenuOpId?.(undefined);
        } else {
          const nextIdx = Math.min(currentQueueIndex, remaining.length - 1);
          setMenuIndex(nextIdx);
          options.setQueueMenuOpId?.(remaining[nextIdx]?.id);
        }
        if (removed) {
          showTransient("info", `Deleted queued message ${currentQueueIndex + 1}.`, sessionId);
        }
        return true;
      }
      return true;
    }
    if (matchesKeybinding("composer.steer", input, key) || isSteerShortcut(input, key)) {
      if (!draft?.trim()) {
        if (!options.shellMode && options.draftAttachments?.length) {
          showTransient("info", "Image attachments cannot be steered mid-turn; press Enter to queue.");
          return true;
        }
        const sessionId = session?.id ?? activeSessionId.current ?? "";
        const firstOp = promptQueue?.current.operations(sessionId)[0];
        if (firstOp) {
          options.onQueueSteer?.(sessionId, firstOp.id);
          return true;
        }
        showTransient("info", "No queued message to steer.");
        return true;
      }
      return false;
    }
    if (matchesKeybinding("session.togglePlan", input, key)) {
      onTogglePlan?.();
      return true;
    }
    if (matchesKeybinding("plan.execute", input, key)) {
      onExecutePlan?.();
      return true;
    }
    if (matchesKeybinding("plan.reader", input, key)) {
      onOpenPlanReader?.();
      return true;
    }
    return false;
  }, { scope: "global" });
  return cancelArmed;
}
