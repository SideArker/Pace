import { fixtureRunner, acpRoute } from './acp-fixture.js';
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_CONFIG, parseConfig, validRoute, withModels } from "../src/shared/config.js";
import { newSession, PaceStore, undoConversationTurn } from "../src/core/sessions.js";
import { parseSession, parseSessionSummary } from "../src/core/session-record.js";
import { durableRunner } from "../src/core/task-execution.js";
import { AgentRunError, type AgentRunner, type Progress } from "../src/core/agent.js";
import type { AgentRole, Route } from "../src/shared/types.js";
import { Orchestrator } from "../src/core/orchestrator.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "pace-agent-format-")); roots.push(root);
  const session = newSession(root, "manual");
  return { root, store: new PaceStore(root), session };
}
const a: Route = { agent: "codex", backend: "acp", model: "shared", settings: { modeId: "native-mode-A", profileId: "profile-A" } };
const b: Route = { agent: "example", backend: "acp", model: "shared", settings: { modeId: "native-mode-B", options: { custom: "deep" } } };

it("keeps schema validation strict while importing old conversations without modifying their source namespace", async () => {
  const { root, store, session } = await setup();
  const legacy = { ...session, route: { agent: "codex", backend: "app-server" } } as Record<string, unknown>; delete legacy.schemaVersion;
  const oldConfig = '{"models":[],"defaultRoute":{},"routingMode":"auto"}';
  const oldDir = join(root, "sessions", store.sessionDir(root).split("/").at(-1)!);
  await mkdir(oldDir, { recursive: true });
  const file = join(oldDir, `${session.id}.json`), json = JSON.stringify(legacy);
  await writeFile(file, json); await writeFile(join(root, "config.json"), oldConfig);
  const notices: string[] = [], restarted = new PaceStore(root, text => notices.push(text));
  expect(await restarted.loadConfig()).toEqual(DEFAULT_CONFIG);
  await restarted.loadConfig(); expect(notices).toEqual([]);
  expect(parseSession(legacy, root)).toBeUndefined();
  expect(parseSessionSummary(legacy, root)).toBeUndefined();
  await expect(store.save(legacy as never)).rejects.toThrow("invalid Pace session");
  expect(() => parseConfig(JSON.parse(oldConfig))).toThrow("Unsupported config schema");
  const loaded = (await restarted.load(root, session.id))!;
  expect(loaded).toMatchObject({ schemaVersion: 2, id: session.id, legacySourceId: session.id });
  expect(await restarted.list(root)).toHaveLength(1);
  await restarted.saveChanges(loaded); await store.saveConfig(DEFAULT_CONFIG);
  expect(await readFile(file, "utf8")).toBe(json);
  expect(await readFile(join(root, "config.json"), "utf8")).toBe(oldConfig);
  expect(store.configPath).toBe(join(root, "v2", "config.json"));
});

it("keeps colliding model names, no effort, unknown native settings and disabled preferences", () => {
  const models = [{ agent: a.agent, backend: a.backend, model: a.model!, efforts: [] }, { ...b, efforts: ["deep"], settings: { custom: { id: "custom", values: ["deep"] } }, enabled: false }];
  const config = parseConfig({ ...DEFAULT_CONFIG, models, defaultRoute: b });
  expect(validRoute(a, config.models)).toBe(true);
  expect(validRoute(b, config.models)).toBe(true);
  expect(validRoute({ ...b, settings: { options: { custom: "wrong" } } }, config.models)).toBe(false);
  expect(validRoute({ ...a, settings: { modeId: "workspace-write", options: { "fast-mode": "off", mode: "workspace-write" } } }, config.models)).toBe(true);
  expect(withModels(config, [])).toMatchObject({ defaultRoute: b, models: [] });
  expect(() => parseConfig({ ...config, models: [models[0], models[0]] })).toThrow("Duplicate");
});

