import { SteeringNotInjectedError } from "../core/agent.js";
import { randomUUID } from "node:crypto";
import type { PromptQueue } from "../core/prompt-queue.js";
import { retiredOperation, validateOperationTarget } from "../core/operations.js";
import type { QueuedOperation, Session } from "../shared/types.js";
import type { TurnJob } from "./turn-runner.js";

/** Resolve index of a tracked queue operation ID, falling back safely if that ID disappeared. */
export function resolveQueueSelectionIndex(
  operations: readonly Pick<QueuedOperation, "id">[],
  selectedOpId: string | undefined,
  fallbackIndex: number,
): number {
  if (!operations.length) return 0;
  if (selectedOpId) {
    const idx = operations.findIndex(op => op.id === selectedOpId);
    if (idx >= 0) return idx;
  }
  return Math.max(0, Math.min(fallbackIndex, operations.length - 1));
}

/** Return true when the latest lead attempt or dispatched operation was interrupted without a newer completed turn. */
export function hasUnresolvedInterruption(
  session: Pick<Session, "attempts" | "dispatchedOperations" | "turns"> | undefined,
): boolean {
  if (!session) return false;
  const leadAttempts = (session.attempts ?? []).filter(
    attempt => attempt.role === "main" || attempt.role === "scout" || attempt.role === "verifier",
  );
  const latestLeadAttempt = leadAttempts.at(-1);
  if (
    latestLeadAttempt?.status === "failed" &&
    (latestLeadAttempt.acpFailure?.interrupted ||
      latestLeadAttempt.error?.startsWith("Pace stopped before this execution"))
  ) {
    const interruptedAt = Date.parse(latestLeadAttempt.finishedAt ?? latestLeadAttempt.startedAt);
    const lastTurn = session.turns.at(-1);
    const supersededByTurn = !!lastTurn && !lastTurn.failed && Number.isFinite(interruptedAt) && Date.parse(lastTurn.at) > interruptedAt;
    if (!supersededByTurn) return true;
  }
  for (const record of session.dispatchedOperations ?? []) {
    if (record.state !== "interrupted") continue;
    const interruptedAt = Date.parse(record.completedAt ?? record.claimedAt);
    if (!Number.isFinite(interruptedAt)) return true;
    const supersededByAttempt = leadAttempts.some(
      attempt =>
        attempt.status === "completed" &&
        attempt.id !== record.attemptId &&
        Date.parse(attempt.finishedAt ?? attempt.startedAt) >= interruptedAt,
    );
    const lastTurn = session.turns.at(-1);
    const supersededByTurn = !!lastTurn && !lastTurn.failed && Date.parse(lastTurn.at) > interruptedAt;
    if (!supersededByAttempt && !supersededByTurn) return true;
  }
  return false;
}

/** Return a reason if a queued operation is ineligible for automatic dispatch. */
export function nonExecutableQueuedOperationReason(
  op: QueuedOperation,
  session: Pick<Session, "steeringRecords" | "dispatchedOperations"> | undefined,
): string | undefined {
  const retired = retiredOperation(op);
  if (retired) return retired;
  const steering = session?.steeringRecords?.find(record => record.id === op.id);
  if (steering) {
    return `This queued operation is recorded as ${steering.state} steering and will not run automatically.`;
  }
  const dispatched = session?.dispatchedOperations?.find(record => record.id === op.id && record.state !== "waiting");
  if (dispatched) {
    return `This queued operation is already ${dispatched.state}${dispatched.outcome ? ` (${dispatched.outcome})` : ""} and will not run again automatically.`;
  }
  return undefined;
}

/** Return a user-facing reason if a queued operation cannot be deleted from the waiting queue. */
export function queuedOperationDeleteBlockReason(
  op: QueuedOperation,
  session: Pick<Session, "deferredTurn" | "steeringRecords"> | undefined,
  job: Pick<TurnJob, "operationId" | "pendingSteerOperationId"> | undefined,
): string | undefined {
  if (job?.operationId === op.id) return "This queued operation is currently executing.";
  if (job?.pendingSteerOperationId === op.id) return "This queued operation is currently being sent as steering.";
  if (session?.deferredTurn?.operation?.id === op.id) {
    return "This queued operation is owned by a scheduled automatic retry. Cancel the retry (Esc) to clear it.";
  }
  return undefined;
}

