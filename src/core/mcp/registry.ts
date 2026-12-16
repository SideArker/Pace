import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import type {
  McpAgentCapabilities,
  McpAgentCompatibility,
  McpAuthStatus,
  McpCredentialBinding,
  McpCredentialRecord,
  McpCredentialsFile,
  McpOAuthTokensRecord,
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

const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
const OAUTH_EXPIRY_SKEW_MS = 30_000;

export class McpStorageError extends Error {
  constructor(
    message: string,
    readonly filePath: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "McpStorageError";
  }
}

export function mcpBaseDir(baseDir?: string): string {
  return baseDir ?? process.env.PACE_HOME ?? join(homedir(), ".pace");
}

export function mcpRegistryPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), "mcp.json");
}

export function mcpCredentialsPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), "mcp-credentials.json");
}

function mcpLockPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), ".mcp.lock");
}

/** Normalize an MCP transport endpoint so credentials are bound to the exact target endpoint. */
export function canonicalMcpEndpoint(transport: McpTransportConfig): string {
  if (transport.type === "stdio") return transport.command.trim();
  const parsed = new URL(transport.url.trim());
  const normalizedPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
  return `${parsed.origin}${normalizedPath}${parsed.search}`;
}

export function mcpCredentialBinding(record: Pick<McpServerRecord, "id" | "transport">): McpCredentialBinding {
  return {
    serverId: record.id,
    transportType: record.transport.type,
    endpoint: canonicalMcpEndpoint(record.transport),
  };
}

export function isCredentialCompatible(
  record: Pick<McpServerRecord, "id" | "transport">,
  credential?: McpCredentialRecord,
): boolean {
  if (!credential?.binding) return false;
  const expected = mcpCredentialBinding(record);
  return (
    credential.binding.serverId === expected.serverId &&
    credential.binding.transportType === expected.transportType &&
    credential.binding.endpoint === expected.endpoint
  );
}

/** Resolve bound credentials for a server record, rejecting unbound or mismatched-endpoint credentials. */
export function resolveBoundCredential(
  record: Pick<McpServerRecord, "id" | "name" | "transport">,
  creds: McpCredentialsFile,
): { credential?: McpCredentialRecord; incompatible: boolean } {
  const byId = creds.credentials[record.id];
  if (byId) {
    if (isCredentialCompatible(record, byId)) return { credential: byId, incompatible: false };
    return { credential: undefined, incompatible: Boolean(byId.oauthTokens || (byId.headers && Object.keys(byId.headers).length)) };
  }
  const legacyByName = creds.credentials[record.name];
  if (legacyByName) {
    if (isCredentialCompatible(record, legacyByName)) return { credential: legacyByName, incompatible: false };
    // Never reuse unbound legacy OAuth tokens or HTTP headers after identity/endpoint binding is enforced.
    if (record.transport.type === "stdio" && legacyByName.envSecrets && !legacyByName.binding) {
      return { credential: legacyByName, incompatible: false };
    }
    return { credential: undefined, incompatible: Boolean(legacyByName.oauthTokens || (legacyByName.headers && Object.keys(legacyByName.headers).length)) };
  }
  return { credential: undefined, incompatible: false };
}

export function oauthTokenExpiresAt(tokens: McpOAuthTokensRecord): number | undefined {
  if (typeof tokens.expiresAt === "number" && Number.isFinite(tokens.expiresAt)) return tokens.expiresAt;
  if (
    typeof tokens.obtainedAt === "number" &&
    Number.isFinite(tokens.obtainedAt) &&
    typeof tokens.expires_in === "number" &&
    Number.isFinite(tokens.expires_in) &&
    tokens.expires_in >= 0
  ) {
    return tokens.obtainedAt + tokens.expires_in * 1000;
  }
  return undefined;
}

export function isOAuthTokenExpired(
  tokens: McpOAuthTokensRecord,
  nowMs = Date.now(),
  skewMs = OAUTH_EXPIRY_SKEW_MS,
): boolean {
  const expiresAt = oauthTokenExpiresAt(tokens);
  if (expiresAt === undefined) return false;
  return nowMs >= expiresAt - skewMs;
}

