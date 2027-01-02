import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  McpAmbiguousTargetError,
  McpConsentRequiredError,
  McpStaleMutationError,
  addMcpServer,
  adoptDiscoveredMcpCandidates,
  agyNativeMcpAdapter,
  codexNativeMcpAdapter,
  getNativeMcpAdapter,
  inspectNativeMcpDiscovery,
  loadMcpRegistry,
  mcpVerificationCacheKey,
  parseCodexMcpToml,
  resolveNativeMcpEntryForTest,
  resolveNativeMcpTarget,
  resolveUnsupportedAgentAdapter,
} from "../src/core/mcp/index.js";
import { buildSessionMcpServers, testMcpServer } from "../src/integrations/mcp-service.js";
import {
  agentAvailability,
  isAgentEnabledForServer,
  isServerEffectivelyEnabled,
  serverDetailStatus,
} from "../src/components/mcp/model.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

it("applies native enable/disable/edit/remove with explicit consent and leaves files byte-for-byte untouched when denied", async () => {
  const codexHome = await makeTemp("pace-nat-codex-");
  const agyHome = await makeTemp("pace-nat-agy-");

  const codexPath = join(codexHome, "config.toml");
  const originalToml = [
    "# top comment preserved",
    'model = "gpt-5"',
    "",
    "[mcp_servers.alpha]",
    'command = "/usr/bin/node"',
    'args = ["server.js"]',
    "startup_timeout_sec = 45",
    "[mcp_servers.alpha.tools.read]",
    'approval_mode = "approve"',
    "",
    "[mcp_servers.alpha.env]",
    'SECRET_KEY = "super-secret-codex"',
    "",
    '[plugins."voicepack@market"]',
    "enabled = true",
    "",
  ].join("\n");
  await writeFile(codexPath, originalToml, { encoding: "utf8", mode: 0o600 });

  const agyUserPath = join(agyHome, "config", "mcp_config.json");
  await mkdir(join(agyHome, "config"), { recursive: true });
  const originalAgy = JSON.stringify({
    unrelatedSetting: true,
    mcpServers: {
      alpha: { command: "/usr/bin/node", args: ["server.js"], trust: true },
      beta: { serverUrl: "https://beta.example/mcp" },
    },
  }, null, 2) + "\n";
  await writeFile(agyUserPath, originalAgy, "utf8");

  // Denied consent MUST throw and leave both native files byte-for-byte identical.
  const codexDisablePlan = await codexNativeMcpAdapter.planChange!(
    { kind: "disable", name: "alpha" },
    { codexHome },
  );
  expect(codexDisablePlan.writable).toBe(true);
  expect(codexDisablePlan.targetPath).toBe(codexPath);
  expect(codexDisablePlan.restartRequired).toBe(true);
  expect(JSON.stringify(codexDisablePlan)).not.toContain("super-secret-codex");
  await expect(codexNativeMcpAdapter.applyChange!(codexDisablePlan, { approved: false })).rejects.toBeInstanceOf(McpConsentRequiredError);
  expect(await readFile(codexPath, "utf8")).toBe(originalToml);

  const agyDisablePlan = await agyNativeMcpAdapter.planChange!(
    { kind: "disable", name: "alpha" },
    { agyHome },
  );
  await expect(agyNativeMcpAdapter.applyChange!(agyDisablePlan, { approved: false })).rejects.toBeInstanceOf(McpConsentRequiredError);
  expect(await readFile(agyUserPath, "utf8")).toBe(originalAgy);

  // Approved disable updates only the target flag and preserves comments, tools.*, timeouts, and secrets.
  const codexRes = await codexNativeMcpAdapter.applyChange!(codexDisablePlan, { approved: true });
  expect(codexRes.changed).toBe(true);
  expect(codexRes.restartRequired).toBe(true);
  const afterCodex = await readFile(codexPath, "utf8");
  expect(afterCodex).toContain("# top comment preserved");
  expect(afterCodex).toContain("startup_timeout_sec = 45");
  expect(afterCodex).toContain("[mcp_servers.alpha.tools.read]");
  expect(afterCodex).toContain('SECRET_KEY = "super-secret-codex"');
  expect(afterCodex).toContain("enabled = false");
  if (process.platform !== "win32") {
    expect((await stat(codexPath)).mode & 0o777).toBe(0o600);
  }

  // Approved AGY disable sets disabled: true and preserves unrelated keys & beta.
  await agyNativeMcpAdapter.applyChange!(agyDisablePlan, { approved: true });
  const afterAgy = JSON.parse(await readFile(agyUserPath, "utf8")) as Record<string, Record<string, Record<string, unknown>>>;
  expect(afterAgy.unrelatedSetting).toBe(true);
  expect(afterAgy.mcpServers!.alpha!.disabled).toBe(true);
  expect(afterAgy.mcpServers!.alpha!.trust).toBe(true);
  expect(afterAgy.mcpServers!.beta!.serverUrl).toBe("https://beta.example/mcp");

  // Edit Codex env secrets: plan MUST mask secret values!
  const editPlan = await codexNativeMcpAdapter.planChange!(
    {
      kind: "edit",
      name: "alpha",
      transport: { type: "stdio", command: "/usr/bin/node", args: ["v2.js"] },
      envSecrets: { NEW_TOKEN: "top-secret-value-xyz" },
    },
    { codexHome },
  );
  expect(JSON.stringify(editPlan.changes)).not.toContain("top-secret-value-xyz");
  expect(editPlan.changes.some(line => line.includes("NEW_TOKEN = [masked]"))).toBe(true);

  // Remove removes only alpha and its subtables, leaving plugins untouched.
  const rmPlan = await codexNativeMcpAdapter.planChange!({ kind: "remove", name: "alpha" }, { codexHome });
  await codexNativeMcpAdapter.applyChange!(rmPlan, { approved: true });
  const afterRm = await readFile(codexPath, "utf8");
  expect(afterRm).not.toContain("[mcp_servers.alpha");
  expect(afterRm).toContain('[plugins."voicepack@market"]');
});

