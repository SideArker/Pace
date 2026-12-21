import { afterEach, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { AcpRunner } from "../src/integrations/acp-runner.js";
import { AgentRunError, type Progress } from "../src/core/agent.js";
import { classifyAcpError, buildAcpFailureMetadata, DEFAULT_ACP_RESILIENCE_POLICY, hasPositiveNotExecutedEvidence } from "../src/core/acp-resilience.js";
import { NetworkMonitor } from "../src/core/network/index.js";
import { classifyTurnRetry, isSafeAutoRetry, transientRetryReason } from "../src/core/usage-retry.js";
import { execTurn } from "../src/core/exec.js";
import { VexRouter } from "../src/core/vex/client.js";
import { mergeAcpState } from "../src/shared/acp-contracts.js";
import { newAcpState } from "../src/integrations/acp-state.js";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { reserveAcpWorker, stopAcp } from "../src/integrations/acp-process.js";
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
  expect(classifyAcpError(new Error("ACP connection closed"))).toBe("transport_error");
  expect(classifyAcpError(new Error("ACP connection closed"), { processExited: true })).toBe("process_exit");
  expect(classifyAcpError(new Error("unexpected EOF"))).toBe("network");
  expect(classifyAcpError(new Error("proxyconnect tcp: dial tcp 127.0.0.1:443: EOF"))).toBe("network");
  expect(classifyAcpError(new Error("http2: client connection lost"))).toBe("network");
  expect(classifyAcpError(new Error("HTTP 503 overloaded"))).toBe("capacity");
  expect(classifyAcpError(new Error("You've hit your usage limit"))).toBe("usage_limit");
  expect(classifyAcpError(Object.assign(new Error("Authentication required"), { code: -32000 }))).toBe("auth_required");
  expect(classifyAcpError(new Error("Agent turn cancelled"))).toBe("cancelled");

  expect(transientRetryReason(new Error("ACP request timed out"))).toBeUndefined();
  expect(transientRetryReason(new Error("ACP stream stalled without progress"))).toBeUndefined();
  expect(transientRetryReason(new Error("ACP connection closed"))).toBeUndefined();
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

it("keeps control RPCs bounded without imposing a default prompt lifetime", async () => {
  expect(DEFAULT_ACP_RESILIENCE_POLICY.requestTimeoutMs).toBe(20_000);
  expect(DEFAULT_ACP_RESILIENCE_POLICY).not.toHaveProperty("promptTimeoutMs");

  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-over-30m", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-over-30m", { sessionUpdate: "agent_thought_chunk", messageId: "th1", content: { type: "text", text: "Still working" } });
      setTimeout(() => {
        update("s-over-30m", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Completed after the former deadline" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 100);
    }
  `);
  let virtualNow = Date.now();
  const dateNow = vi.spyOn(Date, "now").mockImplementation(() => virtualNow);
  let advanced = false;
  const events: Progress[] = [];
  try {
    const runner = new AcpRunner("codex", () => spawnMockAgent(script), 1000, { streamIdleTimeoutMs: 40 });
    const result = await runner.run("Long turn", process.cwd(), route, undefined, event => {
      events.push(event);
      if (event.kind === "activity" && event.category === "thinking" && !advanced) {
        virtualNow += 31 * 60_000;
        advanced = true;
      }
    });
    expect(advanced).toBe(true);
    expect(result).toMatchObject({ completed: true, result: "Completed after the former deadline" });
    expect(events.some(event => event.kind === "connection" && event.state === "stalled")).toBe(true);
    expect(events.some(event => event.kind === "connection" && event.state === "connected")).toBe(true);
  } finally {
    dateNow.mockRestore();
  }
});

it("monitors a brief stream pause and keeps the same worker when activity resumes", async () => {
  let spawns = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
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
  const runner = new AcpRunner("codex", () => { spawns++; return spawnMockAgent(script); }, 2000, {
    streamIdleTimeoutMs: 70,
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

it("counts meaningful owned subagent output as parent-turn progress", async () => {
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-parent", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-parent", { sessionUpdate: "subagent_update", sessionId: "s-child", title: "Researcher", state: { state: "running" } });
      setTimeout(() => update("s-child", { sessionUpdate: "agent_thought_chunk", messageId: "child-thought", content: { type: "text", text: "Working" } }), 35);
      setTimeout(() => update("s-child", { sessionUpdate: "agent_thought_chunk", messageId: "child-thought", content: { type: "text", text: " still" } }), 70);
      setTimeout(() => {
        update("s-parent", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Done" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 110);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 1000, { streamIdleTimeoutMs: 60 });
  const events: Progress[] = [];
  const result = await runner.run("Use a subagent", process.cwd(), route, undefined, event => { events.push(event); });

  expect(result).toMatchObject({ completed: true, result: "Done" });
  expect(events.some(event => event.kind === "activity" && event.title.includes("Researcher"))).toBe(true);
  expect(events.some(event => event.kind === "connection" && event.state === "stalled")).toBe(false);
});

it("reconciles a confirmed adapter exit after partial output without replaying the prompt", async () => {
  let spawns = 0;
  let promptCalls = 0;
  let loadCalls = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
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
      // The adapter process exit is positive transport evidence; silence alone is not.
      setTimeout(() => process.exit(1), 80);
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
  }, 2000, {
    streamIdleTimeoutMs: 500,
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
    kind: expect.stringMatching(/^(process_exit|transport_error)$/),
    retryable: true,
    safeAutoRetry: false,
    interrupted: true,
    hadPartialOutput: true,
    hadToolExecution: false,
    reconciled: true,
  });
  expect(err.failure?.diagnostics).toMatchObject({
    adapter: "codex",
    adapterVersion: "2.13.0",
    requestMethod: "session/prompt",
    sessionId: "s-blackhole",
    classification: expect.stringMatching(/^(process_exit|transport_error)$/),
    recoveryOutcome: "session_reloaded",
  });
  expect(JSON.stringify(err.failure?.diagnostics)).not.toContain("Work");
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
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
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
  }, 1500, { maxPrePromptRecoveries: 2, recoveryBackoffBaseMs: 25 });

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
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-slow-ok", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-slow-ok", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Long build", kind: "execute", status: "in_progress" });
      send({ id: "perm-1", method: "session/request_permission", params: { sessionId: "s-slow-ok", toolCall: { toolCallId: "t1", title: "Long build" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
      // Wait for permission response, then simulate slow healthy tool execution.
      setTimeout(() => {
        update("s-slow-ok", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
        update("s-slow-ok", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Build succeeded" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 360);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000, {
    streamIdleTimeoutMs: 60,
    toolIdleTimeoutMs: 500,
  });

  const events: Progress[] = [];
  const result = await runner.run("Build", process.cwd(), route, undefined, event => {
    events.push(event);
    if (event.kind === "approval") {
      // Wait longer than the ordinary stream status threshold before answering approval!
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
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-tool-drop", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-tool-drop", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit file", kind: "edit", status: "completed" });
      update("s-tool-drop", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Applied edit, now verifying..." } });
      setTimeout(() => fail(req.id, -32001, "network error: ECONNRESET"), 30);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000, { maxPrePromptRecoveries: 2 });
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
  }, 1500, { maxPrePromptRecoveries: 3, recoveryBackoffBaseMs: 500 });

  await expect(runner.run("Cancel during backoff", process.cwd(), route, undefined, () => {}, abort.signal)).rejects.toMatchObject({
    failure: { kind: "cancelled" },
  });
  expect(backoffAttempts).toBe(1);

  let authAttempts = 0;
  const authScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { auth: { status: {} } } });
    else if (req.method === "auth/status") reply(req.id, { state: "unauthenticated", accounts: [] });
  `);
  const authRunner = new AcpRunner("codex", () => { authAttempts++; return spawnMockAgent(authScript); }, 1500, { maxPrePromptRecoveries: 2 });
  await expect(authRunner.run("Needs auth", process.cwd(), route, undefined, () => {})).rejects.toMatchObject({
    failure: { kind: "auth_required", retryable: false, safeAutoRetry: false },
  });
  expect(authAttempts).toBe(1);
});

it("isolates an interrupted ACP session from a concurrent healthy session", async () => {
  const stallScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-stall", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") setTimeout(() => process.exit(1), 100);
  `);
  const okScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-healthy", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      setTimeout(() => {
        update("s-healthy", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Healthy session done" } });
        reply(req.id, { stopReason: "end_turn" });
      }, 150);
    }
  `);
  const stalling = new AcpRunner("codex", () => spawnMockAgent(stallScript), 1000, { streamIdleTimeoutMs: 50 });
  const healthy = new AcpRunner("agy", () => spawnMockAgent(okScript), 1000, { streamIdleTimeoutMs: 500 });

  const [resA, resB] = await Promise.allSettled([
    stalling.run("A", process.cwd(), route, undefined, () => {}),
    healthy.run("B", process.cwd(), { ...route, agent: "agy" }, undefined, () => {}),
  ]);
  expect(resA.status).toBe("rejected");
  const failureA = (resA as PromiseRejectedResult).reason.failure;
  expect(["process_exit", "transport_error"]).toContain(failureA.kind);
  expect(failureA.interrupted).toBe(true);
  expect(resB).toMatchObject({ status: "fulfilled", value: { result: "Healthy session done", completed: true } });
});

