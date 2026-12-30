import { invalidateAgentSessions } from "./agent-context.js";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { samePromptRequest } from "../shared/attachments.js";
import type { Session, TurnSummary } from "../shared/types.js";

export function normalizeProject(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}
export function projectKey(path: string): string {
  return createHash("sha256").update(normalizeProject(path)).digest("hex");
}
export function newSession(
  projectPath: string,
  mode: Session["routingMode"],
  kind?: Session["kind"],
  autoLaunchSkills?: readonly string[],
): Session {
  const now = new Date().toISOString();
  return {
    schemaVersion: 2,
    id: randomUUID(),
    ...(kind ? { kind } : {}),
    projectPath: normalizeProject(projectPath),
    createdAt: now,
    updatedAt: now,
    routingMode: mode,
    route: { agent: "codex", backend: "acp" },
    activeSkills: [],
    ...(autoLaunchSkills ? { autoLaunchSkills: [...autoLaunchSkills] } : {}),
    skillOptions: {},
    turns: [],
  };
}
export function setSteeringHistoryActive(session: Session, turns: TurnSummary[], active: boolean): void {
  const ids = new Set(turns.flatMap(turn => turn.steeringRecordIds ?? []));
  for (const record of session.steeringRecords ?? []) if (ids.has(record.id)) record.inactive = !active;
  for (const turn of turns) {
    const memberIds = new Set([...(turn.attemptIds ?? []), ...(turn.memoryAttemptIds ?? []), ...(turn.memoryAttemptId ? [turn.memoryAttemptId] : [])]);
    const previous = session.turns.filter(item => item.at < turn.at).at(-1)?.at ?? session.createdAt;
    for (const attempt of session.attempts ?? []) {
      if (attempt.role === 'aside' || attempt.role === 'status') continue;
      if (memberIds.has(attempt.id) || !attempt.publicTurnAt && attempt.startedAt >= previous && attempt.startedAt <= turn.at)
        attempt.publicInactive = !active;
      if (!active && !attempt.publicTurnAt && attempt.publicTranscript && attempt.startedAt >= turn.at) attempt.publicInactive = true;
    }
  }
  // Retractions are monotonic. Redo restores the turn, but cannot resurrect stale knowledge.
  if (!active) session.memoryRetractedAttempts = [...new Set([...(session.memoryRetractedAttempts ?? []), ...turns.flatMap(turn => [...(turn.memoryAttemptIds ?? []), ...(turn.memoryAttemptId ? [turn.memoryAttemptId] : [])])])];
}
export function rewindConversation(session: Session, index: number): TurnSummary | undefined {
  const turn = session.turns[index];
  if (!turn) return undefined;
  setSteeringHistoryActive(session, session.turns.slice(index), false);
  session.turns = session.turns.slice(0, index);
  session.undoneTurns = undefined;
  invalidateAgentSessions(session);
  session.threadId = undefined;
  session.threadTurnCount = undefined;
  session.checkpoint = undefined;
  if (session.activeTask) { session.activeTask.assessment = "unknown"; if (session.activeTask.workflow) session.activeTask.workflow.needsAssessment = true; }
  session.deferredTurn = undefined;
  return turn;
}
export function deleteConversationTurn(session: Session, index: number): void {
  if (index < 0 || index >= session.turns.length) return;
  setSteeringHistoryActive(session, session.turns.slice(index, index + 1), false);
  session.turns.splice(index, 1);
  session.undoneTurns = undefined;
  invalidateAgentSessions(session);
  session.threadId = undefined;
  session.threadTurnCount = undefined;
  session.checkpoint = undefined;
  if (session.activeTask) { session.activeTask.assessment = "unknown"; if (session.activeTask.workflow) session.activeTask.workflow.needsAssessment = true; }
  session.deferredTurn = undefined;
}
export function undoConversationTurn(session: Session): TurnSummary | undefined {
  const turn = session.turns.pop();
  if (turn) { setSteeringHistoryActive(session, [turn], false); invalidateAgentSessions(session); session.threadId = undefined; session.threadTurnCount = undefined; session.checkpoint = undefined; if (session.activeTask) { session.activeTask.assessment = "unknown"; if (session.activeTask.workflow) session.activeTask.workflow.needsAssessment = true; } session.deferredTurn = undefined; }
  return turn;
}

export function retryableTurn(session: Session): TurnSummary | undefined {
  for (let index = session.turns.length - 1; index >= 0; index--) {
    const turn = session.turns[index]!;
    if (!turn.failed || turn.cancelled) continue;
    if (!session.turns.slice(index + 1).some(later => !later.failed && samePromptRequest(later, turn))) return turn;
  }
  return undefined;
}
