import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { parseSessionSummary } from "../src/core/session-record.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

let root: string;
afterEach(async () => { vi.clearAllMocks(); if (root) await rm(root, { recursive: true, force: true }); });
function conversation() {
  const session = newSession("/example/project", "manual");
  const output = "execution output ".repeat(50_000);
  session.turns = [{ prompt: "Find this older conversation", result: output, at: "2026-01-01" }];
  session.attempts = [{ id: "attempt", taskId: "task", generation: 1, stage: "final", role: "main", status: "completed", route: { agent: "codex", backend: "acp" }, startedAt: "start", result: output, observations: [{ kind: "answer", text: output }] }];
  session.executionSource = { sessionId: session.id, plan: output };
  return session;
}
function fullReads(id: string) {
  return vi.mocked(readFile).mock.calls.filter(([path]) => String(path).endsWith(`/${id}.json`) && !String(path).includes("/metadata/"));
}

it("keeps saved picker records small while full history remains loadable", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-metadata-"));
  const store = new PaceStore(root), session = conversation();
  await store.save(session);
  const [metadata] = await store.listSummaries(session.projectPath);
  expect(metadata!.attempts === undefined).toBe(true);
  expect(metadata!.executionSource === undefined).toBe(true);
  expect(metadata!.turns).toEqual([{ prompt: session.turns[0]!.prompt, result: "", at: session.createdAt }]);
  expect(JSON.stringify(metadata).length).toBeLessThan(2_000);
  expect((await store.load(session.projectPath, session.id))!.attempts).toEqual(session.attempts);
});

it("discovers projects from cached metadata without reading conversation payloads", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-metadata-"));
  const store = new PaceStore(root), session = conversation();
  await store.save(session);
  await vi.waitFor(async () => expect((await readFile(join(store.sessionDir(session.projectPath), "metadata", `${session.id}.json`), "utf8")).length).toBeGreaterThan(0));
  vi.mocked(readFile).mockClear();
  const projects = await new PaceStore(root).listProjects({ summariesOnly: true });
  expect(projects[0]!.sessions[0]!.id).toBe(session.id);
  expect(fullReads(session.id)).toHaveLength(0);
});

it("builds legacy metadata once and refreshes it after an external file change", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-metadata-"));
  const store = new PaceStore(root), session = conversation();
  await store.save(session);
  await rm(join(store.sessionDir(session.projectPath), "metadata"), { recursive: true, force: true });
  expect((await store.listSummaries(session.projectPath))[0]!.id).toBe(session.id);
  const cachePath = join(store.sessionDir(session.projectPath), "metadata", `${session.id}.json`);
  await vi.waitFor(async () => expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(3));
  vi.mocked(readFile).mockClear();
  await store.listSummaries(session.projectPath);
  expect(fullReads(session.id)).toHaveLength(0);
  session.title = "Renamed by another instance";
  await writeFile(join(store.sessionDir(session.projectPath), `${session.id}.json`), JSON.stringify(session));
  expect((await store.listSummaries(session.projectPath))[0]!.title).toBe(session.title);
  expect(fullReads(session.id)).toHaveLength(1);
});

it("rebuilds corrupt metadata and prevents partial picker records replacing full history", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-metadata-"));
  const store = new PaceStore(root), session = conversation();
  await store.save(session);
  await writeFile(join(store.sessionDir(session.projectPath), "metadata", `${session.id}.json`), "{broken");
  const [metadata] = await store.listSummaries(session.projectPath);
  expect(metadata!.id).toBe(session.id);
  await expect(store.save(metadata!)).rejects.toThrow(/metadata/i);
  await expect(store.saveChanges(metadata!)).rejects.toThrow(/metadata/i);
  expect((await store.load(session.projectPath, session.id))!.turns[0]!.result).toBe(session.turns[0]!.result);
});

it("retains queue identity and only active-attempt status for background recovery", () => {
  const session = conversation();
  session.attempts![0]!.status = "awaiting_user";
  session.queuedPrompts = ["queued work"];
  session.deferredTurn = { prompt: "retry work", retryAt: "2026-12-11T00:00:00Z", attempt: 1 };
  const metadata = parseSessionSummary(session, session.projectPath)!;
  expect(metadata.attempts![0]!.id).toBe("attempt");
  expect(metadata.attempts![0]!.status).toBe("awaiting_user");
  expect(metadata.attempts![0]!.observations.length).toBe(0);
  expect(metadata.attempts![0]!.result === undefined).toBe(true);
  expect(metadata.deferredTurn).toEqual(session.deferredTurn);
  expect(metadata.queuedPrompts![0]).toMatchObject({ text: "queued work", sessionId: session.id });
});
