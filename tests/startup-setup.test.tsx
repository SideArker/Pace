import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { StartupSetup, type SetupAgentInfo, type SetupService } from "../src/components/StartupSetup.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { clearSetupDraft, detectSetupContext, loadSetupDraft, saveSetupDraft, setupStatePath } from "../src/core/setup-state.js";
import { needsStartupSetup } from "../src/entrypoints/startup-setup.js";
import { CURRENT_SETUP_VERSION, DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Config } from "../src/shared/types.js";

class Output extends Writable {
  isTTY = true;
  columns = 100;
  rows = 30;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: ReturnType<typeof render>[] = [];
let root: string | undefined;

afterEach(async () => {
  for (const instance of instances.splice(0)) instance.unmount();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  vi.restoreAllMocks();
});

function readyAgents(): SetupAgentInfo[] {
  return [
    {
      agent: "codex",
      status: "ready",
      installed: true,
      ownership: "pace-managed",
      compatiblePlatform: true,
      compatibleProtocol: true,
      compatibleVersion: true,
      version: "2.13.0",
      loginStatus: "logged-in",
      detail: "Ready",
      login: "ACP authenticated",
      models: [],
      modes: [],
      capabilities: { compaction: { status: "available" } },
      auth: { state: "authenticated", accounts: [], methods: [], canCheckStatus: true, canLogout: true },
    },
    {
      agent: "agy",
      status: "ready",
      installed: true,
      ownership: "user-managed",
      compatiblePlatform: true,
      compatibleProtocol: true,
      compatibleVersion: true,
      version: "1.5.32",
      loginStatus: "logged-in",
      detail: "Ready",
      login: "ACP authenticated",
      models: [],
      modes: [],
      capabilities: { compaction: { status: "unknown" } },
      auth: { state: "authenticated", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
    },
  ];
}

function fakeService(overrides: Partial<SetupService> = {}): Partial<SetupService> {
  return {
    readAgents: async () => readyAgents(),
    inspectAgent: async agent => readyAgents().find(a => a.agent === agent)!,
    planInstall: () => ({ steps: [], requiresConfirmation: false, hasBlockedSteps: false, hasExecutableSteps: false, preservesUserData: true }),
    executeInstall: async () => ({ ok: true, cancelled: false, outcomes: [] }),
    authenticate: vi.fn(async () => ({ ok: true, outcome: "authenticated" as const })),
    openLink: vi.fn(async () => {}),
    detectGitBranch: () => "overhaul/p10-setup-command-cleanup",
    ...overrides,
  };
}

async function mount(options: {
  config?: Config;
  save?: ReturnType<typeof vi.fn<(config: Config, apiKey?: string) => Promise<void>>>;
  hasRoutingKey?: boolean;
  width?: number;
  height?: number;
  agents?: SetupAgentInfo[];
  service?: Partial<SetupService>;
  setupContext?: { isUpgrade: boolean; hasConfig: boolean; hasSessions: boolean; hasLegacySessions: boolean };
  initialDraft?: Awaited<ReturnType<typeof loadSetupDraft>>;
  onDraftChange?: (draft: { step: any; selectedAgents: any; draftConfig: any }) => void;
} = {}) {
  const stdout = new Output();
  stdout.columns = options.width ?? 100;
  stdout.rows = (options.height ?? 29) + 1;
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const save = options.save ?? vi.fn(async (_config: Config, _apiKey?: string) => {});
  const finish = vi.fn();
  const cancel = vi.fn();
  const instance = render(
    <StartupSetup
      config={options.config ?? structuredClone(DEFAULT_CONFIG)}
      width={options.width ?? 100}
      height={options.height ?? 29}
      hasRoutingKey={options.hasRoutingKey ?? false}
      cwd="/tmp/pace-demo"
      baseDir="/tmp/pace-home"
      setupContext={options.setupContext}
      initialDraft={options.initialDraft}
      agents={options.agents ?? readyAgents()}
      service={fakeService(options.service)}
      onSave={save}
      onDraftChange={options.onDraftChange}
      onFinish={finish}
      onCancel={cancel}
    />,
    {
      stdin,
      stdout,
      stderr: new PassThrough(),
      patchConsole: false,
      alternateScreen: false,
      exitOnCtrlC: false,
      maxFps: 1000,
      interactive: true,
    },
  );
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  return {
    save,
    finish,
    cancel,
    output: () => stripVTControlCharacters(stdout.writes.join("")),
    async key(value: string) {
      stdout.writes.length = 0;
      stdin.write(value);
      await instance.waitUntilRenderFlush();
    },
  };
}

it("requires setup for new users even with unrelated cache files", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-first-launch-"));
  const baseDir = join(root, ".pace");
  expect(await needsStartupSetup(baseDir)).toBe(true);
  await mkdir(baseDir);
  await writeFile(join(baseDir, "versions-cache.json"), "{}");
  expect(await needsStartupSetup(baseDir)).toBe(true);
});

it("triggers one-time versioned upgrade for existing config and sessions without losing data", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-upgrade-setup-"));
  const store = new PaceStore(root);
  const existing = { ...structuredClone(DEFAULT_CONFIG), colorScheme: "ocean" as const, disabledSkills: ["prototype"] };
  await store.saveConfig(existing);
  await store.saveChanges(newSession(root, "manual"), false);
  expect(await needsStartupSetup(root)).toBe(true);
  const context = await detectSetupContext(root);
  expect(context).toMatchObject({ isUpgrade: true, hasConfig: true, hasSessions: true });

  await store.saveConfig({ ...existing, setupVersion: CURRENT_SETUP_VERSION });
  expect(await needsStartupSetup(root)).toBe(false);
  expect(await store.loadConfig()).toEqual({ ...existing, setupVersion: CURRENT_SETUP_VERSION });
});