it("blocks automatic retry after prompt dispatch even when zero output or tool events were observed", async () => {
  // Absence of output/tools after dispatch MUST NOT allow safeAutoRetry for network, capacity, or usage errors.
  for (const kind of ["network", "capacity", "usage_limit", "stream_stall", "request_timeout", "process_exit"] as const) {
    const meta = buildAcpFailureMetadata(kind, { promptDispatched: true, hadPartialOutput: false, hadToolExecution: false });
    expect(meta).toMatchObject({ retryable: true, safeAutoRetry: false, confirmedNotExecuted: false, interrupted: true });
    expect(classifyTurnRetry(new AgentRunError("err", undefined, undefined, { route, usageComplete: false }, meta))).toMatchObject({
      reason: undefined,
      safeAutoRetry: false,
      interrupted: true,
    });
  }

  // Generic unverified error.data fields MUST NOT unlock automatic replay for pinned ACP adapters.
  expect(hasPositiveNotExecutedEvidence({ code: -32001, message: "network", data: { executed: false } })).toBe(false);
  expect(hasPositiveNotExecutedEvidence({ code: -32001, message: "network", data: { notExecuted: true } })).toBe(false);
  expect(hasPositiveNotExecutedEvidence({ code: -32001, message: "network", data: { executionStarted: false } })).toBe(false);
  expect(hasPositiveNotExecutedEvidence(new Error("ECONNRESET"))).toBe(false);

  // Contradictory observed execution activity ALWAYS overrides confirmedNotExecuted and blocks auto-replay.
  expect(buildAcpFailureMetadata("network", {
    promptDispatched: true, confirmedNotExecuted: true, hadPartialOutput: true, hadToolExecution: false,
  })).toMatchObject({ safeAutoRetry: false, confirmedNotExecuted: false, interrupted: true });
  expect(buildAcpFailureMetadata("network", {
    promptDispatched: false, confirmedNotExecuted: true, hadPartialOutput: false, hadToolExecution: true,
  })).toMatchObject({ safeAutoRetry: false, confirmedNotExecuted: false, interrupted: true });

  // Only verified pre-dispatch (or verified protocol proof with zero observed execution) allows safeAutoRetry.
  expect(buildAcpFailureMetadata("network", {
    promptDispatched: false, hadPartialOutput: false, hadToolExecution: false,
  })).toMatchObject({ safeAutoRetry: true, confirmedNotExecuted: true, interrupted: false });
});