it.each([
  { agent: "codex" as const, model: "gpt-6.1-sol", modeId: "workspace-write", options: { "fast-mode": "off", mode: "workspace-write", collaboration_mode: "default" } },
  { agent: "agy" as const, model: "gemini-4-neon", modeId: "accept-edits", options: { mode: "accept-edits" } },
])("keeps manual $agent ACP route valid across save, reload, and Turn 2 when config lacks pre-populated option catalogs", async ({ agent, model, modeId, options }) => {
  const { root, store, session } = await setup();
  const initialRoute: Route = { agent, backend: "acp", model, effort: "low", settings: { modeId } };
  session.route = initialRoute;
  const config = parseConfig({ ...DEFAULT_CONFIG, routingMode: "manual", defaultRoute: initialRoute, models: [{ agent, backend: "acp", model, efforts: ["low"] }], skillFolder: null, autoLaunchSkills: [] });
  let turns = 0;
  const runner: AgentRunner = {
    identity: { agent, backend: "acp" },
    run: async (_prompt, _cwd, route, threadId, onProgress) => {
      turns++;
      const nativeId = threadId ?? `${agent}-thread-1`;
      const persistedRoute: Route = { ...route, settings: { ...route.settings, options } };
      await onProgress({ kind: "thread", text: nativeId });
      await onProgress({ kind: "route", route: persistedRoute });
      return { completed: true, result: `turn-${turns}`, threadId: nativeId, route: persistedRoute };
    },
  };
  const first = await new Orchestrator(store, runner).turn("Turn 1", session, config, () => {}, undefined, false);
  expect(first.result).toBe("turn-1");
  const reloaded = (await new PaceStore(root).load(root, session.id))!;
  expect(reloaded.route.settings?.options).toEqual(options);
  const second = await new Orchestrator(new PaceStore(root), runner).turn("Turn 2", reloaded, config, () => {}, undefined, false);
  expect(second.result).toBe("turn-2");
  expect(second.session.threadId).toBe(`${agent}-thread-1`);
});

it("round-trips every role, settings and explicit delegation through stale warm cache and unload/reload", async () => {
  const { root, store, session } = await setup();
  session.route = a; session.planRoute = { ...b, selection: "vex" };
  session.manualWorkflow = { shape: "scout", routes: { scout: b, final: { ...a, selection: "vex" } } };
  session.verifier = { route: b, threadId: "same-id", agentSession: { ...b, id: "same-id" } };
  session.agentSessions = Object.fromEntries((["main", "scout", "verifier", "aside", "status"] as AgentRole[]).map(role => [role, [
    { ref: { agent: a.agent, backend: a.backend, id: "same-id" }, settings: a.settings, syncedThrough: "before", syncedAttempts: ["a"] },
    { ref: { agent: b.agent, backend: b.backend, id: "same-id" }, settings: b.settings, syncedThrough: "after", syncedAttempts: ["b"] },
  ]]));
  session.turns = [{ prompt: "Keep history", result: "Keep authorship", at: "now", route: b, artifacts: ["/external/evidence.md"] }];
  session.planArtifact = "/external/plan.pace-plan.md";
  await store.save(session);
  const cachePath = join(store.sessionDir(root), "metadata", `${session.id}.json`);
  await vi.waitFor(async () => expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(3));
  const cache = JSON.parse(await readFile(cachePath, "utf8"));
  // Source fingerprint is still valid, but v1 cache has lost identities.
  cache.version = 1; cache.record.route = { model: "wrong" };
  await writeFile(cachePath, JSON.stringify(cache));
  const metadata = (await new PaceStore(root).listSummaries(root))[0]!;
  for (const key of ["route", "planRoute", "manualWorkflow", "agentSessions"] as const) expect(metadata[key]).toEqual(session[key]);
  expect(metadata.verifier?.route).toEqual(b);
  await vi.waitFor(async () => expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(3));
  store.releaseSession(session);
  expect(await new PaceStore(root).load(root, session.id)).toEqual(session);
  await expect(store.update(session, latest => Object.assign(latest, metadata))).rejects.toThrow("metadata");
  expect((await store.load(root, session.id))!.turns).toEqual(session.turns);
});

it("merges concurrent identity-bearing records from independent stores", async () => {
  const { root, store, session } = await setup(); await store.save(session);
  const snapshots = await Promise.all([store.load(root, session.id), new PaceStore(root).load(root, session.id)]);
  await Promise.all(snapshots.map((snapshot, index) => {
    snapshot!.sideAnswers = [{ id: `side-${index}`, attemptId: `attempt-${index}`, question: "Why?", snapshotAt: "now", route: index ? b : a }];
    return new PaceStore(root).saveChanges(snapshot!);
  }));
  expect((await store.load(root, session.id))!.sideAnswers?.map(item => item.route)).toEqual([a, b]);
});