it("triggers one-time upgrade when sessions exist without config.json", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-returning-user-"));
  const store = new PaceStore(root);
  await store.saveChanges(newSession(root, "manual"), false);
  expect(await needsStartupSetup(root)).toBe(true);
  const context = await detectSetupContext(root);
  expect(context.isUpgrade).toBe(true);
  expect(context.hasSessions).toBe(true);
});

it("preserves an existing invalid config for normal startup to report", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-invalid-existing-config-"));
  await mkdir(new PaceStore(root).dataDir, { recursive: true });
  await writeFile(new PaceStore(root).configPath, "invalid config");
  expect(await needsStartupSetup(root)).toBe(false);
  expect(await readFile(new PaceStore(root).configPath, "utf8")).toBe("invalid config");
});

it("does not treat unexpected storage errors as first use", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-first-launch-error-"));
  const file = join(root, "blocked");
  await writeFile(file, "");
  await expect(needsStartupSetup(file)).rejects.toMatchObject({ code: "ENOTDIR" });
});

it("persists resumable non-secret draft state and clears it on completion", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-setup-draft-"));
  await saveSetupDraft(root, {
    step: "appearance",
    selectedAgents: ["codex"],
    draftConfig: { colorScheme: "violet", uiMode: "inline", dockMode: "bottom" },
  });
  const loaded = await loadSetupDraft(root);
  expect(loaded?.step).toBe("appearance");
  expect(loaded?.selectedAgents).toEqual(["codex"]);
  expect(loaded?.draftConfig).toEqual({ colorScheme: "violet", uiMode: "inline", dockMode: "bottom" });
  expect(await readFile(setupStatePath(root), "utf8")).not.toContain("ts-");
  await clearSetupDraft(root);
  expect(await loadSetupDraft(root)).toBeUndefined();
});