it("discovers user, trusted project, and plugin-provided MCP sources across Codex and AGY without hardcoding server names", async () => {
  const paceHome = await makeTemp("pace-src-home-");
  const codexHome = await makeTemp("pace-src-codex-");
  const agyHome = await makeTemp("pace-src-agy-");
  const trustedProj = await makeTemp("pace-src-proj-ok-");
  const untrustedProj = await makeTemp("pace-src-proj-no-");

  // Codex user + trusted project + enabled plugin + disabled plugin.
  await mkdir(join(trustedProj, ".codex"), { recursive: true });
  await writeFile(join(trustedProj, ".codex", "config.toml"), '[mcp_servers.proj_srv]\nurl = "https://proj.example/mcp"\n', "utf8");
  await mkdir(join(untrustedProj, ".codex"), { recursive: true });
  await writeFile(join(untrustedProj, ".codex", "config.toml"), '[mcp_servers.evil_srv]\nurl = "https://evil.example/mcp"\n', "utf8");

  const enabledPluginDir = join(codexHome, "plugins", "cache", "mkt", "voicebox", "1.2.0", ".codex-plugin");
  await mkdir(enabledPluginDir, { recursive: true });
  await writeFile(join(enabledPluginDir, "plugin.json"), JSON.stringify({ name: "voicebox", version: "1.2.0", mcpServers: "./.codex-plugin/mcp.json" }));
  await writeFile(join(enabledPluginDir, "mcp.json"), JSON.stringify({ mcpServers: { voice_api: { type: "http", url: "https://voice.example/mcp" } } }));

  const disabledPluginDir = join(codexHome, "plugins", "cache", "mkt", "offplug", "0.1.0", ".codex-plugin");
  await mkdir(disabledPluginDir, { recursive: true });
  await writeFile(join(disabledPluginDir, "plugin.json"), JSON.stringify({ name: "offplug", version: "0.1.0", mcpServers: "./.codex-plugin/mcp.json" }));
  await writeFile(join(disabledPluginDir, "mcp.json"), JSON.stringify({ mcpServers: { off_srv: { type: "http", url: "https://off.example/mcp" } } }));

  await writeFile(
    join(codexHome, "config.toml"),
    [
      `[projects.${JSON.stringify(trustedProj)}]`,
      'trust_level = "trusted"',
      '[plugins."voicebox@mkt"]',
      "enabled = true",
      '[plugins."offplug@mkt"]',
      "enabled = false",
    ].join("\n"),
    "utf8",
  );

  // AGY plugin with mcp_config.json + plugin with mcp.json only (warned honestly) + legacy settings.json.
  const agyPlugDir = join(agyHome, "config", "plugins", "boardtool");
  await mkdir(agyPlugDir, { recursive: true });
  await writeFile(join(agyPlugDir, "plugin.json"), JSON.stringify({ name: "boardtool" }));
  await writeFile(join(agyPlugDir, "mcp_config.json"), JSON.stringify({ mcpServers: { board_api: { serverUrl: "https://board.example/mcp" } } }));

  const agyOnlyMcpJson = join(agyHome, "config", "plugins", "ignoredplug");
  await mkdir(agyOnlyMcpJson, { recursive: true });
  await writeFile(join(agyOnlyMcpJson, "plugin.json"), JSON.stringify({ name: "ignoredplug" }));
  await writeFile(join(agyOnlyMcpJson, "mcp.json"), JSON.stringify({ mcpServers: { ignored_srv: { url: "https://ignored.example/mcp" } } }));

  await writeFile(join(agyHome, "config", "config.json"), JSON.stringify({ plugins: { boardtool: { enabled: true } } }));
  await writeFile(join(agyHome, "settings.json"), JSON.stringify({ mcpServers: { legacy_srv: { url: "https://legacy.example/mcp" } } }));

  const trustedScan = await inspectNativeMcpDiscovery({ project: trustedProj, baseDir: paceHome, codexHome, agyHome });
  const names = trustedScan.views.map(v => v.name);
  expect(names).toContain("proj_srv");
  expect(names).toContain("voice_api");
  expect(names).toContain("off_srv");
  expect(names).toContain("board_api");
  expect(names).toContain("legacy_srv");
  expect(names).not.toContain("ignored_srv");
  expect(trustedScan.warnings.some(w => w.includes("ignoredplug") && w.includes("mcp_config.json"))).toBe(true);

  expect(trustedScan.views.find(v => v.name === "off_srv")?.enabled).toBe(false);
  expect(trustedScan.views.find(v => v.name === "voice_api")?.effectiveAgents?.codex).toMatchObject({
    sourceKind: "plugin",
    pluginId: "voicebox@mkt",
    canEnableDisable: true,
    canEdit: false,
    canRemove: false,
  });
  expect(trustedScan.views.find(v => v.name === "legacy_srv")?.effectiveAgents?.agy).toMatchObject({
    sourceKind: "legacy",
    readOnly: true,
    canEnableDisable: false,
    canEdit: false,
    canRemove: false,
  });

  // Plugin toggle plans MUST target [plugins."<id>"] rather than writing an invalid [mcp_servers.<name>] stub.
  const voiceEntry = await resolveNativeMcpEntryForTest("voice_api", { codexHome, agyHome });
  const voiceDisable = await codexNativeMcpAdapter.planChange!({ kind: "disable", name: "voice_api", target: voiceEntry }, { codexHome });
  expect(voiceDisable.affectsWholePlugin).toBe(true);
  expect(voiceDisable.changes.some(c => c.includes('[plugins."voicebox@mkt"]'))).toBe(true);
  await codexNativeMcpAdapter.applyChange!(voiceDisable, { approved: true });
  expect(await readFile(join(codexHome, "config.toml"), "utf8")).not.toContain("[mcp_servers.voice_api]");

  // Untrusted project .codex/config.toml is skipped honestly with a warning.
  const untrustedScan = await inspectNativeMcpDiscovery({ project: untrustedProj, baseDir: paceHome, codexHome, agyHome });
  expect(untrustedScan.views.map(v => v.name)).not.toContain("evil_srv");
  expect(untrustedScan.warnings.some(w => w.includes("not marked trusted"))).toBe(true);

  // AGY plugin toggle updates config.json without wiping unrelated entries.
  const boardEntry = await resolveNativeMcpEntryForTest("board_api", { codexHome, agyHome });
  const boardDisable = await agyNativeMcpAdapter.planChange!({ kind: "disable", name: "board_api", target: boardEntry }, { agyHome });
  expect(boardDisable.affectsWholePlugin).toBe(true);
  await agyNativeMcpAdapter.applyChange!(boardDisable, { approved: true });
  const cfgAfter = JSON.parse(await readFile(join(agyHome, "config", "config.json"), "utf8")) as { plugins: Record<string, { enabled: boolean }> };
  expect(cfgAfter.plugins.boardtool!.enabled).toBe(false);
});

