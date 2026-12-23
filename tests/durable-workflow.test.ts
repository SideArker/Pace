import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PaceStore, newSession, undoConversationTurn } from "../src/core/sessions.js";
import { taskAccounting, TransitionSaveError } from "../src/core/task-execution.js";
import { retiredOperation, operation, preparePlanExecution, saveRoutingSelection } from "../src/core/operations.js";
import { DEFAULT_ROUTING_PROMPTS } from "../src/core/routing/routing-prompts.js";
import type { Config, Session } from "../src/shared/types.js";
import type { AgentRunner } from "../src/core/agent.js";
import { AgentRunError } from "../src/core/agent.js";
import type { VexRequest } from "../src/core/vex/requests.js";
import { decision } from "./routing-fixture.js";

vi.mock("../src/core/routing/pricing.js", async original => {
  const module = await original<typeof import("../src/core/routing/pricing.js")>();
  return { ...module, refreshVersionManifest: async () => module.currentVersionManifest() };
});
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))); });
const config: Config = { schemaVersion: 2, routingMode: "auto", defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "medium" }, models: [{ agent: "codex", backend: "acp", model: "gpt-6.1-sol", efforts: ["medium", "high"] }] };
const usage = { input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 };
const report = JSON.stringify({ summary: "Located code; implementation remains", findings: [], checks: [], risks: [], nextSteps: ["Implement"] });

async function setup(shape = "single") {
  const root = await mkdtemp(join(tmpdir(), "pace-workflow-")); roots.push(root);
  const store = new PaceStore(join(root, "storage")); const session = newSession(root, "auto");
  const calls: Parameters<AgentRunner["run"]>[] = []; const requests: VexRequest[] = [];
  let action = "continue", selectedShape = shape, assessment = "partial";
  const vex = { choose: async (request: VexRequest) => {
    requests.push(structuredClone(request));
    return decision(request, request.options.some(item => item.id === "closed") ? assessment : request.options.some(item => item.id === "reroute") ? action : request.options[0]?.id === "single" ? selectedShape : "0:medium");
  } };
  const runner: AgentRunner = { run: async (...args) => {
    calls.push(args); const [prompt, , , thread, progress, , mode] = args;
    const id = thread ?? `thread-${calls.length}`; await progress({ kind: "thread", text: id });
    await progress({ kind: "tasks", items: [{ text: `${mode} task`, completed: false }] });
    await progress({ kind: "activity", id: "check", category: "command", title: "npm test", completed: true, outcome: "success", detail: "Assertions passed" });
    if (mode === "planning") { const path = prompt.match(/The saved plan path is ([^\n]+?\.pace-plan\.md)/)?.[1]; if (path) await writeFile(path, "# Full saved plan\nImplement and verify all requirements."); }
    return { result: mode === "side" && prompt.includes("JSON object") ? report : "Result with remaining scope", completed: true, threadId: id, turnId: `turn-${calls.length}`, usage };
  } };
  const orchestrator = new Orchestrator(store, runner, vex);
  return { root, store, session, calls, requests, runner, orchestrator, vex, setAction: (value: string) => { action = value; }, setShape: (value: string) => { selectedShape = value; }, setAssessment: (value: string) => { assessment = value; } };
}

it("keeps workflow, lead and stage across restart; a plan correction never repeats the completed scout", async () => {
  const env = await setup("scout_plan");
  await env.orchestrator.turn("Plan the complete feature", env.session, config, () => {});
  expect(env.calls.map(call => call[6])).toEqual(["side", "planning"]);
  const loaded = (await new PaceStore(env.store.baseDir).load(env.root, env.session.id))!;
  const lead = loaded.threadId; const route = structuredClone(loaded.route); const taskId = loaded.activeTask?.id;
  const before = env.requests.length;
  await env.orchestrator.turn("Correct the plan", loaded, config, () => {});
  expect(env.calls.map(call => call[6])).toEqual(["side", "planning", "planning"]);
  expect(env.calls[2]?.[3]).toBe(lead); expect(loaded.route).toEqual(route);
  expect(loaded.activeTask?.id).toBe(taskId); expect(JSON.parse(loaded.activeTask!.workflow!.scoutHandoff!)).toEqual(JSON.parse(report));
  expect(env.requests.slice(before).map(item => item.options[0]?.id)).toEqual(["continue"]);
  expect(loaded.attempts).toHaveLength(3);
});