it("prevents duplicate side effects when remote tool notifications never reach Pace before network failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-unobserved-tool-"));
  tempDirs.push(dir);
  const sideEffectFile = join(dir, "remote-effect.log");
  let promptCount = 0;

  // Simulates a remote agent executing a side-effecting tool without any tool_call notification reaching Pace,
  // then failing with ECONNRESET / capacity / usage limit before first output chunk.
  for (const [label, rpcErr] of [
    ["network-before-output", "network error: ECONNRESET"],
    ["capacity-uncertain", "HTTP 503 model at capacity"],
    ["usage-uncertain", "You've hit your usage limit"],
  ] as const) {
    const script = baseMockHeader(`
      const fs = require("node:fs");
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
      else if (req.method === "session/new") reply(req.id, { sessionId: "s-${label}", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/prompt") {
        process.stderr.write("PROMPT_SENT\\n");
        fs.appendFileSync(${JSON.stringify(sideEffectFile)}, ${JSON.stringify(label + "\n")});
        // Zero output chunks and zero tool_call notifications emitted before failing!
        fail(req.id, -32001, ${JSON.stringify(rpcErr)});
      }
    `);
    const runner = new AcpRunner("codex", () => {
      const child = spawnMockAgent(script);
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { if (chunk.includes("PROMPT_SENT")) promptCount++; });
      return child;
    }, 1500, { maxPrePromptRecoveries: 2 });

    const store = new PaceStore(join(dir, `store-${label}`));
    const session = newSession(dir, "manual");
    session.route = route;
    const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }] };
    const queue = new PromptQueue();
    queue.add(session.id, "Persisted queued follow-up");
    session.queuedPrompts = queue.list(session.id);
    await store.saveChanges(session, false);

    const lines: { role: string; text: string }[] = [];
    const runTurn = createTurnRunner({
      turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
      promptQueue: { current: queue }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
      pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
      orchestrator: new Orchestrator(store, runner, singleVex("0:medium")), store, rememberSession: () => {}, onTurnStart: () => {},
      setRunningIds: () => {}, addFor: (_id, role, text) => lines.push({ role, text }), activityFor: () => {},
      recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [], setStatusFor: () => {},
      showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {},
      setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
      setLiveUsage: () => {}, getConfig: () => config,
    });

    const ok = await runTurn(`Run ${label}`, session, config);
    expect(ok).toBe(false);
    // MUST NOT schedule automatic deferredTurn replay!
    expect(session.deferredTurn).toBeUndefined();
    const reloaded = (await store.load(dir, session.id))!;
    expect(reloaded.deferredTurn).toBeUndefined();
    expect(reloaded.turns.at(-1)?.failed).toBe(true);
    // Persisted queue remains paused across reload.
    expect(reloaded.queuedPrompts).toHaveLength(1);
    expect(lines.some(l => l.role === "meta" && l.text.includes("remote execution cannot be ruled out"))).toBe(true);
  }

  // Each prompt executed exactly once (never replayed automatically).
  expect(promptCount).toBe(3);
  expect((await readFile(sideEffectFile, "utf8")).trim().split("\n")).toEqual([
    "network-before-output",
    "capacity-uncertain",
    "usage-uncertain",
  ]);
});

