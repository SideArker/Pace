import type { Session } from "../shared/types.js";
import { sanitizeTerminalOutput } from "./prompt-trace.js";

export type TaskCompletionOutcome = "success" | "failure" | "cancelled";

export type TaskCompletionEvent = {
  dedupeKey: string;
  kind: "turn" | "background_job";
  sessionId: string;
  attemptId?: string;
  jobId?: string;
  title: string;
  outcome: TaskCompletionOutcome;
  background: boolean;
  at: string;
};

export type CompletionListener = (event: TaskCompletionEvent) => void;

const MAX_SEEN_KEYS = 512;

const TERMINAL_ATTEMPT_STATUSES = new Set(["completed", "failed", "cancelled"]);

/**
 * Extract eligible historical completion keys from persisted session history.
 * Never seeds unfinished attempts (`pending` / `running` / `awaiting_user`), and
 * skips active in-memory sessions that already have a live turn job running.
 */
export function historicalCompletionKeys(
  session: Pick<Session, "id" | "turns" | "attempts">,
  options?: { activeJobSession?: boolean },
): string[] {
  if (options?.activeJobSession) return [];
  const attemptStatusById = new Map((session.attempts ?? []).map(attempt => [attempt.id, attempt.status]));
  const keys: string[] = [];
  for (const turn of session.turns) {
    keys.push(`${session.id}:turn:${turn.at}`);
    for (const attemptId of turn.attemptIds ?? []) {
      const status = attemptStatusById.get(attemptId);
      if (!status || TERMINAL_ATTEMPT_STATUSES.has(status)) {
        keys.push(`${session.id}:attempt:${attemptId}`);
      }
    }
  }
  for (const attempt of session.attempts ?? []) {
    if (TERMINAL_ATTEMPT_STATUSES.has(attempt.status)) {
      keys.push(`${session.id}:attempt:${attempt.id}`);
    }
  }
  return keys;
}

/**
 * Single typed lifecycle broadcaster for verified terminal task/turn outcomes.
 * Deduplicates by session/attempt/job key across reconnects, replays, and UI listeners,
 * and never notifies on unknown outcomes or individual tool/plan progress events.
 */
export class CompletionNotifier {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<CompletionListener>();

  subscribe(listener: CompletionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Pre-seed keys from already-persisted history so reloads/replays never trigger stale notifications. */
  seedKeys(keys: readonly string[]): void {
    for (const key of keys) {
      if (!key || this.seen.has(key)) continue;
      this.rememberKey(key);
    }
  }

  private rememberKey(key: string): void {
    this.seen.add(key);
    this.order.push(key);
    if (this.order.length > MAX_SEEN_KEYS) {
      const oldest = this.order.shift();
      if (oldest) this.seen.delete(oldest);
    }
  }

  recordOutcome(
    input: Omit<TaskCompletionEvent, "outcome" | "at"> & {
      outcome: TaskCompletionOutcome | "unknown";
      replayed?: boolean;
      at?: string;
    },
  ): TaskCompletionEvent | undefined {
    if (input.replayed || input.outcome === "unknown") return undefined;
    if (this.seen.has(input.dedupeKey)) return undefined;
    this.rememberKey(input.dedupeKey);
    const safeTitle = sanitizeTerminalOutput(input.title).replace(/\s+/g, " ").trim() || "Task";
    const event: TaskCompletionEvent = {
      dedupeKey: input.dedupeKey,
      kind: input.kind,
      sessionId: input.sessionId,
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      title: safeTitle,
      outcome: input.outcome,
      background: input.background,
      at: input.at ?? new Date().toISOString(),
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Notification failure must never break agent turn or job cleanup.
      }
    }
    return event;
  }
}
