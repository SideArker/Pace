import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { AgentManager, type AgentManagerService } from "../src/components/AgentManager.js";
import { planAgentActions } from "../src/integrations/install/installer.js";
import type { AgentSetup } from "../src/integrations/models.js";

class Output extends Writable {
  isTTY = true;
  columns = 100;
  rows = 32;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) { this.writes.push(chunk.toString()); done(); }
}

const instances: Array<ReturnType<typeof render>> = [];
afterEach(() => { for (const instance of instances.splice(0)) instance.unmount(); vi.restoreAllMocks(); });

const setup = (agent: "codex" | "agy", overrides: Partial<AgentSetup> = {}): AgentSetup => ({
  agent,
  status: "ready",
  detail: "ACP ready",
  login: "ACP authenticate",
  installed: true,
  ownership: agent === "codex" ? "pace-managed" : "user-managed",
  compatiblePlatform: true,
  compatibleProtocol: true,
  compatibleVersion: true,
  models: [],
  modes: [],
  capabilities: {},
  auth: { state: "unknown", accounts: [], methods: [{ id: "device-code", name: "Device code", type: "agent" }], canCheckStatus: true, canLogout: true },
  ...overrides,
});

async function manager(extra: { agent?: "codex" | "agy"; setup?: AgentSetup; service?: Partial<AgentManagerService> } = {}) {
  const project = "/tmp/pace-agent-manager-project";
  const baseDir = "/tmp/pace-agent-manager-home";
  const onClose = vi.fn();
  const onRefresh = vi.fn();
  const onSetup = vi.fn();
  const service: AgentManagerService = {
    inspect: vi.fn(async agent => setup(agent)),
    plan: vi.fn((agent, action, home) => planAgentActions([{ agent, action }], { baseDir: home })),
    execute: vi.fn(async () => ({ ok: true, cancelled: false, outcomes: [{ agent: "codex", action: "install", status: "completed", ownership: "pace-managed", message: "Installed and verified" }] })),
    authenticate: vi.fn(async () => ({ ok: true, outcome: "authenticated", authState: "authenticated" })),
    logout: vi.fn(async () => ({ ok: true, outcome: "logged_out" })),
    openLink: vi.fn(async () => {}),
    ...extra.service,
  };
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true; stdin.setRawMode = () => {}; stdin.ref = () => {}; stdin.unref = () => {};
  const stdout = new Output();
  const instance = render(<AgentManager
    agents={[extra.setup ?? setup(extra.agent ?? "codex")]}
    catalogStatus={{ codex: "ready", agy: "unavailable" }}
    project={project}
    baseDir={baseDir}
    width={100}
    height={30}
    onClose={onClose}
    onRefresh={onRefresh}
    onSetup={onSetup}
    service={service}
  />, { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 });
  instances.push(instance);
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 10)); await instance.waitUntilRenderFlush(); };
  await settle();
  return {
    service, onClose, onRefresh, onSetup,
    frame: () => stdout.writes.join(""),
    async send(input: string) { stdin.write(input); if (input === "\x1b") await new Promise(resolve => setTimeout(resolve, 60)); await settle(); },
  };
}

it("previews a managed install plan and makes no changes before confirmation", async () => {
  const ui = await manager({ setup: setup("codex", { ownership: "missing", installed: false }) });
  expect(ui.frame()).toContain("Agents Manager");
  await ui.send("\x1b[A"); // Install
  await ui.send("\r");
  expect(ui.frame()).toContain("Review install plan");
  expect(ui.frame()).toContain("no changes until confirmed");
  expect(ui.service.execute).not.toHaveBeenCalled();
  await ui.send("\r");
  await vi.waitFor(() => expect(ui.service.execute).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(ui.frame()).toContain("Installed and verified"));
  expect(ui.onRefresh).toHaveBeenCalledOnce();
});

