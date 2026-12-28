import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { operation } from "../src/core/operations.js";

const runtime = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("../src/components/app/runtime.js", () => ({ get store() { return runtime.store; } }));

let root: string | undefined;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; vi.resetModules(); vi.restoreAllMocks(); });

it("TUI queue claim uses durable ownership and keeps the operation until dispatch is handed off", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-tui-claim-"));
  const store = new PaceStore(root); runtime.store = store;
  const session = newSession(join(root, "repo"), "manual"), queued = operation("run once", session.id);
  session.queuedPrompts = [queued]; await store.saveChanges(session);
  const { usePromptQueue } = await import("../src/components/app/usePromptQueue.js");
  const state = {
    jobs: { current: new Map() }, sessionRef: { current: undefined }, sessionRecords: { current: new Map() },
    queueSaves: { current: new Map() }, activeSessionId: { current: session.id }, session,
    setQueueVersion: vi.fn(),
  } as never;
  const queue = usePromptQueue({ state, transcript: { addFor: vi.fn(), add: vi.fn() } as never });
  queue.syncSessionQueue(session.id, session);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const dispatch = vi.fn(async () => { await held; return true; });
  const claim = queue.claimNextQueuedOperation(session.id, session, { targetId: queued.id }, dispatch);
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  const savedWhileOwned = (await new PaceStore(root).load(session.projectPath, session.id))!;
  expect(savedWhileOwned.queuedPrompts).toEqual([]);
  expect(savedWhileOwned.dispatchedOperations).toContainEqual(expect.objectContaining({ id: queued.id, state: "dispatched" }));
  await expect(new PaceStore(root).withQueuedOperation(session, queued, async () => "duplicate")).rejects.toThrow("owned");
  release(); await expect(claim).resolves.toEqual(queued);
  expect(queue.promptQueue.current.operations(session.id)).toEqual([]);
});

it("TUI drains an operation appended by another store while the current turn runs", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-tui-claim-"));
  const store = new PaceStore(root), other = new PaceStore(root); runtime.store = store;
  const session = newSession(join(root, "repo"), "manual");
  const first = operation("first", session.id), second = operation("second", session.id);
  session.queuedPrompts = [first]; await store.saveChanges(session);
  const { usePromptQueue } = await import("../src/components/app/usePromptQueue.js");
  const state = {
    jobs: { current: new Map() }, sessionRef: { current: undefined }, sessionRecords: { current: new Map() },
    queueSaves: { current: new Map() }, activeSessionId: { current: session.id }, session, setQueueVersion: vi.fn(),
  } as never;
  const queue = usePromptQueue({ state, transcript: { addFor: vi.fn(), add: vi.fn() } as never });
  queue.syncSessionQueue(session.id, session);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const launched: string[] = [];
  const claim = queue.claimNextQueuedOperation(session.id, session, undefined, async item => {
    launched.push(item.id);
    if (item.id === first.id) await held;
    await store.update(session, latest => {
      const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
      record.state = "completed"; record.outcome = "succeeded";
    }, false);
    return true;
  });
  await vi.waitFor(() => expect(launched).toEqual([first.id]));
  await other.update(session, latest => { latest.queuedPrompts!.push(second); }, false);
  release(); await claim;
  expect(launched).toEqual([first.id, second.id]);
  expect((await other.load(session.projectPath, session.id))?.queuedPrompts).toEqual([]);
});

it("does not drain the next prompt when completion was not persisted", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-tui-claim-"));
  const store = new PaceStore(root); runtime.store = store;
  const session = newSession(join(root, "repo"), "manual");
  const first = operation("first", session.id), second = operation("second", session.id);
  session.queuedPrompts = [first, second]; await store.saveChanges(session);
  const { usePromptQueue } = await import("../src/components/app/usePromptQueue.js");
  const state = {
    jobs: { current: new Map() }, sessionRef: { current: undefined }, sessionRecords: { current: new Map() },
    queueSaves: { current: new Map() }, activeSessionId: { current: session.id }, session, setQueueVersion: vi.fn(),
  } as never;
  const queue = usePromptQueue({ state, transcript: { addFor: vi.fn(), add: vi.fn() } as never });
  queue.syncSessionQueue(session.id, session);
  const dispatch = vi.fn(async () => true);
  await queue.claimNextQueuedOperation(session.id, session, undefined, dispatch);
  expect(dispatch).toHaveBeenCalledOnce();
  const saved = await store.load(session.projectPath, session.id);
  expect(saved?.queuedPrompts).toEqual([second]);
  expect(saved?.dispatchedOperations).toContainEqual(expect.objectContaining({ id: first.id, state: "interrupted", outcome: "uncertain" }));
});

it("does not claim a prompt removed while an earlier queue save is still in flight", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-tui-claim-"));
  const store = new PaceStore(root); runtime.store = store;
  const session = newSession(join(root, "repo"), "manual");
  const queued = operation("remove me", session.id);
  session.queuedPrompts = [queued]; await store.saveChanges(session);
  const { usePromptQueue } = await import("../src/components/app/usePromptQueue.js");
  let releaseSave!: () => void;
  const queueSaves = new Map<string, Promise<void>>();
  queueSaves.set(session.id, new Promise<void>(resolve => { releaseSave = resolve; }));
  const state = {
    jobs: { current: new Map() }, sessionRef: { current: session }, sessionRecords: { current: new Map([[session.id, session]]) },
    queueSaves: { current: queueSaves }, activeSessionId: { current: session.id }, session, setQueueVersion: vi.fn(),
  } as never;
  const queue = usePromptQueue({ state, transcript: { addFor: vi.fn(), add: vi.fn() } as never });
  queue.syncSessionQueue(session.id, session);
  const dispatch = vi.fn(async () => true);
  const claim = queue.claimNextQueuedOperation(session.id, session, { targetId: queued.id }, dispatch);
  // Remove the item while the first save is still pending; claim must wait and observe removal.
  queue.promptQueue.current.removeById(session.id, queued.id);
  releaseSave();
  await expect(claim).resolves.toBeUndefined();
  expect(dispatch).not.toHaveBeenCalled();
});