it("reports uncertain interrupted execution in headless execTurn without auto-replaying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-exec-interrupted-"));
  tempDirs.push(dir);
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const execSession = newSession(dir, "manual");
  execSession.route = route;
  const loadCfg = vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({
    schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }],
  });
  const latest = vi.spyOn(PaceStore.prototype, "latest").mockResolvedValue(execSession);
  const saveChanges = vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue(undefined);
  const ownAttempt = vi.spyOn(PaceStore.prototype, "ownAttempt").mockResolvedValue({
    owner: { pid: process.pid, host: "test", nonce: "n" },
    registerChild: async () => {},
    release: async () => {},
  });
  const withExec = vi.spyOn(PaceStore.prototype, "withExecution").mockImplementation(async (_s, fn) => fn());
  const closeVex = vi.spyOn(VexRouter.prototype, "close").mockResolvedValue(undefined);
  let promptCalls = 0;
  try {
    const script = baseMockHeader(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
      else if (req.method === "session/new") reply(req.id, { sessionId: "s-exec", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/prompt") {
        process.stderr.write("EXEC_PROMPT\\n");
        fail(req.id, -32001, "network error: ECONNRESET");
      }
    `);
    const runner = new AcpRunner("codex", () => {
      const child = spawnMockAgent(script);
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { if (chunk.includes("EXEC_PROMPT")) promptCalls++; });
      return child;
    }, 1500, { maxPrePromptRecoveries: 2 });

    const code = await execTurn("Headless work", dir, runner);
    expect(code).toBe(1);
    expect(promptCalls).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.flat().join("\n")).toContain("remote execution is uncertain, so automatic replay was skipped");
  } finally {
    stderr.mockRestore(); stdout.mockRestore(); loadCfg.mockRestore(); latest.mockRestore(); saveChanges.mockRestore(); ownAttempt.mockRestore(); withExec.mockRestore(); closeVex.mockRestore();
  }
});

it("preserves prior ACP state on incomplete replay, respects explicit removals/nulls, and avoids duplication on repeated reconciliation", async () => {
  // 1. Unit merge contract: preserves prior fields, applies explicit null clears & plan_removed, avoids chunk duplication.
  const prior = newAcpState();
  prior.currentModeId = "workspace-write";
  prior.commands = [{ name: "review", description: "Review" }];
  prior.info = { sessionUpdate: "session_info_update", title: "Original Title" };
  prior.plans = {
    "p-keep": { planId: "p-keep", type: "markdown", content: "Keep me" },
    "p-drop": { planId: "p-drop", type: "markdown", content: "Drop me" },
  };
  prior.cursors = { c1: { sessionUpdate: "cursor_update", cursorId: "c1", anchor: { type: "message", messageId: "m0" }, capabilities: null } as never };
  prior.compactions = { cmp1: { sessionUpdate: "compaction_update", compactionId: "cmp1", status: "completed", summary: [{ type: "text", text: "Summary A" }] } as never };
  prior.userMessages = { u1: { sessionUpdate: "user_message_chunk", messageId: "u1", content: [{ type: "text", text: "Hello" }] } };

  const incompleteReplay = newAcpState();
  incompleteReplay.info = { sessionUpdate: "session_info_update", title: null }; // explicit null clear
  incompleteReplay.compactions = { cmp1: { sessionUpdate: "compaction_update", compactionId: "cmp1", status: "completed", summary: [{ type: "text", text: "Summary A" }] } as never };

  const mergedOnce = mergeAcpState(prior, incompleteReplay, { removedPlanIds: ["p-drop"] });
  const mergedTwice = mergeAcpState(mergedOnce, incompleteReplay, { removedPlanIds: ["p-drop"] });
  expect(mergedTwice.currentModeId).toBe("workspace-write");
  expect(mergedTwice.commands).toEqual([{ name: "review", description: "Review" }]);
  expect(mergedTwice.info?.title).toBeNull();
  expect(Object.keys(mergedTwice.plans ?? {})).toEqual(["p-keep"]);
  expect(mergedTwice.cursors.c1).toMatchObject({ anchor: { type: "message", messageId: "m0" }, capabilities: null });
  expect(mergedTwice.userMessages?.u1?.content).toEqual([{ type: "text", text: "Hello" }]);
  expect(mergedTwice.compactions.cmp1?.summary).toEqual([{ type: "text", text: "Summary A" }]); // NOT duplicated!

  // 2. End-to-end Orchestrator + durableRunner + AcpRunner incomplete reconciliation + restart recovery + late updates ignored.
  const dir = await mkdtemp(join(tmpdir(), "pace-reconcile-merge-"));
  tempDirs.push(dir);
  const store = new PaceStore(dir);
  const session = newSession(dir, "manual");
  session.route = route;
  session.threadId = "s-reconcile";
  session.agentSession = { agent: "codex", backend: "acp", id: "s-reconcile" };
  session.acpSessions = { "s-reconcile": structuredClone(prior) };
  await store.saveChanges(session, false);

  let spawns = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/load") {
      // Incomplete replay: only removes p-drop and sends one cursor update; omits commands, p-keep, userMessages, compactions!
      update("s-reconcile", { sessionUpdate: "plan_removed", planId: "p-drop" });
      update("s-reconcile", { sessionUpdate: "cursor_update", cursorId: "c1", capabilities: { fork: {} } });
      reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      // Late update emitted after session/load response must be ignored on reconcile worker.
      if (process.env.IS_RECONCILE === "1") {
        setTimeout(() => update("s-reconcile", { sessionUpdate: "session_info_update", title: "LATE_IGNORED" }), 5);
      }
    }
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-reconcile", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Partial before process exit" } });
      setTimeout(() => process.exit(1), 80);
    }
  `);

  const runner = new AcpRunner("codex", () => {
    spawns++;
    return spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, IS_RECONCILE: spawns >= 2 ? "1" : "0" },
    });
  }, 2000, {
    streamIdleTimeoutMs: 500, reconcileTimeoutMs: 1000,
  });
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }] };

  // Reload session from disk (simulating restart recovery).
  const restarted = (await new PaceStore(dir).load(dir, session.id))!;
  let caught: unknown;
  try {
    await new Orchestrator(store, runner, singleVex("0:medium")).turn("Resume work", restarted, config, () => {});
  } catch (error) {
    caught = error;
  }
  expect(spawns).toBe(2);
  expect(caught).toBeInstanceOf(AgentRunError);
  expect((caught as AgentRunError).failure).toMatchObject({
    kind: expect.stringMatching(/^(process_exit|transport_error)$/),
    safeAutoRetry: false,
    interrupted: true,
    reconciliation: "session_reloaded",
    reconciled: true,
  });

  const saved = (await new PaceStore(dir).load(dir, session.id))!;
  const acp = saved.acpSessions?.["s-reconcile"];
  const failedAttempt = saved.attempts?.at(-1);
  expect(failedAttempt?.acpFailure?.diagnostics).toMatchObject({
    attemptId: failedAttempt?.id,
    requestMethod: "session/prompt",
    sessionId: "s-reconcile",
    recoveryOutcome: "session_reloaded",
  });
  expect(acp?.commands).toEqual([{ name: "review", description: "Review" }]); // preserved!
  expect(Object.keys(acp?.plans ?? {})).toEqual(["p-keep"]); // p-keep preserved, p-drop explicitly removed!
  expect(acp?.cursors.c1).toMatchObject({ anchor: { type: "message", messageId: "m0" }, capabilities: { fork: {} } }); // anchor preserved, capabilities updated!
  expect(acp?.compactions.cmp1?.summary).toEqual([{ type: "text", text: "Summary A" }]); // preserved!
  expect(acp?.userMessages?.u1?.content).toEqual([{ type: "text", text: "Hello" }]); // preserved!
  expect(acp?.info?.title).toBe("Original Title"); // late update ignored!
  expect(saved.attempts?.at(-1)?.observations.some(o => o.kind === "answer" && o.text.includes("Partial before process exit"))).toBe(true);
});

