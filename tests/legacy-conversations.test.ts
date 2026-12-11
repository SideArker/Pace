import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newSession, PaceStore, projectKey } from "../src/core/sessions.js";
import { parseLegacySession } from "../src/core/legacy-conversations.js";
import { acquireProcessLock } from "../src/core/process-lock.js";
import { contextKey } from "../src/core/context.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { beginFileEdits, FileEdits } from "../src/core/file-edits.js";
import { changeConversationHistory } from "../src/core/file-history.js";
import type { Session } from "../src/shared/types.js";

const roots: string[] = [];
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
afterEach(async () => { vi.clearAllMocks(); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "pace-compatible-")); roots.push(root);
  const project = join(root, "project"); await mkdir(project);
  const store = new PaceStore(join(root, "data"));
  const current = newSession(project, "manual");
  const old = { ...current, schemaVersion: undefined, route: { model: "gpt-6.2-sol", effort: "high" },
    threadId: "saved-native-thread", title: "Older conversation",
    turns: [{ prompt: "Old request", result: "Old result", at: current.createdAt, artifacts: ["artifacts/proof.md"] }],
    plan: "Preserve the old evidence", planArtifact: "artifacts/plan.pace-plan.md" };
  const directory = join(store.baseDir, "sessions", projectKey(project)); await mkdir(directory, { recursive: true });
  const file = join(directory, `${old.id}.json`);
  const saveOld = () => writeFile(file, JSON.stringify(old));
  await saveOld();
  return { root, project, store, old, directory, file, saveOld };
}

it("opens older conversations for normal native continuation, saves and reloads without changing originals", async () => {
  const { project, store, old, directory, file } = await setup();
  const artifacts = join(directory, old.id, "artifacts"); await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, "proof.md"), "Existing evidence");
  await writeFile(join(artifacts, "plan.pace-plan.md"), old.plan);
  const original = await readFile(file, "utf8");
  const before = await readdir(directory, { recursive: true });
  const listed = (await store.listProjects({ summariesOnly: true }))[0]!.sessions;
  expect(listed).toHaveLength(1); expect(listed[0]).toMatchObject({ id: old.id, metadataOnly: true });
  expect(await stat(join(store.sessionDir(project), `${old.id}.json`)).catch(() => undefined)).toBeUndefined();
  const loaded = (await store.load(project, old.id))!;
  expect(loaded).toMatchObject({ schemaVersion: 2, id: old.id, legacySourceId: old.id, agentSession: { agent: "codex", backend: "app-server", id: old.threadId }, route: { agent: "codex", backend: "app-server", ...old.route } });
  expect(loaded.metadataOnly).toBeUndefined(); expect(loaded.turns).toEqual(old.turns);
  const choose = vi.fn(() => { throw new Error("must not route a concrete manual choice"); });
  const run = vi.fn(async (_prompt, _project, _route, threadId, output) => {
    expect(threadId).toBe(old.threadId);
    output({ kind: "thread", text: old.threadId });
    return { completed: true, result: "Continued successfully", threadId: old.threadId };
  });
  await new Orchestrator(store, { run }, { choose }).turn("Continue this work", loaded, structuredClone(DEFAULT_CONFIG), () => {});
  expect(run).toHaveBeenCalledOnce(); expect(choose).not.toHaveBeenCalled();
  const restarted = new PaceStore(store.baseDir);
  const saved = (await restarted.load(project, old.id))!;
  expect(saved.turns.map(turn => turn.result)).toEqual(["Old result", "Continued successfully"]);
  expect((await restarted.listProjects({ summariesOnly: true }))[0]!.sessions).toHaveLength(1);
  expect(await readFile(join(store.conversationDir(project, saved.id), "artifacts", "proof.md"), "utf8")).toBe("Existing evidence");
  await writeFile(join(store.conversationDir(project, saved.id), "artifacts", "proof.md"), "Updated evidence");
  expect(await readFile(join(artifacts, "proof.md"), "utf8")).toBe("Existing evidence");
  expect(await readFile(file, "utf8")).toBe(original);
  expect(await readdir(directory, { recursive: true })).toEqual(before);
});

