import { afterEach, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpRunner } from "../src/integrations/acp-runner.js";
import { AgentRunError, type Progress } from "../src/core/agent.js";
import { classifyAcpError, buildAcpFailureMetadata } from "../src/core/acp-resilience.js";
import { isSafeAutoRetry, transientRetryReason } from "../src/core/usage-retry.js";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { reserveAcpWorker } from "../src/integrations/acp-process.js";
import type { Config } from "../src/shared/types.js";
import { singleVex } from "./routing-fixture.js";

const route = { agent: "codex", backend: "acp", model: "same-model" };
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function spawnMockAgent(script: string): ChildProcess {
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
}

function baseMockHeader(extraHandlers: string) {
  return `
    let buf = "";
    const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
    const reply = (id, result) => send({ id, result });
    const fail = (id, code, message) => send({ id, error: { code, message } });
    const update = (sessionId, upd) => send({ method: "session/update", params: { sessionId, update: upd } });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        ${extraHandlers}
      }
    });
  `;
}

it("classifies ACP errors, timeout strings, and safe auto-retry boundaries truthfully", () => {
  expect(classifyAcpError(new Error("ACP request timed out"))).toBe("request_timeout");
  expect(classifyAcpError(new Error("ACP stream stalled without progress"))).toBe("stream_stall");
  expect(classifyAcpError(new Error("read ECONNRESET"))).toBe("network");
  expect(classifyAcpError(new Error("HTTP 503 overloaded"))).toBe("capacity");
  expect(classifyAcpError(new Error("You've hit your usage limit"))).toBe("usage_limit");
  expect(classifyAcpError(Object.assign(new Error("Authentication required"), { code: -32000 }))).toBe("auth_required");
  expect(classifyAcpError(new Error("Agent turn cancelled"))).toBe("cancelled");

  expect(transientRetryReason(new Error("ACP request timed out"))).toBe("network");
  expect(transientRetryReason(new Error("ACP stream stalled without progress"))).toBe("network");
  expect(transientRetryReason(new Error("Authentication required"))).toBeUndefined();

  // Pre-prompt failure is safe to auto-retry; mid-stream / post-tool stall is NEVER safe to auto-replay.
  expect(buildAcpFailureMetadata("network", { promptDispatched: false, hadPartialOutput: false, hadToolExecution: false })).toMatchObject({
    retryable: true, safeAutoRetry: true, interrupted: false,
  });
  expect(buildAcpFailureMetadata("stream_stall", { promptDispatched: true, hadPartialOutput: true, hadToolExecution: false })).toMatchObject({
    retryable: true, safeAutoRetry: false, interrupted: true,
  });
  expect(buildAcpFailureMetadata("network", { promptDispatched: true, hadPartialOutput: false, hadToolExecution: true })).toMatchObject({
    retryable: true, safeAutoRetry: false, interrupted: true,
  });
  expect(buildAcpFailureMetadata("auth_required", { promptDispatched: false, hadPartialOutput: false, hadToolExecution: false })).toMatchObject({
    retryable: false, safeAutoRetry: false, interrupted: false,
  });
});

