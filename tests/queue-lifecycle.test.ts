import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { PaceStore, newSession, SessionConflictError } from "../src/core/sessions.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { reapplyChanges } from "../src/core/sessions-revisions.js";
import { operation } from "../src/core/operations.js";
import {
  nonExecutableQueuedOperationReason,
  queuedOperationDeleteBlockReason,
  queuedOperationEditBlockReason,
} from "../src/components/queue-steering.js";
import type { QueuedOperation } from "../src/shared/types.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pace-queue-lifecycle-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("durable queued prompt lifecycle", () => {
  test("edits, moves, and removes duplicate-text prompts strictly by operation ID", () => {
    const queue = new PromptQueue();
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const first = operation("repeat me", sessionId);
    const second = operation("repeat me", sessionId);
    const third = operation("last", sessionId);
    queue.add(sessionId, first);
    queue.add(sessionId, second);
    queue.add(sessionId, third);

    expect(queue.editById(sessionId, second.id, "repeat me edited")).toBe(true);
    expect(queue.operations(sessionId).map(op => [op.id, op.text])).toEqual([
      [first.id, "repeat me"],
      [second.id, "repeat me edited"],
      [third.id, "last"],
    ]);

    expect(queue.moveById(sessionId, second.id, -1)).toBe(true);
    expect(queue.operations(sessionId).map(op => op.id)).toEqual([second.id, first.id, third.id]);

    expect(queue.removeById(sessionId, first.id)?.id).toBe(first.id);
    expect(queue.operations(sessionId).map(op => op.id)).toEqual([second.id, third.id]);
  });

  test("ID-aware merge preserves independent append and claim, and fails closed on edit vs claim", () => {
    const sid = "22222222-2222-4222-8222-222222222222";
    const a: QueuedOperation = operation("alpha", sid);
    const b: QueuedOperation = operation("beta", sid);
    const c: QueuedOperation = operation("gamma", sid);

    // Caller removes/claims A while concurrent writer appends C
    const merged = reapplyChanges([a, b], [b], [a, b, c], "queuedPrompts") as QueuedOperation[];
    expect(merged.map(op => op.id)).toEqual([b.id, c.id]);

    // Caller edits A while concurrent writer removed/claimed A -> conflict
    expect(() =>
      reapplyChanges([a, b], [{ ...a, text: "alpha-edited" }, b], [b], "queuedPrompts"),
    ).toThrow(SessionConflictError);
  });

  test("load filters out dispatched, completed, deferred, and non-failed turn operations", async () => {
    const dir = tempDir();
    const project = join(dir, "repo");
    const store = new PaceStore(dir);
    const session = newSession(project, "manual");
    const waiting = operation("keep waiting", session.id);
    const dispatched = operation("already dispatched", session.id);
    const deferred = operation("deferred retry", session.id);
    const completed = operation("already done", session.id);
    const steeringDelivered = operation("already steered", session.id);

    session.queuedPrompts = [waiting, dispatched, deferred, completed, steeringDelivered];
    session.dispatchedOperations = [
      {
        id: dispatched.id,
        operation: dispatched,
        state: "dispatched",
        claimedAt: new Date().toISOString(),
      },
    ];
    session.deferredTurn = {
      prompt: deferred.text,
      retryAt: new Date(Date.now() + 60_000).toISOString(),
      attempt: 1,
      operation: deferred,
    };
    session.turns = [
      {
        prompt: completed.text,
        result: "ok",
        at: new Date().toISOString(),
        operation: completed,
      },
    ];
    session.steeringRecords = [
      {
        version: 1,
        id: steeringDelivered.id,
        sessionId: session.id,
        turnKey: "turn-1",
        role: "main",
        text: steeringDelivered.text,
        state: "delivered",
        createdAt: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
      },
    ];
    await store.saveChanges(session);

    const loaded = await store.load(project, session.id);
    expect(loaded?.queuedPrompts?.map(op => typeof op === "string" ? op : op.id)).toEqual([waiting.id]);
  });

  test("recoverInterruptedAttempts marks orphaned dispatched operations interrupted/uncertain without requeuing", async () => {
    const dir = tempDir();
    const project = join(dir, "repo");
    const store = new PaceStore(dir);
    const session = newSession(project, "manual");
    const op = operation("run once", session.id);
    session.dispatchedOperations = [
      {
        id: op.id,
        operation: op,
        state: "delivered",
        claimedAt: new Date().toISOString(),
        dispatchedAt: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
      },
    ];
    await store.saveChanges(session);

    const reloaded = await store.load(project, session.id);
    expect(reloaded?.queuedPrompts ?? []).toEqual([]);
    const record = reloaded?.dispatchedOperations?.find(entry => entry.id === op.id);
    expect(record?.state).toBe("interrupted");
    expect(record?.outcome).toBe("uncertain");
    expect(record?.completedAt).toBeTruthy();
  });

  test("allows deleting retired and settled unknown steering items while blocking active work and non-executable auto-dispatch", () => {
    const sid = "33333333-3333-4333-8333-333333333333";
    const retired = operation("/adopt old", sid);
    const unknownSteer = operation("maybe delivered", sid);
    const running = operation("running now", sid);
    const session = {
      steeringRecords: [
        {
          version: 1 as const,
          id: unknownSteer.id,
          sessionId: sid,
          turnKey: "tk-1",
          role: "main" as const,
          text: unknownSteer.text,
          state: "unknown" as const,
          createdAt: new Date().toISOString(),
        },
      ],
      dispatchedOperations: [],
      deferredTurn: undefined,
    };

    expect(queuedOperationEditBlockReason(retired, session, undefined)).toBeTruthy();
    expect(queuedOperationDeleteBlockReason(retired, session, undefined)).toBeUndefined();
    expect(nonExecutableQueuedOperationReason(retired, session)).toBeTruthy();

    expect(queuedOperationEditBlockReason(unknownSteer, session, undefined)).toBeTruthy();
    expect(queuedOperationDeleteBlockReason(unknownSteer, session, undefined)).toBeUndefined();
    expect(nonExecutableQueuedOperationReason(unknownSteer, session)).toBeTruthy();

    expect(queuedOperationDeleteBlockReason(running, session, { operationId: running.id, pendingSteerOperationId: undefined })).toBeTruthy();
    expect(queuedOperationDeleteBlockReason(unknownSteer, session, { operationId: undefined, pendingSteerOperationId: unknownSteer.id })).toBeTruthy();
  });
});