it("keeps file snapshots and blobs usable for undo and redo after import", async () => {
  const { project, store, old, directory, file, saveOld } = await setup();
  const legacyStore = { baseDir: store.baseDir, dataDir: store.baseDir, sessionDir: () => directory,
    conversationDir: (_project: string, id: string) => join(directory, id) } as PaceStore;
  await writeFile(join(project, "example.txt"), "before");
  const capture = await beginFileEdits(legacyStore, old as unknown as Session);
  await writeFile(join(project, "example.txt"), "after");
  const edits = await capture.finish();
  Object.assign(old.turns[0]!, { fileEdits: edits.id }); await saveOld();
  const source = await readFile(file, "utf8");
  const loaded = (await store.load(project, old.id))!;
  expect((await new FileEdits(store, loaded).load(edits.id!)).changes).toHaveLength(1);
  await changeConversationHistory(store, loaded, "undo");
  expect(await readFile(join(project, "example.txt"), "utf8")).toBe("before");
  expect((await store.load(project, old.id))!.turns).toHaveLength(0);
  await changeConversationHistory(store, loaded, "redo");
  expect(await readFile(join(project, "example.txt"), "utf8")).toBe("after");
  expect((await store.load(project, old.id))!.turns).toHaveLength(1);
  expect(await readFile(file, "utf8")).toBe(source);
  expect((await new FileEdits(legacyStore, loaded).load(edits.id!)).changes[0]!.undone).toBe(false);
});

it("relocates references inside copied conversation storage while retaining external artifacts", async () => {
  const { project, store, old, directory, saveOld } = await setup();
  const artifacts = join(directory, old.id, "artifacts"); await mkdir(artifacts, { recursive: true });
  const plan = join(artifacts, "plan.pace-plan.md"); await writeFile(plan, old.plan);
  old.planArtifact = plan;
  old.turns[0]!.artifacts = [plan, "/external/evidence.md"]; await saveOld();
  const loaded = (await store.load(project, old.id))!;
  const copied = join(store.conversationDir(project, loaded.id), "artifacts", "plan.pace-plan.md");
  expect(loaded.planArtifact).toBe(copied);
  expect(loaded.turns[0]!.artifacts).toEqual([copied, "/external/evidence.md"]);
  expect(await readFile(copied, "utf8")).toBe(old.plan);
});

it("does not resurrect a deleted imported conversation after restart", async () => {
  const { project, store, old, file } = await setup();
  const original = await readFile(file, "utf8");
  const loaded = (await store.load(project, old.id))!;
  await store.delete(loaded);
  const restarted = new PaceStore(store.baseDir);
  expect(await restarted.listSummaries(project)).toEqual([]);
  expect(await restarted.load(project, old.id)).toBeUndefined();
  expect(await readFile(file, "utf8")).toBe(original);
});

it("reconnects an older conversation from a missing project without rediscovering the original", async () => {
  const { root, project, store, old, file } = await setup();
  const original = await readFile(file, "utf8");
  await rm(project, { recursive: true });
  expect((await store.listProjects({ summariesOnly: true }))[0]?.exists).toBe(false);
  const target = join(root, "new-project"); await mkdir(target);
  expect(await store.reconnectProject(project, target)).toBe(1);
  expect((await store.load(target, old.id))!.turns[0]!.result).toBe("Old result");
  expect(await store.listSummaries(project)).toEqual([]);
  expect((await store.listProjects({ summariesOnly: true })).map(item => item.projectPath)).toEqual([target]);
  expect(await readFile(file, "utf8")).toBe(original);
});

it("preserves all role routes, settings, author identity and the old model-only delegation meaning", async () => {
  const { project, old } = await setup();
  const route = { model: "gpt-6.2-sol", settings: { profileId: "native-profile" } };
  const raw = { ...old, route, planRoute: route, verifierThreadId: "verifier-thread",
    manualWorkflow: { shape: "scout", routes: { scout: route, final: "vex" } },
    activeTask: { originalRequest: "Finish", instructions: [], workflow: { version: 1, generation: 1, shape: "single", stage: "final", source: "user", mainRoute: old.route, mainThreadId: old.threadId } },
    attempts: [{ id: "old-attempt", taskId: old.id, generation: 1, stage: "final", role: "main", status: "completed", route: old.route, threadId: old.threadId, startedAt: old.createdAt, observations: [] }],
    sideAnswers: [{ id: "aside", attemptId: "old-attempt", route: old.route, threadId: "aside-thread", question: "Why?", snapshotAt: old.createdAt }],
    contextByThread: { [old.threadId]: { tokens: 10, windowTokens: 100, model: old.route.model } } };
  const upgraded = parseLegacySession(raw, project)!;
  expect(upgraded).toBeDefined();
  expect(upgraded.route).toMatchObject({ selection: "vex", settings: route.settings, agent: "codex", backend: "app-server" });
  expect(upgraded.manualWorkflow?.routes.scout).toMatchObject({ selection: "vex" });
  expect(upgraded.verifier?.agentSession?.id).toBe("verifier-thread");
  expect(upgraded.activeTask?.workflow?.mainAgentSession?.id).toBe(old.threadId);
  expect(upgraded.attempts?.[0]?.agentSession?.id).toBe(old.threadId);
  expect(upgraded.sideAnswers?.[0]?.agentSession?.id).toBe("aside-thread");
  expect(upgraded.contextByThread?.[contextKey(upgraded.route, old.threadId)]?.tokens).toBe(10);
  expect(raw.route).not.toHaveProperty("agent");
});