it("monitors a brief stream pause and keeps the same worker when activity resumes", async () => {
  let spawns = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-recover", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-recover", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Part 1 " } });
      setTimeout(() => {
        update("s-recover", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Part 2" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 170);
    }
  `);
  const runner = new AcpRunner("codex", () => { spawns++; return spawnMockAgent(script); }, 2000, 4000, {
    streamIdleTimeoutMs: 70,
    streamStallKillMs: 600,
  });
  const events: Progress[] = [];
  const result = await runner.run("Hello", process.cwd(), route, undefined, event => { events.push(event); });
  expect(result.completed).toBe(true);
  expect(result.result).toBe("Part 1 Part 2");
  expect(spawns).toBe(1);
  const states = events.filter((e): e is Extract<Progress, { kind: "connection" }> => e.kind === "connection").map(e => e.state);
  expect(states).toContain("stalled");
  expect(states).toContain("connected");
});

it("detects a blackholed stream after partial output, reconciles via session/load without replaying prompt, and preserves partial text", async () => {
  let spawns = 0;
  let promptCalls = 0;
  let loadCalls = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-blackhole", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/load") {
      process.stderr.write("METHOD:session/load\\n");
      update("s-blackhole", { sessionUpdate: "session_info_update", title: "Reconciled title" });
      reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    }
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      process.stderr.write("METHOD:session/prompt\\n");
      update("s-blackhole", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Partial answer before drop" } });
      // Never reply (blackholed stream); emit empty noise that must NOT reset stall timer.
      setInterval(() => update("s-blackhole", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "" } }), 40);
    }
  `);
  const runner = new AcpRunner("codex", () => {
    spawns++;
    const child = spawnMockAgent(script);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line === "METHOD:session/prompt") promptCalls++;
        if (line === "METHOD:session/load") loadCalls++;
      }
    });
    return child;
  }, 2000, 4000, {
    streamIdleTimeoutMs: 70,
    streamStallKillMs: 180,
    reconcileTimeoutMs: 1000,
  });

  const events: Progress[] = [];
  let caught: unknown;
  try {
    await runner.run("Work", process.cwd(), route, undefined, event => { events.push(event); });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AgentRunError);
  const err = caught as AgentRunError;
  expect(err.failure).toMatchObject({
    kind: "stream_stall",
    retryable: true,
    safeAutoRetry: false,
    interrupted: true,
    hadPartialOutput: true,
    hadToolExecution: false,
    reconciled: true,
  });
  expect(isSafeAutoRetry(err)).toBe(false);
  expect(promptCalls).toBe(1); // Prompt was NEVER replayed!
  expect(loadCalls).toBe(1);   // Read-only reconciliation ran once!
  expect(spawns).toBe(2);
  // Partial message was settled and preserved.
  expect(events.some(e => e.kind === "message" && e.completed === true && e.text.includes("Partial answer before drop"))).toBe(true);
  // Reconciled acpState was emitted.
  expect(events.some(e => e.kind === "acpState" && e.state.info?.title === "Reconciled title")).toBe(true);
  // All 4 worker slots are free (none leaked).
  const leases = Array.from({ length: 4 }, () => reserveAcpWorker());
  leases.forEach(release => release());
});

