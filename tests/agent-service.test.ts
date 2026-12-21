import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectAcp } from "../src/integrations/models.js";
import { projectSessionAgentState, resolveAgentCommands } from "../src/core/agent-service.js";
import { applyAcpState, newAcpState } from "../src/integrations/acp-state.js";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { AgentRunError, type AgentRunner } from "../src/core/agent.js";
import { buildAcpFailureMetadata } from "../src/core/acp-resilience.js";
import type { AcpConnectionState, AgentAuthState } from "../src/shared/acp-contracts.js";
import type { Config } from "../src/shared/types.js";
import { singleVex } from "./routing-fixture.js";

function spawnMock(body: string) {
  const script = `
    let buf = "";
    const send = obj => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
    const reply = (id, result) => send({ id, result });
    const fail = (id, code, message) => send({ id, error: { code, message } });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        ${body}
      }
    });
  `;
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
}

it("projects negotiated capabilities, terminal auth, version, auth status, and commands from inspectAcp", async () => {
  let sawPrompt = false;
  let sawTerminalAuthCap = false;
  const setup = await inspectAcp("codex", process.cwd(), () => {
    const child = spawnMock(`
      if (req.method === "initialize") {
        if (req.params?.clientCapabilities?.auth?.terminal === true) process.stderr.write("TERMINAL_CAP\\n");
        reply(req.id, {
          protocolVersion: 1,
          agentInfo: { name: "codex-acp", version: "2.13.0" },
          authMethods: [
            { id: "chat-gpt", name: "ChatGPT" },
            { id: "terminal-login", name: "Terminal", type: "terminal", args: ["--login"], env: { MODE: "tui" } },
          ],
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            mcpCapabilities: { http: true, acp: true },
            auth: { status: {}, logout: {} },
            _meta: { steering: { supported: false } },
          },
        });
      } else if (req.method === "session/new") {
        send({ method: "auth/status_update", params: { state: "authenticated", accounts: [{ label: "Plus", active: true }] } });
        send({ method: "session/update", params: { sessionId: "cat-1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Native review" }, { name: "plan", description: "Collides with Pace" }] } } });
        reply(req.id, {
          sessionId: "cat-1",
          modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write", name: "Workspace Write" }] },
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol", name: "Sol 6.2" }] },
            { id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            { id: "fast-mode", name: "Fast", type: "boolean", currentValue: false },
          ],
        });
      } else if (req.method === "auth/status") {
        reply(req.id, { state: "authenticated", accounts: [{ label: "Plus", active: true }] });
      } else if (req.method === "session/set_config_option") {
        reply(req.id, {
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol", name: "Sol 6.2" }] },
            { id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
            { id: "fast-mode", name: "Fast", type: "boolean", currentValue: false },
          ],
        });
      } else if (req.method === "session/prompt") {
        process.stderr.write("UNEXPECTED_PROMPT\\n");
      }
    `);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      if (chunk.includes("TERMINAL_CAP")) sawTerminalAuthCap = true;
      if (chunk.includes("UNEXPECTED_PROMPT")) sawPrompt = true;
    });
    return child;
  });

  expect(sawTerminalAuthCap).toBe(true);
  expect(sawPrompt).toBe(false);
  expect(setup.status).toBe("ready");
  expect(setup.version).toBe("2.13.0");
  expect(setup.auth).toMatchObject({
    state: "authenticated",
    canCheckStatus: true,
    canLogout: true,
    accounts: [{ label: "Plus", active: true }],
  });
  expect(setup.auth?.methods).toEqual([
    { id: "chat-gpt", name: "ChatGPT", type: "agent" },
    { id: "terminal-login", name: "Terminal", type: "terminal", args: ["--login"], env: { MODE: "tui" } },
  ]);
  expect(setup.capabilities).toMatchObject({
    resume: { status: "available" },
    images: { status: "available" },
    audio: { status: "unavailable" },
    mcpHttp: { status: "available" },
    mcpAcp: { status: "available" },
    authStatus: { status: "available" },
    logout: { status: "available" },
    terminalAuth: { status: "available" },
    steering: { status: "unavailable" },
  });
  expect(setup.commands?.map(c => c.name)).toEqual(["review", "plan"]);
  expect(setup.configOptions?.map(o => o.id)).toEqual(["model", "reasoning_effort", "fast-mode"]);
});

it("classifies unauthenticated agents as auth_required without claiming unavailable or logged-in", async () => {
  const setup = await inspectAcp("codex", process.cwd(), () => spawnMock(`
    if (req.method === "initialize") {
      reply(req.id, {
        protocolVersion: 1,
        agentInfo: { name: "codex-acp", version: "2.13.0" },
        authMethods: [{ id: "chat-gpt", name: "ChatGPT" }],
        agentCapabilities: { loadSession: true, auth: { status: {}, logout: {} } },
      });
    } else if (req.method === "session/new") {
      send({ method: "auth/status_update", params: { state: "unauthenticated", accounts: [] } });
      fail(req.id, -32000, "Authentication required");
    } else if (req.method === "auth/status") {
      reply(req.id, { state: "unauthenticated", accounts: [] });
    }
  `));

  expect(setup.status).toBe("auth_required");
  expect(setup.version).toBe("2.13.0");
  expect(setup.auth?.state).toBe("unauthenticated");
  expect(setup.models).toEqual([]);
  expect(setup.capabilities.authStatus).toEqual({ status: "available" });
});

