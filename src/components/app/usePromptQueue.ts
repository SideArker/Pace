import { retiredOperation } from "../../core/operations.js";
import { useRef } from "react";
import { PromptQueue, applyQueueMutation, type QueueMutation } from "../../core/prompt-queue.js";
import { queuedOperationBlockReason } from "../queue-steering.js";
import { store } from "./runtime.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";

export function usePromptQueue({ state, transcript }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
}) {
  const { jobs, sessionRef, sessionRecords, queueSaves, activeSessionId, session, setQueueVersion } = state;
  const { addFor, add } = transcript;
  const pending = useRef(new Map<string, QueueMutation[]>());
  const promptQueue = useRef(new PromptQueue((sessionId, _prompts, change) => {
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
      changes.splice(changes.indexOf(change), 1);
      for (const record of [jobs.current.get(sessionId)?.session, sessionRef.current?.id === sessionId ? sessionRef.current : undefined, sessionRecords.current.get(sessionId)]) {
        if (record) store.refreshQueue(record, saved.queuedPrompts);
      }
      let visible = saved.queuedPrompts ?? [];
      for (const item of changes) visible = applyQueueMutation(visible, item);
      promptQueue.current.restore(sessionId, visible);
      setQueueVersion(value => value + 1);
    }).catch(error => {
      const index = changes.indexOf(change);
      if (index >= 0) changes.splice(index, 1);
      let visible = target.queuedPrompts ?? [];
      for (const pendingChange of changes) visible = applyQueueMutation(visible, pendingChange);
      promptQueue.current.restore(sessionId, visible);
      setQueueVersion(value => value + 1);
      throw error;
    });
    queueSaves.current.set(sessionId, saving);
    void saving.catch(error => addFor(sessionId, "error", `Could not save queued prompts: ${String(error)}`)).finally(() => {
      if (queueSaves.current.get(sessionId) === saving) queueSaves.current.delete(sessionId);
    });
  }));
  const queued = session ? promptQueue.current.operations(session.id).map(item => retiredOperation(item) ? `[retired · blocked] ${item.text}` : item.text) : [];
  const handleQueueDelete = () => {
    if (!session) return false;
    const lastOp = promptQueue.current.operations(session.id).at(-1);
    if (!lastOp) return false;
    const blocked = queuedOperationBlockReason(lastOp, session, jobs.current.get(session.id));
    if (blocked) {
      add("info", blocked);
      return true;
    }
    const popped = promptQueue.current.pop(session.id);
    if (!popped) return false;
    setQueueVersion(v => v + 1);
    add("info", `Removed queued message: ${popped.replace(/\s+/g, " ").slice(0, 80)}`);
    return true;
  };

  return { promptQueue, queued, handleQueueDelete };
}
