import { accessSync, constants as fsConstants } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  DEFAULT_AGENT_MCP_CAPABILITIES,
  MCP_ENV_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  addMcpServer,
  clearMcpServerOAuth,
  getMcpServer,
  isTransportSupportedForAgent,
  listMcpServerViews,
  listUnmigratedCodexViews,
  loadMcpCredentials,
  loadMcpRegistry,
  migrateCodexMcpServers,
  removeMcpServer,
  serverAppliesToProject,
  setMcpServerCredentials,
  toMcpServerView,
  updateMcpServer,
  type McpAgentCapabilities,
  type McpCredentialRecord,
  type McpServerRecord,
  type McpServerScope,
  type McpServerView,
  type McpVerificationState,
} from "../core/mcp/index.js";
import { openLink } from "../core/system/links.js";
import type { AgentName } from "../shared/usage.js";

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a bare command via PATH into an absolute path (required by pinned codex-acp for stdio MCP). */
export function resolveMcpCommandPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed)) return isExecutable(trimmed) ? trimmed : undefined;
  const exts = process.platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, trimmed.endsWith(ext) ? trimmed : `${trimmed}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveHttpHeaders(
  record: McpServerRecord,
  credential: McpCredentialRecord | undefined,
  env: NodeJS.ProcessEnv,
): { headers: Record<string, string>; missingAuthNotice?: string } {
  if (record.transport.type === "stdio") return { headers: {} };
  const headers: Record<string, string> = { ...(credential?.headers ?? {}) };
  if (credential?.oauthTokens?.access_token) {
    headers.Authorization = `${credential.oauthTokens.token_type || "Bearer"} ${credential.oauthTokens.access_token}`;
    return { headers };
  }
  if (record.transport.bearerTokenEnvVar) {
    const token = env[record.transport.bearerTokenEnvVar]?.trim();
    if (!token) {
      return {
        headers,
        missingAuthNotice: `MCP server "${record.name}" requires environment variable ${record.transport.bearerTokenEnvVar}; skipped for this session.`,
      };
    }
    headers.Authorization = `Bearer ${token}`;
  } else if (record.requiresReauth) {
    return {
      headers,
      missingAuthNotice: `MCP server "${record.name}" requires Pace OAuth login (pace mcp login ${record.name}); skipped for this session.`,
    };
  }
  return { headers };
}

/**
 * Build ACP `McpServer[]` descriptors for `session/new`, `session/load`, and `reconcileSession()`.
 * Filters by enabled state, project scope, agent scope, negotiated `mcpCapabilities`, auth availability,
 * and prevents duplicates or shadowing of internal `pace_memory`.
 */
export async function buildSessionMcpServers(options: {
  agent: AgentName;
  capabilities?: McpAgentCapabilities;
  project: string;
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  reservedNames?: ReadonlySet<string>;
}): Promise<{ servers: McpServer[]; notices: string[] }> {
  const env = options.env ?? process.env;
  const reserved = new Set([...RESERVED_MCP_NAMES, ...(options.reservedNames ?? [])]);
  const [registry, creds] = await Promise.all([
    loadMcpRegistry(options.baseDir).catch(() => ({ schemaVersion: 1 as const, servers: [] as McpServerRecord[] })),
    loadMcpCredentials(options.baseDir).catch(() => ({ schemaVersion: 1 as const, credentials: {} as Record<string, McpCredentialRecord> })),
  ]);

  const servers: McpServer[] = [];
  const notices: string[] = [];
  const seen = new Set<string>();

  for (const record of registry.servers) {
    if (!record.enabled) continue;
    if (!serverAppliesToProject(record, options.project)) continue;
    if (record.agents?.length && !record.agents.includes(options.agent)) continue;
    const lower = record.name.toLowerCase();
    if (reserved.has(lower)) {
      notices.push(`MCP server "${record.name}" collides with a reserved internal server name; skipped.`);
      continue;
    }
    if (seen.has(lower)) {
      notices.push(`Duplicate MCP server "${record.name}" skipped.`);
      continue;
    }
    const compat = isTransportSupportedForAgent(record.transport.type, options.capabilities);
    if (!compat.supported) {
      notices.push(`MCP server "${record.name}" skipped for ${options.agent}: ${compat.reason}.`);
      continue;
    }
    const cred = creds.credentials[record.name];
    if (record.transport.type === "stdio") {
      const command = resolveMcpCommandPath(record.transport.command, env);
      if (!command) {
        notices.push(`MCP server "${record.name}" executable "${record.transport.command}" was not found; skipped.`);
        continue;
      }
      const envEntries = Object.entries(cred?.envSecrets ?? {}).map(([name, value]) => ({ name, value }));
      servers.push({
        name: record.name,
        command,
        args: [...record.transport.args],
        env: envEntries,
      });
      seen.add(lower);
      continue;
    }

    const { headers, missingAuthNotice } = resolveHttpHeaders(record, cred, env);
    if (missingAuthNotice) {
      notices.push(missingAuthNotice);
      continue;
    }
    const headerList = Object.entries(headers).map(([name, value]) => ({ name, value }));
    if (record.transport.type === "http") {
      servers.push({ type: "http", name: record.name, url: record.transport.url, headers: headerList });
      seen.add(lower);
    } else if (record.transport.type === "sse") {
      servers.push({ type: "sse", name: record.name, url: record.transport.url, headers: headerList });
      seen.add(lower);
    }
  }

  return { servers, notices };
}

/**
 * Independent MCP tool discovery and health check directly via `@modelcontextprotocol/sdk`.
 * Clearly labels results as `verified_independent` (not `verified_in_session`).
 */
export async function testMcpServer(
  name: string,
  options: { baseDir?: string; signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<McpVerificationState> {
  const checkedAt = new Date().toISOString();
  const record = await getMcpServer(name, options.baseDir);
  if (!record) return { status: "failed", detail: `MCP server "${name}" was not found.`, checkedAt };

  const creds = (await loadMcpCredentials(options.baseDir)).credentials[name];
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const client = new Client({ name: "pace-mcp-test", version: "1" });
  try {
    if (options.signal?.aborted) throw new Error("MCP operation cancelled.");
    if (record.transport.type === "stdio") {
      const command = resolveMcpCommandPath(record.transport.command, env) ?? record.transport.command;
      const inheritedEnv = Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );
      const transport = new StdioClientTransport({
        command,
        args: record.transport.args,
        env: { ...inheritedEnv, ...(creds?.envSecrets ?? {}) },
        stderr: "ignore",
      });
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error(options.signal?.aborted ? "MCP operation cancelled." : "MCP server test timed out.")), { once: true })),
      ]);
    } else {
      const { headers, missingAuthNotice } = resolveHttpHeaders(record, creds, env);
      if (missingAuthNotice) {
        return { status: "auth_required", detail: missingAuthNotice, checkedAt };
      }
      const url = new URL(record.transport.url);
      const transport = record.transport.type === "http"
        ? new StreamableHTTPClientTransport(url, { requestInit: { headers } })
        : new SSEClientTransport(url, { requestInit: { headers } });
      await Promise.race([
        client.connect(transport),
        new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error(options.signal?.aborted ? "MCP operation cancelled." : "MCP server test timed out.")), { once: true })),
      ]);
    }
    const listed = await Promise.race([
      client.listTools(),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error(options.signal?.aborted ? "MCP operation cancelled." : "MCP server test timed out.")), { once: true })),
    ]);
    const tools = listed.tools.map(t => t.name);
    return {
      status: "verified_independent",
      tools,
      detail: `Verified independently (${tools.length} tool${tools.length === 1 ? "" : "s"}). Not yet verified inside an agent session.`,
      checkedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.signal?.aborted || /cancelled/i.test(message)) {
      throw new Error("MCP operation cancelled.");
    }
    if (/\b401\b|\b403\b|unauthoriz|invalid_token|auth/i.test(message)) {
      return { status: "auth_required", detail: `Authentication required (${message.slice(0, 140)}).`, checkedAt };
    }
    return { status: "failed", detail: message.slice(0, 200), checkedAt };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}

/**
 * Cancellable OAuth 2.1 + PKCE login for Pace-managed HTTP/SSE MCP servers via `@modelcontextprotocol/sdk`.
 * Stores tokens strictly in `~/.pace/mcp-credentials.json` (0600) and never spawns native agent CLIs.
 */
export async function loginMcpServer(
  name: string,
  options: {
    baseDir?: string;
    signal?: AbortSignal;
    onOutput?: (text: string) => void;
    openBrowser?: boolean;
  } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  const record = await getMcpServer(name, options.baseDir);
  if (!record) throw new Error(`MCP server "${name}" was not found.`);
  if (record.transport.type === "stdio") {
    throw new Error(`MCP server "${name}" uses stdio and does not support OAuth login.`);
  }

  let savedClient: OAuthClientInformationMixed | undefined = (await loadMcpCredentials(options.baseDir)).credentials[name]?.oauthClient as OAuthClientInformationMixed | undefined;
  let savedTokens: OAuthTokens | undefined = (await loadMcpCredentials(options.baseDir)).credentials[name]?.oauthTokens as OAuthTokens | undefined;
  let codeVerifier = "";
  const expectedState = randomBytes(16).toString("hex");

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  void codePromise.catch(() => {});

  const callbackServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") { res.writeHead(404).end(); return; }
    const err = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");
    if (err) {
      res.writeHead(400, { "content-type": "text/plain" }).end("Authorization failed. You may close this tab.");
      rejectCode(new Error(`OAuth authorization failed: ${err}`));
      return;
    }
    if (!code || (state && state !== expectedState)) {
      res.writeHead(400, { "content-type": "text/plain" }).end("Invalid OAuth callback.");
      rejectCode(new Error("Invalid OAuth callback parameters."));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" }).end("Pace MCP authorization complete. You may close this tab.");
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    callbackServer.once("error", reject);
    callbackServer.listen(0, "127.0.0.1", resolve);
  });
  const addr = callbackServer.address();
  if (!addr || typeof addr === "string") {
    callbackServer.close();
    throw new Error("Could not bind localhost OAuth callback server.");
  }
  const redirectUrl = `http://127.0.0.1:${addr.port}/callback`;

  const abortCtrl = new AbortController();
  const onAbort = () => {
    abortCtrl.abort();
    rejectCode(new Error("MCP operation cancelled."));
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const fetchWithAbort: typeof fetch = (input, init) => {
    const combined = init?.signal ? AbortSignal.any([init.signal, abortCtrl.signal]) : abortCtrl.signal;
    return fetch(input, { ...init, signal: combined });
  };

  let authUrlShown = false;
  const provider: OAuthClientProvider = {
    get redirectUrl() { return redirectUrl; },
    get clientMetadata() {
      return {
        client_name: "Pace",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    state: () => expectedState,
    clientInformation: () => savedClient,
    saveClientInformation: async info => {
      savedClient = info;
      await setMcpServerCredentials(name, { oauthClient: info as unknown as Record<string, unknown> }, options.baseDir);
    },
    tokens: () => savedTokens,
    saveTokens: async tokens => {
      savedTokens = tokens;
      await setMcpServerCredentials(name, {
        oauthTokens: {
          access_token: tokens.access_token,
          token_type: tokens.token_type,
          ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
          ...(tokens.expires_in !== undefined ? { expires_in: tokens.expires_in } : {}),
          ...(tokens.scope ? { scope: tokens.scope } : {}),
          obtainedAt: Date.now(),
        },
      }, options.baseDir);
    },
    redirectToAuthorization: async url => {
      authUrlShown = true;
      options.onOutput?.(`Authenticate: ${url.toString()}\n`);
      if (options.openBrowser !== false) {
        await openLink(url.toString()).catch(() => {});
      }
    },
    saveCodeVerifier: value => { codeVerifier = value; },
    codeVerifier: () => codeVerifier,
  };

  try {
    const first = await auth(provider, { serverUrl: record.transport.url, fetchFn: fetchWithAbort });
    if (first === "REDIRECT") {
      if (!authUrlShown) options.onOutput?.("Waiting for OAuth browser callback…\n");
      const code = await codePromise;
      const second = await auth(provider, { serverUrl: record.transport.url, authorizationCode: code, fetchFn: fetchWithAbort });
      if (second !== "AUTHORIZED") throw new Error("OAuth authorization did not complete.");
    }
    if (record.requiresReauth) {
      await updateMcpServer(name, { requiresReauth: false }, options.baseDir);
    }
    return `Authenticated MCP server "${name}". Credentials saved securely in Pace.`;
  } catch (error) {
    if (options.signal?.aborted) throw new Error("MCP operation cancelled.");
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    callbackServer.closeAllConnections?.();
    await new Promise<void>(resolve => callbackServer.close(() => resolve()));
  }
}

export async function logoutMcpServer(name: string, baseDir?: string): Promise<string> {
  const record = await getMcpServer(name, baseDir);
  if (!record) throw new Error(`MCP server "${name}" was not found.`);
  const removed = await clearMcpServerOAuth(name, baseDir);
  return removed ? `Cleared Pace OAuth credentials for "${name}".` : `No stored Pace OAuth credentials for "${name}".`;
}

export async function listAllMcpViews(options: {
  project?: string;
  baseDir?: string;
  codexHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  includeUnmigratedCodex?: boolean;
} = {}): Promise<McpServerView[]> {
  const paceViews = await listMcpServerViews({
    baseDir: options.baseDir,
    project: options.project,
    capabilitiesByAgent: options.capabilitiesByAgent ?? DEFAULT_AGENT_MCP_CAPABILITIES,
    verifications: options.verifications,
  });
  if (options.includeUnmigratedCodex === false) return paceViews;
  const unmigrated = await listUnmigratedCodexViews({
    baseDir: options.baseDir,
    codexHome: options.codexHome,
    capabilitiesByAgent: options.capabilitiesByAgent ?? DEFAULT_AGENT_MCP_CAPABILITIES,
  });
  return [...paceViews, ...unmigrated];
}

export function formatMcpListText(views: readonly McpServerView[]): string {
  if (!views.length) return "No external MCP servers configured.";
  return views.map(v => {
    const endpoint = v.transport.type === "stdio"
      ? `${v.transport.command} ${v.transport.args.join(" ")}`.trim()
      : v.transport.url;
    const ownerTag = v.owner === "codex-config" ? "codex-config (unmigrated)" : `pace/${v.scope}`;
    const state = v.enabled ? "enabled" : "disabled";
    const compat = `codex:${v.compatibility.codex.supported ? "ok" : "no"} agy:${v.compatibility.agy.supported ? "ok" : "no"}`;
    return `${v.name} · ${v.transport.type} · ${state} · ${ownerTag} · auth:${v.authStatus} · ${compat} · ${endpoint}`;
  }).join("\n");
}

const MCP_HELP = `Manage external MCP servers (Pace-owned registry; shared across compatible ACP agents)

Usage:
  pace mcp [list [--json]]
  pace mcp get <name> [--json]
  pace mcp add <name> [--env KEY=VALUE ...] [--scope global|project] [--agent codex|agy ...] -- <command> [args...]
  pace mcp add <name> --url <http(s)-url> [--transport http|sse] [--bearer-token-env-var VAR] [--scope global|project] [--agent codex|agy ...]
  pace mcp edit <name> [--url <url>] [--command <cmd>] [--bearer-token-env-var VAR] [--enable|--disable]
  pace mcp enable <name> | disable <name>
  pace mcp remove <name>
  pace mcp test <name>
  pace mcp login <name> | logout <name>
  pace mcp migrate`;

const MCP_ADD_HELP = `Add an external MCP server to Pace's registry

Usage:
  pace mcp add <name> [--env KEY=VALUE ...] [--scope global|project] [--agent codex|agy ...] -- <command> [args...]
  pace mcp add <name> --url <http(s)-url> [--transport http|sse] [--bearer-token-env-var VAR] [--scope global|project] [--agent codex|agy ...]

Options:
  --url <url>                      Remote HTTP/SSE MCP endpoint URL
  --transport <http|sse>           Remote transport type (default: http)
  --bearer-token-env-var <VAR>     Environment variable name holding a Bearer token
  --env <KEY=VALUE>                Environment variable for a stdio server (stored in 0600 credentials)
  --scope <global|project>         Server scope (default: global)
  --agent <codex|agy>              Restrict server to specific agent(s) (repeatable)`;

function parseAddArgs(args: string[], project: string) {
  const name = args[0];
  if (!name || name.startsWith("-")) throw new Error("Missing server name. Run `pace mcp add --help`.");
  let url: string | undefined;
  let transportType: "http" | "sse" = "http";
  let bearerTokenEnvVar: string | undefined;
  let scope: McpServerScope = "global";
  const agents: AgentName[] = [];
  const envSecrets: Record<string, string> = {};
  let command: string | undefined;
  const commandArgs: string[] = [];

  for (let i = 1; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      command = args[i + 1];
      commandArgs.push(...args.slice(i + 2));
      break;
    }
    if (token === "--url") { url = args[++i]; continue; }
    if (token === "--transport") {
      const val = args[++i];
      if (val !== "http" && val !== "sse") throw new Error("Invalid --transport: use http or sse.");
      transportType = val; continue;
    }
    if (token === "--bearer-token-env-var") { bearerTokenEnvVar = args[++i]; continue; }
    if (token === "--scope") {
      const val = args[++i];
      if (val !== "global" && val !== "project") throw new Error("Invalid --scope: use global or project.");
      scope = val; continue;
    }
    if (token === "--agent") {
      const val = args[++i];
      if (val !== "codex" && val !== "agy") throw new Error("Invalid --agent: use codex or agy.");
      agents.push(val); continue;
    }
    if (token === "--env") {
      const pair = args[++i] ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0 || !MCP_ENV_NAME_PATTERN.test(pair.slice(0, eq))) {
        throw new Error("Invalid --env entry. Use NAME=value.");
      }
      envSecrets[pair.slice(0, eq)] = pair.slice(eq + 1);
      continue;
    }
    if (!url && !token.startsWith("-")) {
      command = token;
      commandArgs.push(...args.slice(i + 1));
      break;
    }
    throw new Error(`Unknown option: ${token}`);
  }

  if (url && command) throw new Error("Specify either --url (HTTP/SSE) or a stdio command, not both.");
  if (!url && !command) throw new Error("Specify either --url <url> or -- <command> [args...].");

  return {
    name,
    scope,
    ...(scope === "project" ? { projectPath: project } : {}),
    ...(agents.length ? { agents } : {}),
    transport: url
      ? ({ type: transportType, url, ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}) } as const)
      : ({ type: "stdio" as const, command: command!, args: commandArgs }),
    ...(Object.keys(envSecrets).length ? { envSecrets } : {}),
  };
}

