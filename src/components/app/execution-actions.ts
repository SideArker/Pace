import { nonExecutableQueuedOperationReason } from "../queue-steering.js";
import { createTurnRunner } from "../turn-runner.js";
import { createShellRunner } from "../shell-runner.js";
import { compactSession } from "../../core/task-execution.js";
import { store, runner, orchestrator, project } from "./runtime.js";
import type { Session } from "../../shared/types.js";
import type { AgentUsage } from "../../integrations/usage.js";
import type { createInteractionActions } from "./interaction-actions.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";

export function createExecutionActions({ state, transcript, queue, interactions, rememberSession, refreshUsage, getUsage }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
  interactions: ReturnType<typeof createInteractionActions>;
  rememberSession: (session: Session) => void;
  refreshUsage: () => void;
  getUsage?: () => readonly AgentUsage[] | undefined;
}) {
  const { session, config, turnSequence, activeSessionId, jobs, titleAborts, pendingApprovals,
    pendingQuestions, unreadCompletions, sessionLines, thisPaceIds, lastReasoningTokens, setRunningIds,
    setSession, setVexState, setQueueVersion, setProcesses, setLiveUsage, setLiveAuthBySession, setConnectionBySession, setSessionMcpBySession,
    latestConfig, runTurnRef, nextId, shells, shellDirectories, setShellJobs, completionNotifier } = state;
  const { promptQueue, claimNextQueuedOperation } = queue;
  const { addFor, activityFor, recordThoughtUsage, finishTurnActivities } = transcript;
  const { setStatusFor, showApproval, showQuestion, dismissQuestion } = interactions;
  const runTurn = createTurnRunner({
    turnSequence, activeSessionId, jobs, promptQueue, titleAborts, pendingApprovals, pendingQuestions, unreadCompletions, sessionLines,
    runner, orchestrator, store, rememberSession, onTurnStart: sessionId => thisPaceIds.current.add(sessionId), setRunningIds, addFor, activityFor,
    recordThoughtUsage, finishTurnActivities, restoreTranscript: transcript.renderSessionTurns, claimNextQueuedOperation, resetThoughtUsage: (sessionId: string) => lastReasoningTokens.current.delete(sessionId),
    getTurnActivities: (sessionId: string, turnId: number) => (sessionLines.current.get(sessionId) ?? [])
      .filter(line => line.sourceId?.startsWith(`turn-${turnId}-`) && line.activity?.completed)
      .slice(-200)
      .map(line => ({
        category: line.activity!.category, toolKind: line.activity!.toolKind, text: line.text.slice(0, 2000),
        detail: line.activity!.detail?.slice(0, 12000), outcome: line.activity!.outcome,
        durationMs: line.activity!.durationMs, tokens: line.activity!.tokens,
      })),
    setStatusFor, showApproval, showQuestion, dismissQuestion, setSession, setVexState, refreshUsage, setQueueVersion,
    setProcesses, setLiveUsage, getConfig: () => latestConfig.current ?? config!, getUsage,
    onAuthUpdate: (sessionId, auth) => setLiveAuthBySession(old => ({ ...old, [sessionId]: auth })),
    onConnectionUpdate: (sessionId, connection) => setConnectionBySession(old => ({ ...old, [sessionId]: connection })),
    onMcpSessionUpdate: (sessionId, agent, attachment) => setSessionMcpBySession(old => ({
      ...old,
      [sessionId]: { ...old[sessionId], [agent]: attachment },
    })),
    onCompletion: event => completionNotifier.current.recordOutcome(event),
  });
  runTurnRef.current = runTurn;
  const shell = createShellRunner({
    project: session?.projectPath ?? project,
    sessionId: session?.id ?? "",
    getSession: () => state.sessionRef.current,
    directories: shellDirectories,
    nextId,
    shells,
    setShellJobs,
    approvalMode: config?.approvalMode ?? "request-approval",
    activity: (event, targetSid) => { const sid = targetSid ?? session?.id; if (sid) activityFor(sid, event); },
    add: (role, text, targetSid) => { const sid = targetSid ?? session?.id; if (sid) addFor(sid, role, text); },
    onJobComplete: event => completionNotifier.current.recordOutcome({
      dedupeKey: `${event.sessionId}:job:${event.jobId}`,
      kind: "background_job",
      sessionId: event.sessionId,
      jobId: event.jobId,
      title: event.title,
      outcome: event.outcome,
      background: activeSessionId.current !== event.sessionId,
    }),
    requestApproval: (command, reason, cwd) => new Promise(resolveDecision => {
      showApproval({
        kind: "approval",
        id: `shell-approval-${nextId.current++}`,
        command,
        cwd,
        reason: config?.approvalMode === "limited" ? "Limited mode asks before each Bash command." : reason,
        respond: decision => resolveDecision(decision === "accept"),
      }, session?.id);
    }),
  });

  const compact = () => {
    if (!session || !config) return;
    const target = session;
    const sessionId = target.id;
    const controller = new AbortController();
    jobs.current.set(sessionId, { session: target, controller, prompt: "/compact" });
    setRunningIds([...jobs.current.keys()]);
    state.notify("info", "Compacting Codex context…", sessionId);
    void (async () => {
      let completed = false;
      try {
        const result = await compactSession(store, target, runner,
          progress => { if (progress.kind === "status") setStatusFor(sessionId, progress.text); }, controller.signal,
          () => activeSessionId.current === sessionId);
        rememberSession(target);
        completed = result.outcome === "completed";
        if (activeSessionId.current === sessionId) setSession({ ...target });
        const detail = result.outcome === "completed" ? "Context compacted." :
          result.outcome === "cancelled" ? "Compaction cancelled." : `Compaction failed: ${result.error ?? "unknown error"}`;
        addFor(sessionId, result.outcome === "failed" ? "error" : "info", detail);
        setStatusFor(sessionId, result.outcome === "completed" ? "Done" : result.outcome === "cancelled" ? "Cancelled" : "Failed");
      } catch (error) {
        addFor(sessionId, "error", `Could not save compaction: ${String(error)}`);
        setStatusFor(sessionId, "Failed");
      } finally {
        jobs.current.delete(sessionId);
        if (activeSessionId.current !== sessionId) unreadCompletions.current.add(sessionId);
        setRunningIds([...jobs.current.keys()]);
        if (completed) {
          void claimNextQueuedOperation(sessionId, target, undefined, async (next, saved) => {
            return runTurn(next.text, saved, config, next.intent, undefined, false, next, true);
          }).catch(error => addFor(sessionId, "error", `Could not dispatch next queued operation: ${String(error)}`));
        }
      }
    })();
  };

  return { runTurn, shell, compact };
}