/** Stable fingerprint of server config fields that affect connectivity/auth verification. */
export function mcpConfigFingerprint(
  record: Pick<McpServerRecord, "enabled" | "scope" | "projectPath" | "agents" | "transport" | "requiresReauth">,
): string {
  return JSON.stringify({
    enabled: record.enabled,
    scope: record.scope,
    projectPath: record.projectPath ?? null,
    agents: record.agents ?? null,
    transport: record.transport,
    requiresReauth: Boolean(record.requiresReauth),
  });
}

/** Redact known secrets and common auth/token patterns from errors, diagnostics, and CLI output. */
export function redactMcpSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  const uniqueSecrets = [...new Set(knownSecrets.filter(s => typeof s === "string" && s.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(/\b(Authorization\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b((?:access_token|refresh_token|client_secret|id_token|api_key|apikey|token|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'&,;}\])]+)/gi, "$1[REDACTED]")
    .replace(/(--env(?:\s+|=)[A-Za-z_][A-Za-z0-9_]*=)[^\s"']+/g, "$1[REDACTED]");
  return out;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function tryBreakStaleLock(lockPath: string): Promise<boolean> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: number; at?: number };
    const age = typeof parsed.at === "number" ? Date.now() - parsed.at : STALE_LOCK_MS + 1;
    const dead = typeof parsed.pid === "number" ? !isPidAlive(parsed.pid) : age > STALE_LOCK_MS;
    if (dead || age > STALE_LOCK_MS) {
      await unlink(lockPath).catch(() => {});
      return true;
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    try {
      const info = await stat(lockPath);
      if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
        await unlink(lockPath).catch(() => {});
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }
}

/** Serialize MCP registry & credential mutations across concurrent Pace processes. */
export async function withMcpLock<T>(baseDir: string | undefined, fn: () => Promise<T>, timeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
  const lockPath = mcpLockPath(baseDir);
  await mkdir(dirname(lockPath), { recursive: true });
  const ownerToken = `${process.pid}:${Date.now()}:${randomBytes(4).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now(), token: ownerToken }), "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const cleared = await tryBreakStaleLock(lockPath);
      if (cleared) continue;
      if (Date.now() >= deadline) {
        throw new McpStorageError(
          `Timed out waiting for Pace MCP lock (${lockPath}). Another Pace process may be updating MCP configuration.`,
          lockPath,
          error,
        );
      }
      await new Promise(resolve => setTimeout(resolve, 10 + Math.floor(Math.random() * 25)));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await readFile(lockPath, "utf8");
      if (raw.includes(ownerToken)) await unlink(lockPath);
    } catch { /* ignore */ }
  }
}

type WriteFileHook = (filePath: string, content: string, mode: number) => Promise<void>;
let testWriteHook: WriteFileHook | undefined;

/** Test-only hook to simulate partial write failures in dual-file transactions. */
export function setMcpWriteHookForTesting(hook?: WriteFileHook): void {
  testWriteHook = hook;
}

async function writeAtomicSecure(filePath: string, content: string, mode = 0o600): Promise<void> {
  if (testWriteHook) {
    await testWriteHook(filePath, content, mode);
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await chmod(temp, mode);
    }
    await rename(temp, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, mode);
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw new McpStorageError(
      `Failed to securely write ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
      error,
    );
  }
}

async function readRawOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new McpStorageError(
      `Cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}. Fix file permissions or back up the file; Pace will not overwrite it.`,
      filePath,
      error,
    );
  }
}

async function verifyCredentialFilePermissions(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const info = await stat(filePath);
  if ((info.mode & 0o077) !== 0) {
    try {
      await chmod(filePath, 0o600);
    } catch (error) {
      throw new McpStorageError(
        `MCP credentials file ${filePath} has unsafe permissions (${(info.mode & 0o777).toString(8)}) and could not be tightened to 0600.`,
        filePath,
        error,
      );
    }
  }
}

function parseRegistryContent(rawText: string, filePath: string): McpRegistryFile {
  let raw: Partial<McpRegistryFile>;
  try {
    raw = JSON.parse(rawText) as Partial<McpRegistryFile>;
  } catch (error) {
    throw new McpStorageError(
      `Pace MCP registry ${filePath} contains invalid JSON. Fix or back up the file; Pace will not overwrite it.`,
      filePath,
      error,
    );
  }
  if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1 || !Array.isArray(raw.servers)) {
    throw new McpStorageError(
      `Invalid Pace MCP registry format in ${filePath}. Fix or back up the file; Pace will not overwrite it.`,
      filePath,
    );
  }
  const servers = raw.servers.map(item => {
    if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.transport || typeof item.transport !== "object") {
      throw new McpStorageError(`Corrupted server entry in ${filePath}. Fix or back up the file; Pace will not overwrite it.`, filePath);
    }
    return {
      ...item,
      id: typeof item.id === "string" && item.id.trim() ? item.id : `legacy:${item.name}`,
    } as McpServerRecord;
  });
  return { schemaVersion: 1, servers };
}

function parseCredentialsContent(rawText: string, filePath: string): McpCredentialsFile {
  let raw: Partial<McpCredentialsFile>;
  try {
    raw = JSON.parse(rawText) as Partial<McpCredentialsFile>;
  } catch (error) {
    throw new McpStorageError(
      `Pace MCP credentials file ${filePath} contains invalid JSON. Fix or back up the file; Pace will not overwrite it.`,
      filePath,
      error,
    );
  }
  if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1 || !raw.credentials || typeof raw.credentials !== "object" || Array.isArray(raw.credentials)) {
    throw new McpStorageError(
      `Invalid Pace MCP credentials format in ${filePath}. Fix or back up the file; Pace will not overwrite it.`,
      filePath,
    );
  }
  return { schemaVersion: 1, credentials: raw.credentials };
}

async function withMcpTransaction<T>(
  baseDir: string | undefined,
  mutator: (registry: McpRegistryFile, creds: McpCredentialsFile) => Promise<{
    saveRegistry?: boolean;
    saveCredentials?: boolean;
    result: T;
  }> | {
    saveRegistry?: boolean;
    saveCredentials?: boolean;
    result: T;
  },
): Promise<T> {
  return withMcpLock(baseDir, async () => {
    const regPath = mcpRegistryPath(baseDir);
    const credPath = mcpCredentialsPath(baseDir);
    const prevRegRaw = await readRawOptional(regPath);
    const prevCredRaw = await readRawOptional(credPath);
    if (prevCredRaw !== null) await verifyCredentialFilePermissions(credPath);

    const registry = prevRegRaw === null ? { schemaVersion: 1 as const, servers: [] } : parseRegistryContent(prevRegRaw, regPath);
    const creds = prevCredRaw === null ? { schemaVersion: 1 as const, credentials: {} } : parseCredentialsContent(prevCredRaw, credPath);

    const outcome = await mutator(registry, creds);
    let wroteReg = false;
    let wroteCreds = false;
    try {
      if (outcome.saveCredentials) {
        await writeAtomicSecure(credPath, JSON.stringify(creds, null, 2) + "\n", 0o600);
        wroteCreds = true;
      }
      if (outcome.saveRegistry) {
        await writeAtomicSecure(regPath, JSON.stringify(registry, null, 2) + "\n", 0o600);
        wroteReg = true;
      }
      return outcome.result;
    } catch (error) {
      // Roll back the first written file if the second file write failed so registry and credentials stay consistent.
      if (wroteCreds && !wroteReg) {
        if (prevCredRaw === null) await unlink(credPath).catch(() => {});
        else await writeAtomicSecure(credPath, prevCredRaw, 0o600).catch(() => {});
      }
      if (wroteReg && !wroteCreds) {
        if (prevRegRaw === null) await unlink(regPath).catch(() => {});
        else await writeAtomicSecure(regPath, prevRegRaw, 0o600).catch(() => {});
      }
      throw error;
    }
  });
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
  const raw = await readRawOptional(filePath);
  if (raw === null) return { schemaVersion: 1, servers: [] };
  return parseRegistryContent(raw, filePath);
}

export async function saveMcpRegistry(registry: McpRegistryFile, baseDir?: string): Promise<void> {
  await withMcpLock(baseDir, async () => {
    await writeAtomicSecure(mcpRegistryPath(baseDir), JSON.stringify(registry, null, 2) + "\n", 0o600);
  });
}

export async function loadMcpCredentials(baseDir?: string): Promise<McpCredentialsFile> {
  const filePath = mcpCredentialsPath(baseDir);
  const raw = await readRawOptional(filePath);
  if (raw === null) return { schemaVersion: 1, credentials: {} };
  await verifyCredentialFilePermissions(filePath);
  return parseCredentialsContent(raw, filePath);
}

export async function saveMcpCredentials(creds: McpCredentialsFile, baseDir?: string): Promise<void> {
  await withMcpLock(baseDir, async () => {
    await writeAtomicSecure(mcpCredentialsPath(baseDir), JSON.stringify(creds, null, 2) + "\n", 0o600);
  });
}

/**
 * Check transport support strictly against negotiated agent ACP capabilities.
 * When capabilities have not been negotiated yet (`undefined`), stdio is baseline supported
 * while HTTP/SSE are honestly reported as `"unknown"`.
 */
export function isTransportSupportedForAgent(
  transport: McpTransportConfig["type"],
  capabilities: McpAgentCapabilities | undefined,
): McpAgentCompatibility {
  if (transport === "stdio") return { status: "supported", supported: true };
  if (capabilities === undefined) {
    return {
      status: "unknown",
      supported: false,
      reason: `Agent ACP ${transport.toUpperCase()} MCP capability not yet negotiated`,
    };
  }
  if (transport === "http") {
    return capabilities.http
      ? { status: "supported", supported: true }
      : { status: "unsupported", supported: false, reason: "Agent does not advertise ACP HTTP MCP support" };
  }
  if (transport === "sse") {
    return capabilities.sse
      ? { status: "supported", supported: true }
      : { status: "unsupported", supported: false, reason: "Agent does not advertise ACP SSE MCP support" };
  }
  return { status: "unsupported", supported: false, reason: `Unsupported transport: ${transport}` };
}

export function mcpCompatibilityForAgents(
  transport: McpTransportConfig["type"],
  agents?: readonly AgentName[],
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
): Record<AgentName, McpAgentCompatibility> {
  const result = {} as Record<AgentName, McpAgentCompatibility>;
  for (const agent of ["codex", "agy"] as const) {
    if (agents?.length && !agents.includes(agent)) {
      result[agent] = { status: "unsupported", supported: false, reason: `Scoped to ${agents.join(", ")} only` };
      continue;
    }
    result[agent] = isTransportSupportedForAgent(transport, capabilitiesByAgent?.[agent]);
  }
  return result;
}

export function computeMcpAuthStatus(
  record: Pick<McpServerRecord, "id" | "name" | "transport" | "requiresReauth">,
  credential?: McpCredentialRecord,
  env: NodeJS.ProcessEnv = process.env,
  options: { nowMs?: number; incompatibleCredential?: boolean } = {},
): McpAuthStatus {
  if (record.transport.type === "stdio") return "not_required";
  if (credential?.oauthTokens?.access_token) {
    if (!isCredentialCompatible(record, credential)) return "auth_required";
    if (isOAuthTokenExpired(credential.oauthTokens, options.nowMs)) return "oauth_expired";
    return "oauth_authenticated";
  }
  if (record.transport.bearerTokenEnvVar) {
    return env[record.transport.bearerTokenEnvVar]?.trim() ? "env_configured" : "env_missing";
  }
  if (record.requiresReauth || options.incompatibleCredential) return "auth_required";
  return "not_required";
}

export function toMcpServerView(
  record: McpServerRecord,
  options: {
    credential?: McpCredentialRecord;
    incompatibleCredential?: boolean;
    verification?: McpVerificationState;
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    codexNativeCollision?: "enabled" | "disabled";
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
  } = {},
): McpServerView {
  const fingerprint = mcpConfigFingerprint(record);
  const rawVerification = options.verification;
  const verification: McpVerificationState =
    rawVerification && (!rawVerification.fingerprint || rawVerification.fingerprint === fingerprint)
      ? rawVerification
      : { status: "not_verified" };
  return {
    id: record.id,
    name: record.name,
    enabled: record.enabled,
    owner: "pace",
    scope: record.scope,
    ...(record.projectPath ? { projectPath: record.projectPath } : {}),
    ...(record.agents?.length ? { agents: [...record.agents] } : {}),
    transport: structuredClone(record.transport),
    authStatus: computeMcpAuthStatus(record, options.credential, options.env, {
      nowMs: options.nowMs,
      incompatibleCredential: options.incompatibleCredential,
    }),
    verification,
    ...(record.migratedFrom ? { migratedFrom: record.migratedFrom } : {}),
    ...(options.codexNativeCollision ? { codexNativeCollision: options.codexNativeCollision } : {}),
    fingerprint,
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

  return withMcpTransaction(baseDir, (registry, creds) => {
    if (registry.servers.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`MCP server "${name}" already exists. Choose a different name or edit the existing entry.`);
    }
    const now = new Date().toISOString();
    const scope: McpServerScope = input.scope ?? "global";
    const record: McpServerRecord = {
      id: randomUUID(),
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
    const hasSecrets = Boolean((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length));
    let saveCredentials = false;
    // Remove any orphaned legacy credential stored under the same name so a fresh server never inherits old tokens.
    if (creds.credentials[name]) {
      delete creds.credentials[name];
      saveCredentials = true;
    }
    if (hasSecrets) {
      creds.credentials[record.id] = {
        binding: mcpCredentialBinding(record),
        ...(envSecrets && Object.keys(envSecrets).length ? { envSecrets } : {}),
        ...(headers && Object.keys(headers).length ? { headers } : {}),
      };
      saveCredentials = true;
    }
    return { saveRegistry: true, saveCredentials, result: record };
  });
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
  return withMcpTransaction(baseDir, (registry, creds) => {
    const idx = registry.servers.findIndex(item => item.name === name);
    if (idx < 0) throw new Error(`MCP server "${name}" was not found.`);
    const existing = registry.servers[idx]!;
    const nextScope = patch.scope ?? existing.scope;
    let nextTransport = patch.transport ? validateMcpTransport(patch.transport) : structuredClone(existing.transport);

    const prevEndpoint = canonicalMcpEndpoint(existing.transport);
    const nextEndpoint = canonicalMcpEndpoint(nextTransport);
    const transportChanged = existing.transport.type !== nextTransport.type || prevEndpoint !== nextEndpoint;

    const existingCred = creds.credentials[existing.id] ?? creds.credentials[existing.name];
    let saveCredentials = false;
    let credentialsInvalidated = false;

    if (transportChanged && existingCred) {
      const hadHttpAuth = Boolean(existingCred.oauthTokens || (existingCred.headers && Object.keys(existingCred.headers).length));
      delete creds.credentials[existing.id];
      delete creds.credentials[existing.name];
      saveCredentials = true;
      credentialsInvalidated = hadHttpAuth;
      if (nextTransport.type !== "stdio" && !patch.headers) {
        nextTransport = { ...nextTransport };
        delete nextTransport.headerNames;
      }
      if (nextTransport.type === "stdio" && !patch.envSecrets) {
        nextTransport = { ...nextTransport };
        delete nextTransport.envKeys;
      }
    }

    if (patch.envSecrets && nextTransport.type === "stdio") {
      const validKeys = Object.keys(patch.envSecrets).filter(k => MCP_ENV_NAME_PATTERN.test(k));
      const keys = [...new Set([...(nextTransport.envKeys ?? []), ...validKeys])].sort();
      nextTransport = { ...nextTransport, ...(keys.length ? { envKeys: keys } : {}) };
    }
    if (patch.headers && nextTransport.type !== "stdio") {
      const validNames = Object.keys(patch.headers).map(h => h.trim()).filter(Boolean);
      const names = [...new Set([...(nextTransport.headerNames ?? []), ...validNames])].sort();
      nextTransport = { ...nextTransport, ...(names.length ? { headerNames: names } : {}) };
    }

    const nextRequiresReauth =
      patch.requiresReauth !== undefined
        ? patch.requiresReauth
        : credentialsInvalidated && nextTransport.type !== "stdio" && !nextTransport.bearerTokenEnvVar && !patch.headers
          ? true
          : existing.requiresReauth;

    const updated: McpServerRecord = {
      ...existing,
      enabled: patch.enabled ?? existing.enabled,
      scope: nextScope,
      ...(nextScope === "project" ? { projectPath: resolve(patch.projectPath ?? existing.projectPath ?? process.cwd()) } : { projectPath: undefined }),
      ...(patch.agents === null ? { agents: undefined } : patch.agents ? { agents: [...new Set(patch.agents)] } : {}),
      transport: nextTransport,
      ...(nextRequiresReauth ? { requiresReauth: true } : { requiresReauth: undefined }),
      updatedAt: new Date().toISOString(),
    };
    if (updated.scope === "global") delete updated.projectPath;
    if (!updated.agents?.length) delete updated.agents;
    if (!updated.requiresReauth) delete updated.requiresReauth;

    registry.servers[idx] = updated;

    if (patch.envSecrets || patch.headers) {
      const baseCred = transportChanged ? undefined : creds.credentials[updated.id];
      const nextEnv = patch.envSecrets
        ? { ...(baseCred?.envSecrets ?? {}), ...Object.fromEntries(Object.entries(patch.envSecrets).filter(([k]) => MCP_ENV_NAME_PATTERN.test(k))) }
        : baseCred?.envSecrets;
      const nextHeaders = patch.headers
        ? { ...(baseCred?.headers ?? {}), ...Object.fromEntries(Object.entries(patch.headers).filter(([k]) => k.trim().length > 0)) }
        : baseCred?.headers;
      creds.credentials[updated.id] = {
        ...baseCred,
        binding: mcpCredentialBinding(updated),
        ...(nextEnv && Object.keys(nextEnv).length ? { envSecrets: nextEnv } : {}),
        ...(nextHeaders && Object.keys(nextHeaders).length ? { headers: nextHeaders } : {}),
      };
      if (creds.credentials[existing.name] && existing.name !== updated.id) {
        delete creds.credentials[existing.name];
      }
      saveCredentials = true;
    }

    return { saveRegistry: true, saveCredentials, result: updated };
  });
}

export async function removeMcpServer(name: string, baseDir?: string): Promise<boolean> {
  return withMcpTransaction(baseDir, (registry, creds) => {
    const existing = registry.servers.find(item => item.name === name);
    if (!existing) return { result: false };
    registry.servers = registry.servers.filter(item => item.name !== name);
    let saveCredentials = false;
    if (creds.credentials[existing.id]) {
      delete creds.credentials[existing.id];
      saveCredentials = true;
    }
    if (creds.credentials[name]) {
      delete creds.credentials[name];
      saveCredentials = true;
    }
    return { saveRegistry: true, saveCredentials, result: true };
  });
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
  await withMcpTransaction(baseDir, (registry, creds) => {
    const record = registry.servers.find(item => item.name === name);
    if (!record) throw new Error(`MCP server "${name}" was not found.`);
    const binding = mcpCredentialBinding(record);
    const prev = creds.credentials[record.id];
    const compatiblePrev = prev && isCredentialCompatible(record, prev) ? prev : undefined;
    const next: McpCredentialRecord = {
      ...compatiblePrev,
      ...patch,
      binding,
    };
    if (next.oauthTokens) {
      const expiresAt = oauthTokenExpiresAt(next.oauthTokens);
      if (expiresAt !== undefined) next.oauthTokens = { ...next.oauthTokens, expiresAt };
    }
    creds.credentials[record.id] = next;
    if (creds.credentials[name] && name !== record.id) delete creds.credentials[name];
    return { saveCredentials: true, result: undefined };
  });
}

export async function clearMcpServerOAuth(name: string, baseDir?: string): Promise<boolean> {
  return withMcpTransaction(baseDir, (registry, creds) => {
    const record = registry.servers.find(item => item.name === name);
    const key = record ? record.id : name;
    const existing = creds.credentials[key] ?? creds.credentials[name];
    if (!existing?.oauthTokens && !existing?.oauthClient && !existing?.oauthDiscovery) {
      return { result: false };
    }
    delete existing.oauthTokens;
    delete existing.oauthClient;
    delete existing.oauthDiscovery;
    if (!existing.envSecrets && !existing.headers) {
      delete creds.credentials[key];
      if (name !== key) delete creds.credentials[name];
    } else {
      creds.credentials[key] = existing;
      if (name !== key) delete creds.credentials[name];
    }
    return { saveCredentials: true, result: true };
  });
}

export async function listMcpServerViews(options: {
  baseDir?: string;
  project?: string;
  includeAllProjects?: boolean;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  codexCollisions?: ReadonlyMap<string, "enabled" | "disabled">;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
} = {}): Promise<McpServerView[]> {
  const [registry, creds] = await Promise.all([
    loadMcpRegistry(options.baseDir),
    loadMcpCredentials(options.baseDir),
  ]);
  return registry.servers
    .filter(record => options.includeAllProjects || !options.project || serverAppliesToProject(record, options.project))
    .map(record => {
      const resolved = resolveBoundCredential(record, creds);
      return toMcpServerView(record, {
        credential: resolved.credential,
        incompatibleCredential: resolved.incompatible,
        verification: options.verifications?.get(record.name),
        capabilitiesByAgent: options.capabilitiesByAgent,
        codexNativeCollision: options.codexCollisions?.get(record.name.toLowerCase()),
        env: options.env,
        nowMs: options.nowMs,
      });
    });
}