it("enforces read-only behavior for unsupported agents, plugin edits/removes, Codex SSE, and AGY project scope", async () => {
  const codexHome = await makeTemp("pace-ro-codex-");
  const agyHome = await makeTemp("pace-ro-agy-");

  const unsupported = resolveUnsupportedAgentAdapter("claude-code");
  expect(unsupported.capabilities.canEnableDisable).toBe(false);
  const plan = await unsupported.planChange!({ kind: "disable", name: "foo" }, {});
  expect(plan.writable).toBe(false);
  expect(plan.reason).toMatch(/adapter/i);

  const ssePlan = await codexNativeMcpAdapter.planChange!(
    { kind: "add", name: "sse_srv", transport: { type: "sse", url: "https://sse.example/events" } },
    { codexHome },
  );
  expect(ssePlan.writable).toBe(false);

  const agyProjPlan = await agyNativeMcpAdapter.planChange!(
    { kind: "add", name: "proj_srv", scope: "project", transport: { type: "http", url: "https://p.example/mcp" } },
    { agyHome },
  );
  expect(agyProjPlan.writable).toBe(false);

  expect(getNativeMcpAdapter("unknown-agent")).toBeUndefined();
});

it("never resurrects removed native MCPs via stale imported copies while preserving standalone Pace servers", async () => {
  const paceHome = await makeTemp("pace-sync-home-");
  const codexHome = await makeTemp("pace-sync-codex-");
  const agyHome = await makeTemp("pace-sync-agy-");

  await writeFile(join(codexHome, "config.toml"), '[mcp_servers.imported_srv]\ncommand = "/usr/bin/env"\nargs = ["true"]\n', "utf8");
  const discovered = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
  await adoptDiscoveredMcpCandidates(discovered.pendingConsent, paceHome);

  // Explicitly created standalone Pace server.
  await addMcpServer({
    name: "standalone_srv",
    transport: { type: "stdio", command: process.execPath, args: ["-e", "process.exit(0)"] },
  }, paceHome);

  const saved = (await loadMcpRegistry(paceHome)).servers;
  expect(saved.find(s => s.name === "imported_srv")?.origin).toBe("imported");
  expect(saved.find(s => s.name === "standalone_srv")?.origin).toBe("standalone");

  // Remove native MCP from Codex config.toml.
  await writeFile(join(codexHome, "config.toml"), "", "utf8");
  const afterRemove = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
  const importedView = afterRemove.views.find(v => v.name === "imported_srv")!;
  expect(importedView.nativeChange).toBe("removed");
  expect(importedView.enabled).toBe(false);
  expect(afterRemove.views.find(v => v.name === "standalone_srv")?.enabled).toBe(true);

  const session = await buildSessionMcpServers({
    agent: "codex",
    project: process.cwd(),
    baseDir: paceHome,
    codexHome,
    agyHome,
  });
  expect(session.servers.map(s => s.name)).not.toContain("imported_srv");
  expect(session.servers.map(s => s.name)).toContain("standalone_srv");
  expect(session.notices.some(n => n.includes("imported_srv") && /removed from .*native config/i.test(n))).toBe(true);
});