it("isolates namespace collisions, imports once under concurrent loads and avoids duplicate picker entries", async () => {
  const { project, store, old } = await setup();
  const current = newSession(project, "manual"); current.id = old.id; current.title = "Unrelated current conversation";
  await store.save(current);
  const summaries = await store.listSummaries(project);
  expect(summaries).toHaveLength(2);
  const legacy = summaries.find(item => item.legacySourceId)!;
  expect(legacy.id).not.toBe(current.id);
  const copies = await Promise.all([store.load(project, legacy.id), new PaceStore(store.baseDir).load(project, legacy.id)]);
  expect(copies[0]?.id).toBe(copies[1]?.id);
  expect((await store.load(project, current.id))!.title).toBe(current.title);
  expect((await new PaceStore(store.baseDir).listSummaries(project)).map(item => item.title).sort()).toEqual([old.title, current.title].sort());
});

it("retains pending work on import but does not execute it just by listing conversations", async () => {
  const { project, store, old, saveOld } = await setup();
  Object.assign(old, { queuedPrompts: ["Continue later"], deferredTurn: { prompt: "Retry later", retryAt: "2099-01-01T00:00:00Z", attempt: 1 } }); await saveOld();
  expect((await store.listSummaries(project))[0]).toMatchObject({ queuedPrompts: [], deferredTurn: undefined });
  const loaded = (await store.load(project, old.id))!;
  expect(loaded.queuedPrompts?.[0]).toMatchObject({ text: "Continue later", sessionId: old.id });
  expect(loaded.deferredTurn?.prompt).toBe("Retry later");
});

it("refuses an older conversation with a live owner and permits it after release", async () => {
  const { project, store, old, file } = await setup();
  const lease = await acquireProcessLock(`${file}.execution`);
  const reader = new PaceStore(store.baseDir);
  try {
    await expect(reader.load(project, old.id)).rejects.toThrow("previous Pace process");
    await expect(reader.latest(project)).rejects.toThrow("previous Pace process");
  }
  finally { await lease.release(); }
  expect(await reader.load(project, old.id)).toBeDefined();
});

it("uses valid old metadata without reading histories, and detects external edits without rewriting the cache", async () => {
  const { project, store, old, directory, file, saveOld } = await setup();
  await mkdir(join(directory, "metadata"));
  const info = await stat(file), cachePath = join(directory, "metadata", `${old.id}.json`);
  const cache = JSON.stringify({ version: 1, source: JSON.stringify([info.size, info.mtimeMs, info.ctimeMs, info.ino]), record: old });
  await writeFile(cachePath, cache); vi.mocked(readFile).mockClear();
  expect((await store.listSummaries(project))[0]?.title).toBe(old.title);
  expect(vi.mocked(readFile).mock.calls.some(([path]) => path === file)).toBe(false);
  old.title = "Changed title outside Pace"; await saveOld();
  expect((await store.listSummaries(project))[0]?.title).toBe(old.title);
  expect(await readFile(cachePath, "utf8")).toBe(cache);
});

it("ignores unknown schemas and refuses malformed history without modifying source data", async () => {
  const { project, store, old, file } = await setup();
  await writeFile(file, JSON.stringify({ ...old, schemaVersion: 99 }));
  expect(await store.listSummaries(project)).toEqual([]);
  const broken = JSON.stringify({ ...old, turns: [{ prompt: "Broken", result: 42, at: "now" }] });
  await writeFile(file, broken);
  await expect(store.load(project, old.id)).rejects.toThrow("Invalid saved conversation");
  expect(await readFile(file, "utf8")).toBe(broken);
});
