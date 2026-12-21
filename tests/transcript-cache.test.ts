import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { TranscriptLineCache } from "../src/components/transcript-cache.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { createTranscriptActions } from "../src/components/app/transcript-actions.js";
import type { Line } from "../src/components/Transcript.js";

let directory: string;
afterEach(async () => { vi.useRealTimers(); if (directory) await rm(directory, { recursive: true, force: true }); });

const line = (id: number): Line[] => [{ id, role: "info", text: `line ${id}`, spaceBefore: false }];

it("evicts least recently used completed transcripts but keeps active and running sessions", () => {
  const cache = new TranscriptLineCache(2);
  cache.set("active", line(1), "active");
  cache.set("running", line(2), "active", ["running"]);
  cache.set("older", line(3), "active", ["running"]);
  expect(cache.size).toBe(3);
  expect(cache.has("active")).toBe(true);
  expect(cache.has("running")).toBe(true);
  cache.set("newer", line(4), "active", ["running"]);
  expect(cache.has("older")).toBe(false);
  cache.retain("active");
  expect(cache.size).toBe(2);
  expect(cache.has("running")).toBe(false);
  expect(cache.get("newer")?.[0]?.text).toBe("line 4");
});

it("restores an evicted conversation from saved turns after background completion", async () => {
  directory = await mkdtemp(join(tmpdir(), "pace-transcript-cache-"));
  const store = new PaceStore(join(directory, "storage"));
  const project = join(directory, "project");
  const completed = newSession(project, "manual");
  completed.turns = [{
    prompt: "Inspect code", result: "Found issue", at: "2026-10-13T12:00:00Z",
    systemMessages: ["Pace switched to planning mode", "Vex chose plan"],
    activities: [{ category: "command", text: "Ran: build", detail: "success", durationMs: 900 }],
    artifacts: ["artifacts/report.md"],
  }];
  await store.save(completed);
  const cache = new TranscriptLineCache(1);
  cache.set(completed.id, line(1), "other", [completed.id]);
  cache.set("other", line(2), "other", [completed.id]);
  expect(cache.has(completed.id)).toBe(true);
  cache.retain("other");
  expect(cache.has(completed.id)).toBe(false);

  const loaded = await store.load(project, completed.id);
  expect(loaded).toBeDefined();
  expect(loaded!.turns[0]?.systemMessages).toEqual([
    "Pace switched to planning mode", "Vex chose plan",
  ]);
  const { lines, nextId } = linesFromSession(loaded!, 10, reference => `/${reference}`);
  cache.set(completed.id, lines, completed.id);
  expect(cache.has("other")).toBe(false);
  expect(cache.get(completed.id)).toEqual(lines);
  expect(lines.map(item => item.role)).toEqual(["you", "system", "system", "activity", "codex", "meta", "artifact", "divider"]);
  expect(lines.filter(item => item.role === "system").map(item => item.text)).toEqual([
    "Pace switched to planning mode", "Vex chose plan",
  ]);
  expect(lines.find(item => item.role === "codex")?.text).toBe("Found issue");
  expect(lines.find(item => item.role === "artifact")?.text).toBe("/artifacts/report.md");
  expect(nextId).toBe(18);
});

it("renders saved system messages when rebuilding the active transcript", () => {
  const session = newSession("/project", "manual");
  session.turns = [{
    prompt: "Inspect code", result: "Found issue", at: "2026-10-13T12:00:00Z",
    systemMessages: ["Pace switched to planning mode", "Vex chose plan"],
  }];
  let rendered: Line[] = [];
  const actions = createTranscriptActions({
    store: {} as PaceStore,
    nextId: { current: 1 },
    activeSessionId: { current: session.id },
    sessionLines: { current: new Map() },
    preSessionLines: { current: [] },
    lastReasoningTokens: { current: new Map() },
    setLines: value => { rendered = typeof value === "function" ? value(rendered) : value; },
    setProcesses: () => {},
  });

  actions.renderSessionTurns(session);

  expect(rendered.filter(item => item.role === "system").map(item => item.text)).toEqual([
    "Pace switched to planning mode", "Vex chose plan",
  ]);
});

it("coalesces streaming transcript refreshes while keeping session lines current", () => {
  vi.useFakeTimers();
  const session = newSession("/project", "manual");
  const sessionLines = { current: new Map<string, Line[]>() };
  const visibleUpdates: Line[][] = [];
  const actions = createTranscriptActions({
    store: {} as PaceStore,
    nextId: { current: 1 },
    activeSessionId: { current: session.id },
    sessionLines,
    preSessionLines: { current: [] },
    lastReasoningTokens: { current: new Map() },
    setLines: value => { if (Array.isArray(value)) visibleUpdates.push(value); },
    setProcesses: () => {},
  });

  actions.addFor(session.id, "codex", "A", { sourceId: "message", streaming: true });
  expect(visibleUpdates).toHaveLength(1);
  expect(visibleUpdates[0]?.[0]?.text).toBe("A");
  actions.addFor(session.id, "codex", "An updated streamed answer", { sourceId: "message", streaming: true });
  expect(sessionLines.current.get(session.id)?.[0]?.text).toBe("An updated streamed answer");
  expect(visibleUpdates).toHaveLength(1);

  vi.advanceTimersByTime(40);
  expect(visibleUpdates).toHaveLength(2);
  expect(visibleUpdates[1]?.[0]?.text).toBe("An updated streamed answer");
  actions.dispose();
});

it('initializes saved history once even when background diagnostics created cache rows first', () => {
  const session = newSession('/project', 'manual');
  session.turns = Array.from({ length: 30 }, (_, index) => ({ prompt: `request-${index}`, result: `answer-${index}`, at: `${index}` }));
  const sessionLines = { current: new Map<string, Line[]>() };
  const hydratedTranscripts = { current: new Set<string>() };
  const options = {
    store: {} as PaceStore, nextId: { current: 1 }, activeSessionId: { current: session.id },
    sessionLines, hydratedTranscripts, preSessionLines: { current: [] }, lastReasoningTokens: { current: new Map<string, number>() },
    setLines: () => {}, setProcesses: () => {},
  };
  const actions = createTranscriptActions(options);
  actions.addFor(session.id, 'error', 'Earlier background load failed');
  actions.renderSessionTurns(session, { initialize: true });
  expect(sessionLines.current.get(session.id)?.filter(line => line.role === 'codex')).toHaveLength(30);
  expect(sessionLines.current.get(session.id)?.filter(line => line.text === 'Earlier background load failed')).toHaveLength(1);
  // Recreating actions during a React render must retain the hydration marker.
  createTranscriptActions(options).renderSessionTurns(session, { initialize: true });
  expect(sessionLines.current.get(session.id)?.filter(line => line.role === 'codex')).toHaveLength(30);
  expect(sessionLines.current.get(session.id)?.filter(line => line.text === 'Earlier background load failed')).toHaveLength(1);
  // Cache eviction still reconstructs the complete saved transcript.
  sessionLines.current.delete(session.id);
  createTranscriptActions(options).renderSessionTurns(session, { initialize: true });
  expect(sessionLines.current.get(session.id)?.filter(line => line.role === 'codex')).toHaveLength(30);
});
