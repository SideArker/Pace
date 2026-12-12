import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnRouting } from "../src/core/orchestrator-routing.js";
import type { RoutingRecord } from "../src/core/orchestrator.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { requiredSave, TransitionSaveError } from "../src/core/task-execution.js";
import { DEFAULT_ROUTING_PROMPTS as prompts, routingPromptProfile } from "../src/core/routing/routing-prompts.js";
import { stageRequest, type VexRequest } from "../src/core/vex/requests.js";
import { decision } from "./routing-fixture.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const models = [{ agent: "codex", backend: "acp", model: "gpt-6.1-sol", efforts: ["medium" as const] }];
async function fixture(verifierTurn = false, scout = false) {
  const root = await mkdtemp(join(tmpdir(), "pace-decisions-")); roots.push(root);
  const store = new PaceStore(root);
  const session = newSession(root, "auto");
  session.activeTask = { id: "task", originalRequest: "Work", instructions: [], workflow: { version: 1, generation: 1, shape: "single", stage: "final", source: "vex" } };
  await store.saveChanges(session, false);
  const vex = { choose: vi.fn(async (request: VexRequest): Promise<unknown> => decision(request, "0:medium")) };
  const runner = { run: vi.fn(async () => ({ result: "Answer", completed: true })) };
  const routing: RoutingRecord[] = [];
  const controller = new AbortController();
  const objective = scout ? prompts.objectives.scout : "Complete request";
  const choose = createTurnRouting({ vex, session, prompts, verifierTurn, routing, save: () => requiredSave(store, session, false), onProgress: () => {}, signal: controller.signal }).choose;
  const request = stageRequest("Work", [], models, objective);
  const call = () => choose(request, objective);
  return { store, session, vex, runner, routing, controller, call };
}

it("main: retries invalid decisions once and saves successful audit before execution", async () => {
  const env = await fixture();
  env.vex.choose.mockResolvedValueOnce({ choice: "invalid" });
  await env.call();
  expect(env.vex.choose).toHaveBeenCalledTimes(2);
  const audit = (await env.store.load(env.session.projectPath, env.session.id))!.controlDecisions!;
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ taskId: "task", role: "main", stage: "final", source: "vex", contextAction: "continue", requests: 2, choice: "0:medium" });
  expect(audit[0]!.durationMs).toBeGreaterThanOrEqual(0);
  expect(audit[0]).toMatchObject({ promptProfile: routingPromptProfile(prompts), usage: "unknown", costUsd: "unknown",
    requestAttempts: [{ attempt: 1, retry: false, status: "error", error: "Error: Invalid Vex routing decision" }, { attempt: 2, retry: true, status: "success" }] });
  expect(audit[0]!.requestAttempts!.every(item => item.durationMs >= 0)).toBe(true);
  expect(Number.isFinite(Date.parse(audit[0]!.at))).toBe(true);
  expect(env.routing[0]?.choiceLabel).toBe("Codex/Sol 6.1 Medium");
});

it("main: records unavailable after two provider failures without starting Codex", async () => {
  const env = await fixture();
  env.vex.choose.mockRejectedValue(new Error("provider offline"));
  await expect(env.call()).rejects.toThrow("Vex routing failed");
  expect(env.vex.choose).toHaveBeenCalledTimes(2);
  expect(env.runner.run).not.toHaveBeenCalled();
  expect((await env.store.load(env.session.projectPath, env.session.id))?.controlDecisions).toEqual([
    expect.objectContaining({ choice: "unavailable", failed: true, error: "Error: provider offline", requests: 2, role: "main", usage: "unknown", costUsd: "unknown", requestAttempts: [expect.objectContaining({ status: "error", retry: false }), expect.objectContaining({ status: "error", retry: true })] }),
  ]);
});

it("main: a required audit save failure does not retry Vex or start Codex", async () => {
  const env = await fixture();
  const save = env.store.saveChanges.bind(env.store);
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (target, activate) => {
    if (target.controlDecisions?.length) throw new Error("disk full");
    return save(target, activate);
  });
  await expect(env.call()).rejects.toBeInstanceOf(TransitionSaveError);
  expect(env.vex.choose).toHaveBeenCalledOnce();
  expect(env.runner.run).not.toHaveBeenCalled();
});

it("main: cancellation while awaiting Vex does not retry or record a guessed decision", async () => {
  const env = await fixture();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  env.vex.choose.mockImplementation(() => { started(); return new Promise(() => {}); });
  const pending = expect(env.call()).rejects.toMatchObject({ name: "AbortError" });
  await ready; env.controller.abort(); await pending;
  expect(env.vex.choose).toHaveBeenCalledOnce();
  expect(env.runner.run).not.toHaveBeenCalled();
  expect((await env.store.load(env.session.projectPath, env.session.id))?.controlDecisions).toBeUndefined();
});

it("main: preserves the existing pre-abort boundary", async () => {
  const env = await fixture(); env.controller.abort();
  await expect(env.call()).rejects.toMatchObject({ name: "AbortError" });
  expect(env.vex.choose).not.toHaveBeenCalled();
  expect(env.runner.run).not.toHaveBeenCalled();
});

for (const verifier of [false, true]) it(`records ${verifier ? "verifier" : "scout"} on successful scout routing and the existing failure role`, async () => {
  const env = await fixture(verifier, true);
  await env.call();
  expect(env.session.controlDecisions?.at(-1)?.role).toBe(verifier ? "verifier" : "scout");
  env.vex.choose.mockRejectedValue(new Error("offline"));
  await expect(env.call()).rejects.toThrow();
  expect(env.session.controlDecisions?.at(-1)?.role).toBe(verifier ? "verifier" : "main");
});

it("records the effective user profile, and a local payload failure makes zero provider calls", async () => {
  const env = await fixture();
  const custom = structuredClone(prompts); custom.stage.question = "Custom route question";
  const choose = createTurnRouting({ vex: env.vex, session: env.session, prompts: custom, verifierTurn: false, routing: [], save: () => requiredSave(env.store, env.session, false), onProgress: () => {} }).choose;
  const request = stageRequest("Work", [], models, "Complete", undefined, models, custom);
  await choose(request, "Complete");
  expect(env.session.controlDecisions!.at(-1)!.promptProfile).toEqual(routingPromptProfile(custom));
  request.context.activeTask = { criteria: [{ id: "c", text: "criterion ".repeat(10_000), required: true }] };
  await expect(choose(request, "Too large")).rejects.toThrow("byte budget");
  expect(env.vex.choose).toHaveBeenCalledOnce();
  expect(env.session.controlDecisions!.at(-1)).toMatchObject({ failed: true, requests: 0, requestAttempts: [], usage: "unknown", costUsd: "unknown" });
});
