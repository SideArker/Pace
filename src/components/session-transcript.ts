import { parseLegacyImageMarkers, stripImagePathsForDisplay, type ImageAttachment } from "../shared/attachments.js";
import { publicSnapshot, unfinalizedPublic } from "../core/public-transcript.js";
import type { ArtifactCardMeta } from "../core/system/artifacts.js";
import type { PublicEntry, Session, TurnSummary } from "../shared/types.js";
import { formatTurnFooter, formatTurnFooterDetails } from "./turn-format.js";
import type { Line } from "./Transcript.js";

/** Filter routine orchestrator/ACP routing chatter from the main conversation while keeping warnings/errors. */
export function isRedundantSystemNotice(text: string, intent?: string, severity?: string, noticeType?: string): boolean {
  if (severity === "warning" || severity === "error") return false;
  if (intent === "notice" && noticeType === "routing" && severity === "info") return true;
  const trimmed = text.trim();
  return (
    trimmed.startsWith("Vex routed to ") ||
    (trimmed.startsWith("Vex chose ") && trimmed.endsWith(" workflow.")) ||
    trimmed.startsWith("Vex defaulted into single workflow") ||
    trimmed.startsWith("Plan saved: ")
  );
}

/** Older ACP results concatenated working messages and then saved the same text as a final entry. */
function displayedResult(turn: TurnSummary): string {
  if (turn.failed || turn.cancelled) return turn.result;
  const final = turn.publicTranscript?.find(entry => entry.kind === 'message' && entry.id.endsWith(':final') && entry.text === turn.result);
  if (!final?.attemptId) return turn.result;
  const messages = turn.publicTranscript!.filter(entry => entry.kind === 'message' && entry.attemptId === final.attemptId && entry.id !== final.id);
  return messages.length > 1 && messages.map(entry => entry.text).join('\n\n') === final.text ? messages.at(-1)!.text : turn.result;
}