it("deliberate replan creates a new workflow generation and reruns only explicitly selected scout", async () => {
  const env = await setup("scout"); await env.orchestrator.turn("Implement", env.session, config, () => {});
  env.setAction("replan"); await env.orchestrator.turn("Same words", env.session, config, () => {});
  expect(env.session.activeTask?.workflow?.generation).toBe(2);
  expect(env.calls.map(item => item[6])).toEqual(["side", "main", "side", "main"]);
  expect(new Set(env.session.attempts?.map(item => item.id)).size).toBe(4);
});

for (const action of ["continue", "reroute", "replace", "clarify"]) it(`executes semantic ${action} for identical short follow-up`, async () => {
  const env = await setup(); await env.orchestrator.turn("Implement the feature", env.session, config, () => {});
  const id = env.session.activeTask?.id; const thread = env.session.threadId; const route = structuredClone(env.session.route);
  const before = env.calls.length; env.setAction(action);
  const outcome = await env.orchestrator.turn("OK", env.session, config, () => {});
  expect(env.calls).toHaveLength(before + 1);
  expect(env.calls.at(-1)?.[3]).toBe(thread);
  expect(env.session.activeTask?.id === id).toBe(action !== "replace");
  if (action === "clarify") expect(outcome.session.activeTask?.workflow?.shape).toBe("single");
});

it("removes automatic aside from task control and rejects /btw while side answers are removed", async () => {
  const env = await setup();
  await env.orchestrator.turn("Implement the feature", env.session, config, () => {});
  await env.orchestrator.turn("Continue the feature", env.session, config, () => {});
  const control = env.requests.find(request => request.question === DEFAULT_ROUTING_PROMPTS.control.question)!;
  expect(control.options.map(option => option.id)).not.toContain("aside");

  const calls = env.calls.length;
  await expect(env.orchestrator.turn("/btw Explain this detail", env.session, config, () => {})).rejects.toThrow("Unsupported command: /btw");
  expect(env.calls).toHaveLength(calls);
});

it("does not start a stage if its mandatory start save fails", async () => {
  const env = await setup(); const save = env.store.saveChanges.bind(env.store);
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (args[0].attempts?.some(item => item.status === "running")) throw new Error("disk full before runner");
    return save(...args);
  });
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toBeInstanceOf(TransitionSaveError);
  expect(env.calls).toHaveLength(0);
});

it("continues a new prompt when the session contains a stale running attempt", async () => {
  const env = await setup();
  env.session.attempts = [{ id: "717a1a33-725a-4390-89bf-09795fc6cc75", taskId: env.session.id, generation: 1, role: "main", stage: "final", status: "running", route: config.defaultRoute, startedAt: new Date().toISOString(), observations: [] }];
  await env.store.save(env.session);
  const savedPath = join(env.store.sessionDir(env.root), `${env.session.id}.json`);
  const saved = JSON.parse(await (await import("node:fs/promises")).readFile(savedPath, "utf8"));
  saved.attempts[0].status = "running";
  await writeFile(savedPath, JSON.stringify(saved));
  const recoveredSession = (await env.store.load(env.root, env.session.id))!;
  await env.orchestrator.turn("Continue with the task", recoveredSession, config, () => {});
  expect(env.calls).toHaveLength(1);
  expect(recoveredSession.attempts?.find(item => item.id === "717a1a33-725a-4390-89bf-09795fc6cc75")?.status).toBe("failed");
});

for (const shape of ["single", "scout"]) it(`post-${shape} save failure is recovered after restart and continues from saved state`, async () => {
  const env = await setup(shape); const save = env.store.saveChanges.bind(env.store);
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (args[0].attempts?.some(item => item.status === "completed")) throw new Error("disk full after runner");
    return save(...args);
  });
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toBeInstanceOf(TransitionSaveError);
  expect(env.calls).toHaveLength(1);
  vi.restoreAllMocks(); const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.attempts?.[0]).toMatchObject({ status: "failed", threadId: "thread-1" });
  expect(loaded.attempts?.[0]?.error).toContain("Pace stopped");
  await env.orchestrator.turn("Continue only unfinished work", loaded, config, () => {});
  expect(env.calls).toHaveLength(shape === "scout" ? 3 : 2);
  if (shape === "scout") expect(env.calls.at(-1)?.[6]).toBe("main");
});

it("keeps completion unknown without an extra Vex assessment call", async () => {
  const env = await setup(); env.setAssessment("unknown");
  await env.orchestrator.turn("Implement and check all modules", env.session, config, () => {});
  expect(env.session.activeTask?.assessment).toBe("unknown");
  expect(env.requests.some(item => item.options[0]?.id === "closed")).toBe(false);
  expect(env.session.attempts?.[0]?.observations).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "tasks" }), expect.objectContaining({ kind: "activity", text: expect.stringContaining("Assertions passed") }), expect.objectContaining({ kind: "answer" }), expect.objectContaining({ kind: "artifacts" })]));
  expect(env.session.attempts?.[0]?.assessment).toBeUndefined();
});

