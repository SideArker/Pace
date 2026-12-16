import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { newSession, PaceStore, projectKey } from "../src/core/sessions.js";
import type { Orchestrator } from "../src/core/orchestrator.js";
import type { Config, Session, StageAttempt } from "../src/shared/types.js";
import { RemoteDomain } from "../src/remote/domain.js";
import { RemoteInteractionHistory } from "../src/remote/interaction-history.js";
import { activityPage, activityText, sessionSummary, transcriptRevision, wireRoute } from "../src/remote/session-projection.js";
import { parseRequest, type ActivityPage, type ActivityTextPage, type Method, type Request, type SessionSummary, type Snapshot, type TurnTextPage } from "../src/remote/protocol.js";

const at = "2026-10-29T12:00:00.000Z";
const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "medium" }, models: [{ agent: "codex", backend: "acp", model: "gpt-6.1-sol", efforts: ["medium"] }], skillFolder: null };
function attempt(overrides: Partial<StageAttempt> = {}): StageAttempt {
  return { id: "attempt-1", taskId: "task-1", generation: 1, stage: "final", role: "main", status: "completed", route: config.defaultRoute, startedAt: at, observations: [], ...overrides };
}
function session(): Session {
  const value = newSession("/tmp/project", "manual");
  value.createdAt = at; value.updatedAt = at;
  value.turns = [{ at, prompt: "Change this", result: "Done" }];
  return value;
}

it("shows a cancelled turn as cancelled rather than failed", () => {
  const value = session();
  value.turns[0]!.failed = true;
  value.turns[0]!.cancelled = true;
  value.attempts = [attempt({ status: "cancelled" })];
  expect(sessionSummary(value)).toMatchObject({ state: "cancelled", latestActivity: "Cancelled" });
  value.attempts[0]!.status = "failed";
  expect(sessionSummary(value).state).toBe("cancelled");
});

it("keeps transcript hashes stable across activity and plan changes, but catches same-length text and metadata edits", () => {
  const value = session(); const initial = transcriptRevision(value);
  value.attempts = [attempt({ observations: [{ kind: "activity", text: "command: npm test" }] })];
  value.plan = "Revised plan"; value.updatedAt = "2026-10-29T12:01:00.000Z";
  expect(transcriptRevision(value)).toBe(initial);
  value.turns[0]!.result = "Fail";
  const changed = transcriptRevision(value); expect(changed).not.toBe(initial);
  value.turns[0]!.failed = true;
  expect(transcriptRevision(value)).not.toBe(changed);
  expect(transcriptRevision(structuredClone(value))).toBe(transcriptRevision(value));
});

it("projects all persisted mirror sources without leaking internal prompts, provenance or execution state", () => {
  const value = session();
  value.attempts = [attempt({ result: "Final outcome", memoryProvenance: { projectId: "private-provenance" }, observations: [
    { kind: "activity", text: "command: npm test\nAll tests passed\nOutcome: success" },
    { kind: "tasks", items: [{ text: "Run tests", completed: true }] },
    { kind: "answer", text: "Agent intermediate answer" },
    { kind: "artifacts", paths: ["artifacts/result.md", ".env", "../../secrets.md"] },
  ] })];
  value.activeTask = { originalRequest: "private-original-request", instructions: ["private-system-instructions"], workflow: { version: 1, generation: 1, shape: "scout_plan", stage: "final", source: "vex", status: "completed", scoutHandoff: "private-handoff" } };
  value.controlDecisions = [{ id: "decision-1", objective: "Choose route", choice: "continue", confidence: 1, probabilities: { continue: 1 }, durationMs: 10, at, source: "vex", contextAction: "continue", role: "main" }];
  value.steeringRecords = [{ version: 1, id: "steer-1", sessionId: value.id, turnKey: "private-turn-key", role: "main", text: "Also run lint", state: "delivered", createdAt: at, deliveredAt: at }];
  value.sideAnswers = [{ id: "side-1", attemptId: "attempt-1", question: "Why this design?", result: "Because it fits", snapshotAt: at, route: config.defaultRoute, adopted: true }];
  const page = activityPage(value, 0, 100);
  expect(new Set(page.items.map(item => item.kind))).toEqual(new Set(["attempt", "activity", "tasks", "answer", "artifacts", "decision", "steering", "side-answer", "workflow"]));
  expect(page.items.find(item => item.kind === "artifacts")?.paths).toEqual(["artifacts/result.md"]);
  expect(page.items.find(item => item.kind === "activity")?.text).toContain("All tests passed");
  const text = JSON.stringify(page);
  for (const secret of ["private-provenance", "private-original-request", "private-system-instructions", "private-handoff", "private-turn-key", ".env", "secrets.md"]) expect(text).not.toContain(secret);
});