/** Rebuild displayed history from the turns retained in the saved session. */
export function linesFromSession(
  targetSession: Session,
  firstId: number,
  artifactPath: (reference: string) => string,
  inspectArtifact?: (reference: string) => ArtifactCardMeta,
): {
  lines: Line[];
  nextId: number;
} {
  targetSession = publicSnapshot(targetSession, targetSession);
  const lines: Line[] = [];
  const seenDedupeKeys = new Set<string>();
  const appendEntry = (entry: PublicEntry) => {
    if (entry.kind === "system") {
      if (entry.durability === "transient") return;
      if (isRedundantSystemNotice(entry.text, entry.intent, entry.severity, entry.noticeType)) return;
      if (entry.dedupeKey) {
        if (seenDedupeKeys.has(entry.dedupeKey)) return;
        seenDedupeKeys.add(entry.dedupeKey);
      }
    }
    const role = entry.kind === 'user' ? 'you' : entry.kind === 'message' ? 'codex' : entry.kind === 'activity' ? 'activity' : entry.kind;
    const prevRole = lines.at(-1)?.role;
    const spaceBefore =
      (role === 'you' && lines.length > 0) ||
      (role === 'activity' && prevRole === 'you') ||
      (role === 'codex' && (prevRole === 'you' || prevRole === 'activity' || prevRole === 'system'));
    const entryParsed = role === 'you' ? parseLegacyImageMarkers(entry.text, entry.attachments) : undefined;
    lines.push({
      id: id++,
      role,
      text: entryParsed ? stripImagePathsForDisplay(entryParsed.displayText, entryParsed.attachments) : entry.text,
      sourceId: entry.id,
      content: entry.content,
      ...(entryParsed?.attachments.length ? { attachments: entryParsed.attachments } : {}),
      spaceBefore,
      ...(entry.activity ? { activity: { ...entry.activity, completed: !entry.streaming } } : {}),
    });
  };
  let id = firstId;
  if (targetSession.executionSource) lines.push({ id: id++, role: "plan", text: targetSession.executionSource.plan, spaceBefore: false });
  for (const turn of targetSession.turns) {
    const result = displayedResult(turn);
    const turnParsed = parseLegacyImageMarkers(turn.displayPrompt ?? turn.prompt, turn.attachments);
    lines.push({
      id: id++, role: turn.displayPrompt ? "system" : "you",
      text: stripImagePathsForDisplay(turnParsed.displayText, turnParsed.attachments),
      ...(turnParsed.attachments.length ? { attachments: turnParsed.attachments as ImageAttachment[] } : {}),
      spaceBefore: lines.length > 0,
    });
    if (turn.publicTranscript) {
      for (const prompt of turn.steeringPrompts ?? []) lines.push({ id: id++, role: "you", text: `Steering: ${prompt}`, spaceBefore: false });
      for (const handoff of handoffsForTurn(turn)) lines.push({ id: id++, role: "handoff", text: handoff, spaceBefore: false });
      for (const entry of turn.publicTranscript) {
        if (result !== turn.result && entry.kind === 'message' && entry.text === turn.result) continue;
        const attempt = targetSession.attempts?.find(item => item.id === entry.attemptId);
        if (entry.kind === 'message' && attempt?.role === 'scout' && entry.text === attempt.result && handoffsForTurn(turn).length) continue;
        appendEntry(entry);
      }
    } else {
    for (const message of turn.systemMessages ?? []) {
      if (!isRedundantSystemNotice(message)) lines.push({
        id: id++, role: "system", text: message, spaceBefore: false,
      });
    }
    for (const prompt of turn.steeringPrompts ?? []) lines.push({ id: id++, role: "you", text: `Steering: ${prompt}`, spaceBefore: false });
    for (const handoff of handoffsForTurn(turn)) lines.push({ id: id++, role: "handoff", text: handoff, spaceBefore: false });
    for (const action of turn.activities ?? []) lines.push({
      id: id++, role: "activity", text: action.text, spaceBefore: lines.at(-1)?.role === "you",
      activity: { category: action.category, toolKind: action.toolKind, detail: action.detail, completed: true,
        outcome: action.outcome, durationMs: action.durationMs, tokens: action.tokens },
    });
    for (const item of turn.questions ?? []) lines.push({
      id: id++, role: "question", text: `${item.question}\nYou: ${item.answer}`, spaceBefore: false,
    });
    // A legacy interval is usable only for attempts still belonging to this retained history.
    const index = targetSession.turns.indexOf(turn);
    const lower = targetSession.turns[index - 1]?.at ?? targetSession.createdAt;
    for (const attempt of targetSession.attempts ?? []) {
      if (attempt.role === 'aside' || attempt.role === 'status' || attempt.publicInactive || attempt.publicTurnAt || attempt.startedAt < lower || attempt.startedAt > turn.at) continue;
      for (const observation of attempt.observations) if (observation.kind === 'answer' && observation.text && observation.text !== turn.result)
        lines.push({ id: id++, role: 'codex', text: observation.text, sourceId: `legacy:${attempt.id}:${attempt.observations.indexOf(observation)}`, spaceBefore: false });
    }
    }
    if (!turn.publicTranscript?.some(entry => entry.kind === 'message' && entry.text === result)) {
      const role = turn.cancelled ? "meta" : turn.failed ? "error" : "codex";
      const prevRole = lines.at(-1)?.role;
      lines.push({
        id: id++,
        role,
        text: result,
        spaceBefore: (role === "codex" || role === "error") && (prevRole === "you" || prevRole === "activity" || prevRole === "system"),
      });
    }
    if (turn.intent === "verify_plan" && !turn.failed) lines.push({
      id: id++, role: "verify-actions",
      text: "Planner: `/plan <zmiany>` · verifier: użyj `v <wiadomość>`",
      action: "revise-plan",
      spaceBefore: false,
    });
    if ((!turn.failed || turn.usage) && (turn.stages?.length ?? 1) > 0) lines.push({
      id: id++, role: "meta",
      text: formatTurnFooter(turn.route, turn.routeNote, turn.usage, turn.durationMs, turn.estimatedCostUsd),
      detail: formatTurnFooterDetails(turn.route, turn.routeNote, turn.usage, turn.durationMs, turn.estimatedCostUsd),
      spaceBefore: false,
    });
    for (const artifact of new Set(turn.artifacts ?? [])) lines.push({
      id: id++,
      role: "artifact",
      text: artifactPath(artifact),
      ...(inspectArtifact ? { artifact: inspectArtifact(artifact) } : {}),
      spaceBefore: false,
    });
    lines.push({ id: id++, role: "divider", text: "", spaceBefore: false });
  }
  const pendingEntries = unfinalizedPublic(targetSession);
  const pendingAttempts = new Set(pendingEntries.map(entry => entry.attemptId));
  const requests = new Set<string>();
  for (const attempt of targetSession.attempts ?? []) if (pendingAttempts.has(attempt.id) && attempt.publicRequest && !requests.has(attempt.publicRequest.id)) {
    requests.add(attempt.publicRequest.id);
    lines.push({ id: id++, role: attempt.publicRequest.display ? 'system' : 'you', text: attempt.publicRequest.text, spaceBefore: true });
  }
  for (const entry of pendingEntries) appendEntry(entry);
  for (const side of [...targetSession.sideAnswers ?? []].sort((a, b) => a.snapshotAt.localeCompare(b.snapshotAt))) {
    lines.push({ id: id++, role: 'you', text: `/btw ${side.question}`, sourceId: `side:${side.id}:question`, spaceBefore: true });
    const entries = targetSession.attempts?.find(attempt => attempt.id === side.attemptId)?.publicTranscript ?? [];
    for (const entry of entries) {
      if (entry.kind === 'message') lines.push({ id: id++, role: 'side', text: entry.text, sourceId: entry.id, content: entry.content, spaceBefore: false });
      else appendEntry(entry);
    }
    const result = side.error ?? side.result ?? '[Side answer interrupted]';
    if (!entries.some(entry => entry.kind === 'message' && entry.text === result)) lines.push({ id: id++, role: side.error ? 'error' : 'side', text: result, sourceId: `side:${side.id}:answer`, spaceBefore: false });
  }
  if (targetSession.deferredTurn) lines.push({
    id: id++, role: "meta", spaceBefore: false,
    text: `Automatic ${targetSession.deferredTurn.reason ?? "usage"} retry: ${targetSession.deferredTurn.reason === "network" ? "checking connection" : `resuming after ${new Date(targetSession.deferredTurn.retryAt).toLocaleString()}`}. Press Esc to cancel.`,
  });
  return { lines, nextId: id };
}

/** Stage data is authoritative; traces recover reused handoffs after a resumed scout. */
export function handoffsForTurn(turn: TurnSummary): string[] {
  return [...new Set([...(turn.scoutHandoff ? [turn.scoutHandoff] : []), ...(turn.stages ?? []).flatMap(stage => stage.handoff ? [stage.handoff] : [])])];
}
