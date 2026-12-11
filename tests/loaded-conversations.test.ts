import { expect, it } from "vitest";
import { newSession } from "../src/core/sessions.js";
import { unloadInactiveConversations } from "../src/components/loaded-conversations.js";

it("unloads older idle histories and removes them from This Pace", () => {
  const sessions = Array.from({ length: 12 }, () => newSession("/project", "manual"));
  const records = new Map(sessions.map(session => [session.id, session]));
  const loaded = new Set(records.keys());
  const protectedIds = new Set([sessions[0]!.id, sessions[11]!.id]);
  const unloaded = unloadInactiveConversations(records, loaded, protectedIds);
  expect(unloaded.map(session => session.id)).toEqual([sessions[1]!.id, sessions[2]!.id]);
  expect(records.size).toBe(10);
  expect(loaded).toEqual(new Set(records.keys()));
  expect(records.has(sessions[0]!.id)).toBe(true);
});

it("protects running, queued and retrying conversations even above capacity", () => {
  const sessions = Array.from({ length: 4 }, () => newSession("/project", "manual"));
  sessions[1]!.queuedPrompts = ["continue"];
  sessions[2]!.deferredTurn = { prompt: "retry", retryAt: "2026-12-11T00:00:00Z", attempt: 1 };
  const records = new Map(sessions.map(session => [session.id, session]));
  const loaded = new Set(records.keys());
  expect(unloadInactiveConversations(records, loaded, new Set([sessions[0]!.id]), 1).map(session => session.id)).toEqual([sessions[3]!.id]);
  expect(records.size).toBe(3);
});