it("A → B → A resumes only the matching harness and synchronizes public work after restart", async () => {
  const { root, store, session } = await setup(); session.route = a;
  session.activeTask = { originalRequest: "Finish target", instructions: ["Preserve API"], constraints: ["No dependencies"] };
  const calls: { agent: string; thread?: string; prompt: string }[] = [];
  const runner = (route: Route): AgentRunner => ({ identity: route, run: async (prompt, _project, selected, thread, progress) => {
    calls.push({ agent: selected.agent, thread, prompt });
    await progress({ kind: "thread", text: "same-id" });
    return { completed: true, threadId: "same-id", result: `public result from ${selected.agent}` };
  } });
  await durableRunner(runner(a), store, session, "main", "final", false).run("First", root, a, undefined, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true });
  session.turns.push({ prompt: "First", result: "A result", at: "1", route: a }); await store.saveChanges(session);
  await durableRunner(runner(b), store, session, "main", "final", false).run("Second", root, b, session.threadId, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true });
  expect(calls[1]!.thread).toBeUndefined();
  session.steeringRecords = [{ version: 1, id: "steering-B", sessionId: session.id, taskId: session.activeTask?.id, turnKey: "turn-B", attemptId: session.attempts!.at(-1)!.id,
    agentSession: { agent: b.agent, backend: b.backend, id: "same-id" }, role: "main", text: "Additional user constraint from B", state: "delivered", createdAt: "2", deliveredAt: "2" }];
  session.turns.push({ prompt: "Second", result: "B changed file; /external/check.md", at: "2", route: b }); await store.saveChanges(session);
  const loaded = (await new PaceStore(root).load(root, session.id))!;
  await durableRunner(runner(a), store, loaded, "main", "final", false).run("Return", root, a, loaded.threadId, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true });
  expect(calls[2]!.thread).toBe("same-id");
  for (const text of ["Finish target", "Preserve API", "No dependencies", "B changed file", "public result from example", "Additional user constraint from B"]) expect(calls[2]!.prompt).toContain(text);
  expect(loaded.attempts?.map(item => item.agentSession?.agent)).toEqual([a.agent, b.agent, a.agent]);
  expect(loaded.agentSessions?.main?.map(item => item.settings)).toEqual([a.settings, b.settings]);
  undoConversationTurn(loaded); await store.saveChanges(loaded);
  expect((await store.load(root, session.id))!.agentSessions).toBeUndefined();
  expect(loaded.attempts?.[1]?.route).toEqual(b);
});

it("keeps partial accounting after a crash and ignores late progress", async () => {
  const { root, store, session } = await setup(); session.route = a;
  let late: (event: Progress) => unknown = () => {};
  const usage = { input_tokens: 4, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 };
  const runner: AgentRunner = { run: async (_p, _cwd, route, _id, progress) => {
    late = progress; await progress({ kind: "thread", text: "native-A" });
    throw new AgentRunError("crash", undefined, undefined, { route, threadId: "native-A", turnId: "turn-A", knownUsage: usage, usageComplete: false });
  } };
  await expect(durableRunner(runner, store, session, "main", "final", false).run("Run", root, a, undefined, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true })).rejects.toThrow("crash");
  late({ kind: "message", text: "late message", id: "late" });
  const attempt = (await store.load(root, session.id))!.attempts![0]!;
  expect(attempt).toMatchObject({ route: a, agentSession: { agent: a.agent, backend: a.backend, id: "native-A" }, turnId: "turn-A", knownUsage: usage, usageComplete: false });
  expect(attempt.observations).toEqual([]);
});

it("a concrete model without effort never contacts Vex", async () => {
  const { root, store, session } = await setup();
  const route = { agent: "codex", backend: "acp", model: "gpt-6.2-sol" };
  session.route = route;
  const choose = vi.fn(() => { throw new Error("must not route"); });
  const run = vi.fn(async () => ({ completed: true, result: "Done" }));
  await new Orchestrator(store, { run }, { choose }).turn("Implement a small change", session, { ...DEFAULT_CONFIG }, () => {});
  expect(choose).not.toHaveBeenCalled(); expect(run.mock.calls).toHaveLength(1);
});