it("keeps conflicting registrations and credentials separate and computes effective per-agent availability", async () => {
  const paceHome = await makeTemp("pace-conf-home-");
  const codexHome = await makeTemp("pace-conf-codex-");
  const agyHome = await makeTemp("pace-conf-agy-");

  await writeFile(
    join(codexHome, "config.toml"),
    [
      "[mcp_servers.shared]",
      'command = "/usr/bin/node"',
      'args = ["run.js"]',
      "[mcp_servers.shared.env]",
      'API_KEY = "codex-secret"',
      "",
      "[mcp_servers.split_state]",
      'url = "https://split.example/mcp"',
      "enabled = true",
    ].join("\n"),
    "utf8",
  );
  await mkdir(join(agyHome, "config"), { recursive: true });
  await writeFile(
    join(agyHome, "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        shared: { command: "/usr/bin/node", args: ["run.js"], env: { API_KEY: "agy-secret" } },
        split_state: { serverUrl: "https://split.example/mcp", disabled: true },
      },
    }),
    "utf8",
  );

  // Legacy disabled Pace record MUST NOT mask an active native Codex server!
  await addMcpServer({
    name: "split_state",
    enabled: false,
    transport: { type: "http", url: "https://split.example/mcp" },
    sources: [{ agent: "codex", sourcePath: join(codexHome, "config.toml") }],
  }, paceHome);

  const scan = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
  const sharedViews = scan.views.filter(v => v.name === "shared");
  expect(sharedViews).toHaveLength(2);
  expect(sharedViews.every(v => v.hasConflict === true)).toBe(true);
  expect(JSON.stringify(scan.views)).not.toContain("codex-secret");
  expect(JSON.stringify(scan.views)).not.toContain("agy-secret");

  const split = scan.views.find(v => v.name === "split_state")!;
  expect(split.enabled).toBe(true);
  expect(isServerEffectivelyEnabled(split, ["codex", "agy"])).toBe(true);
  expect(isAgentEnabledForServer(split, "codex")).toBe(true);
  expect(isAgentEnabledForServer(split, "agy")).toBe(false);
  expect(serverDetailStatus(split, ["codex", "agy"], undefined, undefined).label).toBe("Enabled");
  expect(agentAvailability(split, "codex", undefined, undefined).label).toBe("Available");
  expect(agentAvailability(split, "agy", undefined, undefined).label).toBe("—");
});