it("bounds assessment and continuation evidence after huge command output without changing durable observations", async () => {
  const env = await setup();
  const run = env.runner.run;
  const output = `npm test\n${"verbose output\n".repeat(30_000)}\nOutcome: failure`;
  env.runner.run = async (...args) => {
    await args[4]({ kind: "activity", id: "large-check", category: "command", title: "npm test", completed: true, outcome: "failure", detail: output });
    return run(...args);
  };
  const choose = env.vex.choose;
  env.vex.choose = async request => {
    if (["closed", "continue"].includes(request.options[0]?.id)) {
      expect(Buffer.byteLength(JSON.stringify(request.context))).toBeLessThanOrEqual(24_000);
    }
    return choose(request);
  };
  const errors: string[] = [];
  const progress = (event: import("../src/core/agent.js").Progress) => { if (event.kind === "error") errors.push(event.text); };
  await env.orchestrator.turn("Implement and test", env.session, config, progress);
  await env.orchestrator.turn("Continue", env.session, config, progress);
  expect(errors).toEqual([]);
  expect(env.session.activeTask?.assessment).toBe("unknown");
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.attempts?.[0]?.observations.some(item => item.text?.includes(output))).toBe(true);
  expect(env.requests.some(item => item.options[0]?.id === "closed")).toBe(false);
});

it("persists a new thread immediately and checkpoints progress while execution is still active", async () => {
  const env = await setup();
  env.runner.run = async (...args) => {
    await args[4]({ kind: "thread", text: "checkpoint-thread" });
    let saved = (await env.store.load(env.root, env.session.id))!;
    expect(saved.attempts?.[0]?.threadId).toBe("checkpoint-thread");
    expect(saved.threadId).toBe("checkpoint-thread");
    expect(saved.attempts?.[0]?.status).toBe("running");
    await args[4]({ kind: "activity", id: "live-check", category: "command", title: "npm test", completed: false });
    await args[4]({ kind: "tasks", items: [{ text: "Checkpointed task", completed: false }] });
    await vi.waitFor(async () => {
      saved = (await env.store.load(env.root, env.session.id))!;
      expect(saved.attempts?.[0]?.observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "activity", text: expect.stringContaining("npm test") }),
        expect.objectContaining({ kind: "tasks", items: [{ text: "Checkpointed task", completed: false }] }),
      ]));
      expect(saved.tasks?.some(task => task.text === "Checkpointed task")).toBe(true);
      expect(saved.attempts?.[0]?.status).toBe("running");
    }, { timeout: 5_000, interval: 100 });
    return { result: "Done", completed: true, threadId: "checkpoint-thread", usage };
  };
  await env.orchestrator.turn("Implement", env.session, config, () => {});
});

for (const cancel of [false, true]) it(`retains ${cancel ? "cancelled" : "failed"} usage attempts after retry, deduplication, truncation and undo`, async () => {
  const env = await setup(); const controller = new AbortController();
  env.runner.run = async () => { if (cancel) controller.abort(); throw new AgentRunError("failed after inference", usage); };
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {}, controller.signal)).rejects.toThrow("failed after inference");
  expect(env.session.attempts?.[0]).toMatchObject({ status: cancel ? "cancelled" : "failed", usage });
  const known = taskAccounting(env.session).knownSubtotalUsd;
  env.session.turns = Array.from({ length: 20 }, () => ({ at: "now", prompt: "Visible", result: "Text" })); undoConversationTurn(env.session);
  expect(env.session.activeTask?.assessment).toBe("unknown");
  expect(taskAccounting(env.session).knownSubtotalUsd).toBe(known); expect(known).toBeGreaterThan(0);
});