it("merges session registries concurrently across roles and harnesses without native ID collisions", async () => {
  const { root, store, session } = await setup(); await store.save(session);
  const copies = await Promise.all(Array.from({ length: 3 }, () => new PaceStore(root).load(root, session.id)));
  await Promise.all(copies.map((copy, index) => {
    const identity = index === 1 ? b : a;
    copy!.agentSessions = { [index === 2 ? "aside" : "main"]: [{ ref: { agent: identity.agent, backend: identity.backend, id: "colliding-id" }, settings: identity.settings }] };
    return new PaceStore(root).saveChanges(copy!);
  }));
  const loaded = (await store.load(root, session.id))!;
  expect(loaded.agentSessions?.main?.map(state => state.ref.agent)).toEqual([a.agent, b.agent]);
  expect(loaded.agentSessions?.aside?.[0]?.ref.agent).toBe(a.agent);
});

it.each(["main", "scout", "verifier", "aside", "status"] as AgentRole[])("keeps %s native session ownership after save/restart", async role => {
  const { root, store, session } = await setup(); session.route = a; session.verifier = { route: a };
  const runner: AgentRunner = { identity: a, run: async (_p, _cwd, _route, _thread, progress) => {
    await progress({ kind: "thread", text: "same-native-id" });
    return { completed: true, result: "Public evidence", threadId: "same-native-id" };
  } };
  await durableRunner(runner, store, session, role, "fixture", false).run("Work", root, a, undefined, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true });
  const loaded = (await new PaceStore(root).load(root, session.id))!;
  expect(loaded.attempts?.[0]).toMatchObject({ role, route: a, agentSession: { agent: a.agent, backend: a.backend, id: "same-native-id" } });
  expect((await store.listSummaries(root))[0]?.agentSessions?.[role]?.[0]?.settings).toEqual(a.settings);
});

it("bounds transfer context and keeps context measurements separate for colliding native IDs", async () => {
  const { agentHandoff } = await import('../src/core/agent-context.js');
  const { contextKey, measuredContext } = await import('../src/core/context.js');
  const { session } = await setup(); session.route = a; session.threadId = "same-native-id";
  session.turns = Array.from({ length: 30 }, (_, i) => ({ prompt: `Request ${i}: [Pace image: /external/image.png] ${"x".repeat(5000)}`, result: "y".repeat(8000), at: String(i), route: b, artifacts: ["/external/evidence.md"] }));
  const handoff = agentHandoff(session, "main");
  expect(handoff.length).toBeLessThan(31_000);
  expect(handoff).toContain('"omitted":true'); expect(handoff).not.toContain('[Pace image:'); expect(handoff).toContain('Attachment path (not transferred)'); expect(handoff).toContain('/external/evidence.md'); expect(handoff).toContain('"agent":"example"');
  session.contextByThread = { [contextKey(a, session.threadId)]: { tokens: 10, windowTokens: 100, model: a.model }, [contextKey(b, session.threadId)]: { tokens: 70, windowTokens: 100, model: b.model } };
  expect(measuredContext(session)?.tokens).toBe(10); session.route = b;
  expect(measuredContext(session)?.tokens).toBe(70);
});

it('preserves native profile identity through ACP without aliasing security modes', async () => {
  const result = await fixtureRunner('echo').run('Work', process.cwd(), { ...acpRoute, settings: { profileId: 'user-profile' } }, undefined, () => {});
  expect(JSON.parse(result.result).mode).toBe('permission-profile:user-profile');
  await expect(fixtureRunner('echo').run('Work', process.cwd(), { ...acpRoute, settings: { profileId: 'missing-profile' } }, undefined, () => {})).rejects.toThrow('ACP mode is unavailable');
});

it("does not compact or checkpoint another harness's native session after a route selection", async () => {
  const { compactSession } = await import('../src/core/task-execution.js');
  const { checkpointDue } = await import('../src/core/checkpoint.js');
  const { store, session } = await setup();
  session.route = b; session.threadId = "a-native"; session.agentSession = { agent: a.agent, backend: a.backend, id: "a-native" };
  session.threadTurnCount = 20; session.turns = [{ prompt: "First", result: "A result", at: "now", route: a }];
  const compact = vi.fn(async () => { throw new Error("wrong harness invoked"); });
  expect(checkpointDue(session)).toBe(false);
  await expect(compactSession(store, session, { compact }, () => {})).rejects.toThrow("another agent/backend");
  expect(compact).not.toHaveBeenCalled();
});