it("projects live config_option_update, current_mode_update, command collisions, and honest unknown defaults", () => {
  const state = newAcpState();
  applyAcpState(state, {
    sessionUpdate: "config_option_update",
    configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
      { id: "thought_level", name: "Thought", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ],
  });
  applyAcpState(state, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
  applyAcpState(state, {
    sessionUpdate: "available_commands_update",
    availableCommands: [
      { name: "plan", description: "Native plan" },
      { name: "tdd", description: "Collides with skill" },
      { name: "compact-native", description: "Unique agent command" },
    ],
  });

  const projected = projectSessionAgentState({
    session: {
      route: { agent: "agy", backend: "acp", model: "old-model" },
      threadId: "sess-1",
      acpSessions: { "sess-1": state },
    },
    setup: {
      agent: "agy",
      status: "ready",
      detail: "OK",
      login: "agy acp --login",
      version: "1.5.31",
      models: [],
      modes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
      capabilities: { resume: { status: "available" }, authStatus: { status: "unavailable" } },
      auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: true },
    },
    paceCommands: ["/plan", "/help"],
    skillCommands: ["/tdd"],
  });

  expect(projected.route).toMatchObject({
    agent: "agy",
    backend: "acp",
    model: "gemini-4-neon",
    effort: "high",
  });
  expect(projected.route.settings?.modeId).toBeUndefined();
  expect(projected.configOptions.source).toBe("session");
  expect(projected.modes).toMatchObject({ currentModeId: "plan", source: "session" });
  expect(projected.commands.usable.map(c => c.name)).toEqual(["compact-native"]);
  expect(projected.commands.collisions.map(c => ({ command: c.command, source: c.source }))).toEqual([
    { command: "/plan", source: "pace" },
    { command: "/tdd", source: "skill" },
  ]);

  // Live unauthenticated override promotes readyState to auth_required
  const unauth = projectSessionAgentState({
    session: { route: { agent: "codex", backend: "acp", model: "m" } },
    liveAuth: { state: "unauthenticated", accounts: [] },
  });
  expect(unauth.readyState).toBe("auth_required");
  expect(unauth.auth.source).toBe("live");
  expect(unauth.capabilities.resume).toEqual({ status: "unknown" });

  // Deduplication in resolveAgentCommands
  const dedup = resolveAgentCommands(
    [{ name: "foo", description: "A" }, { name: "/foo", description: "Dup" }],
    [],
    [],
  );
  expect(dedup.usable).toHaveLength(1);
});

it("propagates live ACP auth and connection events from turn-runner into canonical sessionAgentState", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-live-proj-"));
  try {
    const store = new PaceStore(dir);
    const route = { agent: "codex", backend: "acp", model: "same-model" };
    const session = newSession(dir, "manual");
    session.route = route;
    const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: route, models: [{ ...route, efforts: [] }] };
    const liveAuthBySession: Record<string, { state: AgentAuthState; accounts: { label: string; active?: boolean }[] }> = {};
    const connectionBySession: Record<string, { state: AcpConnectionState; detail?: string }> = {};
    const observedProjections: ReturnType<typeof projectSessionAgentState>[] = [];
    const snapshot = () => projectSessionAgentState({
      session,
      liveAuth: liveAuthBySession[session.id],
      connection: connectionBySession[session.id],
    });

    // Before any live events: unknown auth, unknown readyState
    expect(snapshot()).toMatchObject({ readyState: "unknown", auth: { state: "unknown", source: "unknown" }, connection: { state: "connected" } });

    let mode: "stalled-then-interrupted" | "auth-required" | "ok" = "stalled-then-interrupted";
    const runner: AgentRunner = {
      async run(_p, _proj, r, _tid, onProgress) {
        if (mode === "stalled-then-interrupted") {
          await onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }] });
          observedProjections.push(snapshot());
          await onProgress({ kind: "connection", state: "stalled", detail: "Monitoring…" });
          observedProjections.push(snapshot());
          throw new AgentRunError("ACP stream stalled without progress", undefined, undefined, { route: r, usageComplete: false },
            buildAcpFailureMetadata("stream_stall", { promptDispatched: true, hadPartialOutput: true, hadToolExecution: false }));
        }
        if (mode === "auth-required") {
          throw new AgentRunError("Authentication required", undefined, undefined, { route: r, usageComplete: false },
            buildAcpFailureMetadata("auth_required", { promptDispatched: false, hadPartialOutput: false, hadToolExecution: false }));
        }
        await onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }] });
        return { threadId: "t-1", result: "OK", completed: true };
      },
    };

    const runTurn = createTurnRunner({
      turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
      promptQueue: { current: new PromptQueue() }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
      pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() }, runner,
      orchestrator: new Orchestrator(store, runner, singleVex("0:medium")), store, rememberSession: () => {}, onTurnStart: () => {},
      setRunningIds: () => {}, addFor: () => {}, activityFor: () => {}, recordThoughtUsage: () => {}, resetThoughtUsage: () => {},
      getTurnActivities: () => [], setStatusFor: () => {}, showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {},
      setSession: () => {}, setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
      setLiveUsage: () => {}, getConfig: () => config,
      onAuthUpdate: (id, auth) => { liveAuthBySession[id] = auth; },
      onConnectionUpdate: (id, conn) => { connectionBySession[id] = conn; },
    });

    await runTurn("First", session, config);
    expect(observedProjections[0]).toMatchObject({ auth: { state: "authenticated", source: "live" } });
    expect(observedProjections[1]).toMatchObject({ connection: { state: "stalled" } });
    expect(snapshot()).toMatchObject({ connection: { state: "interrupted" } });

    mode = "auth-required";
    await runTurn("Second", session, config);
    expect(snapshot()).toMatchObject({ readyState: "auth_required", auth: { state: "unauthenticated", source: "live" } });

    mode = "ok";
    await runTurn("Third", session, config);
    expect(snapshot()).toMatchObject({ auth: { state: "authenticated", source: "live" }, connection: { state: "connected" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
