import { formatAttachmentSummary } from "../../shared/attachments.js";
import { retiredOperation } from "../../core/operations.js";
import { useCallback, useRef } from "react";
import { PromptQueue, applyQueueMutation, type QueueMutation } from "../../core/prompt-queue.js";
import type { QueuedOperation, Session } from "../../shared/types.js";
import { hasUnresolvedInterruption, nonExecutableQueuedOperationReason, queuedOperationDeleteBlockReason } from "../queue-steering.js";
import { store } from "./runtime.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";

function filterVisibleQueued(
  sessionId: string,
  prompts: readonly (string | QueuedOperation)[],
  saved: Pick<Session, "steeringRecords" | "dispatchedOperations" | "deferredTurn" | "turns"> | undefined,
  claimed: ReadonlySet<string> | undefined,
  pendingChanges: readonly QueueMutation[],
): (string | QueuedOperation)[] {
  const excluded = new Set<string>(claimed ?? []);
  for (const record of saved?.steeringRecords ?? []) {
    if (record.state === "delivered" && record.sessionId === sessionId) excluded.add(record.id);
  }
  for (const record of saved?.dispatchedOperations ?? []) {
    if (record.state !== "waiting") excluded.add(record.id);
  }
  if (saved?.deferredTurn?.operation?.id) excluded.add(saved.deferredTurn.operation.id);
  for (const turn of saved?.turns ?? []) {
    if (!turn.failed && turn.operation?.id) excluded.add(turn.operation.id);
  }
  let visible: (string | QueuedOperation)[] = [...prompts];
  for (const change of pendingChanges) visible = applyQueueMutation(visible, change);
  return visible.filter(item => typeof item === "string" || !excluded.has(item.id));
}

