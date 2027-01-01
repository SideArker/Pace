import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { resolvePaceHome } from "../../shared/pace-home.js";
import { dirname, join, resolve } from "node:path";
import { acquireProcessLock } from "../process-lock.js";
import type { AgentName } from "../../shared/usage.js";
import type {
  DiscoveredMcpEntry,
  McpAgentCapabilities,
  McpAgentCompatibility,
  McpAuthStatus,
  McpConsentAction,
  McpConsentCandidate,
  McpCredentialBinding,
  McpCredentialRecord,
  McpCredentialsFile,
  McpDiscoveryDecision,
  McpNativeChangeKind,
  McpOAuthTokensRecord,
  McpOwnershipStatus,
  McpProvenance,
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

const RESTRICTIVE_MCP_OPTION_RE = /^(?:enabled_tools|disabled_tools|allowed_tools|allowedTools|allow_tools|denied_tools|deniedTools|includeTools|excludeTools|disabledTools|approval_mode|approval|permissions|permission_mode|sandbox|read_only|readOnly|cwd|working_dir|workingDirectory|working_directory|env_vars|required|tools\..+)$/i;
const PERMISSIVE_SECURITY_MCP_OPTION_RE = /^(?:trust|alwaysAllow|autoApprove)$/i;

/** Stable, unambiguous identity for a view across Pace records and native-only registrations. */
export function mcpViewKey(
  view: Pick<McpServerView, "registrationKey" | "id" | "discoveryKey" | "name" | "scope" | "projectPath">,
): string {
  if (view.registrationKey) return view.registrationKey;
  if (view.id) return `pace:${view.id}`;
  if (view.discoveryKey) {
    if (view.scope === "project" && view.projectPath) {
      const projHash = createHash("sha256").update(resolve(view.projectPath)).digest("hex").slice(0, 8);
      return `native:${view.discoveryKey}@${projHash}`;
    }
    return `native:${view.discoveryKey}`;
  }
  return `name:${view.name}`;
}

/** Project-scoped cache key for verification states so results never bleed across projects or registrations. */
export function mcpVerificationCacheKey(
  viewOrKey: string | Pick<McpServerView, "registrationKey" | "id" | "discoveryKey" | "name" | "scope" | "projectPath">,
  project?: string,
): string {
  const regKey = typeof viewOrKey === "string" ? viewOrKey : mcpViewKey(viewOrKey);
  const scopePrefix = project ? resolve(project) : "";
  return `${scopePrefix}\0${regKey}`;
}

/** True when a registry record originated from native config import rather than explicit standalone creation. */
export function isImportedMcpRecord(
  record: Pick<McpServerRecord, "origin" | "sources" | "migratedFrom">,
): boolean {
  if (record.origin === "imported") return true;
  if (record.origin === "standalone") return false;
  return Boolean(record.sources?.length || record.migratedFrom);
}

/** True when an unsupported native MCP option restricts tools, permissions, sandbox, or working directory and must not be silently dropped when Pace runs the server. */
export function isRestrictiveMcpOption(option: string): boolean {
  return RESTRICTIVE_MCP_OPTION_RE.test(option.trim());
}

/** True when an unsupported native MCP option affects security, trust, permissions, or execution boundaries. */
export function isSecurityRelevantMcpOption(option: string): boolean {
  return isRestrictiveMcpOption(option) || PERMISSIVE_SECURITY_MCP_OPTION_RE.test(option.trim());
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Hash security-relevant option key/value pairs without exposing raw values or secrets. */
export function hashSecurityOptionValues(values: Record<string, unknown>): string | undefined {
  const keys = Object.keys(values).sort();
  if (!keys.length) return undefined;
  const canonical: Record<string, unknown> = {};
  for (const key of keys) canonical[key] = canonicalizeValue(values[key]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

/** Compact repetitive per-tool keys (e.g. Codex `tools.*`) into readable summaries without losing diagnostic meaning. */
export function summarizeMcpOptions(options: readonly string[]): string[] {
  const unique = [...new Set(options.map(opt => opt.trim()).filter(Boolean))].sort();
  const toolEntries = unique.filter(opt => opt.toLowerCase().startsWith("tools."));
  const other = unique.filter(opt => !opt.toLowerCase().startsWith("tools."));
  if (!toolEntries.length) return other;
  const label = toolEntries.length === 1
    ? toolEntries[0]!
    : `tools.* (${toolEntries.length} entries)`;
  return [...other, label];
}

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

export class McpStaleMutationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpStaleMutationError";
  }
}

export function mcpBaseDir(baseDir?: string): string {
  return resolvePaceHome(baseDir);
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

function mcpTxPath(baseDir?: string): string {
  return join(mcpBaseDir(baseDir), ".mcp-tx.json");
}

/** Normalize an MCP transport endpoint so credentials are bound to the exact target endpoint (including stdio args). */
export function canonicalMcpEndpoint(transport: McpTransportConfig): string {
  if (transport.type === "stdio") {
    const command = transport.command.trim();
    const args = (transport.args ?? []).map(arg => String(arg));
    return JSON.stringify([command, args]);
  }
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

export function sameCredentialBinding(left: McpCredentialBinding, right: McpCredentialBinding): boolean {
  return (
    left.serverId === right.serverId &&
    left.transportType === right.transportType &&
    left.endpoint === right.endpoint
  );
}

function hasBoundSecretMaterial(credential?: McpCredentialRecord): boolean {
  return Boolean(
    credential?.oauthTokens
    || (credential?.headers && Object.keys(credential.headers).length)
    || (credential?.envSecrets && Object.keys(credential.envSecrets).length),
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
    return { credential: undefined, incompatible: hasBoundSecretMaterial(byId) };
  }
  const legacyByName = creds.credentials[record.name];
  if (legacyByName) {
    if (isCredentialCompatible(record, legacyByName)) return { credential: legacyByName, incompatible: false };
    if (record.transport.type === "stdio" && legacyByName.envSecrets && !legacyByName.binding) {
      return { credential: legacyByName, incompatible: false };
    }
    return { credential: undefined, incompatible: hasBoundSecretMaterial(legacyByName) };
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

/** Monotonic per-server credential revision used for OAuth CAS across login/refresh/logout. */
export function serverCredentialRevision(record: Pick<McpServerRecord, "credentialRevision">): number {
  return typeof record.credentialRevision === "number" && Number.isFinite(record.credentialRevision) && record.credentialRevision >= 0
    ? record.credentialRevision
    : 0;
}

/** Stable fingerprint of server config fields that affect connectivity/auth verification (intentionally excludes `credentialRevision` so silent token refreshes do not invalidate config/session status). */
export function mcpConfigFingerprint(
  record: Pick<McpServerRecord, "id" | "enabled" | "scope" | "projectPath" | "agents" | "transport" | "requiresReauth">,
): string {
  return JSON.stringify({
    id: record.id,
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

/**
 * Serialize MCP registry & credential operations across concurrent Pace processes using
 * `acquireProcessLock` (hosts, PID start-time verification, nonces, and serialized dead-owner recovery).
 * Never steals a lock from an active writer.
 */
export async function withMcpLock<T>(baseDir: string | undefined, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireProcessLock(mcpLockPath(baseDir), true);
  try {
    return await fn();
  } finally {
    await lock.release().catch(() => {});
  }
}

type WriteFileHook = (filePath: string, content: string, mode: number, onCommitted?: () => void) => Promise<void>;
type UnlinkHook = (filePath: string) => Promise<void>;
let testWriteHook: WriteFileHook | undefined;
let testTxUnlinkHook: UnlinkHook | undefined;

/** Test-only hook to simulate partial write failures or process interruption in dual-file transactions. */
export function setMcpWriteHookForTesting(hook?: WriteFileHook): void {
  testWriteHook = hook;
}

/** Test-only hook to simulate WAL journal removal failures during commit, rollback, or crash recovery. */
export function setMcpTxUnlinkHookForTesting(hook?: UnlinkHook): void {
  testTxUnlinkHook = hook;
}

async function removeMcpTxJournal(txPath: string): Promise<void> {
  try {
    if (testTxUnlinkHook) {
      await testTxUnlinkHook(txPath);
    } else {
      await unlink(txPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new McpStorageError(
      `Cannot remove Pace MCP transaction journal ${txPath}: ${error instanceof Error ? error.message : String(error)}. Refusing subsequent MCP operations while a stale journal remains on disk.`,
      txPath,
      error,
    );
  }
}

async function writeAtomicSecure(filePath: string, content: string, mode = 0o600, onCommitted?: () => void): Promise<void> {
  if (testWriteHook) {
    await testWriteHook(filePath, content, mode, onCommitted);
    onCommitted?.();
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let renamed = false;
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
    renamed = true;
    onCommitted?.();
    if (process.platform !== "win32") {
      await chmod(filePath, mode);
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (!renamed) await unlink(temp).catch(() => {});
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
  const discoveryDecisions = Array.isArray(raw.discoveryDecisions)
    ? raw.discoveryDecisions.filter((item): item is McpDiscoveryDecision =>
        Boolean(
          item
          && typeof item === "object"
          && typeof item.key === "string"
          && typeof item.name === "string"
          && (item.decision === "adopted" || item.decision === "native_only" || item.decision === "removed")
          && typeof item.fingerprint === "string"
          && Array.isArray(item.agents),
        ),
      )
    : undefined;
  return {
    schemaVersion: 1,
    servers,
    ...(discoveryDecisions?.length ? { discoveryDecisions } : {}),
  };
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

type PendingMcpTx = {
  schemaVersion: 1;
  reg?: string;
  creds?: string;
};

/**
 * Roll forward any committed `.mcp-tx.json` write-ahead journal left by an interrupted process
 * (e.g., SIGKILL between updating `mcp-credentials.json` and `mcp.json`).
 * Must only be called while holding `.mcp.lock`.
 */
async function recoverPendingMcpTxLocked(baseDir: string | undefined): Promise<void> {
  const txPath = mcpTxPath(baseDir);
  const raw = await readRawOptional(txPath);
  if (raw === null) return;
  await verifyCredentialFilePermissions(txPath);
  let tx: PendingMcpTx;
  try {
    tx = JSON.parse(raw) as PendingMcpTx;
    if (!tx || tx.schemaVersion !== 1 || (tx.reg !== undefined && typeof tx.reg !== "string") || (tx.creds !== undefined && typeof tx.creds !== "string")) {
      throw new Error("Invalid WAL schema");
    }
  } catch (error) {
    throw new McpStorageError(
      `Corrupted Pace MCP transaction journal ${txPath}. Fix or back up MCP files before retrying.`,
      txPath,
      error,
    );
  }
  if (tx.creds !== undefined) {
    await writeAtomicSecure(mcpCredentialsPath(baseDir), tx.creds, 0o600);
  }
  if (tx.reg !== undefined) {
    await writeAtomicSecure(mcpRegistryPath(baseDir), tx.reg, 0o600);
  }
  await removeMcpTxJournal(txPath);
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
    await recoverPendingMcpTxLocked(baseDir);
    const regPath = mcpRegistryPath(baseDir);
    const credPath = mcpCredentialsPath(baseDir);
    const txPath = mcpTxPath(baseDir);
    const prevRegRaw = await readRawOptional(regPath);
    const prevCredRaw = await readRawOptional(credPath);
    if (prevCredRaw !== null) await verifyCredentialFilePermissions(credPath);

    const registry = prevRegRaw === null ? { schemaVersion: 1 as const, servers: [] } : parseRegistryContent(prevRegRaw, regPath);
    const creds = prevCredRaw === null ? { schemaVersion: 1 as const, credentials: {} } : parseCredentialsContent(prevCredRaw, credPath);

    const outcome = await mutator(registry, creds);
    const nextRegRaw = outcome.saveRegistry ? JSON.stringify(registry, null, 2) + "\n" : undefined;
    const nextCredRaw = outcome.saveCredentials ? JSON.stringify(creds, null, 2) + "\n" : undefined;

    if (!nextRegRaw && !nextCredRaw) return outcome.result;

    // For dual-file mutations, persist an atomic 0600 WAL commit journal first so a crash (SIGKILL)
    // between renaming `mcp-credentials.json` and `mcp.json` recovers crash-consistently.
    const dual = Boolean(nextRegRaw && nextCredRaw);
    if (dual) {
      await writeAtomicSecure(txPath, JSON.stringify({ schemaVersion: 1, reg: nextRegRaw, creds: nextCredRaw }), 0o600);
    }

    let credCommitted = false;
    let regCommitted = false;
    try {
      if (nextCredRaw !== undefined) {
        await writeAtomicSecure(credPath, nextCredRaw, 0o600, () => { credCommitted = true; });
      }
      if (nextRegRaw !== undefined) {
        await writeAtomicSecure(regPath, nextRegRaw, 0o600, () => { regCommitted = true; });
      }
      if (dual) {
        await removeMcpTxJournal(txPath);
      }
      return outcome.result;
    } catch (error) {
      // Preserve WAL recovery guarantees if post-rename chmod/hook or credential rollback fails:
      // never delete `.mcp-tx.json` unless pre-transaction consistency is genuinely restored.
      const READ_ERR = Symbol("read_error");
      const safeReadRaw = async (path: string) => readRawOptional(path).catch(() => READ_ERR);
      const regModified = regCommitted || (nextRegRaw !== undefined && (await safeReadRaw(regPath)) !== prevRegRaw);
      if (regModified) {
        throw error;
      }
      const credModified = credCommitted || (nextCredRaw !== undefined && (await safeReadRaw(credPath)) !== prevCredRaw);
      let rollbackConsistent = !credModified;
      if (credModified) {
        try {
          if (prevCredRaw === null) {
            await unlink(credPath).catch(err => {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            });
          } else {
            await writeAtomicSecure(credPath, prevCredRaw, 0o600);
          }
          rollbackConsistent = true;
        } catch {
          rollbackConsistent = false;
        }
      }
      if (dual && rollbackConsistent) {
        try {
          await removeMcpTxJournal(txPath);
        } catch (unlinkErr) {
          throw new McpStorageError(
            `${error instanceof Error ? error.message : String(error)}; additionally could not remove journal ${txPath} (${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}).`,
            txPath,
            unlinkErr,
          );
        }
      }
      throw error;
    }
  });
}

/** Read a crash-consistent, lock-serialized snapshot of both `mcp.json` and `mcp-credentials.json`. */
export async function readConsistentMcpSnapshot(baseDir?: string): Promise<{ registry: McpRegistryFile; creds: McpCredentialsFile }> {
  return withMcpLock(baseDir, async () => {
    await recoverPendingMcpTxLocked(baseDir);
    const regPath = mcpRegistryPath(baseDir);
    const credPath = mcpCredentialsPath(baseDir);
    const regRaw = await readRawOptional(regPath);
    const credRaw = await readRawOptional(credPath);
    if (credRaw !== null) await verifyCredentialFilePermissions(credPath);
    return {
      registry: regRaw === null ? { schemaVersion: 1, servers: [] } : parseRegistryContent(regRaw, regPath),
      creds: credRaw === null ? { schemaVersion: 1, credentials: {} } : parseCredentialsContent(credRaw, credPath),
    };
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
  return (await readConsistentMcpSnapshot(baseDir)).registry;
}

export async function saveMcpRegistry(registry: McpRegistryFile, baseDir?: string): Promise<void> {
  await withMcpLock(baseDir, async () => {
    await recoverPendingMcpTxLocked(baseDir);
    await writeAtomicSecure(mcpRegistryPath(baseDir), JSON.stringify(registry, null, 2) + "\n", 0o600);
  });
}

export async function loadMcpCredentials(baseDir?: string): Promise<McpCredentialsFile> {
  return (await readConsistentMcpSnapshot(baseDir)).creds;
}

export async function saveMcpCredentials(creds: McpCredentialsFile, baseDir?: string): Promise<void> {
  await withMcpLock(baseDir, async () => {
    await recoverPendingMcpTxLocked(baseDir);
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
  const knownAgents = new Set<AgentName>(["codex", "agy"]);
  for (const agent of agents ?? []) knownAgents.add(agent);
  for (const agent of Object.keys(capabilitiesByAgent ?? {}) as AgentName[]) knownAgents.add(agent);
  for (const agent of knownAgents) {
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

export function sameMcpTransport(left: McpTransportConfig, right: McpTransportConfig): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "stdio" && right.type === "stdio") {
    return left.command.trim() === right.command.trim()
      && left.args.length === right.args.length
      && left.args.every((arg, idx) => arg === right.args[idx]);
  }
  try {
    return canonicalMcpEndpoint(left) === canonicalMcpEndpoint(right);
  } catch {
    return false;
  }
}

export function toMcpServerView(
  record: McpServerRecord,
  options: {
    credential?: McpCredentialRecord;
    incompatibleCredential?: boolean;
    verification?: McpVerificationState;
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    nativeCollisions?: Partial<Record<AgentName, "enabled" | "disabled">>;
    ownership?: McpOwnershipStatus;
    nativePrecedence?: AgentName[];
    nativeChange?: McpNativeChangeKind;
    discoveryKey?: string;
    discoveryFingerprint?: string;
    consentStatus?: "pending" | McpConsentAction;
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
  const nativePrecedence = options.nativePrecedence?.length
    ? [...options.nativePrecedence]
    : options.nativeCollisions
      ? (Object.keys(options.nativeCollisions) as AgentName[])
      : undefined;
  const ownership: McpOwnershipStatus = options.ownership ?? (nativePrecedence?.length ? "both" : "pace");
  return {
    id: record.id,
    registrationKey: `pace:${record.id}`,
    name: record.name,
    enabled: record.enabled,
    owner: "pace",
    ownership,
    origin: record.origin ?? (isImportedMcpRecord(record) ? "imported" : "standalone"),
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
    ...(record.sources?.length ? { sources: record.sources.map(src => ({ ...src })) } : {}),
    ...(options.nativeCollisions && Object.keys(options.nativeCollisions).length ? { nativeCollisions: { ...options.nativeCollisions } } : {}),
    ...(nativePrecedence?.length ? { nativePrecedence } : {}),
    ...(options.nativeChange ? { nativeChange: options.nativeChange } : {}),
    ...(options.discoveryKey ? { discoveryKey: options.discoveryKey } : {}),
    ...(options.discoveryFingerprint ? { discoveryFingerprint: options.discoveryFingerprint } : {}),
    ...(options.consentStatus ? { consentStatus: options.consentStatus } : {}),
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
  migratedFrom?: AgentName;
  sources?: McpProvenance[];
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
    const hasSecrets = Boolean((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length));
    const record: McpServerRecord = {
      id: randomUUID(),
      name,
      enabled: input.enabled ?? true,
      scope,
      ...(scope === "project" && input.projectPath ? { projectPath: resolve(input.projectPath) } : {}),
      ...(input.agents?.length ? { agents: [...new Set(input.agents)] } : {}),
      transport,
      origin: input.sources?.length || input.migratedFrom ? "imported" : "standalone",
      ...(input.migratedFrom ? { migratedFrom: input.migratedFrom } : {}),
      ...(input.sources?.length ? { sources: input.sources.map(src => ({ ...src })) } : {}),
      ...(input.requiresReauth ? { requiresReauth: true } : {}),
      credentialRevision: hasSecrets ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    };
    registry.servers.push(record);
    let saveCredentials = false;
    if (creds.credentials[name]) {
      delete creds.credentials[name];
      saveCredentials = true;
    }
    if (hasSecrets) {
      creds.credentials[record.id] = {
        binding: mcpCredentialBinding(record),
        revision: 1,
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
    unsetEnvKeys?: string[];
    headers?: Record<string, string>;
    requiresReauth?: boolean;
    expectedBinding?: McpCredentialBinding;
    expectedRevision?: number;
  },
  baseDir?: string,
): Promise<McpServerRecord> {
  return withMcpTransaction(baseDir, (registry, creds) => {
    const idx = patch.expectedBinding
      ? registry.servers.findIndex(item => item.id === patch.expectedBinding!.serverId)
      : registry.servers.findIndex(item => item.name === name);
    if (idx < 0) {
      if (patch.expectedBinding) {
        throw new McpStaleMutationError(`MCP server "${name}" was removed or recreated before this update completed.`);
      }
      throw new Error(`MCP server "${name}" was not found.`);
    }
    const existing = registry.servers[idx]!;
    if (patch.expectedBinding && !sameCredentialBinding(mcpCredentialBinding(existing), patch.expectedBinding)) {
      throw new McpStaleMutationError(`MCP server "${name}" endpoint changed before this update completed.`);
    }
    if (patch.expectedRevision !== undefined && serverCredentialRevision(existing) !== patch.expectedRevision) {
      throw new McpStaleMutationError(`MCP server "${name}" credentials were updated concurrently; rejecting stale update.`);
    }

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

    const unsetEnvSet = new Set(
      (patch.unsetEnvKeys ?? [])
        .map(k => k.trim())
        .filter(k => MCP_ENV_NAME_PATTERN.test(k) && !(patch.envSecrets && k in patch.envSecrets)),
    );
    if (nextTransport.type === "stdio" && (patch.envSecrets || unsetEnvSet.size > 0)) {
      const validKeys = patch.envSecrets ? Object.keys(patch.envSecrets).filter(k => MCP_ENV_NAME_PATTERN.test(k)) : [];
      const keys = [...new Set([...(nextTransport.envKeys ?? []), ...validKeys])]
        .filter(k => !unsetEnvSet.has(k))
        .sort();
      nextTransport = { type: "stdio", command: nextTransport.command, args: nextTransport.args, ...(keys.length ? { envKeys: keys } : {}) };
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

    const bumpCredentialRevision = transportChanged || saveCredentials || Boolean(patch.envSecrets || patch.headers || unsetEnvSet.size > 0);
    const nextRevision = bumpCredentialRevision
      ? serverCredentialRevision(existing) + 1
      : existing.credentialRevision;

    const updated: McpServerRecord = {
      ...existing,
      enabled: patch.enabled ?? existing.enabled,
      scope: nextScope,
      ...(nextScope === "project" ? { projectPath: resolve(patch.projectPath ?? existing.projectPath ?? process.cwd()) } : { projectPath: undefined }),
      ...(patch.agents === null ? { agents: undefined } : patch.agents ? { agents: [...new Set(patch.agents)] } : {}),
      transport: nextTransport,
      ...(nextRequiresReauth ? { requiresReauth: true } : { requiresReauth: undefined }),
      ...(nextRevision !== undefined ? { credentialRevision: nextRevision } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (updated.scope === "global") delete updated.projectPath;
    if (!updated.agents?.length) delete updated.agents;
    if (!updated.requiresReauth) delete updated.requiresReauth;

    registry.servers[idx] = updated;

    if (patch.envSecrets || patch.headers || unsetEnvSet.size > 0) {
      const baseCred = transportChanged ? undefined : creds.credentials[updated.id];
      let nextEnv = baseCred?.envSecrets ? { ...baseCred.envSecrets } : undefined;
      if (unsetEnvSet.size > 0 && nextEnv) {
        for (const key of unsetEnvSet) delete nextEnv[key];
      }
      if (patch.envSecrets) {
        nextEnv = {
          ...(nextEnv ?? {}),
          ...Object.fromEntries(Object.entries(patch.envSecrets).filter(([k]) => MCP_ENV_NAME_PATTERN.test(k))),
        };
      }
      const nextHeaders = patch.headers
        ? { ...(baseCred?.headers ?? {}), ...Object.fromEntries(Object.entries(patch.headers).filter(([k]) => k.trim().length > 0)) }
        : baseCred?.headers;
      const hasEnv = Boolean(nextEnv && Object.keys(nextEnv).length);
      const hasHeaders = Boolean(nextHeaders && Object.keys(nextHeaders).length);
      const hasOAuth = Boolean(baseCred?.oauthTokens || baseCred?.oauthClient || baseCred?.oauthDiscovery);
      if (hasEnv || hasHeaders || hasOAuth) {
        const nextCred: McpCredentialRecord = {
          ...baseCred,
          binding: mcpCredentialBinding(updated),
          revision: nextRevision,
        };
        if (hasEnv) nextCred.envSecrets = nextEnv;
        else delete nextCred.envSecrets;
        if (hasHeaders) nextCred.headers = nextHeaders;
        else delete nextCred.headers;
        creds.credentials[updated.id] = nextCred;
      } else {
        delete creds.credentials[updated.id];
      }
      if (creds.credentials[existing.name] && existing.name !== updated.id) {
        delete creds.credentials[existing.name];
      }
      saveCredentials = true;
    }

    return { saveRegistry: true, saveCredentials, result: updated };
  });
}

export async function removeMcpServer(
  name: string,
  baseDir?: string,
  options: { removedDiscovery?: { key: string; fingerprint: string; agents: string[] }[] } = {},
): Promise<boolean> {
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
    if (options.removedDiscovery?.length) {
      const nextDecisions = [...(registry.discoveryDecisions ?? [])];
      const now = new Date().toISOString();
      for (const item of options.removedDiscovery) {
        const idx = nextDecisions.findIndex(d => d.key === item.key);
        const record: McpDiscoveryDecision = {
          key: item.key,
          name: existing.name,
          decision: "removed",
          fingerprint: item.fingerprint,
          agents: [...new Set(item.agents)].sort(),
          decidedAt: now,
        };
        if (idx >= 0) nextDecisions[idx] = record;
        else nextDecisions.push(record);
      }
      registry.discoveryDecisions = nextDecisions;
    }
    return { saveRegistry: true, saveCredentials, result: true };
  });
}

function upsertDecision(registry: McpRegistryFile, next: McpDiscoveryDecision): void {
  const list = registry.discoveryDecisions ? [...registry.discoveryDecisions] : [];
  const idx = list.findIndex(item => item.key === next.key);
  if (idx >= 0) list[idx] = next;
  else list.push(next);
  registry.discoveryDecisions = list;
}

/**
 * Persist explicit user consent decisions (e.g. "Keep native configuration only")
 * without modifying `registry.servers` or native agent configs.
 */
export async function recordMcpDiscoveryDecisions(
  candidates: readonly Pick<McpConsentCandidate, "key" | "name" | "fingerprint" | "agents" | "existingServerId">[],
  decision: McpConsentAction,
  baseDir?: string,
): Promise<void> {
  if (!candidates.length) return;
  await withMcpTransaction(baseDir, registry => {
    const now = new Date().toISOString();
    for (const candidate of candidates) {
      const prev = registry.discoveryDecisions?.find(item => item.key === candidate.key);
      const adoptedFingerprint = decision === "adopted"
        ? candidate.fingerprint
        : (prev?.adoptedFingerprint ?? (prev?.decision === "adopted" ? prev.fingerprint : undefined));
      const declinedFingerprint = decision === "native_only" || decision === "removed"
        ? candidate.fingerprint
        : prev?.declinedFingerprint;
      const serverId = decision === "adopted"
        ? (candidate.existingServerId ?? prev?.serverId)
        : (prev?.serverId ?? candidate.existingServerId);
      upsertDecision(registry, {
        key: candidate.key,
        name: candidate.name,
        decision,
        fingerprint: candidate.fingerprint,
        ...(adoptedFingerprint ? { adoptedFingerprint } : {}),
        ...(declinedFingerprint ? { declinedFingerprint } : {}),
        agents: [...new Set(candidate.agents)].sort(),
        ...(serverId ? { serverId } : {}),
        decidedAt: now,
      });
    }
    return { saveRegistry: true, result: undefined };
  });
}

/**
 * Explicitly adopt user-approved discovered MCP candidates into Pace's registry.
 * Handles `"new"`, `"expanded_agents"`, and `"changed"` candidates atomically while
 * never copying foreign OAuth tokens, never overwriting unapproved entries, and never
 * silently merging unrelated servers that only share a name.
 */
export async function adoptDiscoveredMcpCandidates(
  candidates: readonly McpConsentCandidate[],
  baseDir?: string,
): Promise<{ added: string[]; updated: string[]; warnings: string[] }> {
  if (!candidates.length) return { added: [], updated: [], warnings: [] };
  return withMcpTransaction(baseDir, (registry, creds) => {
    const added: string[] = [];
    const updated: string[] = [];
    const warnings: string[] = [];
    let saveCredentials = false;
    const now = new Date().toISOString();
    const usedNames = new Set(registry.servers.map(s => s.name.toLowerCase()));

    const allocateUniqueName = (baseName: string, agent: string): string => {
      if (!usedNames.has(baseName.toLowerCase()) && !RESERVED_MCP_NAMES.has(baseName.toLowerCase())) {
        return baseName;
      }
      const prefixed = `${baseName}-${agent}`;
      if (!usedNames.has(prefixed.toLowerCase()) && !RESERVED_MCP_NAMES.has(prefixed.toLowerCase())) {
        return prefixed;
      }
      for (let suffix = 2; ; suffix++) {
        const candidate = `${prefixed}-${suffix}`;
        if (!usedNames.has(candidate.toLowerCase()) && !RESERVED_MCP_NAMES.has(candidate.toLowerCase())) {
          return candidate;
        }
      }
    };

    for (const candidate of candidates) {
      if (RESERVED_MCP_NAMES.has(candidate.name.toLowerCase())) continue;
      const envSecrets = candidate.envSecrets
        ? Object.fromEntries(Object.entries(candidate.envSecrets).filter(([k]) => MCP_ENV_NAME_PATTERN.test(k)))
        : undefined;
      const headers = candidate.headers
        ? Object.fromEntries(Object.entries(candidate.headers).filter(([k]) => k.trim().length > 0))
        : undefined;
      let validatedTransport: McpTransportConfig;
      try {
        validatedTransport = validateMcpTransport(
          candidate.transport.type === "stdio"
            ? { ...candidate.transport, envKeys: [...new Set([...(candidate.transport.envKeys ?? []), ...Object.keys(envSecrets ?? {})])] }
            : { ...candidate.transport, headerNames: [...new Set([...(candidate.transport.headerNames ?? []), ...Object.keys(headers ?? {})])] },
        );
      } catch (error) {
        warnings.push(`Skipped MCP server "${candidate.name}": ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }

      const existing = candidate.existingServerId
        ? registry.servers.find(s => s.id === candidate.existingServerId)
        : undefined;

      if (existing && candidate.kind === "expanded_agents") {
        const prevSources = existing.sources ?? [];
        const mergedSources = [...prevSources];
        for (const src of candidate.sources) {
          const idx = mergedSources.findIndex(s =>
            s.agent === src.agent
            && s.sourcePath === src.sourcePath
            && (s.nativeName ?? existing.name).toLowerCase() === (src.nativeName ?? candidate.name).toLowerCase(),
          );
          if (idx >= 0) mergedSources[idx] = { ...src };
          else mergedSources.push({ ...src });
        }
        existing.sources = mergedSources;
        if (existing.agents?.length) {
          existing.agents = [...new Set([...existing.agents, ...candidate.agents])];
        }
        existing.updatedAt = now;
        upsertDecision(registry, {
          key: candidate.key,
          name: existing.name,
          decision: "adopted",
          fingerprint: candidate.fingerprint,
          adoptedFingerprint: candidate.fingerprint,
          agents: [...new Set(candidate.agents)].sort(),
          serverId: existing.id,
          decidedAt: now,
        });
        updated.push(existing.name);
        continue;
      }

      if (existing && candidate.kind === "changed") {
        const prevEndpoint = canonicalMcpEndpoint(existing.transport);
        const nextEndpoint = canonicalMcpEndpoint(validatedTransport);
        const transportChanged = existing.transport.type !== validatedTransport.type || prevEndpoint !== nextEndpoint;
        const hasSecrets = Boolean((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length));
        if (transportChanged) {
          if (creds.credentials[existing.id]) {
            delete creds.credentials[existing.id];
            saveCredentials = true;
          }
          if (creds.credentials[existing.name] && existing.name !== existing.id) {
            delete creds.credentials[existing.name];
            saveCredentials = true;
          }
          existing.credentialRevision = serverCredentialRevision(existing) + 1;
        }
        existing.transport = validatedTransport;
        existing.sources = candidate.sources.map(src => ({ ...src }));
        if (existing.agents?.length && candidate.newAgents?.length) {
          existing.agents = [...new Set([...existing.agents, ...candidate.newAgents])];
        }
        if (candidate.requiresReauth) existing.requiresReauth = true;
        else if (transportChanged && existing.transport.type !== "stdio" && !existing.transport.bearerTokenEnvVar && !headers) existing.requiresReauth = true;
        if (hasSecrets) {
          const nextRev = serverCredentialRevision(existing) + 1;
          existing.credentialRevision = nextRev;
          const prevCred = transportChanged ? undefined : creds.credentials[existing.id];
          const nextCred: McpCredentialRecord = {
            ...(prevCred?.oauthTokens ? { oauthTokens: prevCred.oauthTokens } : {}),
            ...(prevCred?.oauthClient ? { oauthClient: prevCred.oauthClient } : {}),
            ...(prevCred?.oauthDiscovery ? { oauthDiscovery: prevCred.oauthDiscovery } : {}),
            binding: mcpCredentialBinding(existing),
            revision: nextRev,
            ...(envSecrets && Object.keys(envSecrets).length ? { envSecrets } : {}),
            ...(headers && Object.keys(headers).length ? { headers } : {}),
          };
          creds.credentials[existing.id] = nextCred;
          saveCredentials = true;
        } else if (!transportChanged && creds.credentials[existing.id]) {
          const prevCred = creds.credentials[existing.id]!;
          if (prevCred.envSecrets || prevCred.headers) {
            const nextRev = serverCredentialRevision(existing) + 1;
            existing.credentialRevision = nextRev;
            const nextCred: McpCredentialRecord = { ...prevCred, binding: mcpCredentialBinding(existing), revision: nextRev };
            delete nextCred.envSecrets;
            delete nextCred.headers;
            if (!nextCred.oauthTokens && !nextCred.oauthClient && !nextCred.oauthDiscovery) {
              delete creds.credentials[existing.id];
            } else {
              creds.credentials[existing.id] = nextCred;
            }
            saveCredentials = true;
          }
        }
        existing.updatedAt = now;
        if (registry.discoveryDecisions?.length) {
          registry.discoveryDecisions = registry.discoveryDecisions.filter(dec =>
            !(dec.serverId === existing.id && dec.decision === "adopted" && dec.key !== candidate.key),
          );
        }
        upsertDecision(registry, {
          key: candidate.key,
          name: existing.name,
          decision: "adopted",
          fingerprint: candidate.fingerprint,
          adoptedFingerprint: candidate.fingerprint,
          agents: [...new Set(candidate.agents)].sort(),
          serverId: existing.id,
          decidedAt: now,
        });
        updated.push(existing.name);
        continue;
      }

      // New adoption (or diverged/orphaned entry) — avoid merging unrelated colliding names or overwriting another agent's server.
      const primaryAgent = candidate.agents[0] ?? "codex";
      const targetName = allocateUniqueName(candidate.name, primaryAgent);
      const renamed = targetName.toLowerCase() !== candidate.name.toLowerCase();
      if (renamed) {
        warnings.push(`MCP server "${candidate.name}" conflicts with a different server of the same name; registered as "${targetName}".`);
      }
      const hasSecrets = Boolean((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length));
      const record: McpServerRecord = {
        id: randomUUID(),
        name: targetName,
        enabled: candidate.enabled,
        scope: candidate.scope,
        ...(candidate.scope === "project" && candidate.projectPath ? { projectPath: resolve(candidate.projectPath) } : {}),
        agents: [...new Set(candidate.agents)],
        transport: validatedTransport,
        origin: "imported",
        sources: candidate.sources.map(src => ({
          ...src,
          ...(renamed ? { nativeName: src.nativeName ?? candidate.name } : {}),
        })),
        ...(candidate.requiresReauth ? { requiresReauth: true } : {}),
        credentialRevision: hasSecrets ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      };
      registry.servers.push(record);
      usedNames.add(targetName.toLowerCase());
      added.push(targetName);
      if (candidate.divergedFromServerId) {
        const divergedFrom = registry.servers.find(s => s.id === candidate.divergedFromServerId);
        if (divergedFrom) {
          const remainingSources = (divergedFrom.sources ?? []).filter(src =>
            !candidate.sources.some(cSrc =>
              cSrc.agent === src.agent
              && cSrc.sourcePath === src.sourcePath
              && (cSrc.nativeName ?? candidate.name).toLowerCase() === (src.nativeName ?? divergedFrom.name).toLowerCase(),
            ),
          );
          if (remainingSources.length) {
            divergedFrom.sources = remainingSources;
            if (divergedFrom.agents?.length) {
              const stillBacked = new Set(remainingSources.map(s => s.agent));
              const narrowedAgents = divergedFrom.agents.filter(a => !candidate.agents.includes(a) || stillBacked.has(a));
              if (narrowedAgents.length) divergedFrom.agents = narrowedAgents;
            }
            divergedFrom.updatedAt = now;
            if (registry.discoveryDecisions?.length) {
              // Drop stale multi-agent decision whose fingerprint/agent set included the diverged source;
              // the remaining record still tracks its own sources, transport, and security digests.
              registry.discoveryDecisions = registry.discoveryDecisions.filter(dec =>
                !(dec.serverId === divergedFrom.id && dec.decision === "adopted" && dec.agents.some(a => candidate.agents.includes(a as AgentName))),
              );
            }
          }
        }
      }
      upsertDecision(registry, {
        key: candidate.key,
        name: targetName,
        decision: "adopted",
        fingerprint: candidate.fingerprint,
        adoptedFingerprint: candidate.fingerprint,
        agents: [...new Set(candidate.agents)].sort(),
        serverId: record.id,
        decidedAt: now,
      });
      if (hasSecrets) {
        creds.credentials[record.id] = {
          binding: mcpCredentialBinding(record),
          revision: 1,
          ...(envSecrets && Object.keys(envSecrets).length ? { envSecrets } : {}),
          ...(headers && Object.keys(headers).length ? { headers } : {}),
        };
        saveCredentials = true;
      }
    }

    return { saveRegistry: true, saveCredentials, result: { added, updated, warnings } };
  });
}

export async function getMcpServer(name: string, baseDir?: string): Promise<McpServerRecord | undefined> {
  const registry = await loadMcpRegistry(baseDir);
  return registry.servers.find(item => item.name === name);
}

export type CredentialCasOptions = {
  expectedBinding?: McpCredentialBinding;
  /** Compare against monotonic per-server credential revision so stale login/refresh/logout cannot overwrite or resurrect credentials. */
  expectedRevision?: number;
  /** Compare against prior access token so stale/losing concurrent refreshes cannot overwrite newer tokens. */
  expectedOAuthAccessToken?: string;
  /** If another writer already stored valid, unexpired tokens for the same binding, return them instead of mutating. */
  adoptNewerValidTokens?: boolean;
  /** Clear `requiresReauth` atomically in the same transaction when writing new OAuth tokens. */
  clearRequiresReauth?: boolean;
  nowMs?: number;
};

/**
 * Atomically update credentials for an MCP server under `.mcp.lock`.
 * Validates `(expectedBinding, expectedRevision, expectedOAuthAccessToken)` under the lock;
 * rejects stale writes after edit, removal, recreation, logout, or concurrent OAuth updates.
 */
export async function setMcpServerCredentials(
  name: string,
  patch: Partial<McpCredentialRecord>,
  baseDir?: string,
  options: CredentialCasOptions = {},
): Promise<{ status: "updated" | "adopted_newer"; credential: McpCredentialRecord; revision: number }> {
  return withMcpTransaction<{ status: "updated" | "adopted_newer"; credential: McpCredentialRecord; revision: number }>(baseDir, (registry, creds) => {
    const idx = options.expectedBinding
      ? registry.servers.findIndex(item => item.id === options.expectedBinding!.serverId)
      : registry.servers.findIndex(item => item.name === name);
    if (idx < 0) {
      if (options.expectedBinding) {
        throw new McpStaleMutationError(`MCP server "${name}" was removed or recreated; rejecting stale credential write.`);
      }
      throw new Error(`MCP server "${name}" was not found.`);
    }
    const record = registry.servers[idx]!;
    const currentBinding = mcpCredentialBinding(record);
    if (options.expectedBinding && !sameCredentialBinding(currentBinding, options.expectedBinding)) {
      throw new McpStaleMutationError(`MCP server "${name}" endpoint changed; rejecting stale credential write.`);
    }

    const currentRevision = serverCredentialRevision(record);
    const prev = creds.credentials[record.id];
    const compatiblePrev = prev && isCredentialCompatible(record, prev) ? prev : undefined;
    const prevAccessToken = compatiblePrev?.oauthTokens?.access_token;

    const revisionMismatch = options.expectedRevision !== undefined && currentRevision !== options.expectedRevision;
    const tokenMismatch = options.expectedOAuthAccessToken !== undefined && prevAccessToken !== options.expectedOAuthAccessToken;

    if (revisionMismatch || tokenMismatch) {
      if (
        options.adoptNewerValidTokens &&
        compatiblePrev?.oauthTokens?.access_token &&
        (options.expectedOAuthAccessToken === undefined || prevAccessToken !== options.expectedOAuthAccessToken) &&
        !isOAuthTokenExpired(compatiblePrev.oauthTokens, options.nowMs)
      ) {
        return { result: { status: "adopted_newer" as const, credential: compatiblePrev, revision: currentRevision } };
      }
      throw new McpStaleMutationError(
        `OAuth credentials for "${name}" were updated or cleared concurrently (revision ${currentRevision}); rejecting stale write.`,
      );
    }

    const nextRevision = currentRevision + 1;
    const next: McpCredentialRecord = {
      ...compatiblePrev,
      ...patch,
      binding: currentBinding,
      revision: nextRevision,
    };
    if (next.oauthTokens) {
      const expiresAt = oauthTokenExpiresAt(next.oauthTokens);
      if (expiresAt !== undefined) next.oauthTokens = { ...next.oauthTokens, expiresAt };
    }
    creds.credentials[record.id] = next;
    if (creds.credentials[record.name] && record.name !== record.id) delete creds.credentials[record.name];

    const updatedRecord: McpServerRecord = {
      ...record,
      credentialRevision: nextRevision,
      updatedAt: new Date().toISOString(),
    };
    if (options.clearRequiresReauth && updatedRecord.requiresReauth) {
      delete updatedRecord.requiresReauth;
    }
    registry.servers[idx] = updatedRecord;

    return {
      saveCredentials: true,
      saveRegistry: true,
      result: { status: "updated" as const, credential: next, revision: nextRevision },
    };
  });
}

export async function clearMcpServerOAuth(
  name: string,
  baseDir?: string,
  options: {
    expectedBinding?: McpCredentialBinding;
    expectedRevision?: number;
    expectedOAuthAccessToken?: string;
    setRequiresReauth?: boolean;
    ignoreStale?: boolean;
    onResultRevision?: (revision: number) => void;
  } = {},
): Promise<boolean> {
  return withMcpTransaction(baseDir, (registry, creds) => {
    const idx = options.expectedBinding
      ? registry.servers.findIndex(item => item.id === options.expectedBinding!.serverId)
      : registry.servers.findIndex(item => item.name === name);
    const record = idx >= 0 ? registry.servers[idx]! : undefined;
    if (options.expectedBinding) {
      if (!record || !sameCredentialBinding(mcpCredentialBinding(record), options.expectedBinding)) {
        if (options.ignoreStale) return { result: false };
        throw new McpStaleMutationError(`MCP server "${name}" changed or was removed; rejecting stale credential clear.`);
      }
    }
    const currentRevision = record ? serverCredentialRevision(record) : 0;
    if (options.expectedRevision !== undefined && record && currentRevision !== options.expectedRevision) {
      if (options.ignoreStale) {
        return { result: false };
      }
      throw new McpStaleMutationError(
        `OAuth credentials for "${name}" were updated concurrently (revision ${currentRevision} !== ${options.expectedRevision}); rejecting stale logout.`,
      );
    }

    const key = record ? record.id : name;
    const existing = creds.credentials[key] ?? creds.credentials[name];
    if (options.expectedOAuthAccessToken !== undefined) {
      const curTok = existing?.oauthTokens?.access_token;
      if (curTok && curTok !== options.expectedOAuthAccessToken) {
        if (options.ignoreStale) {
          return { result: false };
        }
        throw new McpStaleMutationError(`OAuth credentials for "${name}" were replaced concurrently; rejecting stale clear.`);
      }
    }

    let saveCredentials = false;
    const hadOAuth = Boolean(existing && (existing.oauthTokens || existing.oauthClient || existing.oauthDiscovery));
    if (hadOAuth && existing) {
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
      saveCredentials = true;
    }

    let saveRegistry = false;
    let nextRevision = currentRevision;
    let requiresReauthChanged = false;
    // Always advance credentialRevision when clearing/logging out on an existing record,
    // even when no OAuth credentials were persisted yet, so in-flight logins/refreshes cannot race past logout.
    if (record) {
      nextRevision = currentRevision + 1;
      if (creds.credentials[key]) {
        creds.credentials[key] = { ...creds.credentials[key]!, revision: nextRevision };
        saveCredentials = true;
      }
      const nextRecord: McpServerRecord = {
        ...record,
        credentialRevision: nextRevision,
        updatedAt: new Date().toISOString(),
      };
      if (options.setRequiresReauth && nextRecord.transport.type !== "stdio" && !nextRecord.requiresReauth) {
        nextRecord.requiresReauth = true;
        requiresReauthChanged = true;
      }
      registry.servers[idx] = nextRecord;
      saveRegistry = true;
    }
    options.onResultRevision?.(nextRevision);
    return { saveCredentials, saveRegistry, result: hadOAuth || requiresReauthChanged };
  });
}

/**
 * Atomically register newly discovered native MCP configurations in Pace's existing registry.
 * - Matches existing records by provenance first so repeated runs never duplicate or overwrite edits/disabled states.
 * - Merges identical-transport discoveries from multiple native configs/agents into one entry preserving original scope.
 * - Renames colliding unrelated servers (`<name>-<agent>`) instead of silently merging them.
 * - Writes nothing when no new server or provenance entry needs to be recorded.
 */
export async function syncDiscoveredMcpServers(
  entries: readonly DiscoveredMcpEntry[],
  baseDir?: string,
): Promise<{
  added: string[];
  merged: string[];
  skippedReserved: string[];
  needsReauth: string[];
  warnings: string[];
}> {
  if (!entries.length) {
    return { added: [], merged: [], skippedReserved: [], needsReauth: [], warnings: [] };
  }
  return withMcpTransaction(baseDir, (registry, creds) => {
    const added: string[] = [];
    const merged: string[] = [];
    const skippedReserved: string[] = [];
    const needsReauth: string[] = [];
    const warnings: string[] = [];
    let saveRegistry = false;
    let saveCredentials = false;

    const usedNames = new Set(registry.servers.map(s => s.name.toLowerCase()));
    const matchesProvenance = (record: McpServerRecord, entry: DiscoveredMcpEntry): boolean =>
      Boolean(record.sources?.some(src =>
        src.agent === entry.agent
        && src.sourcePath === entry.sourcePath
        && (src.nativeName ?? record.name).toLowerCase() === entry.name.toLowerCase(),
      ));

    const allocateUniqueName = (baseName: string, agent: AgentName): string => {
      if (!usedNames.has(baseName.toLowerCase()) && !RESERVED_MCP_NAMES.has(baseName.toLowerCase())) {
        return baseName;
      }
      const prefixed = `${baseName}-${agent}`;
      if (!usedNames.has(prefixed.toLowerCase()) && !RESERVED_MCP_NAMES.has(prefixed.toLowerCase())) {
        return prefixed;
      }
      for (let suffix = 2; ; suffix++) {
        const candidate = `${prefixed}-${suffix}`;
        if (!usedNames.has(candidate.toLowerCase()) && !RESERVED_MCP_NAMES.has(candidate.toLowerCase())) {
          return candidate;
        }
      }
    };

    for (const entry of entries) {
      if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) {
        skippedReserved.push(entry.name);
        continue;
      }
      let validatedTransport: McpTransportConfig;
      const envSecrets = entry.envSecrets
        ? Object.fromEntries(Object.entries(entry.envSecrets).filter(([k]) => MCP_ENV_NAME_PATTERN.test(k)))
        : undefined;
      const headers = entry.headers
        ? Object.fromEntries(Object.entries(entry.headers).filter(([k]) => k.trim().length > 0))
        : undefined;
      try {
        validatedTransport = validateMcpTransport(
          entry.transport.type === "stdio"
            ? { ...entry.transport, envKeys: [...new Set([...(entry.transport.envKeys ?? []), ...Object.keys(envSecrets ?? {})])] }
            : { ...entry.transport, headerNames: [...new Set([...(entry.transport.headerNames ?? []), ...Object.keys(headers ?? {})])] },
        );
      } catch (error) {
        warnings.push(`Skipped ${entry.agent} MCP server "${entry.name}": ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }

      // 1. Exact provenance match: already discovered from this exact source & native key.
      const existingByProvenance = registry.servers.find(record => matchesProvenance(record, entry));
      if (existingByProvenance) {
        const src = existingByProvenance.sources?.find(s =>
          s.agent === entry.agent
          && s.sourcePath === entry.sourcePath
          && (s.nativeName ?? existingByProvenance.name).toLowerCase() === entry.name.toLowerCase(),
        );
        const nextUnsupported = entry.unsupportedOptions?.length ? [...entry.unsupportedOptions].sort() : undefined;
        const prevUnsupported = src?.unsupportedOptions?.length ? [...src.unsupportedOptions].sort() : undefined;
        if (src && JSON.stringify(prevUnsupported ?? []) !== JSON.stringify(nextUnsupported ?? [])) {
          if (nextUnsupported) src.unsupportedOptions = nextUnsupported;
          else delete src.unsupportedOptions;
          saveRegistry = true;
        }
        continue;
      }

      // 2. Same logical name + identical transport + identical auth/credentials: merge provenance safely without overwriting user edits/disabled state.
      const sameStringRecord = (a?: Record<string, string>, b?: Record<string, string>): boolean => {
        const ea = Object.entries(a ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
        const eb = Object.entries(b ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
        return ea.length === eb.length && ea.every(([ka, va], idx) => ka === eb[idx]![0] && va === eb[idx]![1]);
      };
      const sameTransportMatch = registry.servers.find(record => {
        const matchesName = record.name.toLowerCase() === entry.name.toLowerCase()
          || Boolean(record.sources?.some(src => (src.nativeName ?? record.name).toLowerCase() === entry.name.toLowerCase()));
        if (!matchesName) return false;
        if (!sameMcpTransport(record.transport, validatedTransport)) return false;
        if (Boolean(record.requiresReauth) !== Boolean(entry.requiresReauth)) return false;
        const rBearer = record.transport.type !== "stdio" ? (record.transport.bearerTokenEnvVar ?? "") : "";
        const eBearer = validatedTransport.type !== "stdio" ? (validatedTransport.bearerTokenEnvVar ?? "") : "";
        if (rBearer !== eBearer) return false;
        const bound = resolveBoundCredential(record, creds).credential;
        return sameStringRecord(bound?.envSecrets, envSecrets) && sameStringRecord(bound?.headers, headers);
      });
      if (sameTransportMatch) {
        const isPaceCreated = !sameTransportMatch.sources?.length && !sameTransportMatch.migratedFrom;
        if (isPaceCreated) {
          // Never narrow or convert a manually created Pace server into a discovered one.
          continue;
        }
        const prevSources = sameTransportMatch.sources ?? [];
        const hadAgentSource = prevSources.some(src => src.agent === entry.agent)
          || sameTransportMatch.migratedFrom === entry.agent;
        const nextSource: McpProvenance = {
          agent: entry.agent,
          sourcePath: entry.sourcePath,
          ...(entry.sourceKind ? { sourceKind: entry.sourceKind } : {}),
          ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
          ...(entry.readOnly ? { readOnly: true } : {}),
          ...(sameTransportMatch.name !== entry.name ? { nativeName: entry.name } : {}),
          ...(entry.unsupportedOptions?.length ? { unsupportedOptions: [...entry.unsupportedOptions] } : {}),
        };
        sameTransportMatch.sources = [...prevSources, nextSource];
        // Only broaden agent scope when discovering this identical server from a genuinely new agent source;
        // if that agent's source was already recorded and the user later narrowed scope, respect the user's choice.
        if (!hadAgentSource && sameTransportMatch.agents?.length && !sameTransportMatch.agents.includes(entry.agent)) {
          sameTransportMatch.agents = [...sameTransportMatch.agents, entry.agent];
        }
        saveRegistry = true;
        merged.push(sameTransportMatch.name);
        continue;
      }

      // 3. New server or name collision with an unrelated server (never silently merge unrelated servers).
      const targetName = allocateUniqueName(entry.name, entry.agent);
      const renamed = targetName.toLowerCase() !== entry.name.toLowerCase();
      if (renamed) {
        warnings.push(`MCP server "${entry.name}" from ${entry.agent} conflicts with a different server of the same name; registered as "${targetName}".`);
      }
      const now = new Date().toISOString();
      const scope: McpServerScope = entry.scope;
      const hasSecrets = Boolean((envSecrets && Object.keys(envSecrets).length) || (headers && Object.keys(headers).length));
      const record: McpServerRecord = {
        id: randomUUID(),
        name: targetName,
        enabled: entry.enabled,
        scope,
        ...(scope === "project" && entry.projectPath ? { projectPath: resolve(entry.projectPath) } : {}),
        agents: [entry.agent],
        transport: validatedTransport,
        origin: "imported",
        sources: [{
          agent: entry.agent,
          sourcePath: entry.sourcePath,
          ...(entry.sourceKind ? { sourceKind: entry.sourceKind } : {}),
          ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
          ...(entry.readOnly ? { readOnly: true } : {}),
          ...(renamed ? { nativeName: entry.name } : {}),
          ...(entry.unsupportedOptions?.length ? { unsupportedOptions: [...entry.unsupportedOptions] } : {}),
        }],
        ...(entry.requiresReauth ? { requiresReauth: true } : {}),
        credentialRevision: hasSecrets ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      };
      registry.servers.push(record);
      usedNames.add(targetName.toLowerCase());
      saveRegistry = true;
      added.push(targetName);
      if (entry.requiresReauth) needsReauth.push(targetName);

      if (hasSecrets) {
        creds.credentials[record.id] = {
          binding: mcpCredentialBinding(record),
          revision: 1,
          ...(envSecrets && Object.keys(envSecrets).length ? { envSecrets } : {}),
          ...(headers && Object.keys(headers).length ? { headers } : {}),
        };
        saveCredentials = true;
      }
    }

    return {
      saveRegistry,
      saveCredentials,
      result: { added, merged, skippedReserved, needsReauth, warnings },
    };
  });
}

export async function listMcpServerViews(options: {
  baseDir?: string;
  project?: string;
  includeAllProjects?: boolean;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  nativeCollisionMaps?: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>>;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
} = {}): Promise<McpServerView[]> {
  const { registry, creds } = await readConsistentMcpSnapshot(options.baseDir);
  const nameCounts = new Map<string, number>();
  for (const r of registry.servers) {
    const k = r.name.toLowerCase();
    nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
  }
  return registry.servers
    .filter(record => options.includeAllProjects || !options.project || serverAppliesToProject(record, options.project))
    .map(record => {
      const resolved = resolveBoundCredential(record, creds);
      const nativeCollisions: Partial<Record<AgentName, "enabled" | "disabled">> = {};
      if (options.nativeCollisionMaps) {
        for (const agent of ["codex", "agy"] as const) {
          const agentMap = options.nativeCollisionMaps[agent];
          if (!agentMap) continue;
          const nativeKey = (record.sources?.find(src => src.agent === agent)?.nativeName ?? record.name).toLowerCase();
          const state = agentMap[nativeKey];
          if (state) nativeCollisions[agent] = state;
        }
      }
      const regKey = `pace:${record.id}`;
      const scopedKey = mcpVerificationCacheKey(regKey, options.project);
      const verification = options.verifications?.get(scopedKey)
        ?? options.verifications?.get(regKey)
        ?? ((nameCounts.get(record.name.toLowerCase()) ?? 0) === 1 ? options.verifications?.get(record.name) : undefined);
      return toMcpServerView(record, {
        credential: resolved.credential,
        incompatibleCredential: resolved.incompatible,
        verification,
        capabilitiesByAgent: options.capabilitiesByAgent,
        nativeCollisions,
        env: options.env,
        nowMs: options.nowMs,
      });
    });
}