it("pages bounded previews and preserves the full Unicode tool output through detail pages", () => {
  const value = session(); const output = "command: npm test\n" + "🧪".repeat(160_000);
  value.attempts = [attempt({ observations: Array.from({ length: 123 }, (_, index) => ({ kind: "activity", text: `${index === 122 ? output : "🧪".repeat(2000)}\n${index}` })) })];
  const tail = activityPage(value);
  expect(tail.total).toBe(124); expect(tail.offset).toBe(84); expect(tail.items).toHaveLength(40);
  const all: string[] = []; let offset = 0;
  do {
    const page = activityPage(value, offset, 100);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
    all.push(...page.items.map(item => item.id));
    if (page.nextOffset === null) break; offset = page.nextOffset;
  } while (true);
  expect(new Set(all).size).toBe(124);
  const item = tail.items.at(-1)!; expect(item.truncated).toBe(true);
  const detail: string[] = []; offset = 0;
  do {
    const page = activityText(value, item.id, offset);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
    detail.push(page.text);
    if (page.nextOffset === null) break; offset = page.nextOffset;
  } while (true);
  expect(detail.join("")).toContain(`${output}\n122`);
});

it("retains legacy tool activity and avoids duplicates from persisted attempts and live callbacks", () => {
  const value = session(); value.turns[0]!.activities = [{ category: "command", text: "npm test", detail: "Passed", outcome: "success" }];
  expect(activityPage(value).items[0]).toMatchObject({ title: "npm test", text: "Passed" });
  value.attempts = [attempt({ observations: [{ kind: "activity", text: "command: npm test\nPassed" }] })];
  value.turns[0]!.memoryAttemptId = "attempt-1";
  const live = { id: "live:1", at, kind: "activity" as const, title: "npm test", text: "command: npm test\nPassed" };
  const page = activityPage(value, 0, 100, [live]);
  expect(page.items.filter(item => item.kind === "activity")).toHaveLength(1);
  expect(page.items.some(item => item.id.startsWith("turn:"))).toBe(false);
});

it("mirrors legacy stages, routing and answered questions without inventing unavailable statuses", () => {
  const value = session();
  value.turns[0]!.stages = [{ objective: "Scout repository", route: config.defaultRoute, durationMs: 10, handoff: "Relevant files found" }];
  value.turns[0]!.routing = [{ objective: "Select model", choice: "continue", choiceLabel: "Continue current thread", confidence: 1, probabilities: { continue: 1 }, attempts: 1 }];
  value.turns[0]!.questions = [{ question: "Which target?", answer: "Android" }];
  const items = activityPage(value).items;
  expect(items.find(item => item.kind === "attempt")).toMatchObject({ title: "Scout repository", text: "Relevant files found" });
  expect(items.find(item => item.kind === "attempt")).not.toHaveProperty("status");
  expect(items.find(item => item.kind === "decision")?.title).toBe("Continue current thread");
  expect(items.find(item => item.status === "answered")).toMatchObject({ title: "Which target?", text: "Android" });
});

it("never deduplicates approval journal entries against tool text or missing observation text", () => {
  const value = session();
  value.attempts = [attempt({ observations: [{ kind: "activity" }, { kind: "activity", text: "npm test" }] })];
  const entries = activityPage(value, 0, 100, [
    { id: "interaction:one:requested", at, kind: "decision", title: "Approval requested", text: "npm test", status: "pending" },
    { id: "interaction:one:resolved", at, kind: "decision", title: "Approval accepted", status: "accepted" },
  ]).items;
  expect(entries.filter(entry => entry.id.startsWith("interaction:"))).toHaveLength(2);
});

