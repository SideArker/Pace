import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import type {
  McpAgentCapabilities,
  McpAgentCompatibility,
  McpAuthStatus,
  McpCredentialRecord,
  McpCredentialsFile,
  McpRegistryFile,
  McpServerRecord,
  McpServerScope,
  McpServerView,
  McpTransportConfig,
  McpVerificationState,
} from "./types.js";

export const MCP_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const MCP_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Reserved for Pace's attempt-scoped internal memory MCP; external servers may never shadow it. */
export const RESERVED_MCP_NAMES = new Set(["pace_memory"]);

export const DEFAULT_AGENT_MCP_CAPABILITIES: Record<AgentName, McpAgentCapabilities> = {
  codex: { http: true, sse: false, acp: true },
  agy: { http: true, sse: false, acp: false },
};

export function mcpBaseDir(baseDir?: string): string {
  return baseDir ?? process.env.PACE_HOME ?? join(homedir(), ".pace");
}

export function mcpRegistryPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), "mcp.json");
}

export function mcpCredentialsPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), "mcp-credentials.json");
}

async function writeAtomicSecure(filePath: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  await chmod(temp, mode).catch(() => {});
  await rename(temp, filePath);
  await chmod(filePath, mode).catch(() => {});
}

export function validateMcpServerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || !MCP_NAME_PATTERN.test(trimmed)) {
    throw new Error("Server name must contain only letters, numbers, hyphens, or underscores.");
  }
  if (RESERVED_MCP_NAMES.has(trimmed.toLowerCase())) {
    throw new Error(`"${trimmed}" is reserved for Pace's internal memory MCP server.`);
  }
  return trimmed;
}

export function validateMcpTransport(transport: McpTransportConfig): McpTransportConfig {
  if (transport.type === "stdio") {
    const command = transport.command.trim();
    if (!command) throw new Error("Enter an executable command for a stdio MCP server.");
    const args = (transport.args ?? []).map(a => String(a));
    const envKeys = [...new Set((transport.envKeys ?? []).filter(k => MCP_ENV_NAME_PATTERN.test(k)))].sort();
    return {
      type: "stdio",
      command,
      args,
      ...(envKeys.length ? { envKeys } : {}),
    };
  }
  if (transport.type === "http" || transport.type === "sse") {
    const url = transport.url.trim();
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("Enter a valid http:// or https:// URL."); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Enter a valid http:// or https:// URL.");
    }
    const bearer = transport.bearerTokenEnvVar?.trim() || undefined;
    if (bearer && !MCP_ENV_NAME_PATTERN.test(bearer)) {
      throw new Error("Bearer token environment variable must be a valid env var name (e.g. MY_MCP_TOKEN), not the token value.");
    }
    const headerNames = [...new Set((transport.headerNames ?? []).map(h => h.trim()).filter(Boolean))].sort();
    return {
      type: transport.type,
      url,
      ...(bearer ? { bearerTokenEnvVar: bearer } : {}),
      ...(headerNames.length ? { headerNames } : {}),
    };
  }
  throw new Error(`Unsupported MCP transport: ${String((transport as { type?: unknown }).type)}`);
}

export async function loadMcpRegistry(baseDir?: string): Promise<McpRegistryFile> {
  const filePath = mcpRegistryPath(baseDir);
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<McpRegistryFile>;
    if (raw.schemaVersion !== 1 || !Array.isArray(raw.servers)) {
      throw new Error(`Invalid Pace MCP registry format in ${filePath}`);
    }
    return { schemaVersion: 1, servers: raw.servers };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemaVersion: 1, servers: [] };
    }
    throw error;
  }
}

export async function saveMcpRegistry(registry: McpRegistryFile, baseDir?: string): Promise<void> {
  await writeAtomicSecure(mcpRegistryPath(baseDir), registry, 0o600);
}

export async function loadMcpCredentials(baseDir?: string): Promise<McpCredentialsFile> {
  const filePath = mcpCredentialsPath(baseDir);
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<McpCredentialsFile>;
    if (raw.schemaVersion !== 1 || !raw.credentials || typeof raw.credentials !== "object") {
      throw new Error(`Invalid Pace MCP credentials format in ${filePath}`);
    }
    return { schemaVersion: 1, credentials: raw.credentials };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { schemaVersion: 1, credentials: {} };
    }
    throw error;
  }
}

export async function saveMcpCredentials(creds: McpCredentialsFile, baseDir?: string): Promise<void> {
  await writeAtomicSecure(mcpCredentialsPath(baseDir), creds, 0o600);
}

export function isTransportSupportedForAgent(
  transport: McpTransportConfig["type"],
  capabilities: McpAgentCapabilities | undefined,
): McpAgentCompatibility {
  if (transport === "stdio") return { supported: true };
  if (transport === "http") {
    return capabilities?.http
      ? { supported: true }
      : { supported: false, reason: "Agent does not advertise ACP HTTP MCP support" };
  }
  if (transport === "sse") {
    return capabilities?.sse
      ? { supported: true }
      : { supported: false, reason: "Agent does not advertise ACP SSE MCP support" };
  }
  return { supported: false, reason: `Unsupported transport: ${transport}` };
}