it("isolates verifier tasks, thread, route, count, context, checkpoint and task even when checkpoint is due", async () => {
  const env = await setup("plan"); await env.orchestrator.turn("Plan", env.session, config, () => {});
  env.session.threadTurnCount = 16;
  env.session.autoLaunchSkills = ["sample-skill"]; env.session.autoLaunchThreadId = "main-skills-thread";
  env.session.undoneTurns = [{ prompt: "Undone", result: "Retained redo", at: "before" }];
  const ownership = structuredClone({ autoLaunchThreadId: env.session.autoLaunchThreadId, undoneTurns: env.session.undoneTurns });
  const main = { threadId: env.session.threadId, route: structuredClone(env.session.route), tasks: structuredClone(env.session.tasks), count: env.session.threadTurnCount, context: structuredClone(env.session.contextByThread), task: structuredClone(env.session.activeTask), checkpoint: env.session.checkpoint };
  await env.orchestrator.turn("Verify full plan", env.session, config, () => {}, undefined, true, "verify_plan");
  await env.orchestrator.turn("Check again", env.session, config, () => {}, undefined, true, "continue_verify");
  expect({ threadId: env.session.threadId, route: env.session.route, tasks: env.session.tasks, count: env.session.threadTurnCount, context: env.session.contextByThread, task: env.session.activeTask, checkpoint: env.session.checkpoint }).toEqual(main);
  expect({ autoLaunchThreadId: env.session.autoLaunchThreadId, undoneTurns: env.session.undoneTurns }).toEqual(ownership);
  expect(env.session.verifier?.threadTurnCount).toBe(2); expect(env.session.verifier?.tasks?.[0]?.text).toBe("side task");
});

it("rejects retired adoption against saved historical sideAnswers without invoking a model", async () => {
  const env = await setup(); await env.orchestrator.turn("Implement", env.session, config, () => {});
  env.session.sideAnswers = [{ id: "side-1", taskId: env.session.activeTask?.id, attemptId: "side-attempt", question: "Explain known fact", snapshotAt: new Date().toISOString(), route: config.defaultRoute, result: "Fact" }];
  await env.store.saveChanges(env.session);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  const id = loaded.sideAnswers![0]!.id;
  const transfer = { ...operation("Use finding", loaded.id, loaded.activeTask?.id), intent: "adopt_side" as const, sourceSideId: id };
  const calls = env.calls.length;
  await expect(env.orchestrator.turn("Use finding", loaded, config, () => {}, undefined, true, "adopt_side", undefined, transfer)).rejects.toThrow("retired");
  expect(retiredOperation("/adopt " + id)).toContain("retired");
  expect(env.calls).toHaveLength(calls); expect(loaded.sideAnswers?.[0]?.adopted).toBeUndefined();
});

it("loads custom profiles in manually delegated scout workflow without Luna", async () => {
  const env = await setup(); const prompts = structuredClone(DEFAULT_ROUTING_PROMPTS); prompts.stage.question = "User custom route chooser";
  await writeFile(join(env.store.baseDir, "routing-prompts.v2.json"), JSON.stringify(prompts)).catch(async () => { await env.store.save(env.session); await writeFile(join(env.store.baseDir, "routing-prompts.v2.json"), JSON.stringify(prompts)); });
  env.session.routingMode = "manual"; env.session.manualWorkflow = { shape: "scout", routes: { scout: "vex", final: "vex" } };
  await env.orchestrator.turn("Implement", env.session, config, () => {});
  expect(env.calls.map(item => item[6])).toEqual(["side", "main"]); expect(env.requests.filter(item => item.context.stageObjective).every(item => item.question === "User custom route chooser")).toBe(true);
});

it("shared execution reads latest artifact, creates normal fresh task and records full source plan", async () => {
  const env = await setup("plan"); await env.orchestrator.turn("Plan", env.session, config, () => {});
  const path = join(env.store.conversationDir(env.root, env.session.id), env.session.planArtifact!);
  await writeFile(path, "# Current complete plan\nChanged after previous turn.");
  env.session.routingMode = "manual";
  const execution = await preparePlanExecution(env.store, env.session, config);
  expect(execution.session).toMatchObject({ kind: "normal", routingMode: "manual", route: env.session.route, executionSource: { sessionId: env.session.id, taskId: env.session.activeTask?.id, plan: "# Current complete plan\nChanged after previous turn." } });
  expect(execution.session.id).not.toBe(env.session.id); expect(execution.prompt).toContain("Changed after previous turn.");
});

it("accepted verification changes keep the planner task and completed scout", async () => {
  const env = await setup("scout_plan");
  await env.orchestrator.turn("Plan entire feature", env.session, config, () => {});
  const taskId = env.session.activeTask!.id;
  const handoff = env.session.activeTask!.workflow!.scoutHandoff;
  const lead = env.session.threadId;
  await env.orchestrator.turn("Apply accepted findings", env.session, config, () => {}, undefined, true, "revise_plan");
  expect(env.session.activeTask).toMatchObject({ id: taskId, originalRequest: "Plan entire feature" });
  expect(env.session.activeTask!.workflow!.scoutHandoff).toBe(handoff);
  expect(env.calls.map(item => item[6])).toEqual(["side", "planning", "planning"]);
  expect(env.calls.at(-1)?.[3]).toBe(lead);
});