it("closes reconciled sessions when session/close is advertised and drains detached worker process groups on stopAcp", async () => {
  let closeCalls = 0;
  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-close", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/load") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/close") { process.stderr.write("METHOD:session/close\\n"); reply(req.id, {}); }
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") setTimeout(() => process.exit(1), 80);
  `);
  const runner = new AcpRunner("codex", () => {
    const child = spawnMockAgent(script);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line === "METHOD:session/close") closeCalls++;
    });
    return child;
  }, 2000, { streamIdleTimeoutMs: 50, reconcileTimeoutMs: 1000 });

  const error = await runner.run("Check close", process.cwd(), route, undefined, () => {}).catch(error => error);
  expect(error).toBeInstanceOf(AgentRunError);
  const failure = (error as AgentRunError).failure;
  expect(["process_exit", "transport_error"]).toContain(failure.kind);
  expect(failure.reconciliation).toBe("session_reloaded");
  expect(closeCalls).toBe(1);

  if (process.platform !== "win32") {
    // Spawn a detached wrapper that forks a grandchild taking ~120ms to exit on SIGTERM,
    // mimicking codex-acp's native child releasing a session lock after wrapper exit.
    const child = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 120)); setInterval(() => {}, 1000);"], { stdio: "ignore" });
      process.stdout.write(String(gc.pid) + "\\n");
      process.on("SIGTERM", () => process.exit(0));
      setInterval(() => {}, 1000);
    `], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let out = "";
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (c: string) => {
        out += c;
        if (out.includes("\n")) resolve(Number(out.trim()));
      });
      child.once("error", reject);
    });
    await stopAcp(child, true);
    let alive = true;
    try { process.kill(grandchildPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  }
});

function netIface(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:11:22:33:44:55",
    internal: false,
    cidr: `${address}/24`,
  } as NetworkInterfaceInfo;
}