it("walks all 7 steps with keyboard, saves versioned config once, and never repeats setup", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-setup-full-"));
  const store = new PaceStore(root);
  const initial: Config = { ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", disabledSkills: ["prototype"] };
  await store.saveConfig(initial);

  let release!: () => void;
  const save = vi.fn(async (cfg: Config) => {
    await new Promise<void>(resolve => { release = resolve; });
    await store.saveConfig(cfg);
  });

  const ui = await mount({
    config: await store.loadConfig(),
    save,
    setupContext: { isUpgrade: true, hasConfig: true, hasSessions: true, hasLegacySessions: false },
  });
  expect(ui.output()).toContain("Welcome to Pace");
  expect(ui.output()).toContain("Existing conversations preserved");
  expect(ui.output()).not.toContain("Pace 2.0");
  expect(ui.output()).not.toContain("Setup 2.0");

  await ui.key("\r"); // Welcome -> Agents
  expect(ui.output()).toContain("Choose your agents");
  expect(ui.output()).toContain("Claude Code");
  await ui.key("\r"); // Agents -> Installation
  expect(ui.output()).toContain("Installation plan");
  expect(ui.output()).toContain("No reinstall needed");
  await ui.key("\r"); // Installation -> Sign in (already signed in)
  expect(ui.output()).toContain("Connect your accounts");
  expect(ui.output()).toContain("no re-login required");
  await ui.key("\r"); // Sign in -> Appearance (defaults to Continue when already logged in)
  expect(ui.output()).toContain("Make Pace yours");
  expect(ui.output()).toContain("Live preview");
  await ui.key("\x1b[B"); // ocean
  expect(ui.output()).toContain("ocean");
  await ui.key("\r"); // Appearance -> Preferences
  expect(ui.output()).toContain("Workspace preferences");
  // Move down to Approval level (row 2) and cycle limited
  await ui.key("\x1b[B"); // dockMode
  await ui.key("\x1b[B"); // approvalMode
  await ui.key("\x1b[C"); // limited
  // Move down to Continue to Review (row 5)
  await ui.key("\x1b[B"); // routingMode
  await ui.key("\x1b[B"); // apiKey
  await ui.key("\x1b[B"); // continue
  await ui.key("\r"); // Preferences -> Review
  expect(ui.output()).toContain("Review your setup");
  expect(ui.output()).toContain("ocean");
  expect(ui.output()).toContain("limited");
  expect(ui.output()).toContain("ACP only");
  expect(save).not.toHaveBeenCalled();

  await ui.key("\r"); // Save
  expect(save).toHaveBeenCalledOnce();
  expect(ui.finish).not.toHaveBeenCalled();
  release();
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  const persisted = await store.loadConfig();
  expect(persisted).toMatchObject({
    setupVersion: CURRENT_SETUP_VERSION,
    colorScheme: "ocean",
    approvalMode: "limited",
    routingMode: "manual",
    disabledSkills: ["prototype"],
  });
  expect(await needsStartupSetup(root)).toBe(false);
});

it("resumes interrupted setup at saved step and preserves selections", async () => {
  const ui = await mount({
    initialDraft: {
      version: 1,
      step: "preferences",
      selectedAgents: ["codex"],
      draftConfig: { colorScheme: "violet", uiMode: "inline", dockMode: "bottom", approvalMode: "limited", routingMode: "manual" },
      updatedAt: new Date().toISOString(),
    },
  });
  expect(ui.output()).toContain("Workspace preferences");
  expect(ui.output()).toContain("inline");
  expect(ui.output()).toContain("bottom");
  expect(ui.output()).toContain("limited");
});

it("supports masked Vex/Jev key entry, validation, Ctrl+B back, and never leaks secrets", async () => {
  const ui = await mount({
    initialDraft: {
      version: 1,
      step: "preferences",
      selectedAgents: ["codex"],
      draftConfig: { colorScheme: "violet", routingMode: "manual" },
      updatedAt: new Date().toISOString(),
    },
  });
  // Row 0 -> Row 4 (Vex / Jev key)
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\r"); // open key input
  await ui.key("bad-key");
  await ui.key("\r");
  expect(ui.output()).toContain("Use a TypeSafe/Jev key");
  expect(ui.output()).not.toContain("bad-key");
  for (const _ of "bad-key") await ui.key("\x7f");
  await ui.key("ts-secret-12345");
  expect(ui.output()).toContain("*".repeat("ts-secret-12345".length));
  expect(ui.output()).not.toContain("ts-secret-12345");
  await ui.key("\r");
  expect(ui.output()).toContain("Staged (hidden)");
  // Ctrl+B backs out to Appearance, then Enter returns to Preferences with key kept
  await ui.key("\x02");
  expect(ui.output()).toContain("Make Pace yours");
  await ui.key("\r");
  expect(ui.output()).toContain("Staged (hidden)");
  // Navigate to Continue -> Review
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\r");
  expect(ui.output()).toContain("Ready to save (hidden)");
  expect(ui.output()).not.toContain("ts-secret-12345");
  await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(ui.save).toHaveBeenCalledWith(expect.objectContaining({ setupVersion: CURRENT_SETUP_VERSION }), "ts-secret-12345");
  expect(JSON.stringify(ui.save.mock.calls[0]![0])).not.toContain("ts-secret-12345");
});