/**
 * Execute a Pace-owned MCP subcommand without ever invoking native `codex mcp` or `agy mcp`.
 * Returns `{ code, stdout, stderr }` so both CLI (`pace mcp`) and TUI (`McpManager`) share one engine.
 */
export async function executePaceMcpCommand(
  args: string[],
  project = process.cwd(),
  options: { baseDir?: string; codexHome?: string; signal?: AbortSignal; onOutput?: (text: string) => void; openBrowser?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const sub = args[0] ?? "list";
  const rest = args.slice(1);
  if (sub === "--help" || sub === "-h" || sub === "help") {
    return { code: 0, stdout: MCP_HELP, stderr: "" };
  }
  try {
    if (sub === "list") {
      const json = rest.includes("--json");
      const views = await listAllMcpViews({ project, baseDir: options.baseDir, codexHome: options.codexHome });
      const out = json ? JSON.stringify(views, null, 2) : formatMcpListText(views);
      return { code: 0, stdout: out, stderr: "" };
    }
    if (sub === "get") {
      const name = rest.find(a => !a.startsWith("-"));
      const json = rest.includes("--json");
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp get <name> [--json]" };
      const record = await getMcpServer(name, options.baseDir);
      if (!record) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
      const creds = (await loadMcpCredentials(options.baseDir)).credentials[name];
      const view = toMcpServerView(record, { credential: creds });
      return { code: 0, stdout: json ? JSON.stringify(view, null, 2) : formatMcpListText([view]), stderr: "" };
    }
    if (sub === "add") {
      if (rest.includes("--help") || rest.includes("-h")) return { code: 0, stdout: MCP_ADD_HELP, stderr: "" };
      const parsed = parseAddArgs(rest, project);
      const saved = await addMcpServer(parsed, options.baseDir);
      const msg = `Added Pace MCP server "${saved.name}" (${saved.transport.type}).`;
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "edit") {
      const name = rest[0];
      if (!name || name.startsWith("-")) return { code: 2, stdout: "", stderr: "Usage: pace mcp edit <name> [--url ... | --command ... | --bearer-token-env-var ... | --enable | --disable]" };
      const existing = await getMcpServer(name, options.baseDir);
      if (!existing) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
      let enabled: boolean | undefined;
      let nextTransport = structuredClone(existing.transport);
      for (let i = 1; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === "--enable") enabled = true;
        else if (tok === "--disable") enabled = false;
        else if (tok === "--url" && nextTransport.type !== "stdio") nextTransport = { ...nextTransport, url: rest[++i] ?? "" };
        else if (tok === "--bearer-token-env-var" && nextTransport.type !== "stdio") nextTransport = { ...nextTransport, bearerTokenEnvVar: rest[++i] || undefined };
        else if (tok === "--command" && nextTransport.type === "stdio") nextTransport = { ...nextTransport, command: rest[++i] ?? "" };
        else throw new Error(`Unsupported edit option for ${nextTransport.type} server: ${tok}`);
      }
      await updateMcpServer(name, { ...(enabled !== undefined ? { enabled } : {}), transport: nextTransport }, options.baseDir);
      const msg = `Updated Pace MCP server "${name}".`;
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "enable" || sub === "disable") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: `Usage: pace mcp ${sub} <name>` };
      await updateMcpServer(name, { enabled: sub === "enable" }, options.baseDir);
      const msg = `${sub === "enable" ? "Enabled" : "Disabled"} Pace MCP server "${name}".`;
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "remove") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp remove <name>" };
      const removed = await removeMcpServer(name, options.baseDir);
      if (!removed) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
      const msg = `Removed Pace MCP server "${name}".`;
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "test") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp test <name>" };
      const res = await testMcpServer(name, { baseDir: options.baseDir, signal: options.signal });
      const msg = res.status === "verified_independent"
        ? `${name}: ${res.detail}${res.tools?.length ? ` Tools: ${res.tools.join(", ")}` : ""}`
        : `${name}: ${res.status} — ${res.detail ?? "Check server configuration."}`;
      options.onOutput?.(msg + "\n");
      return { code: res.status === "verified_independent" ? 0 : 1, stdout: res.status === "verified_independent" ? msg : "", stderr: res.status === "verified_independent" ? "" : msg };
    }
    if (sub === "login") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp login <name>" };
      const msg = await loginMcpServer(name, options);
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "logout") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp logout <name>" };
      const msg = await logoutMcpServer(name, options.baseDir);
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "migrate") {
      const res = await migrateCodexMcpServers({ baseDir: options.baseDir, codexHome: options.codexHome });
      const lines = [
        `Scanned ${res.sourcePath} (${res.found} server${res.found === 1 ? "" : "s"} found; source file preserved unchanged).`,
        res.imported.length ? `Imported: ${res.imported.join(", ")}` : "Imported: none",
        ...(res.skippedExisting.length ? [`Already in Pace: ${res.skippedExisting.join(", ")}`] : []),
        ...(res.skippedReserved.length ? [`Skipped reserved: ${res.skippedReserved.join(", ")}`] : []),
        ...(res.needsReauth.length ? [`Needs OAuth login if auth is required: ${res.needsReauth.join(", ")} (run pace mcp login <name>)`] : []),
        ...res.warnings,
      ];
      const msg = lines.join("\n");
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    return { code: 2, stdout: "", stderr: `unrecognized subcommand '${sub}'. Run 'pace mcp --help' for usage.` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { code: 1, stdout: "", stderr: msg };
  }
}

export async function runPaceMcpCli(args: string[], project = process.cwd()): Promise<number> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    const res = await executePaceMcpCommand(args, project, {
      signal: controller.signal,
      onOutput: text => { process.stdout.write(text); },
    });
    // Avoid duplicating output already streamed via onOutput for interactive commands.
    if (res.stdout && !["add", "edit", "enable", "disable", "remove", "test", "login", "logout", "migrate"].includes(args[0] ?? "list")) {
      console.log(res.stdout);
    }
    if (res.stderr) console.error(res.stderr);
    return res.code;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