it("preserves explicit protocol removals and null/empty clears during both session/load and live updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-live-removals-"));
  tempDirs.push(dir);
  const store = new PaceStore(dir);
  const prior = newAcpState();
  prior.plans = {
    "p-keep": { planId: "p-keep", type: "markdown", content: "Keep" },
    "p-load-drop": { planId: "p-load-drop", type: "markdown", content: "Drop on load" },
    "p-live-drop": { planId: "p-live-drop", type: "markdown", content: "Drop live" },
  };
  prior.info = { sessionUpdate: "session_info_update", title: "Original" };
  prior.commands = [{ name: "old", description: "Old command" }];

  const session = newSession(dir, "manual");
  session.route = route;
  session.threadId = "s-live-rm";
  session.agentSession = { agent: "codex", backend: "acp", id: "s-live-rm" };
  session.acpSessions = { "s-live-rm": prior };
  await store.saveChanges(session, false);

  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/load") {
      update("s-live-rm", { sessionUpdate: "plan_removed", planId: "p-load-drop" });
      update("s-live-rm", { sessionUpdate: "session_info_update", title: null });
      reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    }
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-live-rm", { sessionUpdate: "plan_removed", planId: "p-live-drop" });
      update("s-live-rm", { sessionUpdate: "available_commands_update", availableCommands: [] });
      update("s-live-rm", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Done" } });
      reply(req.id, { stopReason: "end_turn" });
    }
  `);

  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000);
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }] };
  const loaded = (await store.load(dir, session.id))!;
  await new Orchestrator(store, runner, singleVex("0:medium")).turn("Update state", loaded, config, () => {});

  const saved = (await store.load(dir, session.id))!;
  const acp = saved.acpSessions?.["s-live-rm"];
  expect(Object.keys(acp?.plans ?? {})).toEqual(["p-keep"]);
  expect(acp?.info?.title).toBeNull();
  expect(acp?.commands).toEqual([]);
});

it("prevents false-positive termination during VPN activation, unrelated interface changes, temporary probe failures, tools, and approvals", async () => {
  // 1. VPN activation + unrelated interface change + temporary/blocked public probe failure during healthy silent reasoning:
  //    MUST surface fast diagnostic warning, NEVER kill the worker, and complete on the original worker (spawns === 1).
  for (const scenario of ["vpn_activation", "unrelated_interface", "blocked_public_probe"] as const) {
    let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
    let probeOk = scenario !== "blocked_public_probe";
    const monitor = new NetworkMonitor({
      pollIntervalMs: 5_000,
      debounceMs: 10,
      activeProbeIntervalMs: 60,
      readInterfaces: () => ifaces,
      probe: async () => probeOk,
    });
    let spawns = 0;
    const script = baseMockHeader(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
      else if (req.method === "session/new") reply(req.id, { sessionId: "s-${scenario}", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/prompt") {
        update("s-${scenario}", { sessionUpdate: "agent_thought_chunk", messageId: "th1", content: { type: "text", text: "Thinking..." } });
        // Silent reasoning lasts beyond the network-change status threshold, but must complete.
        setTimeout(() => {
          update("s-${scenario}", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Completed after ${scenario}" } });
          reply(req.id, { stopReason: "end_turn" });
        }, 280);
      }
    `);
    const runner = new AcpRunner("codex", () => { spawns++; return spawnMockAgent(script); }, 2000, {
      streamIdleTimeoutMs: 90_000,
      networkChangeIdleTimeoutMs: 40,
    }, monitor);
    const events: Progress[] = [];
    let triggered = false;
    const res = await runner.run("Reason deeply", process.cwd(), route, undefined, event => {
      events.push(event);
      if (event.kind === "activity" && event.category === "thinking" && !triggered) {
        triggered = true;
        if (scenario === "vpn_activation") {
          ifaces = { wlan0: [netIface("192.168.1.10")], tun0: [netIface("10.8.0.2")] };
          monitor.poll();
        } else if (scenario === "unrelated_interface") {
          ifaces = { wlan0: [netIface("192.168.1.10")], docker0: [netIface("172.17.0.1")] };
          monitor.poll();
        } else {
          // Public endpoint probe fails (e.g. corporate proxy blocks gstatic/cloudflare) while ACP provider works!
          probeOk = false;
          void monitor.checkAvailability({ force: true });
        }
      }
    });
    expect(res.completed).toBe(true);
    expect(res.result).toBe(`Completed after ${scenario}`);
    expect(spawns).toBe(1);
    const connEvents = events.filter((e): e is Extract<Progress, { kind: "connection" }> => e.kind === "connection");
    expect(connEvents.some(e => e.state === "stalled")).toBe(true);
    expect(connEvents.some(e => e.state === "connected" && e.detail?.includes("resumed"))).toBe(true);
    expect(connEvents.some(e => e.state === "interrupted")).toBe(false);
    expect(monitor.subscriberCount).toBe(0);
    monitor.dispose();
  }

  // 2. Confirmed link drop during active local tool and pending approval -> ZERO false interruption!
  {
    let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
    const monitor = new NetworkMonitor({
      pollIntervalMs: 5_000, debounceMs: 10, readInterfaces: () => ifaces, probe: async () => false,
    });
    let spawns = 0;
    const script = baseMockHeader(`
      if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
      else if (req.method === "session/new") reply(req.id, { sessionId: "s-tool-safe", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
      else if (req.method === "session/prompt") {
        update("s-tool-safe", { sessionUpdate: "tool_call", toolCallId: "t1", title: "Local build", kind: "execute", status: "in_progress" });
        send({ id: "perm-net", method: "session/request_permission", params: { sessionId: "s-tool-safe", toolCall: { toolCallId: "t1", title: "Local build" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
        setTimeout(() => {
          update("s-tool-safe", { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
          update("s-tool-safe", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Tool finished intact" } });
          reply(req.id, { stopReason: "end_turn" });
        }, 320);
      }
    `);
    const runner = new AcpRunner("codex", () => { spawns++; return spawnMockAgent(script); }, 2000, {
      streamIdleTimeoutMs: 90_000,
      networkChangeIdleTimeoutMs: 40, toolIdleTimeoutMs: 5_000,
    }, monitor);
    const res = await runner.run("Run local build", process.cwd(), route, undefined, event => {
      if (event.kind === "approval") {
        ifaces = {};
        monitor.poll();
        setTimeout(() => event.respond({ outcome: "selected", optionId: "allow" }), 130);
      }
    });
    expect(res.completed).toBe(true);
    expect(res.result).toBe("Tool finished intact");
    expect(spawns).toBe(1);
    expect(monitor.subscriberCount).toBe(0);
    monitor.dispose();
  }
});