it("does not allow unverified Claude Code to be selected", async () => {
  const ui = await mount({
    initialDraft: {
      version: 1,
      step: "agents",
      selectedAgents: [],
      draftConfig: {},
      updatedAt: new Date().toISOString(),
    },
  });
  await ui.key("\x1b[B"); // agy
  await ui.key("\x1b[B"); // claude-code
  await ui.key(" ");
  expect(ui.output()).toContain("not yet verified or selectable");
});

it("shows installation failure honestly and supports retry and offline skip", async () => {
  const executeInstall = vi.fn<SetupService["executeInstall"]>()
    .mockResolvedValueOnce({
      ok: false,
      cancelled: false,
      outcomes: [{ agent: "codex", action: "install", status: "failed", ownership: "missing", message: "offline network" }],
    })
    .mockResolvedValueOnce({
      ok: true,
      cancelled: false,
      outcomes: [{ agent: "codex", action: "install", status: "completed", ownership: "pace-managed", version: "2.13.0", message: "Installed" }],
    });

  const planInstall: SetupService["planInstall"] = () => ({
    steps: [{
      agent: "codex",
      requestedAction: "install",
      action: "install",
      ownership: "missing",
      operations: ["Install @agentclientprotocol/codex-acp@2.13.0", "Verify ACP handshake"],
    }],
    requiresConfirmation: true,
    hasBlockedSteps: false,
    hasExecutableSteps: true,
    preservesUserData: true,
  });

  const ui = await mount({
    agents: [{
      agent: "codex",
      status: "unavailable",
      installed: false,
      ownership: "missing",
      compatiblePlatform: true,
      compatibleVersion: false,
      loginStatus: "unknown",
      detail: "Not installed",
      login: "ACP authenticate",
      models: [],
      modes: [],
      capabilities: {},
    }],
    initialDraft: {
      version: 1,
      step: "installation",
      selectedAgents: ["codex"],
      draftConfig: {},
      updatedAt: new Date().toISOString(),
    },
    service: { planInstall, executeInstall },
  });
  expect(ui.output()).toContain("Install @agentclientprotocol/codex-acp@2.13.0");
  await ui.key("\r"); // first attempt fails
  await vi.waitFor(() => expect(ui.output()).toContain("offline network"));
  await ui.key("r"); // retry succeeds
  await vi.waitFor(() => {
    expect(executeInstall).toHaveBeenCalledTimes(2);
    expect(ui.output()).toContain("codex: Installed");
  });
  await ui.key("c"); // continue to Sign in
  expect(ui.output()).toContain("Connect your accounts");
});

it("handles ACP sign-in URL and masked form flows without exposing secrets", async () => {
  const openLink = vi.fn(async () => {});
  const authenticate = vi.fn<SetupService["authenticate"]>(async (_agent, opts) => {
    await opts.onUrl?.({ message: "Finish sign-in", url: "https://example.com/auth" });
    const formRes = await opts.onForm?.({
      message: "Enter verification code",
      requestedSchema: {
        type: "object",
        properties: { token: { title: "Token", type: "string", format: "password" } },
        required: ["token"],
      },
    } as any);
    return formRes?.action === "accept" && formRes.content.token === "tok-99"
      ? { ok: true, outcome: "authenticated" }
      : { ok: false, outcome: "cancelled" };
  });
  const unauthAgents: SetupAgentInfo[] = [{
    ...readyAgents()[0]!,
    status: "auth_required",
    loginStatus: "auth-required",
    auth: {
      state: "unauthenticated",
      accounts: [],
      methods: [{ id: "oauth", name: "Browser OAuth", type: "agent" }],
      canCheckStatus: true,
      canLogout: false,
    },
  }];
  const ui = await mount({
    agents: unauthAgents,
    initialDraft: {
      version: 1,
      step: "signin",
      selectedAgents: ["codex"],
      draftConfig: {},
      updatedAt: new Date().toISOString(),
    },
    service: { authenticate, openLink },
  });
  expect(ui.output()).toContain("Sign-in required");
  await ui.key("\r"); // start single ACP auth method
  await vi.waitFor(() => expect(openLink).toHaveBeenCalledWith("https://example.com/auth"));
  await vi.waitFor(() => expect(ui.output()).toContain("Enter verification code"));
  await ui.key("tok-99");
  expect(ui.output()).toContain("******");
  expect(ui.output()).not.toContain("tok-99");
  await ui.key("\r");
  await vi.waitFor(() => {
    expect(ui.output()).toContain("Signed in");
    expect(ui.output()).toContain("Authenticated · no re-login required");
  });
});

