import { useEffect, useRef } from "react";
import type { Session } from "../../shared/types.js";
import { historicalCompletionKeys } from "../../core/completion-events.js";
import { newSession } from "../../core/sessions.js";
import { store, project } from "./runtime.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";
import type { useConversations } from "./useConversations.js";

export function useSessionActions({ state, transcript, queue, conversations, setStatusFor, onClear, exit }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
  conversations: ReturnType<typeof useConversations>;
  setStatusFor: (sessionId: string, status: string) => void;
  onClear: () => void;
  exit: () => void;
}) {
  const { session, config, jobs, switchingSession, activeSessionId, sessionDrafts, draft,
    thisPaceIds, sessionRecords, unreadCompletions, sessionLines, hydratedTranscripts, pendingApprovals, pendingQuestions,
    sessionStatuses, shells, lastInterruptAt, setSession,
    setResumeMenu, setConvoMenu, setPickerFocused, setPickerIndex, setDraft, setShowHeader,
    setLines, setApproval, setQuestion, setHistory, setStatus, setQueueVersion,
    setOpenSessions, setShowConversationsTab, completionNotifier, editingQueueItem, setEditingQueueItem, setCompactDockOpen,
    setLiveStatusExpanded, setLiveStatusFocused, setLiveStatusTaskKey } = state;
  const { add, addFor, renderSessionTurns } = transcript;
  const { promptQueue, syncSessionQueue } = queue;
  const { sortedSessions, rememberSession } = conversations;
  const activateSession = async (chosen: Session) => {
    if (switchingSession.current) return;
    switchingSession.current = true;
    const previousId = activeSessionId.current;
    let target = jobs.current.get(chosen.id)?.session ?? sessionRecords.current.get(chosen.id) ?? chosen;
    if (previousId) {
      sessionDrafts.current.set(
        previousId,
        editingQueueItem && editingQueueItem.sessionId === previousId ? editingQueueItem.originalDraft : draft,
      );
      const savedAttachments = editingQueueItem && editingQueueItem.sessionId === previousId
        ? (editingQueueItem.originalAttachments?.map(att => ({ ...att })) ?? [])
        : state.draftAttachmentsRef.current.map(att => ({ ...att }));
      if (savedAttachments.length) state.sessionAttachments.current.set(previousId, savedAttachments);
      else state.sessionAttachments.current.delete(previousId);
    }
    state.draftVersion.current += 1;
    if (editingQueueItem) setEditingQueueItem(undefined);
    setLiveStatusExpanded(false);
    setLiveStatusFocused(false);
    setLiveStatusTaskKey(undefined);
    state.setQueueMenuOpId(undefined);
    state.setDockQueueOpId(undefined);
    setCompactDockOpen(undefined);
    try {
      if (!thisPaceIds.current.has(target.id) && !jobs.current.has(target.id)) {
        const full = await store.load(target.projectPath, target.id);
        if (!full) throw new Error("Saved conversation no longer exists");
        target = full;
      }
      syncSessionQueue(target.id, target);
      completionNotifier.current.seedKeys(
        historicalCompletionKeys(target, { activeJobSession: jobs.current.has(target.id) }),
      );
      sessionRecords.current.set(target.id, target);
      thisPaceIds.current.add(target.id);
      // Keep input ownership bound to the conversation whose approval is still displayed
      // until the replacement session and its pending request are published together.
      void store.update(target, () => {}, false).then(saved => {
        if (saved.updatedAt > target.updatedAt) {
          target.updatedAt = saved.updatedAt;
          rememberSession(target);
        }
      }).catch(() => {});
      // Let pending-request handlers settle before publishing the replacement session.
      await Promise.resolve();
      activeSessionId.current = target.id;
      onClear();
      setSession(target);
      unreadCompletions.current.delete(target.id);
      rememberSession(target);
      setResumeMenu(false);
      setConvoMenu(false);
      setPickerFocused(false);
      const targetIndex = sortedSessions.findIndex(item => item.id === target.id);
      setPickerIndex(targetIndex < 0 ? 0 : targetIndex);
      state.setPickerSelectedId(target.id);
      setDraft(sessionDrafts.current.get(target.id) ?? "");
      const restoredAttachments = state.sessionAttachments.current.get(target.id)?.map(att => ({ ...att })) ?? [];
      state.draftAttachmentsRef.current = restoredAttachments;
      state.setDraftAttachments(restoredAttachments);
      state.setAttachmentsFocused(false);
      state.setAttachmentIndex(0);
      state.setPreviewAttachment(undefined);
      state.draftVersion.current += 1;
      setShowHeader(true);
      renderSessionTurns(target, { initialize: true });
      setLines([...sessionLines.current.get(target.id)!]);
      setApproval(pendingApprovals.current.get(target.id));
      setQuestion(pendingQuestions.current.get(target.id));
      setHistory(target.turns.map(t => ({
        text: t.prompt,
        ...(t.attachments?.length ? { attachments: t.attachments.map(item => ({ ...item })) } : {}),
      })));
      setStatus(sessionStatuses.current.get(target.id) ?? (target.deferredTurn ? "Waiting for automatic retry" : "Ready"));
    } catch (error) {
      activeSessionId.current = previousId;
      if (previousId) setLines([...(sessionLines.current.get(previousId) ?? [])]);
      add("error", `Could not activate conversation: ${String(error)}`);
    } finally {
      switchingSession.current = false;
    }
  };
  const cancelRetry = async () => {
    const target = session;
    if (!target?.deferredTurn || jobs.current.has(target.id)) return;
    target.deferredTurn = undefined;
    const removed = promptQueue.current.clear(target.id);
    setQueueVersion(value => value + 1);
    setSession({ ...target });
    rememberSession(target);
    setStatusFor(target.id, "Ready");
    state.notify("info", `Automatic retry cancelled${removed ? `; ${removed} queued prompt${removed === 1 ? "" : "s"} cleared` : ""}.`, target.id);
    try { await store.saveChanges(target); }
    catch (error) { addFor(target.id, "error", `Could not save retry cancellation: ${String(error)}`); }
  };
  const interrupt = () => {
    const now = Date.now();
    if (now - lastInterruptAt.current < 150) return;
    lastInterruptAt.current = now;
    const id = activeSessionId.current;
    const activeShells = [...shells.current].filter(shell => shell.sessionId === id);
    if (activeShells.length) {
      for (const shell of activeShells) shell.kill();
      return;
    }
    const pending = id ? pendingApprovals.current.get(id) : undefined;
    pending?.respond("decline");
    const pendingQuestion = id ? pendingQuestions.current.get(id) : undefined;
    pendingQuestion?.respond({});
    const job = id ? jobs.current.get(id) : undefined;
    if (job) {
      if (id) {
        const cleared = promptQueue.current.clear(id);
        if (cleared) {
          setQueueVersion(value => value + 1);
          state.notify("info", `Cleared ${cleared} queued prompt${cleared === 1 ? "" : "s"}.`, id);
        }
      }
      job.controller.abort();
      if (id) setStatusFor(id, "Cancelling…");
    } else if (session?.deferredTurn) {
      void cancelRetry();
    } else if (jobs.current.size || shells.current.size) {
      add("info", `${jobs.current.size} background turn(s) and ${shells.current.size} Bash command(s) running. Use the conversation picker to switch or /exit to quit.`);
    } else exit();
  };
  const interruptRef = useRef(interrupt);
  interruptRef.current = interrupt;
  useEffect(() => {
    const onSignal = () => interruptRef.current();
    process.on("SIGINT", onSignal);
    return () => { process.off("SIGINT", onSignal); };
  }, []);
  const showFreshSession = (fresh: Session, status: string) => {
    sessionRecords.current.set(fresh.id, fresh);
    thisPaceIds.current.add(fresh.id);
    sessionLines.current.set(fresh.id, []);
    hydratedTranscripts.current.add(fresh.id);
    setSession(fresh);
    setOpenSessions(old => {
      const map = new Map<string, Session>();
      if (session) map.set(session.id, session);
      for (const s of old) map.set(s.id, s);
      map.set(fresh.id, fresh);
      return [...map.values()];
    });
    setShowConversationsTab(true);
    setLines([]);
    setDraft("");
    state.draftAttachmentsRef.current = [];
    state.setDraftAttachments([]);
    state.setAttachmentsFocused(false);
    state.setAttachmentIndex(0);
    state.setPreviewAttachment(undefined);
    state.draftVersion.current += 1;
    setHistory([]);
    setPickerFocused(false);
    setPickerIndex(0);
    state.setPickerSelectedId(fresh.id);
    setLiveStatusExpanded(false);
    setLiveStatusFocused(false);
    setLiveStatusTaskKey(undefined);
    setShowHeader(true);
    setStatus(status);
    setApproval(undefined);
  };

  const startNewConversation = async () => {
    if (!session || !config) return;
    const fresh = newSession(project, session.routingMode, undefined, config.autoLaunchSkills);
    thisPaceIds.current.add(fresh.id);
    if (session.routingMode === "manual") { fresh.route = session.route; fresh.manualWorkflow = session.manualWorkflow; }
    switchingSession.current = true;
    const previousId = activeSessionId.current;
    if (previousId) {
      sessionDrafts.current.set(previousId, "");
      state.sessionAttachments.current.delete(previousId);
      if (session) {
        session.updatedAt = new Date().toISOString();
        void store.saveChanges(session).catch(() => { });
      }
    }
    state.draftVersion.current += 1;
    if (editingQueueItem) setEditingQueueItem(undefined);
    activeSessionId.current = fresh.id;
    try {
      await store.saveChanges(fresh);
      onClear();
      activeSessionId.current = fresh.id;
      showFreshSession(fresh, "Ready");
    } catch (error) {
      activeSessionId.current = previousId;
      if (previousId) setLines([...(sessionLines.current.get(previousId) ?? [])]);
      add("error", `Could not create conversation: ${String(error)}`);
    } finally {
      switchingSession.current = false;
    }
  };

  const stopShellJob = (jobId: string, expectedSessionId?: string): boolean => {
    if (!expectedSessionId) return false;
    const target = [...shells.current].find(
      shell => shell.id === jobId && shell.sessionId === expectedSessionId,
    );
    if (!target) return false;
    return target.kill();
  };

  return { showFreshSession, activateSession, cancelRetry, interrupt, stopShellJob, startNewConversation };
}