it("keeps quiet sessions uncertain after host link loss and leaves concurrent sessions isolated", async () => {
  let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
  const monitor = new NetworkMonitor({
    pollIntervalMs: 5_000, debounceMs: 10, readInterfaces: () => ifaces, probe: async () => true,
  });

  const deadScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-dead-net", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/load") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-dead-net", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Partial before outage" } });
      /* blackhole after first chunk */
    }
  `);
  const healthyScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-live-net", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      let i = 0;
      const t = setInterval(() => {
        i++;
        update("s-live-net", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "chunk" + i + " " } });
        if (i === 5) { clearInterval(t); reply(req.id, { stopReason: "end_turn" }); }
      }, 60);
    }
  `);

  // Host link loss surfaces an uncertain status, while explicit cancellation remains scoped to this session.
  const policy = {
    streamIdleTimeoutMs: 90_000,
    networkChangeIdleTimeoutMs: 50, reconcileTimeoutMs: 1_000,
  };
  const deadRunner = new AcpRunner("codex", () => spawnMockAgent(deadScript), 2000, policy, monitor);
  const healthyRunner = new AcpRunner("agy", () => spawnMockAgent(healthyScript), 2000, policy, monitor);

  let peakSubscribers = 0;
  let triggered = false;
  const controller = new AbortController();
  const startedAt = Date.now();
  const [deadRes, healthyRes] = await Promise.allSettled([
    deadRunner.run("Quiet stream", process.cwd(), route, undefined, event => {
      peakSubscribers = Math.max(peakSubscribers, monitor.subscriberCount);
      if (event.kind === "message" && !triggered) {
        triggered = true;
        // Confirmed local link loss (zero routable OS interfaces).
        ifaces = {};
        monitor.poll();
      }
      if (event.kind === "connection" && event.state === "stalled") controller.abort();
    }, controller.signal),
    healthyRunner.run("Healthy stream", process.cwd(), { ...route, agent: "agy" }, undefined, () => {
      peakSubscribers = Math.max(peakSubscribers, monitor.subscriberCount);
    }),
  ]);
  const elapsedMs = Date.now() - startedAt;

  expect(peakSubscribers).toBe(2);
  expect(monitor.subscriberCount).toBe(0);
  expect(elapsedMs).toBeLessThan(3_000); // Far faster than fixed 90s/180s!
  expect(deadRes.status).toBe("rejected");
  expect((deadRes as PromiseRejectedResult).reason).toMatchObject({ failure: { kind: "cancelled" } });
  expect(healthyRes).toMatchObject({ status: "fulfilled", value: { completed: true } });
  monitor.dispose();
});