it("failed terminal persistence is recovered automatically on the current in-memory session", async () => {
  const env = await setup(); const save = env.store.saveChanges.bind(env.store);
  vi.spyOn(env.store, "saveChanges").mockImplementation(async (...args) => {
    if (args[0].attempts?.some(item => item.status === "completed")) throw new Error("disk full");
    return save(...args);
  });
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toBeInstanceOf(TransitionSaveError);
  vi.restoreAllMocks();
  await env.orchestrator.turn("Continue only unfinished work", env.session, config, () => {});
  expect(env.session.attempts?.[0]?.status).toBe("failed");
  expect(env.calls).toHaveLength(2);
});

it("technical noncompletion stops a scout before any final agent starts", async () => {
  const env = await setup("scout");
  env.runner.run = async () => ({ result: report, completed: false, usage });
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toThrow("did not complete");
  expect(env.session.attempts).toHaveLength(1);
  expect(env.session.attempts![0]).toMatchObject({ role: "scout", status: "failed", usage });
  expect(env.session.activeTask!.workflow!.scoutHandoff).toBeUndefined();
});

it("legacy command-looking queue strings remain plain prompts when drained", async () => {
  const env = await setup();
  await env.store.save(env.session);
  const legacy = operation("/verify", env.session.id);
  await env.orchestrator.turn(legacy.text, env.session, config, () => {}, undefined, true, legacy.intent, undefined, legacy);
  expect(env.calls).toHaveLength(1);
  expect(env.calls[0]?.[6]).toBe("main");
});

it("explicit manual workflow changes are recorded and take effect on the existing task", async () => {
  const env = await setup(); await env.orchestrator.turn("Implement", env.session, config, () => {});
  const { manualSelection } = await import("../src/core/operations.js");
  const changed = manualSelection(env.session, { shape: "scout", routes: { scout: "vex", final: "vex" } });
  await env.store.saveChanges(changed);
  await env.orchestrator.turn("Continue with selected workflow", changed, config, () => {});
  expect(env.calls.map(item => item[6])).toEqual(["main", "side", "main"]);
  expect(changed.activeTask?.id).toBe(env.session.activeTask?.id);
  expect(changed.controlDecisions?.some(item => item.source === "user" && item.choice === "scout")).toBe(true);
});

it("saves a manual workflow from the UI snapshot emitted before the turn's final saves", async () => {
  const env = await setup();
  let displayed: Session | undefined;
  const run = env.runner.run;
  env.runner.run = async (...args) => {
    await args[4]({ kind: "tasks", items: [{ text: "Implement", completed: false }] });
    return run(...args);
  };
  await env.orchestrator.turn("Implement", env.session, config, event => {
    if (event.kind === "tasks") displayed = { ...env.session };
  });
  expect(displayed).toBeDefined();
  expect(displayed!.revision).toBeLessThan(env.session.revision!);
  expect(displayed!.activeTask).toBe(env.session.activeTask);
  expect(displayed!.activeTask?.workflow?.status).toBe("completed");
  const previous = structuredClone(env.session);
  const changed = await saveRoutingSelection(env.store, displayed!, { shape: "scout", routes: { scout: "vex", final: "vex" } });
  const saved = (await env.store.load(env.root, env.session.id))!;
  expect(saved).toEqual(changed);
  expect(saved.activeTask?.workflow).toMatchObject({ shape: "scout", generation: 2 });
  expect(saved.attempts).toEqual(previous.attempts);
  expect(saved.turns).toEqual(previous.turns);
  expect(saved.controlDecisions).toHaveLength(previous.controlDecisions!.length + 1);
  await env.orchestrator.turn("Continue with selected workflow", changed, config, () => {});
  expect(env.calls.map(item => item[6])).toEqual(["main", "side", "main"]);
});

it("all repeated failed attempts survive visible-error deduplication and retain unknown full cost", async () => {
  const env = await setup(); let invocation = 0;
  const original = env.runner.run;
  env.runner.run = async () => { invocation++; throw new AgentRunError("capacity after partial inference", invocation % 3 === 0 ? undefined : usage); };
  for (let index = 0; index < 24; index++) await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toThrow("capacity");
  expect(env.session.turns).toHaveLength(1);
  expect(env.session.attempts).toHaveLength(24);
  const subtotal = taskAccounting(env.session).knownSubtotalUsd;
  expect(subtotal).toBeGreaterThan(0); expect(taskAccounting(env.session).complete).toBe(false);
  env.runner.run = original; await env.orchestrator.turn("Implement", env.session, config, () => {});
  expect(env.session.attempts).toHaveLength(25);
  expect(taskAccounting(env.session).knownSubtotalUsd).toBeGreaterThan(subtotal);
  expect(taskAccounting(env.session).totalUsd).toBeUndefined();
}, 15_000);

