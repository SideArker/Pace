import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMcpServer,
  clearMcpServerOAuth,
  getMcpServer,
  listMcpServerViews,
  listUnmigratedCodexViews,
  loadMcpCredentials,
  mcpCredentialsPath,
  mcpRegistryPath,
  migrateCodexMcpServers,
  parseCodexMcpToml,
  removeMcpServer,
  setMcpServerCredentials,
  updateMcpServer,
} from "../src/core/mcp/index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("manages Pace-owned MCP servers with literal args, secret separation, reserved-name guards, and capability checks", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-reg-"));
  dirs.push(base);

  // Reserved internal memory name is blocked.
  await expect(addMcpServer({
    name: "pace_memory",
    transport: { type: "http", url: "http://127.0.0.1:9999/mcp" },
  }, base)).rejects.toThrow(/reserved/i);

  // Invalid bearer env var name (secret value instead of env var) is blocked.
  await expect(addMcpServer({
    name: "bad-bearer",
    transport: { type: "http", url: "https://example.com/mcp", bearerTokenEnvVar: "sk-live-secret-123" },
  }, base)).rejects.toThrow(/env var name/i);

  const literal = 'space and "quotes" $(never-run); $HOME';
  await addMcpServer({
    name: "local-tool",
    transport: { type: "stdio", command: "/usr/bin/node", args: ["/tmp/server.mjs", literal] },
    envSecrets: { API_SECRET: "super-secret-value" },
  }, base);

  // Duplicate name is rejected.
  await expect(addMcpServer({
    name: "local-tool",
    transport: { type: "stdio", command: "/usr/bin/node", args: [] },
  }, base)).rejects.toThrow(/already exists/i);

  await addMcpServer({
    name: "remote-sse",
    transport: { type: "sse", url: "https://example.com/sse", bearerTokenEnvVar: "REMOTE_MCP_TOKEN" },
  }, base);

  // Secrets stay in 0600 credentials file and NEVER leak into mcp.json or public views.
  const registryText = await readFile(mcpRegistryPath(base), "utf8");
  expect(registryText).not.toContain("super-secret-value");
  expect(registryText).toContain("API_SECRET");
  if (process.platform !== "win32") {
    expect((await stat(mcpCredentialsPath(base))).mode & 0o777).toBe(0o600);
  }

  const views = await listMcpServerViews({ baseDir: base, env: { REMOTE_MCP_TOKEN: "tok" } });
  expect(JSON.stringify(views)).not.toContain("super-secret-value");
  const local = views.find(v => v.name === "local-tool")!;
  expect(local.transport).toEqual({ type: "stdio", command: "/usr/bin/node", args: ["/tmp/server.mjs", literal], envKeys: ["API_SECRET"] });
  expect(local.compatibility.codex.supported).toBe(true);
  expect(local.compatibility.agy.supported).toBe(true);
  expect(local.verification.status).toBe("not_verified");

  // SSE is honestly flagged unsupported for both Codex and AGY under default capabilities.
  const sse = views.find(v => v.name === "remote-sse")!;
  expect(sse.authStatus).toBe("env_configured");
  expect(sse.compatibility.codex.supported).toBe(false);
  expect(sse.compatibility.agy.supported).toBe(false);

  // OAuth token storage & clear lifecycle.
  await setMcpServerCredentials("remote-sse", { oauthTokens: { access_token: "oauth-secret", token_type: "Bearer" } }, base);
  const authedViews = await listMcpServerViews({ baseDir: base, env: {} });
  expect(authedViews.find(v => v.name === "remote-sse")?.authStatus).toBe("oauth_authenticated");
  expect(JSON.stringify(authedViews)).not.toContain("oauth-secret");
  expect(await clearMcpServerOAuth("remote-sse", base)).toBe(true);

  // Update & remove clean up credentials too.
  await updateMcpServer("local-tool", { enabled: false }, base);
  expect((await getMcpServer("local-tool", base))?.enabled).toBe(false);
  expect(await removeMcpServer("local-tool", base)).toBe(true);
  expect((await loadMcpCredentials(base)).credentials["local-tool"]).toBeUndefined();
});

it("migrates Codex config.toml MCP entries explicitly, non-destructively, and idempotently without copying foreign OAuth tokens", async () => {
  const base = await mkdtemp(join(tmpdir(), "pace-mcp-mig-"));
  const codexHome = await mkdtemp(join(tmpdir(), "pace-codex-home-"));
  dirs.push(base, codexHome);

  const originalToml = [
    'model = "gpt-6.1-sol"',
    "",
    "[mcp_servers.argent]",
    'command = "/usr/local/bin/argent"',
    'args = ["--stdio", "hello world"]',
    "[mcp_servers.argent.env]",
    'ARGENT_TOKEN = "from-toml-env"',
    "",
    "[mcp_servers.github]",
    'url = "https://api.githubcopilot.com/mcp"',
    'bearer_token_env_var = "GITHUB_MCP_TOKEN"',
    "",
    "[mcp_servers.oauth_only]",
    'url = "https://remote.example.com/mcp"',
    "",
    "[mcp_servers.pace_memory]",
    'url = "http://127.0.0.1:1234/mcp"',
    "",
  ].join("\n");
  const configPath = join(codexHome, "config.toml");
  await writeFile(configPath, originalToml, "utf8");

  // Pure parser skips reserved and keeps literal args.
  expect(parseCodexMcpToml(originalToml).entries.map(e => e.name).sort()).toEqual([
    "argent", "github", "oauth_only", "pace_memory",
  ]);

  // Unmigrated preview shows 3 read-only entries (excluding reserved pace_memory).
  const preview = await listUnmigratedCodexViews({ baseDir: base, codexHome });
  expect(preview.map(v => `${v.owner}:${v.name}`).sort()).toEqual([
    "codex-config:argent", "codex-config:github", "codex-config:oauth_only",
  ]);

  // Explicit migration imports 3 entries, skips reserved, flags oauth_only for re-auth.
  const first = await migrateCodexMcpServers({ baseDir: base, codexHome });
  expect(first.imported.sort()).toEqual(["argent", "github", "oauth_only"]);
  expect(first.skippedReserved).toEqual(["pace_memory"]);
  expect(first.needsReauth).toEqual(["oauth_only"]);

  // Second run is 100% idempotent (zero duplicates).
  const second = await migrateCodexMcpServers({ baseDir: base, codexHome });
  expect(second.imported).toEqual([]);
  expect(second.skippedExisting.sort()).toEqual(["argent", "github", "oauth_only"]);

  // Original Codex config.toml is completely untouched (non-destructive).
  expect(await readFile(configPath, "utf8")).toBe(originalToml);

  // Unmigrated preview is now empty; oauth_only truthfully reports auth_required.
  expect(await listUnmigratedCodexViews({ baseDir: base, codexHome })).toEqual([]);
  const views = await listMcpServerViews({ baseDir: base, env: { GITHUB_MCP_TOKEN: "ghp_test" } });
  expect(views.find(v => v.name === "github")?.authStatus).toBe("env_configured");
  expect(views.find(v => v.name === "oauth_only")?.authStatus).toBe("auth_required");
});