it("computes lightweight session state with waiting interactions taking precedence over running", () => {
  const value = session(); value.attempts = [attempt({ result: "huge".repeat(100_000) })];
  expect(sessionSummary(value).state).toBe("completed");
  expect(sessionSummary(value, { running: true }).state).toBe("running");
  expect(sessionSummary(value, { running: true, waiting: true }).state).toBe("waiting");
  value.attempts[0]!.status = "awaiting_user"; expect(sessionSummary(value).state).toBe("waiting");
  value.attempts[0]!.status = "failed"; expect(sessionSummary(value).state).toBe("failed");
  value.attempts[0]!.status = "awaiting_user";
  value.attempts.push(attempt({ id: "attempt-2", status: "completed" }));
  expect(sessionSummary(value).state).toBe("completed");
  expect(Buffer.byteLength(JSON.stringify(sessionSummary(value)))).toBeLessThan(1024);
  expect(sessionSummary(value)).not.toHaveProperty("turns");
});

const roots: string[] = []; const domains: RemoteDomain[] = [];
afterEach(async () => { await Promise.all(domains.splice(0).map(domain => domain.close())); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(run?: Orchestrator["turn"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pace-projection-"))); roots.push(root);
  const store = new PaceStore(join(root, "store")); await store.saveConfig(config);
  const value = newSession(root, "manual");
  value.turns = Array.from({ length: 25 }, (_, index) => ({ at: new Date(Date.parse(at) + index * 1000).toISOString(), prompt: `Prompt ${index}`, result: "x".repeat(100_000) }));
  value.attempts = [attempt({ observations: [{ kind: "activity", text: "command: npm test\nPassed" }] })];
  await store.save(value);
  const orchestrator = { turn: run ?? (async () => ({ result: "Done" })) } as unknown as Orchestrator;
  const domain = new RemoteDomain(store, orchestrator, [root]); domains.push(domain);
  const request = (method: Method, params: Record<string, unknown> = {}) => domain.handle(parseRequest({ v: 2, id: randomUUID(), method, params: { ...(["sessions.list", "sessions.search"].includes(method) ? {} : { sessionId: value.id }), projectId: projectKey(root), ...params } }), "device");
  return { domain, store, value, request, orchestrator };
}

it("lists accurate turn totals with a bounded summary and pages retained activities over the protocol", async () => {
  const { request } = await fixture();
  const list = await request("sessions.list") as SessionSummary[];
  expect(list[0]?.totalTurns).toBe(25);
  expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(4096);
  expect(list[0]).not.toHaveProperty("attempts"); expect(list[0]).not.toHaveProperty("turns");
  const activity = await request("sessions.activity", { limit: 1 }) as ActivityPage;
  expect(activity.total).toBe(2); expect(activity.nextOffset).toBe(1);
  const second = await request("sessions.activity", { offset: 1 }) as ActivityPage;
  const detail = await request("sessions.activityText", { activityId: second.items[0]!.id }) as ActivityTextPage;
  expect(detail.text).toContain("Passed");
});

it("renames, pins, archives, searches full messages, and deletes an idle conversation", async () => {
  const { request, store, value } = await fixture();
  value.turns[0]!.result = "A unique hidden message";
  await store.saveChanges(value);
  expect(await request("sessions.search", { query: "unique hidden" })).toEqual([value.id]);
  await request("sessions.update", { title: "Renamed", pinned: true, archived: true });
  expect((await request("sessions.list") as SessionSummary[])[0]).toMatchObject({ title: "Renamed", pinned: true, archived: true });
  expect((await store.load(value.projectPath, value.id))?.title).toBe("Renamed");
  await request("sessions.delete");
  expect(await request("sessions.list")).toEqual([]);
  expect(await store.load(value.projectPath, value.id)).toBeUndefined();
  await expect(request("sessions.snapshot")).rejects.toThrow("deleted");
});

it("distinguishes unnamed sessions using public prompts consistently in list and snapshot titles", async () => {
  const { store, value, request } = await fixture();
  const second = newSession(value.projectPath, "manual");
  second.turns = [{ at, prompt: "Internal routed request", displayPrompt: "Investigate login failures", result: "Done" }];
  await store.save(second);
  const summaries = await request("sessions.list") as SessionSummary[];
  expect(summaries.find(item => item.id === value.id)?.title).toBe("Prompt 0");
  expect(summaries.find(item => item.id === second.id)?.title).toBe("Investigate login failures");
  expect((await request("sessions.snapshot") as Snapshot).session.title).toBe("Prompt 0");
  expect((await request("sessions.snapshot", { sessionId: second.id }) as Snapshot).session.title).toBe("Investigate login failures");
  const fresh = session(); fresh.turns = [];
  expect(sessionSummary(fresh, { running: true, prompt: "New task\n" + "x".repeat(500) }).title).toHaveLength(120);
  fresh.title = "Named session";
  expect(sessionSummary(fresh, { prompt: "Different prompt" }).title).toBe("Named session");
});

it("keeps revisions across progress-only saves, returns newest metadata on request, and rejects mixed transcript pages", async () => {
  const { store, value, request } = await fixture();
  const loads = vi.spyOn(store, "load");
  const initial = await request("sessions.snapshot") as Snapshot;
  expect(initial.activity?.total).toBe(2);
  const latest = await request("sessions.snapshot", { latest: true, transcriptRevision: initial.transcriptRevision }) as Snapshot;
  expect(latest.turnOffset).toBe(24); expect(latest.session.turns[0]?.at).toBe(value.turns[24]!.at);
  await request("sessions.turnText", { turnIndex: 0, field: "result", transcriptRevision: initial.transcriptRevision });
  expect(loads).toHaveBeenCalledTimes(1);
  await store.update(value, current => { current.attempts![0]!.observations.push({ kind: "activity", text: "Next command" }); });
  const progressed = await request("sessions.snapshot") as Snapshot;
  expect(progressed.transcriptRevision).toBe(initial.transcriptRevision); expect(progressed.activity?.total).toBe(3);
  const text = await request("sessions.turnText", { turnIndex: 0, field: "result", transcriptRevision: initial.transcriptRevision }) as TurnTextPage;
  expect(text.transcriptRevision).toBe(initial.transcriptRevision); expect(text.text.length).toBe(100_000);
  await store.update(value, current => { current.turns[0]!.result = "y".repeat(100_000); });
  await expect(request("sessions.turnText", { turnIndex: 0, field: "result", transcriptRevision: initial.transcriptRevision })).rejects.toThrow("Transcript changed");
  await expect(request("sessions.snapshot", { transcriptRevision: initial.transcriptRevision })).rejects.toThrow("Transcript changed");
});

it('invalidates canonical text pages on entry upsert and restores them once through undo/redo and reload', async () => {
  const { store, value, request } = await fixture();
  value.turns = [{ at, prompt: 'Request', result: 'Final', publicTranscript: [
    { id: 'comment', at, role: 'main', kind: 'message', text: 'Intermediate' },
    { id: 'tool', at, role: 'main', kind: 'activity', text: 'Read fixture', activity: { category: 'command', text: 'Read fixture', detail: 'Complete output' } },
    { id: 'final', at, role: 'main', kind: 'message', text: 'Final' },
  ] }];
  value.attempts = []; await store.saveChanges(value);
  const before = await request('sessions.snapshot') as Snapshot;
  const text = await request('sessions.turnText', { turnIndex: 0, field: 'result', transcriptRevision: before.transcriptRevision }) as TurnTextPage;
  expect(text.text).toBe('Intermediate\n\nFinal');
  expect((await request('sessions.activity') as ActivityPage).items.filter(item => item.kind === 'activity')).toHaveLength(1);
  await store.update(value, latest => { latest.turns[0]!.publicTranscript![0]!.text = 'Updated intermediate'; });
  await expect(request('sessions.turnText', { turnIndex: 0, field: 'result', transcriptRevision: before.transcriptRevision })).rejects.toThrow('Transcript changed');
  const updated = (await store.load(value.projectPath, value.id))!;
  const revision = transcriptRevision(updated);
  const { changeConversationHistory } = await import('../src/core/file-history.js');
  await changeConversationHistory(store, updated, 'undo');
  const undone = (await store.load(value.projectPath, value.id))!;
  expect(activityPage(undone).items.filter(item => item.kind === 'answer' || item.kind === 'activity')).toEqual([]);
  expect(transcriptRevision(undone)).not.toBe(revision);
  await changeConversationHistory(store, undone, 'redo');
  const restored = (await store.load(value.projectPath, value.id))!;
  expect(transcriptRevision(restored)).toBe(revision);
  expect(activityPage(restored).items.filter(item => item.kind === 'answer').map(item => item.text)).toEqual(['Updated intermediate', 'Final']);
});

it("mirrors live tools beyond four chat rows and reports running versus waiting for an approval", async () => {
  let progress!: Parameters<Orchestrator["turn"]>[3];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run: Orchestrator["turn"] = async (_prompt, current, _config, callback) => {
    progress = callback;
    await hold;
    return { session: current, result: "Done", note: "", route: { agent: "codex", backend: "acp" }, durationMs: 1, artifacts: [], stages: [], routing: [] };
  };
  const { request, orchestrator, value } = await fixture(run);
  const running = orchestrator.turn("Build", value, config, () => {});
  try {
    for (let index = 0; index < 7; index++) progress({ kind: "activity", id: `tool-${index}`, category: "command", title: `Build step ${index}`, detail: `Output ${index}`, completed: false });
    progress({ kind: "activity", id: "tool-0", category: "command", title: "Build step 0", detail: "Passed", completed: true, outcome: "success" });
    progress({ kind: "message", id: "reply-1", text: "I found the issue.", completed: true });
    const snapshot = await request("sessions.snapshot") as Snapshot;
    expect(snapshot.activity?.items.filter(item => item.id.startsWith("live:"))).toHaveLength(8);
    expect(snapshot.activity?.items.find(item => item.id === "live:tool-0")?.text).toContain("Passed");
    expect(snapshot.activity?.items.find(item => item.id === "live:reply-1")).toMatchObject({ kind: "answer", title: "Agent response", text: "I found the issue." });
    expect((await request("sessions.list") as SessionSummary[])[0]?.state).toBe("running");
    progress({ kind: "approval", id: randomUUID(), command: "npm run build", respond: () => {} });
    expect((await request("sessions.list") as SessionSummary[])[0]?.state).toBe("waiting");
    expect((await request("sessions.snapshot") as Snapshot).transcriptRevision).toBe(snapshot.transcriptRevision);
  } finally { release(); await running; }
});

it("retains approval/question resolutions and expiry after restart without journaling private questions or answers", async () => {
  let progress!: Parameters<Orchestrator["turn"]>[3];
  let local!: Parameters<Orchestrator["turn"]>[3] extends (event: infer Event) => void ? Event : never;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run: Orchestrator["turn"] = async (_prompt, current, _config, callback) => {
    progress = callback; await hold;
    return { session: current, result: "Done", note: "", route: { agent: "codex", backend: "acp" }, durationMs: 1, artifacts: [], stages: [], routing: [] };
  };
  const { domain, store, value, request, orchestrator } = await fixture(run);
  const running = orchestrator.turn("Build", value, config, event => { local = event; });
  try {
    progress({ kind: "approval", id: randomUUID(), command: "npm test", respond: () => {} });
    let snapshot = await request("sessions.snapshot") as Snapshot;
    await request("interaction.answer", { interactionId: snapshot.interactions[0]!.id, attemptId: snapshot.interactions[0]!.attemptId, requestId: snapshot.interactions[0]!.requestId, decision: "accept" });
    progress({ kind: "question", id: randomUUID(), questions: [{ id: "private", header: "Private header", question: "Private question text", options: [], isOther: true, isSecret: true }], respond: () => {} });
    snapshot = await request("sessions.snapshot") as Snapshot;
    await request("interaction.answer", { interactionId: snapshot.interactions[0]!.id, attemptId: snapshot.interactions[0]!.attemptId, requestId: snapshot.interactions[0]!.requestId, answers: { private: { answers: ["secret-answer-token"] } } });
    progress({ kind: "approval", id: randomUUID(), command: "npm run build", respond: () => {} });
    if (local.kind !== "approval") throw new Error("Missing local approval callback");
    local.respond("decline");
    progress({ kind: "approval", id: randomUUID(), command: "npm run pending", respond: () => {} });
  } finally { release(); await running; }
  await domain.close();
  const reopened = new RemoteDomain(store, orchestrator, [value.projectPath]); domains.push(reopened);
  const page = await reopened.handle(parseRequest({ v: 2, id: randomUUID(), method: "sessions.activity", params: { projectId: projectKey(value.projectPath), sessionId: value.id, limit: 100 } }), "device") as ActivityPage;
  const history = page.items.filter(item => item.id.startsWith("interaction:"));
  expect(history).toHaveLength(8);
  expect(history.filter(item => item.id.endsWith(":resolved")).map(item => item.status).sort()).toEqual(["accepted", "answered", "declined", "expired"]);
  expect(new Set(history.map(item => item.id)).size).toBe(8);
  const raw = await readFile(join(store.conversationDir(value.projectPath, value.id), "remote-interactions.json"), "utf8");
  expect(raw).toContain("[Private question]");
  for (const secret of ["secret-answer-token", "Private question text", "Private header"]) { expect(raw).not.toContain(secret); expect(JSON.stringify(history)).not.toContain(secret); }
});

it("surfaces interaction-history disk failures on reads and shutdown", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pace-history-failure-"))); roots.push(root);
  const blocked = join(root, "blocked"); await writeFile(blocked, "not a directory");
  const logs: string[] = [];
  const history = new RemoteInteractionHistory(new PaceStore(blocked), message => logs.push(message));
  const value = session();
  history.requested(value, { id: randomUUID(), kind: "approval", command: "npm test" });
  await expect(history.read(value)).rejects.toThrow("Remote interaction history unavailable");
  await expect(history.close()).rejects.toThrow("Remote interaction history unavailable");
  expect(logs[0]).toContain("Remote interaction history unavailable");
});

it("stops journaling after host shutdown while the terminal-owned turn continues", async () => {
  let progress!: Parameters<Orchestrator["turn"]>[3];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run: Orchestrator["turn"] = async (_prompt, current, _config, callback) => {
    progress = callback; await hold;
    return { session: current, result: "Done", note: "", route: { agent: "codex", backend: "acp" }, durationMs: 1, artifacts: [], stages: [], routing: [] };
  };
  const { domain, store, value, orchestrator } = await fixture(run);
  const visible = vi.fn();
  const running = orchestrator.turn("Keep working locally", value, config, visible);
  await domain.close();
  try {
    progress({ kind: "approval", id: randomUUID(), command: "local-only command", respond: () => {} });
    expect(visible).toHaveBeenCalledOnce();
    const history = new RemoteInteractionHistory(store, () => {});
    expect(await history.read(value)).toEqual([]); await history.close();
  } finally { release(); await running; }
});

it('requires the current native request, attempt and exact permission option ID', async () => {
  let progress!: Parameters<Orchestrator['turn']>[3]; let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const run: Orchestrator['turn'] = async (_prompt, current, _config, callback) => { progress = callback; await hold; return { session: current, result: 'Done', note: '', route: current.route, durationMs: 1, artifacts: [], stages: [], routing: [] }; };
  const { request, value, orchestrator } = await fixture(run);
  const running = orchestrator.turn('Synthetic permission', value, config, () => {});
  const respond = vi.fn();
  try {
    progress({ kind: 'approval', id: 'native-request', attemptId: 'native-attempt', command: 'Synthetic action', options: [{ optionId: 'native-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'native-reject', name: 'Reject', kind: 'reject_once' }], respond });
    const pending = (await request('sessions.snapshot') as Snapshot).interactions[0]!;
    const params = { interactionId: pending.id, requestId: pending.requestId, attemptId: pending.attemptId };
    await expect(request('interaction.answer', { ...params, attemptId: 'other', decision: { outcome: 'selected', optionId: 'native-once' } })).rejects.toThrow('expired');
    await expect(request('interaction.answer', { ...params, decision: 'accept' })).rejects.toThrow('native permission');
    await expect(request('interaction.answer', { ...params, decision: { outcome: 'selected', optionId: 'fabricated' } })).rejects.toThrow('native permission');
    await request('interaction.answer', { ...params, decision: { outcome: 'selected', optionId: 'native-reject' } });
    expect(respond).toHaveBeenCalledExactlyOnceWith({ outcome: 'selected', optionId: 'native-reject' });
    await expect(request('interaction.answer', { ...params, decision: { outcome: 'selected', optionId: 'native-once' } })).rejects.toThrow('expired');
  } finally { release(); await running; }
});

it('projects provider identity and native settings without normalizing their semantics', () => {
  const route = { agent: 'agy', backend: 'acp', model: 'same-name', effort: 'native-custom', settings: { modeId: 'plan', options: { thought_level: 'native-custom' } } };
  expect(wireRoute(route)).toEqual(route);
  expect(() => parseRequest({ v: 1, id: randomUUID(), method: 'models.list', params: {} })).toThrow();
});