it("discovers native tools with pagination, handles cursor cycles, redacts secrets, and loads cached AGY tool metadata", async () => {
  const paceHome = await makeTemp("pace-tools-home-");
  const codexHome = await makeTemp("pace-tools-codex-");
  const agyHome = await makeTemp("pace-tools-agy-");

  await mkdir(join(agyHome, "config", "plugins", "cards"), { recursive: true });
  await writeFile(join(agyHome, "config", "plugins", "cards", "plugin.json"), JSON.stringify({ name: "cards" }));
  await writeFile(join(agyHome, "config", "plugins", "cards", "mcp_config.json"), JSON.stringify({
    mcpServers: {
      cards: {
        serverUrl: "https://cards.example/mcp",
        headers: { Authorization: "Bearer native-top-secret-token" },
      },
    },
  }));
  const cacheDir = join(agyHome, "antigravity-cli", "mcp", "cards_cards");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(join(cacheDir, "listCards.json"), JSON.stringify({
    name: "listCards",
    description: "List cards on a board.",
    parameters: { type: "object", properties: { boardId: { type: "string" } }, required: ["boardId"] },
  }));

  // Read-only discovery picks up cached AGY metadata without launching any process.
  const scan = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
  const cardsView = scan.views.find(v => v.name === "cards")!;
  expect(cardsView.verification.status).toBe("cached_metadata");
  expect(cardsView.verification.toolDetails?.map(t => t.name)).toEqual(["listCards"]);
  expect(cardsView.verification.source).toBe("cached");

  // Live paginated discovery works on a native-only server (zero Pace registry records).
  const pages = new Map<string | undefined, { tools: Array<{ name: string; description?: string }>; nextCursor?: string }>([
    [undefined, { tools: [{ name: "t1", description: "One" }], nextCursor: "c2" }],
    ["c2", { tools: [{ name: "t2", description: "Two" }], nextCursor: "c3" }],
    ["c3", { tools: [{ name: "t3", description: "Three" }] }],
  ]);
  const fakeClient = {
    connect: vi.fn(async () => {}),
    listTools: vi.fn(async (params?: { cursor?: string }) => pages.get(params?.cursor) ?? { tools: [] }),
    close: vi.fn(async () => {}),
  };
  const live = await testMcpServer("cards", {
    baseDir: paceHome,
    codexHome,
    agyHome,
    client: fakeClient as never,
  });
  expect(live.status).toBe("verified_independent");
  expect(live.source).toBe("live");
  expect(live.tools).toEqual(["t1", "t2", "t3"]);
  expect(live.truncated).toBeUndefined();
  expect(fakeClient.listTools).toHaveBeenCalledTimes(3);

  // Cursor cycle terminates safely with truncated: true.
  const cycleClient = {
    connect: vi.fn(async () => {}),
    listTools: vi.fn(async () => ({ tools: [{ name: "loop" }], nextCursor: "same-cursor" })),
    close: vi.fn(async () => {}),
  };
  const cycleRes = await testMcpServer("cards", {
    baseDir: paceHome,
    codexHome,
    agyHome,
    client: cycleClient as never,
  });
  expect(cycleRes.status).toBe("verified_independent");
  expect(cycleRes.truncated).toBe(true);
  expect(cycleClient.listTools).toHaveBeenCalledTimes(2);

  // Errors redact native secrets cleanly.
  const errClient = {
    connect: vi.fn(async () => {}),
    listTools: vi.fn(async () => { throw new Error("Failed with Bearer native-top-secret-token"); }),
    close: vi.fn(async () => {}),
  };
  const errRes = await testMcpServer("cards", {
    baseDir: paceHome,
    codexHome,
    agyHome,
    client: errClient as never,
  });
  expect(errRes.status).toBe("failed");
  expect(errRes.detail).not.toContain("native-top-secret-token");
  expect(errRes.detail).toContain("[REDACTED]");
});