it("publishes a focused readiness check without rediscovering the other provider", async () => {
  const actual = setup("codex", { detail: "ACP ready with one model", models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["medium"], defaultEffort: "medium" }] });
  const inspect = vi.fn(async () => actual);
  const ui = await manager({ setup: actual, service: { inspect } });
  await ui.send("\r");
  await vi.waitFor(() => expect(ui.onSetup).toHaveBeenCalledWith(actual));
  expect(inspect).toHaveBeenCalledOnce();
  expect(ui.onRefresh).not.toHaveBeenCalled();
});

it("keeps AGY external and provides its official guide without running a Pace install", async () => {
  const ui = await manager({ agent: "agy", service: { plan: (_agent, action) => ({
    steps: [{ agent: "agy", requestedAction: action, action: "manual-external", ownership: "missing", operations: ["Open Google's verified installation guide"], blockedReason: "AGY stays external and user-managed.", guidance: "Install Antigravity CLI from the official guide." }],
    requiresConfirmation: false, hasBlockedSteps: true, hasExecutableSteps: false, preservesUserData: true,
  }) } });
  await ui.send("\x1b[C");
  expect(ui.frame()).toContain("AGY stays user-managed");
  await ui.send("\x1b[A"); // Install / inspect external guidance
  await ui.send("\r");
  expect(ui.frame()).toContain("manual-external");
  await ui.send("\r");
  expect(ui.service.execute).not.toHaveBeenCalled();
  expect(ui.frame()).toContain("Install Antigravity");
});

it("offers only ACP-advertised authentication methods and refreshes after successful login", async () => {
  const ui = await manager({ setup: setup("codex") });
  await ui.send("\x1b[B"); // Verify -> repair
  await ui.send("\x1b[B"); // Repair -> remove
  await ui.send("\x1b[B"); // Remove -> login
  await ui.send("\r");
  expect(ui.frame()).toContain("Device code");
  await ui.send("\r");
  await vi.waitFor(() => expect(ui.service.authenticate).toHaveBeenCalledWith("codex", expect.objectContaining({ methodId: "device-code" })));
  await vi.waitFor(() => expect(ui.onRefresh).toHaveBeenCalledOnce());
});

it("passes cancellation to the installer while a confirmed operation is running", async () => {
  let runningSignal: AbortSignal | undefined;
  let progressCallback: ((value: import("../src/integrations/install/installer.js").AgentInstallProgress) => void) | undefined;
  const ui = await manager({
    setup: setup("codex", { ownership: "missing", installed: false }),
    service: {
      execute: vi.fn((_plan, _baseDir, _cwd, signal, onProgress) => {
        runningSignal = signal;
        progressCallback = onProgress;
        return new Promise(resolve => signal.addEventListener("abort", () => resolve({ ok: false, cancelled: true, outcomes: [] }), { once: true }));
      }),
    },
  });
  await ui.send("\x1b[A"); await ui.send("\r"); await ui.send("\r");
  await vi.waitFor(() => expect(runningSignal).toBeDefined());
  progressCallback?.({ agent: "codex", phase: "installing", message: "Installing verified package" });
  await ui.send("\x1b");
  expect(runningSignal?.aborted).toBe(true);
});

it("lets the user review and retry a failed managed operation", async () => {
  const execute = vi.fn()
    .mockResolvedValueOnce({ ok: false, cancelled: false, outcomes: [{ agent: "codex", action: "install", status: "failed", ownership: "missing", message: "Install failed" }] })
    .mockResolvedValueOnce({ ok: true, cancelled: false, outcomes: [{ agent: "codex", action: "install", status: "completed", ownership: "pace-managed", message: "Installed and verified" }] });
  const ui = await manager({ setup: setup("codex", { ownership: "missing", installed: false }), service: { execute } });
  await ui.send("\x1b[A"); await ui.send("\r"); await ui.send("\r");
  await vi.waitFor(() => expect(ui.frame()).toContain("Install failed"));
  await ui.send("r");
  expect(ui.frame()).toContain("Review install plan");
  await ui.send("\r");
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(ui.frame()).toContain("Installed and verified"));
});