it("cancels mid-setup without saving config or marking setup complete", async () => {
  const onDraftChange = vi.fn();
  const ui = await mount({
    onDraftChange,
    initialDraft: {
      version: 1,
      step: "appearance",
      selectedAgents: ["codex"],
      draftConfig: { colorScheme: "ocean" },
      updatedAt: new Date().toISOString(),
    },
  });
  await ui.key("\x1b");
  await vi.waitFor(() => expect(ui.cancel).toHaveBeenCalledOnce());
  expect(ui.save).not.toHaveBeenCalled();
  expect(ui.finish).not.toHaveBeenCalled();
  expect(onDraftChange).toHaveBeenCalledWith(expect.objectContaining({ step: "appearance" }));
});

it("retries a failed save on Review before finishing", async () => {
  const save = vi.fn(async (_config: Config) => {}).mockRejectedValueOnce(new Error("disk full"));
  const ui = await mount({
    save,
    initialDraft: {
      version: 1,
      step: "review",
      selectedAgents: ["codex"],
      draftConfig: { colorScheme: "mono", routingMode: "manual" },
      updatedAt: new Date().toISOString(),
    },
  });
  await ui.key("\r");
  await vi.waitFor(() => expect(ui.output()).toContain("disk full"));
  expect(ui.finish).not.toHaveBeenCalled();
  await ui.key("r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledTimes(2);
});

it("redirects resumed review with auto routing and missing key back to preferences and blocks Left-arrow auto without key", async () => {
  const save = vi.fn(async (_config: Config) => {});
  const ui = await mount({
    save,
    hasRoutingKey: false,
    initialDraft: {
      version: 1,
      step: "review",
      selectedAgents: ["codex"],
      draftConfig: { colorScheme: "ocean", routingMode: "auto" },
      updatedAt: new Date().toISOString(),
    },
  });
  await vi.waitFor(() => expect(ui.output()).toContain("Preferences"));
  expect(ui.output()).toContain("staged Vex/Jev key was not saved");
  expect(ui.finish).not.toHaveBeenCalled();

  // Move to Routing mode row (index 3), flip auto -> manual, then verify Left arrow blocks manual -> auto without a key.
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[B");
  await ui.key("\x1b[D");
  await vi.waitFor(() => expect(ui.output()).toContain("manual"));
  await ui.key("\x1b[D");
  await vi.waitFor(() => expect(ui.output()).toContain("Add a Vex/Jev key below"));
  expect(save).not.toHaveBeenCalled();
});

it.each([[40, 18], [80, 24], [120, 40]])("renders cleanly within bounds at %ix%i", (width, height) => {
  const output = stripVTControlCharacters(renderToString(
    <StartupSetup
      config={structuredClone(DEFAULT_CONFIG)}
      width={width!}
      height={height! - 1}
      hasRoutingKey={false}
      agents={readyAgents()}
      service={fakeService()}
      onSave={async () => {}}
      onFinish={() => {}}
      onCancel={() => {}}
    />,
    { columns: width! },
  ));
  expect(output).toContain("Pace");
  expect(output).toContain("Setup");
  expect(output).toContain("1 / 7");
  expect(output).toContain("Welcome to Pace");
  expect(output.split("\n")).toHaveLength(height! - 1);
  for (const line of output.split("\n")) {
    expect(stringWidth(line)).toBeLessThanOrEqual(width!);
  }
});