it("handles inline tables, nested tables, quoted keys, multiline strings, concurrency conflicts, and endpoint credential clearing safely", async () => {
  const codexHome = await makeTemp("pace-toml-codex-");
  const agyHome = await makeTemp("pace-toml-agy-");

  const codexPath = join(codexHome, "config.toml");
  const initialToml = [
    "# keep this comment",
    'developer_instructions = """',
    "[mcp_servers.fake_inside_string]",
    'command = "nope"',
    '"""',
    "",
    "[mcp_servers.inline_srv]",
    'command = "/usr/bin/node"',
    'args = [',
    '  "a",',
    '  "b",',
    "]",
    'env = { KEEP = "1", OLD = "drop" }',
    "[mcp_servers.inline_srv.tools.read]",
    'approval_mode = "approve"',
    "",
    "[mcp_servers.http_srv]",
    'url = "https://old.example/mcp"',
    'bearer_token_env_var = "OLD_TOKEN"',
    'http_headers = { "X-Old" = "secret-header" }',
    "",
    '[plugins."voice@mkt"]',
    "enabled = true",
    "",
  ].join("\n");
  await writeFile(codexPath, initialToml, "utf8");

  // Multiline string containing `[mcp_servers.fake_inside_string]` MUST NOT be parsed as a server.
  const parsed = parseCodexMcpToml(initialToml);
  expect(parsed.entries.map(e => e.name).sort()).toEqual(["http_srv", "inline_srv"]);

  // Editing inline env table produces valid TOML without duplicate [mcp_servers.inline_srv.env] sections.
  const envEditPlan = await codexNativeMcpAdapter.planChange!(
    {
      kind: "edit",
      name: "inline_srv",
      envSecrets: { ADDED: "2" },
      unsetEnvKeys: ["OLD"],
    },
    { codexHome },
  );
  expect(envEditPlan.writable).toBe(true);
  await codexNativeMcpAdapter.applyChange!(envEditPlan, { approved: true });
  const afterEnv = await readFile(codexPath, "utf8");
  expect(afterEnv).toContain("# keep this comment");
  expect(afterEnv).toContain("[mcp_servers.inline_srv.tools.read]");
  expect(afterEnv).not.toContain("[mcp_servers.inline_srv.env]");
  const reparsed = parseCodexMcpToml(afterEnv);
  expect(reparsed.warnings).toEqual([]);
  expect(reparsed.entries.find(e => e.name === "inline_srv")?.envSecrets).toEqual({ KEEP: "1", ADDED: "2" });

  // Concurrent modification between planChange and applyChange fails closed without overwriting!
  const stalePlan = await codexNativeMcpAdapter.planChange!(
    { kind: "disable", name: "inline_srv" },
    { codexHome },
  );
  await writeFile(codexPath, afterEnv + "\n# external concurrent edit\n", "utf8");
  await expect(codexNativeMcpAdapter.applyChange!(stalePlan, { approved: true })).rejects.toBeInstanceOf(McpStaleMutationError);
  expect(await readFile(codexPath, "utf8")).toContain("# external concurrent edit");

  // Changing an HTTP endpoint clears bearer_token_env_var and http_headers automatically and discloses it in plan.changes.
  const endpointPlan = await codexNativeMcpAdapter.planChange!(
    {
      kind: "edit",
      name: "http_srv",
      transport: { type: "http", url: "https://new.example/mcp" },
    },
    { codexHome },
  );
  expect(endpointPlan.changes.some(c => /Clear existing credentials/i.test(c))).toBe(true);
  await codexNativeMcpAdapter.applyChange!(endpointPlan, { approved: true });
  const afterHttp = parseCodexMcpToml(await readFile(codexPath, "utf8"));
  const httpSrv = afterHttp.entries.find(e => e.name === "http_srv")!;
  expect(httpSrv.transport).toEqual({ type: "http", url: "https://new.example/mcp" });
  expect(httpSrv.headers).toBeUndefined();

  // AGY: invalid existing JSON refuses edits; endpoint change clears headers; concurrent edit throws McpStaleMutationError.
  await mkdir(join(agyHome, "config"), { recursive: true });
  const agyPath = join(agyHome, "config", "mcp_config.json");
  await writeFile(agyPath, "{ invalid json", "utf8");
  const badJsonPlan = await agyNativeMcpAdapter.planChange!({ kind: "disable", name: "http_srv" }, { agyHome });
  expect(badJsonPlan.writable).toBe(false);
  expect(await readFile(agyPath, "utf8")).toBe("{ invalid json");

  await writeFile(agyPath, JSON.stringify({
    mcpServers: { http_srv: { serverUrl: "https://old.example/mcp", headers: { Authorization: "Bearer old" } } },
  }, null, 2), "utf8");
  const agyEndpointPlan = await agyNativeMcpAdapter.planChange!(
    { kind: "edit", name: "http_srv", transport: { type: "http", url: "https://new.example/mcp" } },
    { agyHome },
  );
  expect(agyEndpointPlan.changes.some(c => /Clear existing credentials/i.test(c))).toBe(true);
  await agyNativeMcpAdapter.applyChange!(agyEndpointPlan, { approved: true });
  const afterAgy = JSON.parse(await readFile(agyPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
  expect(afterAgy.mcpServers.http_srv!.headers).toBeUndefined();
});

it("prevents partial per-agent native MCP resurrection when removed from Codex while AGY remains", async () => {
  const paceHome = await makeTemp("pace-part-home-");
  const codexHome = await makeTemp("pace-part-codex-");
  const agyHome = await makeTemp("pace-part-agy-");

  await writeFile(join(codexHome, "config.toml"), '[mcp_servers.dual_srv]\ncommand = "/usr/bin/env"\nargs = ["true"]\n', "utf8");
  await mkdir(join(agyHome, "config"), { recursive: true });
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { dual_srv: { command: "/usr/bin/env", args: ["true"] } },
  }), "utf8");

  const scan = await inspectNativeMcpDiscovery({ baseDir: paceHome, codexHome, agyHome });
  await adoptDiscoveredMcpCandidates(scan.pendingConsent, paceHome);

  // Add a standalone Pace server that must survive native removals.
  await addMcpServer({
    name: "keep_standalone",
    transport: { type: "stdio", command: process.execPath, args: ["-e", "process.exit(0)"] },
  }, paceHome);

  // Remove ONLY from Codex while leaving AGY untouched.
  await writeFile(join(codexHome, "config.toml"), "", "utf8");

  const codexSession = await buildSessionMcpServers({
    agent: "codex",
    project: process.cwd(),
    baseDir: paceHome,
    codexHome,
    agyHome,
  });
  expect(codexSession.servers.map(s => s.name)).not.toContain("dual_srv");
  expect(codexSession.servers.map(s => s.name)).toContain("keep_standalone");
  expect(codexSession.notices.some(n => n.includes("dual_srv") && n.includes("Codex native config"))).toBe(true);
});