export function mcpCompatibilityForAgents(
  transport: McpTransportConfig["type"],
  agents?: readonly AgentName[],
  capabilitiesByAgent: Partial<Record<AgentName, McpAgentCapabilities>> = DEFAULT_AGENT_MCP_CAPABILITIES,
): Record<AgentName, McpAgentCompatibility> {
  const result = {} as Record<AgentName, McpAgentCompatibility>;
  for (const agent of ["codex", "agy"] as const) {
    if (agents?.length && !agents.includes(agent)) {
      result[agent] = { supported: false, reason: `Scoped to ${agents.join(", ")} only` };
      continue;
    }
    result[agent] = isTransportSupportedForAgent(transport, capabilitiesByAgent[agent] ?? DEFAULT_AGENT_MCP_CAPABILITIES[agent]);
  }
  return result;
}

export function computeMcpAuthStatus(
  record: Pick<McpServerRecord, "transport" | "requiresReauth">,
  credential?: McpCredentialRecord,
  env: NodeJS.ProcessEnv = process.env,
): McpAuthStatus {
  if (record.transport.type === "stdio") return "not_required";
  if (credential?.oauthTokens?.access_token) return "oauth_authenticated";
  if (record.transport.bearerTokenEnvVar) {
    return env[record.transport.bearerTokenEnvVar]?.trim() ? "env_configured" : "env_missing";
  }
  if (record.requiresReauth) return "auth_required";
  return "not_required";
}

export function toMcpServerView(
  record: McpServerRecord,
  options: {
    credential?: McpCredentialRecord;
    verification?: McpVerificationState;
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    env?: NodeJS.ProcessEnv;
  } = {},
): McpServerView {
  return {
    name: record.name,
    enabled: record.enabled,
    owner: "pace",
    scope: record.scope,
    ...(record.projectPath ? { projectPath: record.projectPath } : {}),
    ...(record.agents?.length ? { agents: [...record.agents] } : {}),
    transport: structuredClone(record.transport),
    authStatus: computeMcpAuthStatus(record, options.credential, options.env),
    verification: options.verification ?? { status: "not_verified" },
    ...(record.migratedFrom ? { migratedFrom: record.migratedFrom } : {}),
    compatibility: mcpCompatibilityForAgents(record.transport.type, record.agents, options.capabilitiesByAgent),
  };
}

export function serverAppliesToProject(record: McpServerRecord, project?: string): boolean {
  if (record.scope === "global") return true;
  if (!record.projectPath || !project) return false;
  return resolve(record.projectPath) === resolve(project);
}

