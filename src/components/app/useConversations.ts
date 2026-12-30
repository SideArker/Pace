import { useEffect, useMemo } from "react";
import type { Session } from "../../shared/types.js";
import { sectionConversations, type ConversationChoice } from "../Menus.js";
import { conversationState } from "../approval-state.js";
import { project, store } from "./runtime.js";
import { conversationMetadata } from "../../core/session-record.js";
import { unloadInactiveConversations } from "../loaded-conversations.js";
import type { AppState } from "./useAppState.js";

export function useConversations(state: AppState) {
  const { sessionRecords, setOpenSessions, runningIds, jobs, pendingApprovals, activeSessionId,
    approval, pendingQuestions, question, openSessions, thisPaceIds, pendingRevision } = state;
  const rememberSession = (target: Session) => {
    if (target.metadataOnly) throw new Error("Load the full conversation before retaining its history");
    sessionRecords.current.delete(target.id);
    sessionRecords.current.set(target.id, target);
    thisPaceIds.current.add(target.id);
    setOpenSessions(old => {
      const index = old.findIndex(item => item.id === target.id);
      if (index < 0) return [target, ...old];
      return old.map((item, at) => at === index ? target : item);
    });
  };
  useEffect(() => {
    const protectedIds = new Set([
      ...jobs.current.keys(), ...pendingApprovals.current.keys(), ...pendingQuestions.current.keys(),
      ...state.titleAborts.current.keys(), ...state.queueSaves.current.keys(),
      ...[...state.shells.current].map(shell => shell.sessionId),
    ]);
    if (activeSessionId.current) protectedIds.add(activeSessionId.current);
    const unloaded = unloadInactiveConversations(sessionRecords.current, thisPaceIds.current, protectedIds);
    if (!unloaded.length) return;
    const metadata = new Map(unloaded.map(record => [record.id, conversationMetadata(record)]));
    for (const record of unloaded) {
      state.sessionLines.current.delete(record.id);
      state.lineSourceIndexes.current.delete(record.id);
      state.hydratedTranscripts.current.delete(record.id);
      state.lastReasoningTokens.current.delete(record.id);
      state.sessionStatuses.current.delete(record.id);
      state.unreadCompletions.current.delete(record.id);
      state.sessionViewports.current.delete(record.id);
      state.systemDedupeKeys.current.delete(record.id);
      if (!state.sessionDrafts.current.get(record.id)) state.sessionDrafts.current.delete(record.id);
      store.releaseSession(record);
    }
    const unloadedIds = new Set(unloaded.map(record => record.id));
    state.setLiveUsage(old => {
      let changed = false;
      const next: typeof old = {};
      for (const [k, v] of Object.entries(old)) {
        if (unloadedIds.has(k)) changed = true;
        else next[k] = v;
      }
      return changed ? next : old;
    });
    state.setLiveAuthBySession(old => {
      let changed = false;
      const next: typeof old = {};
      for (const [k, v] of Object.entries(old)) {
        if (unloadedIds.has(k)) changed = true;
        else next[k] = v;
      }
      return changed ? next : old;
    });
    state.setConnectionBySession(old => {
      let changed = false;
      const next: typeof old = {};
      for (const [k, v] of Object.entries(old)) {
        if (unloadedIds.has(k)) changed = true;
        else next[k] = v;
      }
      return changed ? next : old;
    });
    state.setSessionMcpBySession(old => {
      let changed = false;
      const next: typeof old = {};
      for (const [k, v] of Object.entries(old)) {
        if (unloadedIds.has(k)) changed = true;
        else next[k] = v;
      }
      return changed ? next : old;
    });
    for (const id of unloadedIds) {
      const review = state.fileReviewBySession.current.get(id);
      if (review && !review.comments.length && !review.commentDraft.trim()) {
        state.fileReviewBySession.current.delete(id);
      }
    }
    setOpenSessions(old => old.map(record => metadata.get(record.id) ?? record));
  }, [openSessions, runningIds, approval, question, pendingRevision, state.session?.id]);
  const getSessionState = (sessionId: string): "running" | "approval" | "question" | "failed" | "interrupted" | "ready" | "done" => {
    const latest = jobs.current.get(sessionId)?.session ??
      (activeSessionId.current === sessionId ? state.session : undefined) ??
      sessionRecords.current.get(sessionId) ?? openSessions.find(item => item.id === sessionId);
    return conversationState(
      runningIds.includes(sessionId) || jobs.current.has(sessionId),
      pendingApprovals.current.has(sessionId) || (activeSessionId.current === sessionId && !!approval),
      pendingQuestions.current.has(sessionId) || (activeSessionId.current === sessionId && !!question),
      latest?.turns.at(-1),
    );
  };
  const sortedSessions = useMemo(() => sectionConversations(
    openSessions.map(item => ({ ...item, state: getSessionState(item.id) })),
    thisPaceIds.current,
    project,
  ), [openSessions, runningIds, approval, question, pendingRevision]);
  const backgroundApprovals = [...pendingApprovals.current.keys()].filter(id => id !== activeSessionId.current);
  const backgroundQuestions = [...pendingQuestions.current.keys()].filter(id => id !== activeSessionId.current);
  const pickerChoices: ConversationChoice[] = useMemo(() => sortedSessions.map(item => ({
    id: item.id,
    kind: item.kind,
    projectPath: item.projectPath,
    title: item.title,
    prompt: item.turns[0]?.prompt ?? jobs.current.get(item.id)?.prompt ?? "",
    state: item.state,
    updatedAt: item.updatedAt,
    section: item.section,
    sectionTitle: item.sectionTitle,
    sectionKey: item.sectionKey,
  })), [sortedSessions]);

  return { rememberSession, sortedSessions, backgroundApprovals, backgroundQuestions, pickerChoices };
}