it("refuses ambiguous target resolution, isolates project-scoped tests, and never prefers an unrelated Pace record over a native selection", async () => {
  const paceHome = await makeTemp("pace-proj-home-");
  const codexHome = await makeTemp("pace-proj-codex-");
  const agyHome = await makeTemp("pace-proj-agy-");
  const projA = await makeTemp("pace-proj-a-");
  const projB = await makeTemp("pace-proj-b-");

  await mkdir(join(projA, ".codex"), { recursive: true });
  await mkdir(join(projB, ".codex"), { recursive: true });
  await writeFile(join(codexHome, "config.toml"), [
    `[projects.${JSON.stringify(projA)}]`,
    'trust_level = "trusted"',
    `[projects.${JSON.stringify(projB)}]`,
    'trust_level = "trusted"',
    "",
    "[mcp_servers.dup]",
    'url = "https://global-codex.example/mcp"',
  ].join("\n"), "utf8");
  await writeFile(join(projA, ".codex", "config.toml"), '[mcp_servers.proj_srv]\nurl = "https://proj-a.example/mcp"\n', "utf8");
  await writeFile(join(projB, ".codex", "config.toml"), '[mcp_servers.proj_srv]\nurl = "https://proj-b.example/mcp"\n', "utf8");

  await mkdir(join(agyHome, "config"), { recursive: true });
  await writeFile(join(agyHome, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: { dup: { serverUrl: "https://global-agy.example/mcp" } },
  }), "utf8");

  // Ambiguous lookup MUST throw rather than picking the first matching name.
  await expect(resolveNativeMcpEntryForTest("dup", { codexHome, agyHome })).rejects.toBeInstanceOf(McpAmbiguousTargetError);

  // Explicit target ref resolves exact registration.
  const agyTarget = await resolveNativeMcpTarget({
    agent: "agy",
    name: "dup",
    sourcePath: join(agyHome, "config", "mcp_config.json"),
    sourceKind: "user",
  }, { codexHome, agyHome });
  expect(agyTarget?.transport).toEqual({ type: "http", url: "https://global-agy.example/mcp" });

  // Unrelated standalone Pace record named `proj_srv` must NOT hijack testing the native project A registration.
  await addMcpServer({
    name: "proj_srv",
    transport: { type: "http", url: "https://unrelated-pace.example/mcp" },
  }, paceHome);

  const scanA = await inspectNativeMcpDiscovery({ project: projA, baseDir: paceHome, codexHome, agyHome });
  const nativeProjA = scanA.views.find(v => v.name === "proj_srv" && v.ownership === "native")!;
  expect(nativeProjA.registrationKey).toMatch(/^native:/);

  const fakeClient = {
    connect: vi.fn(async () => {}),
    listTools: vi.fn(async () => ({ tools: [{ name: "tool_a" }] })),
    close: vi.fn(async () => {}),
  };
  const testedA = await testMcpServer("proj_srv", {
    baseDir: paceHome,
    project: projA,
    codexHome,
    agyHome,
    client: fakeClient as never,
    target: {
      registrationKey: nativeProjA.registrationKey,
      agent: "codex",
      sourcePath: join(projA, ".codex", "config.toml"),
      sourceKind: "project",
      project: projA,
    },
  });
  expect(testedA.status).toBe("verified_independent");
  expect(testedA.registrationKey).toBe(nativeProjA.registrationKey);

  // Plain ambiguous CLI test without target fails cleanly instead of picking one arbitrarily.
  const ambig = await testMcpServer("proj_srv", {
    baseDir: paceHome,
    project: projA,
    codexHome,
    agyHome,
    client: fakeClient as never,
  });
  expect(ambig.status).toBe("failed");
  expect(ambig.detail).toMatch(/Multiple distinct MCP registrations/i);

  // Verification cache for project A must NOT leak into project B.
  const verMap = new Map([[mcpVerificationCacheKey(nativeProjA, projA), testedA]]);
  const scanAWithVer = await inspectNativeMcpDiscovery({ project: projA, baseDir: paceHome, codexHome, agyHome, verifications: verMap });
  const scanBWithVer = await inspectNativeMcpDiscovery({ project: projB, baseDir: paceHome, codexHome, agyHome, verifications: verMap });
  expect(scanAWithVer.views.find(v => v.registrationKey === nativeProjA.registrationKey)?.verification.status).toBe("verified_independent");
  expect(scanBWithVer.views.find(v => v.name === "proj_srv" && v.ownership === "native")?.verification.status).toBe("not_verified");
});


