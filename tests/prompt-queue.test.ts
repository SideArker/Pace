import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PromptQueue, applyQueueMutation } from "../src/core/prompt-queue.js";
import { PaceStore, newSession } from "../src/core/sessions.js";

describe("PromptQueue", () => {
  it("runs prompts in order within each conversation", () => {
    const queue = new PromptQueue();
    expect(queue.add("first", "one")).toBe(1);
    expect(queue.add("first", "two")).toBe(2);
    expect(queue.add("second", "other")).toBe(1);
    expect(queue.take("first")).toBe("one");
    expect(queue.take("second")).toBe("other");
    expect(queue.take("first")).toBe("two");
    expect(queue.take("first")).toBeUndefined();
  });

  it("clears pending prompts without affecting another conversation", () => {
    const queue = new PromptQueue();
    queue.add("first", "one");
    queue.add("first", "two");
    queue.add("second", "other");
    expect(queue.clear("first")).toBe(2);
    expect(queue.list("first")).toEqual([]);
    expect(queue.take("second")).toBe("other");
  });

  it("supports inspecting, editing, removing, and popping queued prompts", () => {
    const queue = new PromptQueue();
    queue.add("sess", "prompt 1");
    queue.add("sess", "prompt 2");
    queue.add("sess", "prompt 3");

    expect(queue.get("sess", 1)).toBe("prompt 2");
    expect(queue.set("sess", 1, "prompt 2 edited")).toBe(true);
    expect(queue.get("sess", 1)).toBe("prompt 2 edited");

    expect(queue.pop("sess")).toBe("prompt 3");
    expect(queue.list("sess")).toEqual(["prompt 1", "prompt 2 edited"]);

    expect(queue.remove("sess", 0)).toBe("prompt 1");
    expect(queue.list("sess")).toEqual(["prompt 2 edited"]);

    expect(queue.remove("sess", 5)).toBeUndefined();
    expect(queue.set("sess", 5, "nope")).toBe(false);
  });

  it("reports each queue change and restores saved prompts without rewriting them", () => {
    const changes: string[][] = [];
    const queue = new PromptQueue((_id, prompts) => changes.push(prompts.map(item => item.text)));
    queue.restore("sess", ["one"]);
    expect(changes).toEqual([]);
    queue.add("sess", "two");
    queue.set("sess", 0, "edited");
    queue.take("sess");
    queue.clear("sess");
    expect(changes).toEqual([["one", "two"], ["edited", "two"], ["two"], []]);
  });

  it("reorders queued prompts and preserves concurrent appends during applyQueueMutation", () => {
    const queue = new PromptQueue();
    queue.add("sess", "first");
    queue.add("sess", "second");
    queue.add("sess", "third");
    expect(queue.move("sess", 2, 0)).toBe(true);
    expect(queue.list("sess")).toEqual(["third", "first", "second"]);
    expect(queue.move("sess", 0, 0)).toBe(false);
    expect(queue.move("sess", -1, 1)).toBe(false);

    const ops = [...queue.operations("sess")];
    const concurrent = { id: "extra", sessionId: "sess", text: "fourth", createdAt: new Date().toISOString() };
    const reordered = applyQueueMutation([...ops, concurrent], { kind: "reorder", ids: [ops[1]!.id, ops[0]!.id, ops[2]!.id] });
    expect(reordered.map(item => (typeof item === "string" ? item : item.text))).toEqual(["first", "third", "second", "fourth"]);
  });

  it("edits by operation id across duplicate prompts, concurrent dequeues, and PaceStore restart reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-queue-persist-"));
    try {
      const store = new PaceStore(dir);
      const session = newSession("/tmp/queue-project", "manual");
      await store.save(session);

      const saves: Promise<void>[] = [];
      let chain = Promise.resolve();
      const queue = new PromptQueue((_id, _prompts, change) => {
        chain = chain.then(async () => {
          await store.update(session, latest => {
            latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], change);
          });
        });
        saves.push(chain);
      });

      const dup1Id = randomUUID();
      const exec2Id = randomUUID();
      const dup3Id = randomUUID();
      queue.add(session.id, { id: dup1Id, sessionId: session.id, text: "same text", role: "main" });
      queue.add(session.id, { id: exec2Id, sessionId: session.id, text: "/execute", intent: "execute_plan", role: "main", taskId: "t-42" });
      queue.add(session.id, { id: dup3Id, sessionId: session.id, text: "same text", role: "main" });

      // Simulate concurrent dequeue of dup-1 while editing exec-2 by stable index or operation id
      expect(queue.takeOperation(session.id)?.id).toBe(dup1Id);
      const opsBefore = queue.operations(session.id);
      const targetIndex = opsBefore.findIndex(item => item.id === exec2Id);
      expect(targetIndex).toBe(0);
      expect(queue.set(session.id, targetIndex, "/execute step 2")).toBe(true);

      // Flush pending store writes and simulate fresh PaceStore reload after restart
      await Promise.all(saves);
      const reloadedStore = new PaceStore(dir);
      const reloaded = await reloadedStore.load(session.projectPath, session.id);
      expect(reloaded?.queuedPrompts).toHaveLength(2);
      expect(reloaded?.queuedPrompts?.[0]).toMatchObject({
        id: exec2Id,
        text: "/execute step 2",
        intent: "execute_plan",
        role: "main",
        taskId: "t-42",
      });
      expect(reloaded?.queuedPrompts?.[1]).toMatchObject({
        id: dup3Id,
        text: "same text",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("replaces and clears queued prompt attachments durably across PaceStore reload (distinguishing [] from undefined)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-queue-att-"));
    try {
      const store = new PaceStore(dir);
      const session = newSession("/tmp/queue-att-project", "manual");
      await store.save(session);

      let chain = Promise.resolve();
      const saves: Promise<void>[] = [];
      const queue = new PromptQueue((_id, _prompts, change) => {
        chain = chain.then(async () => {
          await store.update(session, latest => {
            latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], change);
          });
        });
        saves.push(chain);
      });

      const img1 = { id: "img-1", kind: "image" as const, number: 1, path: "/tmp/a.png", mimeType: "image/png" as const };
      const img2 = { id: "img-2", kind: "image" as const, number: 2, path: "/tmp/b.png", mimeType: "image/png" as const };
      const opId = randomUUID();
      queue.add(session.id, { id: opId, sessionId: session.id, text: "Check [Image #1]", role: "main", attachments: [img1] });

      // Text-only edit without attachments arg leaves existing attachments unchanged
      expect(queue.editById(session.id, opId, "Check carefully [Image #1]")).toBe(true);
      await Promise.all(saves);
      let reloaded = await new PaceStore(dir).load(session.projectPath, session.id);
      expect(reloaded?.queuedPrompts?.[0]).toMatchObject({ text: "Check carefully [Image #1]", attachments: [img1] });

      // Replace attachment with img2
      expect(queue.editById(session.id, opId, "Check [Image #2]", [img2])).toBe(true);
      await Promise.all(saves);
      reloaded = await new PaceStore(dir).load(session.projectPath, session.id);
      expect(reloaded?.queuedPrompts?.[0]).toMatchObject({ text: "Check [Image #2]", attachments: [img2] });

      // Remove the last attachment with [] — must NOT be treated as undefined/unchanged
      expect(queue.editById(session.id, opId, "Check text only", [])).toBe(true);
      await Promise.all(saves);
      reloaded = await new PaceStore(dir).load(session.projectPath, session.id);
      const savedOp = reloaded?.queuedPrompts?.[0];
      expect(savedOp).toBeDefined();
      expect(typeof savedOp !== "string" && savedOp.text).toBe("Check text only");
      expect(typeof savedOp !== "string" && savedOp.attachments).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