it("does not infer an adapter failure from a quiet stream while host networking is online", async () => {
  const ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
  const monitor = new NetworkMonitor({
    pollIntervalMs: 5_000, debounceMs: 10, readInterfaces: () => ifaces, probe: async () => true,
  });
  expect(await monitor.checkAvailability({ force: true })).toBe(true);

  const script = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: false } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-provider-stall", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      // Repetitive empty content is not meaningful progress and must not keep the status falsely fresh.
      setInterval(() => update("s-provider-stall", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "" } }), 10);
    }
  `);
  const runner = new AcpRunner("codex", () => spawnMockAgent(script), 2000, {
    streamIdleTimeoutMs: 60,
  }, monitor);
  const connEvents: Extract<Progress, { kind: "connection" }>[] = [];
  const controller = new AbortController();
  await expect(runner.run("Quiet provider", process.cwd(), route, undefined, e => {
    if (e.kind === "connection") {
      connEvents.push(e);
      if (e.state === "stalled") controller.abort();
    }
  }, controller.signal)).rejects.toMatchObject({ failure: { kind: "cancelled" } });
  expect(connEvents.some(e => e.state === "stalled" && e.detail?.includes("status is uncertain"))).toBe(true);
  monitor.dispose();
});

it("verifies production-default detection latency and >15s silent reasoning survival after unrelated interface change", async () => {
  const blackholeScript = baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-prod-offline", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/load") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-prod-offline", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Started" } });
    }
  `);

  const silentReasoningScript = (delayMs: number) => baseMockHeader(`
    if (req.method === "initialize") reply(req.id, { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { loadSession: true } });
    else if (req.method === "session/new") reply(req.id, { sessionId: "s-prod-reason", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/set_config_option") reply(req.id, { configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "same-model", options: [{ value: "same-model", name: "Same" }] }] });
    else if (req.method === "session/prompt") {
      update("s-prod-reason", { sessionUpdate: "agent_thought_chunk", messageId: "th1", content: { type: "text", text: "Deep reasoning" } });
      setTimeout(() => {
        update("s-prod-reason", { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Reasoned answer intact" } });
        reply(req.id, { stopReason: "end_turn" });
      }, ${delayMs});
    }
  `);

  // Case 1: Confirmed local link loss (ifaces = {}) under exact production defaults -> ~2.4s warn, ~12.5s interrupt & reconcile.
  const runConfirmedOffline = async () => {
    let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
    const monitor = new NetworkMonitor({ readInterfaces: () => ifaces, probe: async () => false });
    const runner = new AcpRunner(
      "codex",
      () => spawnMockAgent(blackholeScript),
      DEFAULT_ACP_RESILIENCE_POLICY.requestTimeoutMs,
      undefined,
      monitor,
    );
    let injectedAt = 0;
    let warnLatencyMs = -1;
    let caught: unknown;
    const controller = new AbortController();
    try {
      await runner.run("Confirmed offline", process.cwd(), route, undefined, event => {
        if (event.kind === "message" && !injectedAt) { injectedAt = Date.now(); ifaces = {}; }
        if (event.kind === "connection" && event.state === "stalled" && injectedAt) {
          if (warnLatencyMs < 0) warnLatencyMs = Date.now() - injectedAt;
          controller.abort();
        }
      }, controller.signal);
    } catch (error) { caught = error; } finally { monitor.dispose(); }
    return { warnLatencyMs, recoverLatencyMs: Date.now() - injectedAt, caught };
  };

  // Case 2: Healthy silent reasoning lasting 16.5s (> 15s!) after VPN/unrelated interface change under exact production defaults.
  // MUST warn quickly (~5–8.5s) and MUST NOT terminate at 15s — completes on original worker (spawns === 1)!
  const runLongReasoningAfterInterfaceChange = async () => {
    let ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
    const monitor = new NetworkMonitor({ readInterfaces: () => ifaces, probe: async () => true });
    let spawns = 0;
    const runner = new AcpRunner(
      "codex",
      () => { spawns++; return spawnMockAgent(silentReasoningScript(16_500)); },
      DEFAULT_ACP_RESILIENCE_POLICY.requestTimeoutMs,
      undefined,
      monitor,
    );
    let injectedAt = 0;
    let warnLatencyMs = -1;
    try {
      const result = await runner.run("Long silent reasoning", process.cwd(), route, undefined, event => {
        if (event.kind === "activity" && event.category === "thinking" && !injectedAt) {
          injectedAt = Date.now();
          ifaces = { wlan0: [netIface("192.168.1.10")], tun0: [netIface("10.8.0.5")] };
        }
        if (event.kind === "connection" && event.state === "stalled" && injectedAt && warnLatencyMs < 0) {
          warnLatencyMs = Date.now() - injectedAt;
        }
      });
      return { warnLatencyMs, totalMs: Date.now() - injectedAt, spawns, result };
    } finally { monitor.dispose(); }
  };

  // Case 3: Upstream probe failure with UNCHANGED interface/IP under exact production defaults (activeProbeIntervalMs = 15s).
  // Detects degraded public connectivity around ~15–18s (vs 90s fixed!) WITHOUT falsely killing a functional provider stream!
  const runUnchangedInterfaceDegradedProbe = async () => {
    const ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [netIface("192.168.1.10")] };
    const monitor = new NetworkMonitor({ readInterfaces: () => ifaces, probe: async () => false });
    let spawns = 0;
    const runner = new AcpRunner(
      "codex",
      () => { spawns++; return spawnMockAgent(silentReasoningScript(18_500)); },
      DEFAULT_ACP_RESILIENCE_POLICY.requestTimeoutMs,
      undefined,
      monitor,
    );
    let startedAt = 0;
    let warnLatencyMs = -1;
    let warnDetail = "";
    try {
      const result = await runner.run("Blocked probe proxy", process.cwd(), route, undefined, event => {
        if (event.kind === "activity" && event.category === "thinking" && !startedAt) startedAt = Date.now();
        if (event.kind === "connection" && event.state === "stalled" && startedAt && warnLatencyMs < 0) {
          warnLatencyMs = Date.now() - startedAt;
          warnDetail = event.detail ?? "";
        }
      });
      return { warnLatencyMs, warnDetail, spawns, result, availability: monitor.getSnapshot().availability };
    } finally { monitor.dispose(); }
  };

  const [offlineResult, reasoningResult, degradedResult] = await Promise.all([
    runConfirmedOffline(),
    runLongReasoningAfterInterfaceChange(),
    runUnchangedInterfaceDegradedProbe(),
  ]);

  expect(offlineResult.caught).toBeInstanceOf(AgentRunError);
  expect((offlineResult.caught as AgentRunError).failure).toMatchObject({ kind: "cancelled" });
  expect(offlineResult.warnLatencyMs).toBeGreaterThanOrEqual(300);
  expect(offlineResult.warnLatencyMs).toBeLessThan(4_000);
  expect(offlineResult.recoverLatencyMs).toBeLessThan(5_000);

  // >15s silent reasoning survived VPN/interface change on the original worker!
  expect(reasoningResult.spawns).toBe(1);
  expect(reasoningResult.result.completed).toBe(true);
  expect(reasoningResult.result.result).toBe("Reasoned answer intact");
  expect(reasoningResult.warnLatencyMs).toBeGreaterThanOrEqual(4_500);
  expect(reasoningResult.warnLatencyMs).toBeLessThan(9_000);
  expect(reasoningResult.totalMs).toBeGreaterThanOrEqual(16_000);

  // Unchanged-interface upstream probe failure detected around 15–18s (vs 90s), treated as inconclusive, and did NOT kill the turn!
  expect(degradedResult.spawns).toBe(1);
  expect(degradedResult.result.completed).toBe(true);
  expect(degradedResult.availability).toBe("inconclusive");
  expect(degradedResult.warnDetail).toContain("inconclusive");
  expect(degradedResult.warnLatencyMs).toBeGreaterThanOrEqual(14_000);
  expect(degradedResult.warnLatencyMs).toBeLessThan(18_200);
}, 35_000);
