import { randomUUID } from 'node:crypto';
import type { PublicEntry, Session, StageAttempt, TurnSummary } from '../shared/types.js';
import type { Progress, UserAnswers, UserQuestion } from "./agent.js";
import { formatQuestionTranscriptAnswer } from './user-questions.js';

// Deliberately process memory only: neither drafts nor the redaction dictionary is persisted.
const publicClock = new Map<string, number>();
export function publicAt(sessionId: string): string { const now = Math.max(Date.now(), (publicClock.get(sessionId) ?? 0) + 1); publicClock.set(sessionId, now); return new Date(now).toISOString(); }
const secrets = new Map<string, Set<string>>();
const structural = /^(?:id|.*Id|.*Ids|at|.*At|role|kind|category|toolKind|status|state|stage|model|effort|projectPath|threadId|memoryRevision|host|nonce|start|intent|choice|source|version|fileEdits|artifacts|paths)$/;
export function rememberSecrets(session: Pick<Session, 'id'>, questions: UserQuestion[], answers?: UserAnswers): void {
  const values = secrets.get(session.id) ?? new Set<string>();
  const record = (q: UserQuestion) => {
    if (!q.isSecret) return;
    for (const text of [q.question, q.header, ...q.options.flatMap(o => [o.label, o.description]), ...(answers?.[q.id]?.answers ?? [])]) {
      if (text) values.add(text);
    }
  };
  for (const q of questions) {
    record(q);
    if (q.noteField) {
      if (q.isSecret) {
        for (const text of answers?.[q.noteField.id]?.answers ?? []) if (text) values.add(text);
      } else {
        record(q.noteField);
      }
    }
  }
  if (values.size) secrets.set(session.id, values);
}
export function publicText(session: Pick<Session, 'id'>, text: string): string {
  for (const secret of [...secrets.get(session.id) ?? []].sort((a, b) => b.length - a.length)) text = text.split(secret).join('[hidden]');
  return text;
}
export function publicFailure(session: Pick<Session, 'id'>, error: unknown): unknown {
  if (!(error instanceof Error)) return typeof error === 'string' ? publicText(session, error) : error;
  const message = publicText(session, error.message);
  if (message !== error.message) {
    try { Object.defineProperty(error, 'message', { value: message, configurable: true, writable: true }); }
    catch { return new Error(message); }
  }
  return error;
}
/** Applied at production and again at serialization, including rejected snapshots. */
export function publicSnapshot<T>(session: Pick<Session, 'id'>, value: T): T {
  const visit = (item: unknown, key = ''): unknown => typeof item === 'string' ? structural.test(key) ? item : publicText(session, item)
    : Array.isArray(item) ? item.map(value => visit(value, key))
    : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, value]) => [key, visit(value, key)])) : item;
  return visit(value) as T;
}
export function upsertPublic(attempt: StageAttempt, entry: Omit<PublicEntry, 'at' | 'attemptId' | 'role'>) {
  const entries = attempt.publicTranscript ??= [];
  const index = entries.findIndex(item => item.id === entry.id);
  const next: PublicEntry = { ...entry, at: index >= 0 ? entries[index]!.at : publicAt(attempt.taskId), role: attempt.role, attemptId: attempt.id };
  if (index >= 0) entries[index] = next; else entries.push(next);
}
export function recordPublicProgress(session: Session, attempt: StageAttempt, event: Progress): Progress {
  if (event.kind === 'question') {
    rememberSecrets(session, event.questions);
    for (const q of event.questions) upsertPublic(attempt, { id: `${attempt.id}:question:${event.id}:${q.id}`, kind: 'question', text: q.isSecret ? '[hidden question]' : q.question });
    return { ...event, respond: (answers: UserAnswers) => {
      rememberSecrets(session, event.questions, answers);
      for (const q of event.questions) {
        const display = formatQuestionTranscriptAnswer(q, answers);
        upsertPublic(attempt, { id: `${attempt.id}:question:${event.id}:${q.id}`, kind: 'question', text: `${q.isSecret ? '[hidden question]' : publicText(session, q.question)}\nYou: ${publicText(session, display)}` });
      }
      event.respond(answers);
    } };
  }
  const safe = secrets.get(session.id)?.size ? publicSnapshot(session, event) : event;
  if (safe.kind === 'userMessage') upsertPublic(attempt, { id: `${attempt.id}:user:${safe.id}`, kind: 'user', text: safe.text, content: safe.content });
  if (safe.kind === 'message') upsertPublic(attempt, { id: `${attempt.id}:message:${safe.id ?? 'response'}`, kind: 'message', text: safe.text, content: safe.content, streaming: safe.completed === false });
  if (safe.kind === 'activity') upsertPublic(attempt, { id: `${attempt.id}:activity:${safe.id}`, kind: 'activity', text: safe.title, activity: { data: safe.data, category: safe.category, toolKind: safe.toolKind, text: safe.title, detail: safe.detail, outcome: safe.outcome }, streaming: !safe.completed });
  if (safe.kind === 'system') {
    if (safe.durability === 'transient') return safe;
    const entries = attempt.publicTranscript ?? [];
    if (safe.dedupeKey && entries.some(item => item.kind === 'system' && item.dedupeKey === safe.dedupeKey)) return safe;
    upsertPublic(attempt, {
      id: `${attempt.id}:system:${randomUUID()}`,
      kind: 'system',
      severity: safe.severity,
      ...(safe.intent ? { intent: safe.intent } : {}),
      ...(safe.noticeType ? { noticeType: safe.noticeType } : {}),
      ...(safe.durability ? { durability: safe.durability } : {}),
      ...(safe.dedupeKey ? { dedupeKey: safe.dedupeKey } : {}),
      text: safe.text,
    });
  }
  return safe;
}
export function finishPublic(attempt: StageAttempt, result?: string) {
  const entries = attempt.publicTranscript ??= [];
  for (const entry of entries) entry.streaming = false;
  if (result?.trim() && !entries.some(entry => entry.kind === 'message' && entry.text === result)) upsertPublic(attempt, { id: `${attempt.id}:final`, kind: 'message', text: result });
}
export function transferPublic(session: Session, attempts: StageAttempt[], turn: TurnSummary, prefix: PublicEntry[] = [], suffix: PublicEntry[] = []) {
  const owners = new Set([...prefix.flatMap(entry => entry.attemptId ? [entry.attemptId] : []), ...attempts.map(item => item.id)]);
  turn.attemptIds = [...owners];
  turn.publicTranscript = publicSnapshot(session, [...prefix, ...attempts.flatMap(item => item.publicTranscript ?? []), ...suffix]);
  for (const attempt of session.attempts ?? []) if (owners.has(attempt.id)) { attempt.publicTurnAt = turn.at; delete attempt.publicTranscript; delete attempt.publicRequest; }
}
/** New records have explicit ownership. Legacy evidence is eligible only inside an active turn's time interval. */
export function unfinalizedPublic(session: Session): PublicEntry[] {
  const active = new Set(session.turns.map(turn => turn.at));
  const last = session.turns.at(-1)?.at ?? session.createdAt;
  const retracted = new Set((session.undoneTurns ?? []).flatMap(turn => turn.attemptIds ?? []));
  return (session.attempts ?? []).filter(a => a.role !== 'status' && a.role !== 'aside' && !a.publicInactive && !retracted.has(a.id) &&
    (!a.publicTurnAt || active.has(a.publicTurnAt)) && a.startedAt >= last).flatMap(a => a.publicTranscript ?? []);
}