it("recovers safely when a pre-prompt connection fails before session/prompt is dispatched", async () => {
  let attempt = 0;
  let promptCalls = 0;
  const failScript = baseMockHeader(`
    if (req.method === "initialize") {
      // Simulate immediate worker drop / connection reset before prompt dispatch.
      process.exit(1);
    }
  `);
  const okScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-ok", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      process.stderr.write("METHOD:session/prompt\\n");
      update("s-ok", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Recovered cleanly" } });
      reply(req.id, { stopReason: "end_turn" });
    }
  `);
  const runner = new AcpRunner("codex", () => {
    attempt++;
    const child = spawnMockAgent(attempt === 1 ? failScript : okScript);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line === "METHOD:session/prompt") promptCalls++;
      }
    });
    return child;
  }, 1500, 4000, { maxPrePromptRecoveries: 2, recoveryBackoffBaseMs: 25 });

  const events: Progress[] = [];
  const result = await runner.run("Hi", process.cwd(), route, undefined, event => { events.push(event); });
  expect(result.completed).toBe(true);
  expect(result.result).toBe("Recovered cleanly");
  expect(attempt).toBe(2);
  expect(promptCalls).toBe(1);
  expect(events.some(e => e.kind === "connection" && e.state === "reconnecting" && e.attempt === 1)).toBe(true);
});

it("does not kill a turn during pending user approval or slow healthy tool execution", async () => {
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-slow-ok", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-slow-ok", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Long build", kind: "execute", status: "in_progress" });
      send({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s-slow-ok", toolCall: { toolCallId: "t1", title: "Long build" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
      // Wait for permission response, then simulate slow healthy tool execution longer than streamStallKillMs.
      setTimeout(() => {
        update("s-slow-ok", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
        update("s-slow-ok", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Build succeeded" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 360);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000, 4000, {
    streamIdleTimeoutMs: 60,
    streamStallKillMs: 140,
    toolIdleTimeoutMs: 500,
  });

  const events: Progress[] = [];
  const result = await runner.run("Build", process.cwd(), route, undefined, event => {
    events.push(event);
    if (event.kind === "approval") {
      // Wait longer than streamStallKillMs before answering approval!
      setTimeout(() => event.respond({ outcome: "selected", optionId: "allow" }), 180);
    }
  });
  expect(result.completed).toBe(true);
  expect(result.result).toBe("Build succeeded");
  const states = events.filter((e): e is Extract<Progress, { kind: "connection" }> => e.kind === "connection").map(e => e.state);
  expect(states).toContain("waiting_for_user");
  expect(states).not.toContain("interrupted");
});

it("marks interruption after tool execution as non-auto-retryable and preserves turn-runner queue & partial output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-resilience-"));
  tempDirs.push(dir);
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-tool-drop", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-tool-drop", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit file", kind: "edit", status: "completed" });
      update("s-tool-drop", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Applied edit, now verifying..." } });
      setTimeout(() => fail(req.id, -32001, "network error: ECONNRESET"), 30);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000, 4000, { maxPrePromptRecoveries: 2 });
  const store = new PaceStore(dir);
  const session = newSession(dir, "manual");
  session.route = route;
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }] };
  const queue = new PromptQueue();
  queue.add(session.id, "Queued follow-up");
  const lines: { role: string; text: string }[] = [];
  const statuses: string[] = [];

  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
    orchestrator: new Orchestrator(store, runner, singleVex("0:medium")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, addFor: (_id, role, text) => lines.push({ role, text }), activityFor: () => {},
    recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [],
    setStatusFor: (_id, text) => statuses.push(text),
    showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
    setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config,
  });

  const ok = await runTurn("Edit and verify", session, config);
  expect(ok).toBe(false);
  // MUST NOT schedule automatic replay after tool execution!
  expect(session.deferredTurn).toBeUndefined();
  // Queued follow-up remains paused, not lost or prematurely drained.
  expect(queue.list(session.id)).toEqual(["Queued follow-up"]);
  // Partial response is preserved in transcript.
  expect(lines.some(l => l.role === "codex" && l.text.includes("Applied edit, now verifying..."))).toBe(true);
  // Explicit truthful interrupted guidance shown.
  expect(lines.some(l => l.role === "meta" && l.text.includes("automatic replay was skipped to avoid repeating tool side effects"))).toBe(true);
  expect(statuses.at(-1)).toContain("Interrupted");
});

it("cancels cleanly during pre-prompt recovery backoff and does not retry auth_required errors", async () => {
  let backoffAttempts = 0;
  const abort = new AbortController();
  const failScript = baseMockHeader(`if (req.method === "initialize") process.exit(1);`);
  const runner = new AcpRunner("codex", () => {
    backoffAttempts++;
    if (backoffAttempts === 1) setTimeout(() => abort.abort(), 40);
    return spawnMockAgent(failScript);
  }, 1500, 4000, { maxPrePromptRecoveries: 3, recoveryBackoffBaseMs: 500 });

  await expect(runner.run("Cancel during backoff", process.cwd(), route, undefined, () => {}, abort.signal)).rejects.toMatchObject({
    failure: { kind: "cancelled" },
  });
  expect(backoffAttempts).toBe(1);

  let authAttempts = 0;
  const authScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { auth: { status: {} } } });
    else if (req.method === "auth/status") reply(req.id, { state: "unauthenticated", accounts: [] });
  `);
  const authRunner = new AcpRunner("codex", () => { authAttempts++; return spawnMockAgent(authScript); }, 1500, 4000, { maxPrePromptRecoveries: 2 });
  await expect(authRunner.run("Needs auth", process.cwd(), route, undefined, () => {})).rejects.toMatchObject({
    failure: { kind: "auth_required", retryable: false, safeAutoRetry: false },
  });
  expect(authAttempts).toBe(1);
});

it("isolates a network stall in one session from a concurrent healthy session", async () => {
  const stallScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-stall", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") { /* blackhole */ }
  `);
  const okScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-healthy", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      setTimeout(() => {
        update("s-healthy", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Healthy session done" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 150);
    }
  `);
  const stalling = new AcpRunner("codex", () => spawnMockAgent(stallScript), 1000, 4000, { streamIdleTimeoutMs: 50, streamStallKillMs: 120 });
  const healthy = new AcpRunner("agy", () => spawnMockAgent(okScript), 1000, 4000, { streamIdleTimeoutMs: 500, streamStallKillMs: 1000 });

  const [resA, resB] = await Promise.allSettled([
    stalling.run("A", process.cwd(), route, undefined, () => {}),
    healthy.run("B", process.cwd(), { ...route, agent: "agy" }, undefined, () => {}),
  ]);
  expect(resA.status).toBe("rejected");
  expect((resA as PromiseRejectedResult).reason).toMatchObject({ failure: { kind: "stream_stall", interrupted: true } });
  expect(resB).toMatchObject({ status: "fulfilled", value: { result: "Healthy session done", completed: true } });
});