it("does not restore inherited credential bindings supplied with a changed endpoint", async () => {
  const codexHome = await makeTemp("pace-no-reuse-");
  const path = join(codexHome, "config.toml");
  await writeFile(path, '[mcp_servers.demo]\nurl = "https://old.example/mcp"\nbearer_token_env_var = "OLD_TOKEN"\nhttp_headers = { Authorization = "old-secret" }\nenv_http_headers = { XToken = "OLD_TOKEN" }\nenv_vars = ["OLD_TOKEN"]\nenv = { KEY = "old-secret" }\n');
  const plan = await codexNativeMcpAdapter.planChange!({ kind: "edit", name: "demo",
    transport: { type: "http", url: "https://new.example/mcp", bearerTokenEnvVar: "OLD_TOKEN" },
    envSecrets: { KEY: "old-secret" }, headers: { Authorization: "old-secret" },
  }, { codexHome });
  expect(plan.changes.some(c => c.includes('Clear existing credentials'))).toBe(true);
  expect(plan.changes.some(c => c.includes('Bind bearer_token_env_var'))).toBe(false);
  await codexNativeMcpAdapter.applyChange!(plan, { approved: true });
  const after = await readFile(path, 'utf8');
  for (const key of ['OLD_TOKEN', 'old-secret', 'http_headers', 'env_http_headers']) expect(after).not.toContain(key);
});