/** Return a user-facing reason if a queued operation cannot be edited, reordered, or steered right now. */
export function queuedOperationEditBlockReason(
  op: QueuedOperation,
  session: Pick<Session, "deferredTurn" | "steeringRecords" | "dispatchedOperations"> | undefined,
  job: Pick<TurnJob, "operationId" | "pendingSteerOperationId"> | undefined,
): string | undefined {
  if (retiredOperation(op)) return "Retired queued operations cannot be modified. Delete them to clear.";
  if (job?.operationId === op.id) return "This queued operation is already executing.";
  if (job?.pendingSteerOperationId === op.id) return "This queued operation is currently being sent as steering.";
  const steering = session?.steeringRecords?.find(record => record.id === op.id);
  if (steering) {
    return steering.state === "unknown"
      ? "Steering delivery is uncertain; delete this entry to clear it rather than modifying or resending it."
      : `This queued operation is already recorded as ${steering.state} steering.`;
  }
  if (session?.deferredTurn?.operation?.id === op.id) {
    return "This queued operation is owned by a scheduled automatic retry.";
  }
  const dispatched = session?.dispatchedOperations?.find(record => record.id === op.id && record.state !== "waiting");
  if (dispatched) {
    return `This queued operation was already ${dispatched.state}${dispatched.outcome ? ` (${dispatched.outcome})` : ""}.`;
  }
  return undefined;
}

/** Return a user-facing reason if a queued operation cannot be mutated or steered right now. */
export const queuedOperationBlockReason = queuedOperationEditBlockReason;

/** Keep the operation queued until the active turn confirms receipt. */
export async function steerQueuedPrompt(
  sessionId: string,
  targetIdOrIndex: string | number,
  jobs: ReadonlyMap<string, TurnJob>,
  queue: PromptQueue,
): Promise<string> {
  const job = jobs.get(sessionId);
  const item = typeof targetIdOrIndex === "string"
    ? queue.getOperationById(sessionId, targetIdOrIndex)
    : queue.operations(sessionId)[targetIdOrIndex];
  if (!item) throw new Error("This queued prompt is no longer available.");
  if (!job?.steer || job.controller.signal.aborted) throw new Error("Wait for an active agent turn before steering. The prompt remains queued.");
  if (job.pendingSteer) throw new Error("A steering message is already being sent.");
  if (job.operationId === item.id) throw new Error("This queued prompt is already running.");
  if (job.session.deferredTurn?.operation?.id === item.id) throw new Error("This queued prompt is owned by a scheduled automatic retry.");
  if (item.intent || item.role !== "main" || item.text.trimStart().startsWith("/"))
    throw new Error("Only regular prompts can steer a turn. Queued commands keep their original action.");
  if (item.attachments?.length)
    throw new Error("Steering prompts with image attachments is not supported yet. The prompt remains queued.");
  validateOperationTarget(job.session, item);
  if (!job.persistSteering) throw new Error("Steering persistence is unavailable. The prompt remains queued.");
  const text = item.text;
  const send = job.steer;
  const persist = job.persistSteering;
  const pending = Promise.resolve().then(async () => {
    const current = () => job.session.steeringRecords!.find(record => record.id === item.id)!;
    const existing = job.session.steeringRecords?.find(record => record.id === item.id);
    if (existing && (existing.state !== "pending" || existing.text !== text))
      throw new Error(`Steering delivery is ${existing.state}; it will not be sent again automatically. Review the saved record before submitting a new message.`);
    if (existing && existing.taskId !== job.session.activeTask?.id)
      throw new Error("This unsent steering belongs to a different task. Review it before submitting a new message.");
    if (existing) {
      job.turnKey ??= randomUUID();
      Object.assign(existing, { turnKey: job.turnKey, attemptId: job.steerAttemptId, role: job.steerRole ?? "main" });
    }
    if (!existing) {
      job.turnKey ??= randomUUID();
      const attempt = job.session.attempts?.find(record => record.id === job.steerAttemptId);
      (job.session.steeringRecords ??= []).push({
        version: 1, id: item.id, sessionId, taskId: job.session.activeTask?.id,
        turnKey: job.turnKey, attemptId: job.steerAttemptId, threadId: attempt?.threadId, agentSession: attempt?.agentSession,
        role: job.steerRole ?? "main", text, state: "pending", createdAt: new Date().toISOString(),
      });
    }
    await persist();
    // Write ahead of the non-idempotent runner call. A crash from this point
    // leaves an uncertain delivery, never an operation eligible for auto retry.
    current().state = "unknown";
    await persist();
    try {
      await send(text);
      current().state = "delivered";
      current().deliveredAt = new Date().toISOString();
      await persist();
    } catch (error) {
      current().state = error instanceof SteeringNotInjectedError ? "pending" : "unknown";
      current().deliveredAt = undefined;
      current().error = String(error);
      await persist().catch(() => {}); // The write-ahead unknown record is durable.
      if (error instanceof SteeringNotInjectedError) throw error;
      throw new Error(`Steering delivery is unknown: ${String(error)}. Review the saved record before submitting a new message.`, { cause: error });
    }
    queue.acknowledge(sessionId, item.id);
    (job.steeredPrompts ??= []).push(text);
  });
  job.pendingSteerOperationId = item.id;
  job.pendingSteer = pending;
  try { await pending; return text; }
  finally {
    if (job.pendingSteer === pending) {
      job.pendingSteer = undefined;
      job.pendingSteerOperationId = undefined;
    }
  }
}