export async function addMcpServer(input: {
  name: string;
  transport: McpTransportConfig;
  scope?: McpServerScope;
  projectPath?: string;
  agents?: AgentName[];
  enabled?: boolean;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  migratedFrom?: "codex";
  requiresReauth?: boolean;
}, baseDir?: string): Promise<McpServerRecord> {
  const name = validateMcpServerName(input.name);
  const envSecrets = input.envSecrets ? Object.fromEntries(Object.entries(input.envSecrets).filter(([k]) => MCP_ENV_NAME_PATTERN.test(k))) : undefined;
  const headers = input.headers ? Object.fromEntries(Object.entries(input.headers).filter(([k]) => k.trim().length > 0)) : undefined;
  const transport = validateMcpTransport(
    input.transport.type === "stdio"
      ? { ...input.transport, envKeys: [...new Set([...(input.transport.envKeys ?? []), ...Object.keys(envSecrets ?? {})])] }
      : { ...input.transport, headerNames: [...new Set([...(input.transport.headerNames ?? []), ...Object.keys(headers ?? {})])] },
  );
  const registry = await loadMcpRegistry(baseDir);
  if (registry.servers.some(item => item.name === name)) {
    throw new Error(`MCP server "${name}" already exists. Choose a different name or edit the existing entry.`);
  }
  const now = new Date().toISOString();
  const scope: McpServerScope = input.scope ?? "global";
  const record: McpServerRecord = {
    name,
    enabled: input.enabled ?? true,
    scope,
    ...(scope === "project" && input.projectPath ? { projectPath: resolve(input.projectPath) } : {}),
    ...(input.agents?.length ? { agents: [...new Set(input.agents)] } : {}),
    transport,
    ...(input.migratedFrom ? { migratedFrom: input.migratedFrom } : {}),
    ...(input.requiresReauth ? { requiresReauth: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  registry.servers.push(record);
  await saveMcpRegistry(registry, baseDir);
  if ((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length)) {
    const creds = await loadMcpCredentials(baseDir);
    creds.credentials[name] = {
      ...creds.credentials[name],
      ...(envSecrets && Object.keys(envSecrets).length ? { envSecrets } : {}),
      ...(headers && Object.keys(headers).length ? { headers } : {}),
    };
    await saveMcpCredentials(creds, baseDir);
  }
  return record;
}

export async function updateMcpServer(
  name: string,
  patch: {
    enabled?: boolean;
    scope?: McpServerScope;
    projectPath?: string;
    agents?: AgentName[] | null;
    transport?: McpTransportConfig;
    envSecrets?: Record<string, string>;
    headers?: Record<string, string>;
    requiresReauth?: boolean;
  },
  baseDir?: string,
): Promise<McpServerRecord> {
  const registry = await loadMcpRegistry(baseDir);
  const idx = registry.servers.findIndex(item => item.name === name);
  if (idx < 0) throw new Error(`MCP server "${name}" was not found.`);
  const existing = registry.servers[idx]!;
  const nextScope = patch.scope ?? existing.scope;
  let nextTransport = patch.transport ? validateMcpTransport(patch.transport) : existing.transport;
  if (patch.envSecrets && nextTransport.type === "stdio") {
    const keys = [...new Set([...(nextTransport.envKeys ?? []), ...Object.keys(patch.envSecrets).filter(k => MCP_ENV_NAME_PATTERN.test(k))])].sort();
    nextTransport = { ...nextTransport, ...(keys.length ? { envKeys: keys } : {}) };
  }
  if (patch.headers && nextTransport.type !== "stdio") {
    const names = [...new Set([...(nextTransport.headerNames ?? []), ...Object.keys(patch.headers)])].sort();
    nextTransport = { ...nextTransport, ...(names.length ? { headerNames: names } : {}) };
  }
  const updated: McpServerRecord = {
    ...existing,
    enabled: patch.enabled ?? existing.enabled,
    scope: nextScope,
    ...(nextScope === "project" ? { projectPath: resolve(patch.projectPath ?? existing.projectPath ?? process.cwd()) } : { projectPath: undefined }),
    ...(patch.agents === null ? { agents: undefined } : patch.agents ? { agents: [...new Set(patch.agents)] } : {}),
    transport: nextTransport,
    ...(patch.requiresReauth !== undefined ? { requiresReauth: patch.requiresReauth || undefined } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (updated.scope === "global") delete updated.projectPath;
  if (!updated.agents?.length) delete updated.agents;
  if (!updated.requiresReauth) delete updated.requiresReauth;

  registry.servers[idx] = updated;
  await saveMcpRegistry(registry, baseDir);
  if (patch.envSecrets || patch.headers) {
    const creds = await loadMcpCredentials(baseDir);
    creds.credentials[name] = {
      ...creds.credentials[name],
      ...(patch.envSecrets ? { envSecrets: { ...creds.credentials[name]?.envSecrets, ...patch.envSecrets } } : {}),
      ...(patch.headers ? { headers: { ...creds.credentials[name]?.headers, ...patch.headers } } : {}),
    };
    await saveMcpCredentials(creds, baseDir);
  }
  return updated;
}

export async function removeMcpServer(name: string, baseDir?: string): Promise<boolean> {
  const registry = await loadMcpRegistry(baseDir);
  const next = registry.servers.filter(item => item.name !== name);
  if (next.length === registry.servers.length) return false;
  await saveMcpRegistry({ schemaVersion: 1, servers: next }, baseDir);
  const creds = await loadMcpCredentials(baseDir);
  if (creds.credentials[name]) {
    delete creds.credentials[name];
    await saveMcpCredentials(creds, baseDir);
  }
  return true;
}

export async function getMcpServer(name: string, baseDir?: string): Promise<McpServerRecord | undefined> {
  const registry = await loadMcpRegistry(baseDir);
  return registry.servers.find(item => item.name === name);
}

export async function setMcpServerCredentials(
  name: string,
  patch: Partial<McpCredentialRecord>,
  baseDir?: string,
): Promise<void> {
  const creds = await loadMcpCredentials(baseDir);
  creds.credentials[name] = { ...creds.credentials[name], ...patch };
  await saveMcpCredentials(creds, baseDir);
}

export async function clearMcpServerOAuth(name: string, baseDir?: string): Promise<boolean> {
  const creds = await loadMcpCredentials(baseDir);
  const existing = creds.credentials[name];
  if (!existing?.oauthTokens && !existing?.oauthClient) return false;
  delete existing.oauthTokens;
  delete existing.oauthClient;
  if (!existing.envSecrets && !existing.headers) delete creds.credentials[name];
  await saveMcpCredentials(creds, baseDir);
  return true;
}

export async function listMcpServerViews(options: {
  baseDir?: string;
  project?: string;
  includeAllProjects?: boolean;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<McpServerView[]> {
  const [registry, creds] = await Promise.all([
    loadMcpRegistry(options.baseDir),
    loadMcpCredentials(options.baseDir),
  ]);
  return registry.servers
    .filter(record => options.includeAllProjects || !options.project || serverAppliesToProject(record, options.project))
    .map(record => toMcpServerView(record, {
      credential: creds.credentials[record.name],
      verification: options.verifications?.get(record.name),
      capabilitiesByAgent: options.capabilitiesByAgent,
      env: options.env,
    }));
}
