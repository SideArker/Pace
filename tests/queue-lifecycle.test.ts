import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { PaceStore, newSession, SessionConflictError } from "../src/core/sessions.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { reapplyChanges } from "../src/core/sessions-revisions.js";
import { operation } from "../src/core/operations.js";
import {
  hasUnresolvedInterruption,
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

  test("atomic production claim rejects a deleted or revised candidate from a stale queue snapshot", async () => {
    const root = tempDir(), project = join(root, "repo"), store = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("original", session.id);
    session.queuedPrompts = [item]; await store.saveChanges(session);
    const selected = structuredClone(item);
    await store.update(session, latest => { latest.queuedPrompts = [{ ...item, text: "edited before claim" }]; });
    expect(await store.withQueuedOperation(session, selected, async () => "launched")).toBeUndefined();
    let saved = (await store.load(project, session.id))!;
    expect(saved.queuedPrompts).toEqual([{ ...item, text: "edited before claim" }]);
    expect(saved.dispatchedOperations ?? []).toEqual([]);
    await store.update(saved, latest => { latest.queuedPrompts = []; });
    expect(await store.withQueuedOperation(session, { ...item, text: "edited before claim" }, async () => "launched")).toBeUndefined();
    saved = (await store.load(project, session.id))!;
    expect(saved.queuedPrompts).toEqual([]); expect(saved.dispatchedOperations ?? []).toEqual([]);
  });

  test("claim validates admission against a concurrent durable update", async () => {
    const root = tempDir(), project = join(root, "repo"), writer = new PaceStore(root), claimant = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("wait", session.id);
    session.queuedPrompts = [item]; await writer.saveChanges(session);
    let entered!: () => void, release!: () => void;
    const insideWrite = new Promise<void>(resolve => { entered = resolve; });
    const holdWrite = new Promise<void>(resolve => { release = resolve; });
    const update = writer.update(session, async latest => {
      entered(); await holdWrite;
      latest.deferredTurn = { prompt: item.text, retryAt: new Date(Date.now() + 60_000).toISOString(), attempt: 1 };
    }, false);
    await insideWrite;
    let launched = false;
    const claim = claimant.withQueuedOperation(session, item, async () => { launched = true; }, latest => !latest.deferredTurn);
    release(); await update;
    expect(await claim).toBeUndefined();
    expect(launched).toBe(false);
    const saved = await claimant.load(project, session.id);
    expect(saved?.queuedPrompts).toEqual([item]);
    expect(saved?.dispatchedOperations ?? []).toEqual([]);
  });

  test("independent stores cannot claim the same durable operation while dispatch is owned", async () => {
    const root = tempDir(), project = join(root, "repo"), storeA = new PaceStore(root), storeB = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("run once", session.id);
    session.queuedPrompts = [item]; await storeA.saveChanges(session);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let launched = 0;
    const first = storeA.withQueuedOperation(session, item, async saved => {
      launched++; await held;
      await storeA.update(saved, latest => {
        const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
        record.state = "completed"; record.outcome = "succeeded";
      }, false);
      return true;
    });
    await vi.waitFor(async () => expect((await storeB.load(project, session.id))?.dispatchedOperations).toContainEqual(expect.objectContaining({ id: item.id, state: "dispatched" })));
    await expect(storeB.withQueuedOperation(session, item, async () => { launched++; return true; })).rejects.toThrow("owned");
    expect(launched).toBe(1);
    release(); await expect(first).resolves.toBe(true);
    expect((await storeB.load(project, session.id))?.dispatchedOperations).toContainEqual(expect.objectContaining({ id: item.id, state: "completed", outcome: "succeeded" }));
  });

  test("a failed claim persistence leaves the durable prompt waiting and retryable", async () => {
    const root = tempDir(), project = join(root, "repo"), store = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("run once", session.id);
    session.queuedPrompts = [item]; await store.saveChanges(session);
    const write = vi.spyOn(store as unknown as { write: () => Promise<never> }, "write").mockRejectedValueOnce(new Error("disk write failed"));
    await expect(store.withQueuedOperation(session, item, async () => "must not run")).rejects.toThrow("disk write failed");
    write.mockRestore();
    const saved = (await store.load(project, session.id))!;
    expect(saved.queuedPrompts).toEqual([JSON.parse(JSON.stringify(item))]);
    expect(saved.dispatchedOperations ?? []).toEqual([]);
    await expect(store.withQueuedOperation(session, item, async () => "retry ran")).resolves.toBe("retry ran");
  });

  test("durable operation lifecycle rejects backward and identity-changing transitions", async () => {
    const root = tempDir(), project = join(root, "repo"), store = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("run once", session.id);
    session.queuedPrompts = [item]; await store.saveChanges(session);
    const claimResult = await store.withQueuedOperation(session, item, async saved => store.update(saved, latest => {
      latest.dispatchedOperations![0]!.state = "completed";
      latest.dispatchedOperations![0]!.outcome = "succeeded";
    }, false));
    expect(claimResult?.dispatchedOperations?.[0]?.state).toBe("completed");
    expect((await store.load(project, session.id))?.dispatchedOperations?.[0]?.state).toBe("completed");
    await expect(store.update(claimResult!, latest => { latest.dispatchedOperations!.find(record => record.id === item.id)!.state = "delivered"; }, false)).rejects.toThrow("Invalid queued operation lifecycle transition");
    await expect(store.update(claimResult!, latest => { latest.dispatchedOperations!.find(record => record.id === item.id)!.operation.text = "mutated"; }, false)).rejects.toThrow("identity cannot change");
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

  test("clears deferredTurn on interrupted lead recovery and pauses auto-drain until a newer turn completes", async () => {
    const dir = tempDir();
    const project = join(dir, "repo");
    const store = new PaceStore(dir);
    const session = newSession(project, "manual");
    const deferredOp = operation("retry me", session.id);
    const queuedOp = operation("after crash", session.id);
    const startedAt = new Date(Date.now() - 5_000).toISOString();
    session.attempts = [
      {
        id: "attempt-interrupted",
        taskId: session.id,
        generation: 1,
        stage: "final",
        role: "main",
        status: "running",
        route: session.route,
        startedAt,
        observations: [],
      },
    ];
    session.deferredTurn = {
      prompt: deferredOp.text,
      retryAt: new Date(Date.now() - 1_000).toISOString(),
      attempt: 1,
      reason: "network",
      operation: deferredOp,
    };
    session.queuedPrompts = [queuedOp];
    await store.saveChanges(session);

    const reloaded = (await store.load(project, session.id))!;
    expect(reloaded.deferredTurn).toBeUndefined();
    expect(reloaded.attempts?.[0]?.status).toBe("failed");
    expect(hasUnresolvedInterruption(reloaded)).toBe(true);

    reloaded.attempts!.push({
      id: "attempt-recovered",
      taskId: session.id,
      generation: 1,
      stage: "final",
      role: "main",
      status: "completed",
      route: session.route,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      observations: [],
    });
    expect(hasUnresolvedInterruption(reloaded)).toBe(false);
  });

  test("allows dispatched -> waiting only for deferred retry while rejecting delivered -> waiting", async () => {
    const root = tempDir(), project = join(root, "repo"), store = new PaceStore(root);
    const session = newSession(project, "manual"), item = operation("defer me", session.id);
    session.queuedPrompts = [item]; await store.saveChanges(session);
    const deferred = await store.withQueuedOperation(session, item, async saved => store.update(saved, latest => {
      const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
      record.state = "waiting";
      record.outcome = "deferred";
    }, false));
    expect(deferred?.dispatchedOperations?.[0]).toMatchObject({ state: "waiting", outcome: "deferred" });

    const redispatched = await store.update(deferred!, latest => {
      const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
      record.state = "dispatched";
      record.dispatchedAt = new Date().toISOString();
    }, false);
    const delivered = await store.update(redispatched, latest => {
      const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
      record.state = "delivered";
      record.deliveredAt = new Date().toISOString();
    }, false);
    await expect(store.update(delivered, latest => {
      const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
      record.state = "waiting";
      record.outcome = "deferred";
    }, false)).rejects.toThrow("Invalid queued operation lifecycle transition");
  });
});