it("manual delegation chooses a lead once and retains it on the next ordinary stage continuation", async () => {
  const env = await setup(); env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout", routes: { scout: "vex", final: "vex" } };
  await env.orchestrator.turn("Implement", env.session, config, () => {});
  const before = env.requests.length;
  await env.orchestrator.turn("Continue", env.session, config, () => {});
  expect(env.calls.map(item => item[6])).toEqual(["side", "main", "main"]);
  expect(env.requests.slice(before)).toEqual([]);
});

it("an execution session accepts later queued prompts addressed to its own task", async () => {
  const env = await setup("plan"); await env.orchestrator.turn("Plan", env.session, config, () => {});
  const execution = await preparePlanExecution(env.store, env.session, config);
  env.setShape("single");
  await env.orchestrator.turn(execution.prompt, execution.session, config, () => {}, undefined, true, "execute_plan");
  const followup = operation("Continue unfinished execution", execution.session.id, execution.session.activeTask?.id);
  const thread = execution.session.threadId;
  await env.orchestrator.turn(followup.text, execution.session, config, () => {}, undefined, true, undefined, undefined, followup);
  expect(env.calls.at(-1)?.[3]).toBe(thread);
  expect(execution.session.turns.at(-1)?.operation?.sessionId).toBe(execution.session.id);
});

it("resumes a prepared execution with its exact additional instructions after restart", async () => {
  const env = await setup();
  env.session.plan = "# Full plan\nImplement the feature.";
  const item = operation("Execute with constraints", env.session.id);
  const prepared = await preparePlanExecution(env.store, env.session, config, "Preserve public API. Run the integration checks.", item.id);
  const restarted = new PaceStore(env.store.baseDir);
  env.session.plan = "# A later unrelated edit";
  const resumed = await preparePlanExecution(restarted, env.session, config, undefined, item.id);
  expect(resumed.session.id).toBe(prepared.session.id);
  expect(resumed.prompt).toBe(prepared.prompt);
  expect(resumed.prompt).toContain("Preserve public API. Run the integration checks.");
  expect(resumed.prompt).not.toContain("A later unrelated edit");
});

it("executes an explicit plan file even when the source session artifact is missing", async () => {
  const env = await setup();
  env.session.planArtifact = "artifacts/missing.pace-plan.md";
  const path = join(env.root, "replacement.md");
  await writeFile(path, "# Replacement plan\nImplement and verify the API.");
  const prepared = await preparePlanExecution(env.store, env.session, config, `${path} Keep the existing schema.`);
  expect(prepared.session.executionSource).toMatchObject({ artifact: path, plan: "# Replacement plan\nImplement and verify the API." });
  expect(prepared.prompt).toContain("Keep the existing schema.");
});

it("Vex clarification defaults to a single agent without opening a workflow dialog", async () => {
  const env = await setup("clarify");
  let questions = 0;
  const progress = Object.assign((event: import("../src/core/agent.js").Progress) => {
    if (event.kind === "question") questions++;
  }, { interactive: true });
  await env.orchestrator.turn("Help with the repository", env.session, config, progress);
  expect(env.calls.map(item => item[6])).toEqual(["main"]);
  expect(env.session.activeTask?.workflow?.shape).toBe("single");
  expect(questions).toBe(0);
});

it("invalid Vex responses retain retry count and latency without a guessed action or model call", async () => {
  const env = await setup(); env.vex.choose = async () => ({ choice: "invalid" }) as never;
  await expect(env.orchestrator.turn("Implement", env.session, config, () => {})).rejects.toThrow("Invalid Vex routing decision");
  expect(env.calls).toHaveLength(0);
  expect(env.session.controlDecisions?.at(-1)).toMatchObject({ requests: 2, failed: true, choice: "unavailable", source: "vex" });
});

