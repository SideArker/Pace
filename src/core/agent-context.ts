import type { AgentRole, AgentSessionRef, AgentSessionState, Route, Session } from "../shared/types.js";
import { stripImageTokensForPrompt } from "../shared/attachments.js";
import { sameAgent } from "../shared/config.js";

/** Only public results cross harness boundaries; runtime tool state and reasoning stay native. */
export function agentHandoff(session: Session, role: AgentRole, state?: AgentSessionState): string {
  const known = new Set(state?.syncedAttempts ?? []);
  const attempts = (session.attempts ?? []).filter(item => item.role !== "status" && !item.publicInactive &&
    !known.has(item.id) && item.status !== "running" && item.status !== "pending");
  const syncedIndex = state?.syncedThrough ? session.turns.findIndex(turn => turn.at === state.syncedThrough) : -1;
  const turns = session.turns.slice(syncedIndex + 1).filter(turn =>
    !(turn.attemptIds?.length && turn.attemptIds.every(id => known.has(id))));
  if (!turns.length && !attempts.length && state) return "";
  const excerpt = (text: string | undefined, limit: number) => {
    const publicText = text?.replace(/\[Pace image: ([^\]]+)\]/g, "[Attachment path (not transferred): $1]");
    return publicText && publicText.length > limit
      ? `${publicText.slice(0, limit)}\n[Excerpt omitted; inspect the referenced public artifacts for fuller evidence.]` : publicText;
  };
  const task = session.activeTask;
  const context = {
    goal: excerpt(task?.originalRequest, 4000), instructions: task?.instructions.slice(-6).map(text => excerpt(text, 800)), constraints: task?.constraints?.slice(0, 8).map(text => excerpt(text, 500)),
    criteria: task?.criteria?.slice(0, 8).map(item => ({ ...item, text: excerpt(item.text, 500) })), latestOutcome: excerpt(task?.latestOutcome, 2000), role,
    turns: turns.slice(-10).map(turn => ({
      at: turn.at,
      intent: turn.intent,
      attemptIds: turn.attemptIds,
      route: turn.route,
      user: excerpt(stripImageTokensForPrompt(turn.prompt, turn.attachments ?? []), 1200),
      result: excerpt(turn.result, 1800),
      artifacts: turn.artifacts,
      ...(turn.attachments?.length ? { attachments: turn.attachments.map(item => `[Image #${item.number} (not transferred)]`) } : {}),
      failed: turn.failed,
    })),
    attempts: attempts.slice(-8).map(item => ({ id: item.id, role: item.role, stage: item.stage, route: item.route,
      status: item.status, result: excerpt(item.result, 1200), error: excerpt(item.error, 400),
      artifacts: item.observations.filter(observation => observation.kind === "artifacts").flatMap(item => item.paths ?? []) })),
    steering: (session.steeringRecords ?? []).filter(record => record.state === "delivered" && !record.inactive &&
      record.taskId === task?.id && (!record.attemptId || !known.has(record.attemptId))).slice(-8)
      .map(record => ({ id: record.id, role: record.role, agentSession: record.agentSession, text: excerpt(record.text, 800) })),
    omitted: turns.length > 10 || attempts.length > 8,
    attachments: "Only text and artifact references are transferred here. Other runtime attachments are unavailable; inspect referenced files with your own tools.",
  };
  while (JSON.stringify(context).length > 30_000 && (context.turns.length || context.attempts.length)) {
    context.omitted = true;
    if (context.turns.length > context.attempts.length) context.turns.shift(); else context.attempts.shift();
  }
  return `Pace task handoff (public evidence; verify current files and continue unfinished work):\n${JSON.stringify(context)}\n\n`;
}

export function effectiveAgentRoute(session: Session, role: AgentRole, route: Route): Route {
  const current = role === "main" ? session.route : role === "verifier" ? session.verifier?.route : undefined;
  const settings = current && sameAgent(current, route) ? current.settings : undefined;
  const saved = settings ?? session.agentSessions?.[role]?.find(state => sameAgent(state.ref, route))?.settings;
  return route.settings === undefined && saved ? { ...route, settings: structuredClone(saved) } : route;
}

export function prepareAgentSession(session: Session, role: AgentRole, route: Route, requestedId?: string) {
  const states = session.agentSessions?.[role] ?? [];
  const state = states.find(item => sameAgent(item.ref, route));
  const current = role === "verifier" ? session.verifier?.agentSession : session.agentSession;
  // A requested ID is usable only with its original harness. A returning agent
  // gets its own saved session and the work performed since its last sync.
  const switching = !!current && !sameAgent(current, route);
  const threadId = (state && (switching || requestedId !== undefined) ? state.ref.id : undefined) ?? (current && sameAgent(current, route) && current.id === requestedId ? requestedId :
    !current && sameAgent(session.route, route) && !states.length ? requestedId : undefined);
  const changed = switching || !!state && requestedId !== undefined && state.ref.id !== requestedId;
  return { threadId, handoff: changed || threadId && state ? agentHandoff(session, role, state) : "" };
}

export function rememberAgentSession(session: Session, role: AgentRole, route: Route, id: string | undefined, complete: boolean): AgentSessionRef | undefined {
  if (!id) return;
  const ref = { agent: route.agent, backend: route.backend, id };
  session.agentSessions ??= {};
  const states = session.agentSessions[role] ??= [];
  let state = states.find(item => sameAgent(item.ref, route));
  if (!state) { state = { ref }; states.push(state); }
  state.ref = ref;
  state.settings = structuredClone(route.settings);
  if (complete) {
    state.syncedThrough = session.turns.at(-1)?.at;
    state.syncedAttempts = (session.attempts ?? []).filter(item => item.status !== "running" && item.status !== "pending").map(item => item.id);
  }
  return ref;
}

/** Undo changes the task's truth; no provider session may resume stale history. */
export function invalidateAgentSessions(session: Session): void {
  session.agentSessions = undefined;
  session.agentSession = undefined;
  session.contextByThread = undefined;
  session.verifierThreadId = undefined;
  if (session.verifier) { session.verifier.threadId = undefined; session.verifier.agentSession = undefined; session.verifier.context = undefined; }
  if (session.activeTask?.workflow) { session.activeTask.workflow.mainThreadId = undefined; session.activeTask.workflow.mainAgentSession = undefined; }
}