export function usePromptQueue({ state, transcript }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
}) {
  const { jobs, sessionRef, sessionRecords, queueSaves, activeSessionId, session, setQueueVersion } = state;
  const { addFor, add } = transcript;
  const pending = useRef(new Map<string, QueueMutation[]>());
  const claimedInFlight = useRef(new Map<string, Set<string>>());
  const syncSessionQueue = useCallback((sessionId: string, savedSession: Session | undefined) => {
    const visible = filterVisibleQueued(
      sessionId,
      savedSession?.queuedPrompts ?? [],
      savedSession,
      claimedInFlight.current.get(sessionId),
      pending.current.get(sessionId) ?? [],
    );
    promptQueue.current.restore(sessionId, visible);
    setQueueVersion(value => value + 1);
  }, [setQueueVersion]);
  const promptQueue = useRef(new PromptQueue((sessionId, _prompts, change) => {
    setQueueVersion(value => value + 1);
    const running = jobs.current.get(sessionId)?.session;
    const active = sessionRef.current?.id === sessionId ? sessionRef.current : undefined;
    const remembered = sessionRecords.current.get(sessionId);
    const target = running ?? active ?? remembered;
    if (!target) return;
    const changes = pending.current.get(sessionId) ?? [];
    changes.push(change); pending.current.set(sessionId, changes);
    const previous = queueSaves.current.get(sessionId) ?? Promise.resolve();
    const saving = previous.catch(() => { }).then(async () => {
      const saved = await store.update(target, latest => {
        latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], change);
      }, () => activeSessionId.current === sessionId);
      const changeIdx = changes.indexOf(change);
      if (changeIdx >= 0) changes.splice(changeIdx, 1);
      for (const record of [jobs.current.get(sessionId)?.session, sessionRef.current?.id === sessionId ? sessionRef.current : undefined, sessionRecords.current.get(sessionId)]) {
        if (record) store.refreshQueue(record, saved.queuedPrompts, saved.dispatchedOperations, true);
      }
      const visible = filterVisibleQueued(sessionId, saved.queuedPrompts ?? [], saved, claimedInFlight.current.get(sessionId), changes);
      promptQueue.current.restore(sessionId, visible);
      setQueueVersion(value => value + 1);
    }).catch(error => {
      const index = changes.indexOf(change);
      if (index >= 0) changes.splice(index, 1);
      const visible = filterVisibleQueued(sessionId, target.queuedPrompts ?? [], target, claimedInFlight.current.get(sessionId), changes);
      promptQueue.current.restore(sessionId, visible);
      setQueueVersion(value => value + 1);
      throw error;
    });
    queueSaves.current.set(sessionId, saving);
    void saving.catch(error => addFor(sessionId, "error", `Could not save queued prompts: ${String(error)}`)).finally(() => {
      if (queueSaves.current.get(sessionId) === saving) queueSaves.current.delete(sessionId);
    });
  }));
  const claimNextQueuedOperation = useCallback(async function claimNextQueuedOperation(
    sessionId: string,
    turnSession: Session,
    options?: { targetId?: string },
    dispatch?: (operation: QueuedOperation, session: Session) => Promise<unknown>,
  ): Promise<QueuedOperation | undefined> {
    // Wait for every chained in-flight queue mutation before selecting a candidate so a removed or edited prompt is never claimed.
    while (true) {
      const pendingSave = queueSaves.current.get(sessionId);
      if (!pendingSave) break;
      await pendingSave;
    }
    const ops = promptQueue.current.operations(sessionId);
    const liveCandidate = options?.targetId
      ? ops.find(item => item.id === options.targetId)
      : ops.find(item => !nonExecutableQueuedOperationReason(item, turnSession));
    if (!liveCandidate || nonExecutableQueuedOperationReason(liveCandidate, turnSession)) return undefined;
    const candidate = structuredClone(liveCandidate);
    let dispatchSucceeded = true;
    const claimed = await store.withQueuedOperation(turnSession, candidate, async (saved, removed) => {
      let claimedSet = claimedInFlight.current.get(sessionId);
      if (!claimedSet) { claimedSet = new Set(); claimedInFlight.current.set(sessionId, claimedSet); }
      claimedSet.add(removed.id);
      for (const target of [turnSession, jobs.current.get(sessionId)?.session, sessionRef.current?.id === sessionId ? sessionRef.current : undefined, sessionRecords.current.get(sessionId)]) {
        if (target) store.refreshQueue(target, saved.queuedPrompts, saved.dispatchedOperations, true);
      }
      promptQueue.current.restore(sessionId, filterVisibleQueued(sessionId, saved.queuedPrompts ?? [], saved, claimedInFlight.current.get(sessionId), pending.current.get(sessionId) ?? []));
      setQueueVersion(value => value + 1);
      try {
        if (dispatch && await dispatch(removed, saved) === false) dispatchSucceeded = false;
        return removed;
      } finally {
        claimedSet.delete(removed.id);
        if (!claimedSet.size) claimedInFlight.current.delete(sessionId);
        const latest = await store.load(turnSession.projectPath, sessionId);
        if (!latest) throw new Error("Could not reload the claimed operation's conversation");
        const record = latest.dispatchedOperations?.find(entry => entry.id === removed.id);
        if (dispatch && (record?.state !== "completed" || record.outcome !== "succeeded")) dispatchSucceeded = false;
        for (const target of [turnSession, jobs.current.get(sessionId)?.session, sessionRef.current?.id === sessionId ? sessionRef.current : undefined, sessionRecords.current.get(sessionId)]) {
          if (target) store.refreshQueue(target, latest.queuedPrompts, latest.dispatchedOperations, true);
        }
        const visible = filterVisibleQueued(sessionId, latest.queuedPrompts ?? [], latest, claimedInFlight.current.get(sessionId), pending.current.get(sessionId) ?? []);
        promptQueue.current.restore(sessionId, visible);
        setQueueVersion(value => value + 1);
      }
    }, latest => !nonExecutableQueuedOperationReason(candidate, latest) &&
      !latest.deferredTurn && !latest.turns.at(-1)?.failed && !hasUnresolvedInterruption(latest) &&
      !latest.attempts?.some(attempt => ["running", "awaiting_user"].includes(attempt.status)));
    if (claimed) {
      if (dispatch && dispatchSucceeded) await claimNextQueuedOperation(sessionId, turnSession, undefined, dispatch);
      return claimed;
    }
    const latest = await store.load(turnSession.projectPath, sessionId);
    if (latest) {
      for (const target of [turnSession, jobs.current.get(sessionId)?.session, sessionRef.current?.id === sessionId ? sessionRef.current : undefined, sessionRecords.current.get(sessionId)]) {
        if (target) store.refreshQueue(target, latest.queuedPrompts, latest.dispatchedOperations, true);
      }
      promptQueue.current.restore(sessionId, filterVisibleQueued(sessionId, latest.queuedPrompts ?? [], latest, claimedInFlight.current.get(sessionId), pending.current.get(sessionId) ?? []));
    }
    setQueueVersion(value => value + 1);
    return undefined;
  }, [activeSessionId, jobs, queueSaves, sessionRecords, sessionRef, setQueueVersion]);
  const queued = session ? promptQueue.current.operations(session.id).map(item => {
    const suffix = item.attachments?.length
      ? item.attachments.filter(att => !item.text.includes(`[Image #${att.number}]`)).map(att => `[Image #${att.number}]`).join(" ")
      : "";
    const label = suffix ? `${item.text}${item.text ? " " : ""}${suffix}` : item.text;
    if (retiredOperation(item)) return `[retired · blocked] ${label}`;
    const steering = session.steeringRecords?.find(record => record.id === item.id);
    if (steering?.state === "unknown") return `[uncertain steering · remove to clear] ${label}`;
    return label;
  }) : [];
  const handleQueueDelete = () => {
    if (!session) return false;
    const lastOp = promptQueue.current.operations(session.id).at(-1);
    if (!lastOp) return false;
    const blocked = queuedOperationDeleteBlockReason(lastOp, session, jobs.current.get(session.id));
    if (blocked) {
      add("info", blocked);
      return true;
    }
    const removed = promptQueue.current.removeById(session.id, lastOp.id);
    if (!removed) return false;
    setQueueVersion(v => v + 1);
    const summary = formatAttachmentSummary(removed.attachments);
    const label = [removed.text.replace(/\s+/g, " ").trim(), summary].filter(Boolean).join(" ").slice(0, 80);
    add("info", `Removed queued message: ${label}`);
    return true;
  };

  return { promptQueue, queued, handleQueueDelete, syncSessionQueue, claimNextQueuedOperation };
}
