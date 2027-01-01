import React from "react";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { AgentRunError, type AgentRunner } from "../src/core/agent.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import * as pricing from "../src/core/routing/pricing.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import { VexRouter } from "../src/core/vex/client.js";
import { authenticateAcpAgent, inspectAcpAuth, logoutAcpAgent } from "../src/integrations/acp-auth.js";
import { checkAcpInitCompatibility, reserveAcpWorker, spawnAcpFromDescriptor } from "../src/integrations/acp-process.js";
import { AcpRunner } from "../src/integrations/acp-runner.js";
import { AgentRuntime } from "../src/integrations/agent-runtime.js";
import { readAgyUsage, readCodexStatus } from "../src/integrations/agent-status.js";
import { inspectCatalogAgents, verifyAgentHandshake } from "../src/integrations/install/installer.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { validateAcpCompatibility } from "../src/shared/agent-catalog.js";


class Terminal extends Writable {
  isTTY = true;
  columns = 120;
  rows = 40;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const tempDirs: string[] = [];
const instances: ReturnType<typeof render>[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function spawnScriptedAcp(options: {
  protocolVersion?: number;
  version?: string;
  onMethod?: (method: string) => void;
}) {
  const script = `
    let buf = "";
    const send = o => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        process.stderr.write("METHOD:" + req.method + "\\n");
        if (req.method === "initialize") {
          send({
            id: req.id,
            result: {
              protocolVersion: ${JSON.stringify(options.protocolVersion ?? 1)},
              ${options.version !== undefined ? `agentInfo: { name: "TestACP", version: ${JSON.stringify(options.version)} },` : ""}
              agentCapabilities: { loadSession: true, auth: { status: {}, logout: {} } },
              authMethods: [{ id: "chat-gpt", name: "ChatGPT" }]
            }
          });
        } else if (req.method === "session/new") {
          send({ id: req.id, result: { sessionId: "s1", configOptions: [{ id: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }] }] } });
        } else if (req.method === "session/prompt") {
          send({ id: req.id, result: { stopReason: "end_turn" } });
        } else {
          send({ id: req.id, result: {} });
        }
      }
    });
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("METHOD:") && options.onMethod) {
        options.onMethod(line.slice("METHOD:".length));
      }
    }
  });
  return child;
}

it("unifies protocol, platform, and minimum version checks in validateAcpCompatibility & checkAcpInitCompatibility", () => {
  expect(validateAcpCompatibility({
    agent: "claude-code",
    expectedProtocolVersion: 1,
    protocolVersion: 1,
    agentVersion: "9.9.9",
  })).toMatchObject({ ok: false, compatibleProtocol: false, compatibleVersion: false });

  expect(validateAcpCompatibility({
    agent: "codex",
    expectedProtocolVersion: 1,
    protocolVersion: 1,
    agentVersion: "2.13.0",
    platform: "freebsd",
  })).toMatchObject({ ok: false, compatiblePlatform: false });

  expect(validateAcpCompatibility({
    agent: "agy",
    expectedProtocolVersion: 1,
    protocolVersion: 99,
    agentVersion: "1.5.32",
  })).toMatchObject({
    ok: false,
    compatibleProtocol: false,
    error: expect.stringContaining("protocol version 99"),
  });

  // Authoritative agentInfo.version must reject below-min binary even if fallback packageVersion looks valid
  expect(checkAcpInitCompatibility("codex", 1, "2.12.9", { fallbackVersion: "2.13.0" })).toMatchObject({
    ok: false,
    compatibleProtocol: true,
    compatibleVersion: false,
    error: expect.stringContaining("below minimum 2.13.0"),
  });

  // Missing reported version without compatible fallback must fail closed
  expect(checkAcpInitCompatibility("agy", 1, undefined)).toMatchObject({
    ok: false,
    compatibleProtocol: true,
    compatibleVersion: false,
  });

  expect(checkAcpInitCompatibility("agy", 1, "1.5.32")).toMatchObject({
    ok: true,
    compatibleProtocol: true,
    compatibleVersion: true,
    version: "1.5.32",
  });
});

it("blocks incompatible protocol/version in discovery, auth, status commands, and actual ACP execution before session/prompt", async () => {
  const cases = [
    { agent: "codex" as const, protocolVersion: 2, version: "2.13.0", expectMsg: /protocol version 2/i },
    { agent: "codex" as const, protocolVersion: 1, version: "2.12.0", expectMsg: /below minimum 2\.13\.0/i },
    { agent: "agy" as const, protocolVersion: 1, version: "1.5.30", expectMsg: /below minimum 1\.5\.31/i },
    { agent: "agy" as const, protocolVersion: 1, version: undefined, expectMsg: /below minimum 1\.5\.31/i },
  ];

  for (const c of cases) {
    const discoveryMethods: string[] = [];
    const setup = await models.inspectAcp(c.agent, process.cwd(), () =>
      spawnScriptedAcp({
        protocolVersion: c.protocolVersion,
        version: c.version,
        onMethod: m => discoveryMethods.push(m),
      }),
    );
    expect(setup.status).toBe("unavailable");
    expect(setup.models).toEqual([]);
    expect(setup.detail).toMatch(c.expectMsg);
    expect(discoveryMethods).toEqual(["initialize"]);

    expect(await models.readAcpModels(c.agent, process.cwd(), () =>
      spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version }))).toEqual([]);

    const authInspect = await inspectAcpAuth(c.agent, process.cwd(), {
      processFactory: () => spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version }),
    });
    expect(authInspect.detail).toMatch(c.expectMsg);
    expect(authInspect.auth.methods).toEqual([]);

    const authLogin = await authenticateAcpAgent(c.agent, {
      processFactory: () => spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version }),
    });
    expect(authLogin.ok).toBe(false);
    expect(authLogin.message).toMatch(c.expectMsg);

    const authLogout = await logoutAcpAgent(c.agent, process.cwd(), {
      processFactory: () => spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version }),
    });
    expect(authLogout.ok).toBe(false);
    expect(authLogout.message).toMatch(c.expectMsg);

    const execMethods: string[] = [];
    let spawnCount = 0;
    const runner = new AcpRunner(c.agent, () => {
      spawnCount++;
      return spawnScriptedAcp({
        protocolVersion: c.protocolVersion,
        version: c.version,
        onMethod: m => execMethods.push(m),
      });
    });
    await expect(
      runner.run("Do work", process.cwd(), { agent: c.agent, backend: "acp", model: "m1" }, undefined, () => {}),
    ).rejects.toThrow(c.expectMsg);
    expect(spawnCount).toBe(1);
    expect(execMethods).toEqual(["initialize"]);
    expect(execMethods).not.toContain("session/new");
    expect(execMethods).not.toContain("session/prompt");

    const reconcile = await runner.reconcileSession("existing-thread", process.cwd(), () => {});
    expect(reconcile).toEqual({ status: "failed", replayedUpdates: 0 });

    const statusMethods: string[] = [];
    const statusPromise = c.agent === "codex"
      ? readCodexStatus(process.cwd(), () => spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version, onMethod: m => statusMethods.push(m) }))
      : readAgyUsage(process.cwd(), () => spawnScriptedAcp({ protocolVersion: c.protocolVersion, version: c.version, onMethod: m => statusMethods.push(m) }));
    await expect(statusPromise).rejects.toThrow(c.expectMsg);
    expect(statusMethods).toEqual(["initialize"]);
  }

  expect(() => spawnAcpFromDescriptor({
    agent: "codex",
    ownership: "pace-managed",
    installed: true,
    compatiblePlatform: true,
    compatibleVersion: false,
    executable: process.execPath,
    args: ["missing.js"],
    reason: "Codex version 2.12.0 is below minimum 2.13.0.",
  }, process.cwd())).toThrow("below minimum 2.13.0");
}, 20_000);

it("excludes incompatible agents from auto routing and blocks incompatible manual routes before runner.run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-compat-routing-"));
  tempDirs.push(dir);
  const store = new PaceStore(dir);
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    models: [
      { agent: "codex", backend: "acp", model: "gpt-6.2-sol", efforts: ["high"] },
      { agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["high"] },
    ],
    defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" as const },
    routingMode: "auto" as const,
  };

  const seenOptions: string[] = [];
  const ranAgents: string[] = [];
  const runner: AgentRunner = {
    checkCompatibility: async agent =>
      agent === "agy"
        ? { compatible: false, reason: "AGY version 1.5.30 is below minimum 1.5.31." }
        : { compatible: true },
    run: async (_p, _cwd, route) => {
      ranAgents.push(route.agent);
      return { result: "ok", completed: true, threadId: "t1", route };
    },
  };

  const autoOutcome = await new Orchestrator(store, runner, {
    choose: async req => {
      if (req.options.some(o => o.id.startsWith("0"))) {
        seenOptions.push(...req.options.map(o => o.description));
      }
      const first = req.options[0]!.id;
      return {
        contractVersion: "1",
        choice: first,
        abstained: false,
        confidence: 1,
        probabilities: Object.fromEntries(req.options.map((o, idx) => [o.id, idx === 0 ? 1 : 0])),
      };
    },
  }).turn("Hello", newSession(dir, "auto"), config, () => {});

  expect(autoOutcome.route.agent).toBe("codex");
  expect(ranAgents).toEqual(["codex"]);
  expect(seenOptions.some(label => /agy/i.test(label))).toBe(false);

  // Manual route targeting incompatible AGY must reject BEFORE runner.run receives any prompt
  const manualSession = newSession(dir, "manual");
  manualSession.route = { agent: "agy", backend: "acp", model: "gemini-4-neon", effort: "high" };
  await expect(
    new Orchestrator(store, runner, { choose: async () => { throw new Error("No Vex in manual mode"); } })
      .turn("Hello manual", manualSession, config, () => {}),
  ).rejects.toThrow("below minimum 1.5.31");
  expect(ranAgents).toEqual(["codex"]);
});

it("never shows incompatible agents as selectable in /models or allows selecting them via /manual", async () => {
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  const agyRoute = { agent: "agy", backend: "acp", model: "gemini-4-neon", effort: "high" as const };
  const savedConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    defaultRoute: agyRoute,
    models: [
      ...structuredClone(DEFAULT_CONFIG.models),
      { agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["high"] },
    ],
    skillFolder: null,
  };
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue(savedConfig);
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "updateIdle").mockImplementation(async (s) => s);
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => {
    if (agent === "codex") {
      return {
        agent: "codex",
        status: "unavailable",
        detail: "Codex ACP protocol version 99 does not match expected 1.",
        login: "ACP authenticate",
        installed: true,
        compatiblePlatform: true,
        compatibleProtocol: false,
        compatibleVersion: false,
        models: [{ agent: "codex", backend: "acp", model: "gpt-6.2-sol", efforts: ["high"] }],
        modes: [],
        capabilities: {},
      };
    }
    return {
      agent: "agy",
      status: "ready",
      detail: "User-managed (1.5.32)",
      login: "agy acp --login",
      version: "1.5.32",
      installed: true,
      compatiblePlatform: true,
      compatibleProtocol: true,
      compatibleVersion: true,
      models: [{ agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["high"] }],
      modes: [],
      capabilities: {},
    };
  });
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  let state: appState.AppState | undefined;
  const realUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    state = realUseAppState(...args);
    return state;
  });

  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<App onClear={() => {}} />, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
  await instance.waitUntilRenderFlush();

  const submit = async (text: string) => {
    stdin.write(text);
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await instance.waitUntilRenderFlush();
  };

  stdout.writes.length = 0;
  await submit("/models");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Agent Models"), { timeout: 5_000 });
  const modelsUi = stdout.writes.join("");
  expect(modelsUi).toContain("gemini-4-neon");
  expect(modelsUi).not.toContain("gpt-6.2-sol");
  expect(modelsUi).not.toContain("gpt-6-luna");

  // Close menu and try /manual against incompatible codex model
  stdin.write("\x1b");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Ask Pace or type /"), { timeout: 5_000 });
  stdout.writes.length = 0;
  await submit("/manual gpt-6.2-sol");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Unknown model 'gpt-6.2-sol'"), { timeout: 5_000 });
}, 15_000);

it("cancels compatibility preflight cleanly and avoids probing unrelated agents in manual routing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pace-manual-probe-"));
  tempDirs.push(dir);
  const store = new PaceStore(dir);
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    models: [
      { agent: "codex", backend: "acp", model: "gpt-6.2-sol", efforts: ["high"] },
      { agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["high"] },
    ],
    defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" as const },
  };

  // 1. Manual single route targeting codex must ONLY probe codex (never agy)
  const probedManual: string[] = [];
  const manualSession = newSession(dir, "manual");
  manualSession.route = { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" };
  await new Orchestrator(store, {
    checkCompatibility: async agent => {
      probedManual.push(agent);
      return { compatible: true };
    },
    run: async (_p, _cwd, route) => ({ result: "ok", completed: true, threadId: "t1", route }),
  }, { choose: async () => { throw new Error("Vex not used in manual mode"); } })
    .turn("Hello manual", manualSession, config, () => {});
  expect(probedManual).toEqual(["codex"]);

  // 2. Non-delegated manualWorkflow targeting agy must ONLY probe agy (never codex)
  const probedWorkflow: string[] = [];
  const wfSession = newSession(dir, "manual");
  wfSession.route = { agent: "agy", backend: "acp", model: "gemini-4-neon", effort: "high" };
  wfSession.manualWorkflow = {
    shape: "single",
    routes: { final: { agent: "agy", backend: "acp", model: "gemini-4-neon", effort: "high" } },
  };
  await new Orchestrator(store, {
    checkCompatibility: async agent => {
      probedWorkflow.push(agent);
      return { compatible: true };
    },
    run: async (_p, _cwd, route) => ({ result: "ok", completed: true, threadId: "t2", route }),
  }, { choose: async () => { throw new Error("Vex not used in non-delegated workflow"); } })
    .turn("Hello wf", wfSession, config, () => {});
  expect(probedWorkflow).toEqual(["agy"]);

  // 3. Aborting signal cancels Orchestrator compatibility preflight cleanly without running prompts or misreporting incompatibility
  const abortController = new AbortController();
  const runCalled = vi.fn();
  const preflightRunner: AgentRunner = {
    checkCompatibility: async (_agent, signal) => {
      expect(signal).toBe(abortController.signal);
      abortController.abort(new Error("Turn aborted during compatibility check"));
      signal?.throwIfAborted();
      return { compatible: false, reason: "should not reach" };
    },
    run: runCalled,
  };
  await expect(
    new Orchestrator(store, preflightRunner).turn("Cancel me", newSession(dir, "manual"), config, () => {}, abortController.signal),
  ).rejects.toThrow(/Turn aborted/);
  expect(runCalled).not.toHaveBeenCalled();

  // 4. AgentRuntime.checkCompatibility forwards AbortSignal and respects pre-aborted signals cleanly
  const abortedRuntime = new AbortController();
  abortedRuntime.abort(new Error("Cancelled before probe"));
  await expect(new AgentRuntime().checkCompatibility("codex", abortedRuntime.signal)).rejects.toThrow(/Cancelled before probe/);
});

it("blocks selecting unverified agents while ACP discovery is pending", async () => {
  expect(models.isAgentSetupSelectable("codex", undefined)).toBe(false);
  expect(models.isAgentSetupSelectable("agy", undefined)).toBe(false);
  expect(models.isAgentSetupSelectable("codex", { agent: "codex", status: "unavailable", detail: "busy", login: "x", models: [], modes: [], capabilities: {} })).toBe(false);

  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  const savedConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    models: [
      { agent: "codex", backend: "acp", model: "gpt-6.2-sol", efforts: ["high"] },
      { agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["high"] },
    ],
    skillFolder: null,
  };
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue(savedConfig);
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "updateIdle").mockImplementation(async s => s);
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  let resolveCodex!: (setup: models.AgentSetup) => void;
  let resolveAgy!: (setup: models.AgentSetup) => void;
  vi.spyOn(models, "inspectAcp").mockImplementation(agent =>
    new Promise(resolve => {
      if (agent === "codex") resolveCodex = resolve;
      else resolveAgy = resolve;
    }),
  );

  let state: appState.AppState | undefined;
  const realUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    state = realUseAppState(...args);
    return state;
  });

  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<App onClear={() => {}} />, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
  await instance.waitUntilRenderFlush();

  const submit = async (text: string) => {
    stdin.write(text);
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await instance.waitUntilRenderFlush();
  };

  // While discovery is still pending, neither codex nor agy models appear selectable in /models or /manual
  stdout.writes.length = 0;
  await submit("/models");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Discovering agent models"), { timeout: 5_000 });
  const pendingUi = stdout.writes.join("");
  expect(pendingUi).not.toContain("Codex/Sol 6.2");
  expect(pendingUi).not.toContain("gpt-6.2-sol");
  expect(pendingUi).not.toContain("gemini-4-neon");

  stdin.write("\x1b");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Ask Pace or type /"), { timeout: 5_000 });
  stdout.writes.length = 0;
  await submit("/manual gpt-6.2-sol");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("No models enabled"), { timeout: 5_000 });

  // Once discovery completes compatibly, verified models become selectable
  resolveCodex({
    agent: "codex",
    status: "ready",
    detail: "Pace-managed (2.13.0)",
    login: "ACP authenticate",
    version: "2.13.0",
    installed: true,
    compatiblePlatform: true,
    compatibleProtocol: true,
    compatibleVersion: true,
    models: [{ agent: "codex", backend: "acp", model: "gpt-6.2-sol", efforts: ["high"] }],
    modes: [],
    capabilities: {},
  });
  resolveAgy({
    agent: "agy",
    status: "unavailable",
    detail: "Not installed",
    login: "agy acp --login",
    installed: false,
    compatiblePlatform: true,
    compatibleProtocol: false,
    compatibleVersion: false,
    models: [],
    modes: [],
    capabilities: {},
  });

  await instance.waitUntilRenderFlush();

  stdout.writes.length = 0;
  await submit("/models");
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Codex/Sol 6.2"), { timeout: 5_000 });
  expect(stdout.writes.join("")).not.toContain("gemini-4-neon");
}, 15_000);

it("handles ACP worker-limit failures gracefully across handshake verification, catalog, auth, discovery, and runner", async () => {
  const paceHome = await mkdtemp(join(tmpdir(), "pace-worker-limit-"));
  const binDir = await mkdtemp(join(tmpdir(), "pace-worker-bin-"));
  tempDirs.push(paceHome, binDir);
  const agyBin = join(binDir, "agy");
  await writeFile(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(agyBin, 0o755);

  const prevPath = process.env.PATH;
  const leases = Array.from({ length: 4 }, () => reserveAcpWorker());
  process.env.PATH = `${binDir}${prevPath ? `:${prevPath}` : ""}`;
  try {
    const handshake = await verifyAgentHandshake("codex", {
      baseDir: paceHome,
      descriptor: {
        agent: "codex",
        ownership: "user-managed",
        installed: true,
        compatiblePlatform: true,
        compatibleVersion: true,
        executable: process.execPath,
        args: ["fake.js"],
      },
    });
    expect(handshake.ok).toBe(false);
    expect(handshake.error).toMatch(/worker limit reached/i);

    const catalog = await inspectCatalogAgents({
      baseDir: paceHome,
      resolveOptions: {
        baseDir: paceHome,
        pathEnv: binDir,
        requireResolve: () => {
          throw new Error("MODULE_NOT_FOUND");
        },
      },
    });
    const agyCatalog = catalog.find(s => s.entry.id === "agy")!;
    expect(agyCatalog.ready).toBe(false);
    expect(agyCatalog.detail).toMatch(/worker limit reached/i);

    await expect(models.inspectAcp("codex")).rejects.toThrow(/worker limit reached/i);
    const setups = await models.readAgentSetup(process.cwd());
    expect(setups.every(s => s.status === "unavailable" && s.models.length === 0)).toBe(true);
    expect(setups.some(s => /worker limit reached/i.test(s.detail))).toBe(true);

    const authInspect = await inspectAcpAuth("codex", process.cwd());
    expect(authInspect.detail).toMatch(/worker limit reached/i);

    const authLogin = await authenticateAcpAgent("codex", {});
    expect(authLogin.ok).toBe(false);
    expect(authLogin.message).toMatch(/worker limit reached/i);

    const authLogout = await logoutAcpAgent("codex", process.cwd());
    expect(authLogout.ok).toBe(false);
    expect(authLogout.message).toMatch(/worker limit reached/i);

    let runErr: unknown;
    try {
      await new AcpRunner("codex").run("Work", process.cwd(), { agent: "codex", backend: "acp", model: "gpt-6.2-sol" }, undefined, () => {});
    } catch (error) {
      runErr = error;
    }
    expect(runErr).toBeInstanceOf(AgentRunError);
    expect((runErr as AgentRunError).message).toMatch(/worker limit reached/i);
    expect((runErr as AgentRunError).failure).toMatchObject({
      kind: "capacity",
      confirmedNotExecuted: true,
      interrupted: false,
    });
  } finally {
    process.env.PATH = prevPath;
    leases.forEach(release => release());
  }

  // Verify zero worker leases leaked when limit errors hit across all code paths
  const freshLeases = Array.from({ length: 4 }, () => reserveAcpWorker());
  freshLeases.forEach(release => release());
});