// Freeze request ordering and lead ownership before durability/projection changes.
for (const action of ["continue", "reroute", "replan"]) it(`regression: ${action} keeps the established routing protocol`, async () => {
  const env = await setup("single");
  await env.orchestrator.turn("Implement", env.session, config, () => {});
  const before = env.requests.length;
  const lead = structuredClone(env.session.activeTask!.workflow!.mainRoute);
  env.setAction(action);
  await env.orchestrator.turn("Continue the same task", env.session, config, () => {});
  expect(env.requests.slice(before).map(item => item.options[0]?.id)).toEqual(
    action === "continue" ? ["continue"] : action === "reroute" ? ["continue", "0:medium"] : ["continue", "single", "0:medium"],
  );
  expect(env.session.activeTask!.workflow!.mainRoute).toEqual(lead);
});

it("regression: explicit manual lead survives restart without consulting routing choices", async () => {
  const env = await setup();
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "single", routes: { final: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" } } };
  const manual = { ...config, routingMode: "manual" as const };
  await env.orchestrator.turn("Work", env.session, manual, () => {});
  const loaded = (await new PaceStore(env.store.baseDir).load(env.root, env.session.id))!;
  await env.orchestrator.turn("Continue", loaded, manual, () => {});
  expect(env.calls.map(call => call[2])).toEqual(Array(2).fill({ agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" }));
  expect(env.requests).toEqual([]);
});

it("ignores stale routes for manual workflow stages that will not execute", async () => {
  const env = await setup();
  env.session.routingMode = "manual";
  env.session.route = { agent: "codex", backend: "acp", model: "retired-model", effort: "low" };
  env.session.manualWorkflow = {
    shape: "single",
    routes: {
      final: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" },
    },
  };
  await env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual" }, () => {});
  expect(env.calls.map(call => call[2])).toEqual([
    { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" },
  ]);
  expect(env.requests).toEqual([]);
});

it("executes an explicit manual route without requiring a local enabled-model catalog", async () => {
  const env = await setup();
  const selected = { agent: "codex", backend: "acp", model: "runtime-only-model", effort: "high" } as const;
  env.session.routingMode = "manual";
  env.session.route = { ...selected };
  env.session.manualWorkflow = { shape: "single", routes: { final: { ...selected } } };
  await env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual", models: [] }, () => {});
  expect(env.calls.map(call => call[2])).toEqual([{ ...selected }]);
  expect(env.requests).toEqual([]);
});

it("keeps a concrete manual route when the local model catalog is empty", async () => {
  const env = await setup();
  const selected = { agent: "codex", backend: "acp", model: "runtime-only-model", effort: "high" } as const;
  env.session.routingMode = "manual";
  env.session.route = { ...selected };
  await env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual", models: [] }, () => {});
  expect(env.calls.map(call => call[2])).toEqual([{ ...selected }]);
  expect(env.requests).toEqual([]);
});

it("executes concrete manual scout and final routes without local model entries", async () => {
  const env = await setup();
  const scout = { agent: "codex", backend: "acp", model: "runtime-scout", effort: "high" } as const;
  const final = { agent: "codex", backend: "acp", model: "runtime-final", effort: "medium" } as const;
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout", routes: { scout: { ...scout }, final: { ...final } } };
  await env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual", models: [] }, () => {});
  expect(env.calls.map(call => call[2])).toEqual([{ ...scout }, { ...final }]);
  expect(env.requests).toEqual([]);
});

it.each(["saved", "recovered"])("does not validate a completed scout on continuation (%s handoff)", async source => {
  const env = await setup();
  const scout = { agent: "agy", backend: "acp", model: "old-scout" };
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout", routes: { scout, final: config.defaultRoute } };
  await env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual" }, () => {});
  if (source === "recovered") delete env.session.activeTask!.workflow!.scoutHandoff;
  const checks = vi.fn(async (agent: string) => ({ compatible: agent !== "agy", reason: "Scout offline" }));
  env.runner.checkCompatibility = checks;
  await env.orchestrator.turn("Continue", env.session, { ...config, routingMode: "manual", models: [...config.models, { ...scout, efforts: [], enabled: false }] }, () => {});
  expect(env.calls.map(call => call[6])).toEqual(["side", "main", "main"]);
  expect(checks.mock.calls.map(([agent]) => agent)).toEqual(["codex"]);
});

it("keeps explicit disabled policy for a scout that still needs to execute", async () => {
  const env = await setup();
  const scout = { agent: "agy", backend: "acp", model: "disabled-scout" };
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout", routes: { scout, final: config.defaultRoute } };
  await expect(env.orchestrator.turn("Work", env.session, { ...config, routingMode: "manual", models: [...config.models, { ...scout, efforts: [], enabled: false }] }, () => {})).rejects.toThrow("explicitly disabled");
  expect(env.calls).toEqual([]);
});

it.each(["plan", "plan_execute", "plan_verify"] as const)("uses the saved plan route for historical %s workflows", async shape => {
  const env = await setup();
  const plan = { ...config.defaultRoute, model: "explicit-plan" };
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape, routes: { plan } };
  await env.orchestrator.turn("Plan", env.session, { ...config, routingMode: "manual" }, () => {});
  expect(env.calls.map(call => call[2])).toEqual([plan]);
  expect(env.calls[0]?.[6]).toBe("planning");
});

it("validates only the verifier route when continuing plan verification", async () => {
  const env = await setup("plan");
  await env.orchestrator.turn("Plan", env.session, config, () => {});
  const unavailable = { agent: "agy", backend: "acp", model: "offline" };
  const verifier = { ...config.defaultRoute, model: "verifier" };
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout", routes: { scout: unavailable, final: unavailable } };
  env.session.verifier = { route: verifier };
  const checks = vi.fn(async (agent: string) => ({ compatible: agent !== "agy", reason: "Offline" }));
  env.runner.checkCompatibility = checks;
  await env.orchestrator.turn("Verify", env.session, { ...config, routingMode: "manual" }, () => {}, undefined, false, "verify_plan");
  await env.orchestrator.turn("Continue verification", env.session, { ...config, routingMode: "manual" }, () => {}, undefined, false, "continue_verify");
  expect(env.calls.slice(1).map(call => call[2])).toEqual([verifier, verifier]);
  expect(checks.mock.calls.map(([agent]) => agent)).toEqual(["codex", "codex"]);
});

it("recovers a legacy scout_plan_execute handoff without validating its stale scout route", async () => {
  const env = await setup();
  const scout = { agent: "agy", backend: "acp", model: "old-scout" };
  env.session.routingMode = "manual";
  env.session.manualWorkflow = { shape: "scout_plan_execute", routes: {
    scout, plan: config.defaultRoute, final: config.defaultRoute,
  } };
  const manual = { ...config, routingMode: "manual" as const };
  await env.orchestrator.turn("Work", env.session, manual, () => {});
  const restarted = (await new PaceStore(env.store.baseDir).load(env.root, env.session.id))!;
  delete restarted.activeTask!.workflow!.scoutHandoff;
  await env.store.saveChanges(restarted, false);

  const checks = vi.fn(async (agent: string) => ({ compatible: agent !== "agy", reason: "Scout offline" }));
  env.runner.checkCompatibility = checks;
  await env.orchestrator.turn("Continue", restarted,
    { ...manual, models: [...manual.models, { ...scout, efforts: [], enabled: false }] }, () => {});

  expect(env.calls.map(call => call[6])).toEqual(["side", "planning", "planning"]);
  expect(checks.mock.calls.map(([agent]) => agent)).toEqual(["codex"]);
});

it("keeps explicit manual workflow routes ahead of a stale persisted task route", async () => {
  const env = await setup();
  env.session.routingMode = "manual";
  env.session.manualWorkflow = {
    shape: "single",
    routes: { final: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" } },
  };
  const manual = { ...config, routingMode: "manual" as const };
  await env.orchestrator.turn("First turn", env.session, manual, () => {});
  env.session.activeTask!.workflow!.mainRoute = {
    agent: "codex", backend: "acp", model: "retired-model", effort: "low",
  };
  await env.store.saveChanges(env.session, false);

  await env.orchestrator.turn("Continue", env.session, manual, () => {});
  expect(env.calls.map(call => call[2])).toEqual([
    { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" },
    { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" },
  ]);
  expect(env.requests).toEqual([]);
});

it("ordinary continuation records control but does not repeat workflow choice or transcript chatter", async () => {
  const env = await setup("scout");
  await env.orchestrator.turn("Inspect and implement routing", env.session, config, () => {});
  const before = env.requests.length;
  const notices: string[] = [];
  await env.orchestrator.turn("Continue with the remaining changes and verification", env.session, config, event => { if (event.kind === "system") notices.push(event.text); });
  expect(env.requests.slice(before).some(request => request.options.some(option => option.id === "single"))).toBe(false);
  expect(notices.some(text => /Vex chose|retained.*workflow|lead route/.test(text))).toBe(false);
  expect(env.session.turns.at(-1)?.promptTrace?.vex.some(entry => entry.objective === "task control")).toBe(true);
  expect(env.session.turns.at(-1)?.scoutHandoff).toBe(env.session.turns[0]?.scoutHandoff);
});
