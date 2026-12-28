import { retiredOperation } from "../../core/operations.js";
import { hasUnresolvedInterruption, nonExecutableQueuedOperationReason } from "../queue-steering.js";
import { useEffect } from "react";
import { getSharedNetworkMonitor } from "../../core/network/index.js";
import { transientRetryAt } from "../../core/usage-retry.js";
import type { Session } from "../../shared/types.js";
import type { createTurnRunner } from "../turn-runner.js";
import { store } from "./runtime.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";

export function useDeferredTurns({ state, transcript, queue, rememberSession, runTurn }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
  rememberSession: (session: Session) => void;
  runTurn: ReturnType<typeof createTurnRunner>;
}) {
  const { config, openSessions, jobs, latestConfig, activeSessionId, sessionLines, setSession, vexState } = state;
  const { addFor, renderSessionTurns } = transcript;
  const { promptQueue, claimNextQueuedOperation } = queue;
  useEffect(() => {
    if (!config) return;
    let active = true;
    const networkMonitor = getSharedNetworkMonitor();
    const checking = new Set<string>();
    const check = () => {
      for (const target of openSessions) {
        const pending = target.deferredTurn;
        if (!pending && !jobs.current.has(target.id) && !checking.has(target.id) && !target.turns.at(-1)?.failed &&
          !hasUnresolvedInterruption(target) &&
          !target.attempts?.some(item => ["running", "awaiting_user"].includes(item.status))) {
          const item = promptQueue.current.operations(target.id).find(op => !nonExecutableQueuedOperationReason(op, target));
          if (item) {
            checking.add(target.id);
            void (async () => {
              const full = await store.load(target.projectPath, target.id);
              if (!active || !full || jobs.current.has(target.id) || full.deferredTurn || full.turns.at(-1)?.failed || hasUnresolvedInterruption(full) || full.attempts?.some(attempt => ["running", "awaiting_user"].includes(attempt.status))) return;
              // Revalidate the live queue head after async load and atomically claim it before dispatch.
              const latestHead = promptQueue.current.operations(target.id).find(op => !nonExecutableQueuedOperationReason(op, full));
              if (!latestHead) return;
              if (claimNextQueuedOperation) {
                await claimNextQueuedOperation(target.id, full, { targetId: latestHead.id }, async (claimed, saved) => {
                  // A durable claim owns dispatch even if this effect is cleaned up.
                  return runTurn(claimed.text, saved, latestConfig.current ?? config, claimed.intent, undefined, false, claimed, true, claimed.attachments);
                });
              } else {
                await runTurn(latestHead.text, full, latestConfig.current ?? config, latestHead.intent, undefined, false, latestHead, false, latestHead.attachments);
              }
            })().catch(error => addFor(target.id, "error", `Could not resume queued operation: ${String(error)}`)).finally(() => checking.delete(target.id));
          }
        }
        if (!pending || retiredOperation(pending) || jobs.current.has(target.id)) continue;
        if (Date.parse(pending.retryAt) > Date.now()) continue;
        if (checking.has(target.id)) continue;
        checking.add(target.id);
        void (async () => {
          const full = await store.load(target.projectPath, target.id);
          if (!active || target.deferredTurn !== pending || jobs.current.has(target.id) || !full?.deferredTurn) return;
          const saved = full.deferredTurn;
          if (retiredOperation(saved)) return;
          if (Date.parse(saved.retryAt) > Date.now()) return;
          if (saved.reason === "network") {
            await networkMonitor.checkAvailability();
            // Only confirmed local link loss ("offline") defers automatic retry; inconclusive public probes
            // must not block otherwise functional ACP providers or proxy configurations.
            if (networkMonitor.getSnapshot().availability === "offline") {
              if (!active || target.deferredTurn !== pending || jobs.current.has(target.id)) return;
              saved.retryAt = transientRetryAt("network", saved.attempt).toISOString();
              rememberSession(full);
              if (activeSessionId.current === full.id) setSession({ ...full });
              return;
            }
          }
          if (!active || target.deferredTurn !== pending || jobs.current.has(target.id)) return;
          if (!sessionLines.current.has(full.id)) renderSessionTurns(full);
          addFor(full.id, "meta", saved.reason === "network" ? "Connection restored. Resuming saved request…" : "Retry time reached. Resuming saved request…");
          const savedAttachments = saved.attachments?.length ? saved.attachments : saved.operation?.attachments;
          void runTurn(saved.prompt, full, latestConfig.current ?? config, saved.intent, saved.displayPrompt, true, saved.operation, false, savedAttachments);
        })().catch(error => addFor(target.id, "error", `Could not resume automatic retry: ${String(error)}`))
          .finally(() => checking.delete(target.id));
      }
    };
    const hasDeferredNetworkTurn = openSessions.some(target => target.deferredTurn?.reason === "network" && !retiredOperation(target.deferredTurn));
    const unsubscribeNetwork = hasDeferredNetworkTurn
      ? networkMonitor.subscribe(event => {
          if (event.kind === "connectivity_restored") check();
        })
      : undefined;
    check();
    const timer = setInterval(check, 5_000);
    return () => { active = false; clearInterval(timer); unsubscribeNetwork?.(); };
  }, [config, openSessions, vexState]);
}
