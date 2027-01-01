import { accessSync, constants as fsConstants } from "node:fs";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  auth,
  discoverOAuthServerInfo,
  refreshAuthorization,
  selectResourceURL,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  MCP_ENV_NAME_PATTERN,
  McpAmbiguousTargetError,
  McpStaleMutationError,
  RESERVED_MCP_NAMES,
  addMcpServer,
  clearMcpServerOAuth,
  getMcpServer,
  getNativeMcpDisplayName,
  inspectNativeMcpDiscovery,
  isCredentialCompatible,
  isImportedMcpRecord,
  isOAuthTokenExpired,
  isRestrictiveMcpOption,
  isSecurityRelevantMcpOption,
  isTransportSupportedForAgent,
  mcpBaseDir,
  mcpConfigFingerprint,
  mcpCredentialBinding,
  readAllNativeMcpEntries,
  readConsistentMcpSnapshot,
  readNativeMcpMapForAgent,
  redactMcpSecrets,
  removeMcpServer,
  resolveBoundCredential,
  resolveNativeMcpEntryForTest,
  serverAppliesToProject,
  serverCredentialRevision,
  setMcpServerCredentials,
  summarizeMcpOptions,
  updateMcpServer,
  type DiscoveredMcpEntry,
  type McpAgentCapabilities,
  type McpConsentCandidate,
  type McpCredentialBinding,
  type McpCredentialRecord,
  type McpOAuthTokensRecord,
  type McpServerOrigin,
  type McpServerRecord,
  type McpServerScope,
  type McpServerView,
  type McpSessionServerEntry,
  type McpSourceKind,
  type McpToolInfo,
  type McpTransportConfig,
  type McpVerificationState,
  type NativeMcpAdapter,
} from "../core/mcp/index.js";
import { openLink } from "../core/system/links.js";
import type { AgentName } from "../shared/usage.js";

const DEFAULT_OAUTH_TIMEOUT_MS = 120_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 15_000;
const MAX_TOOL_PAGES = 50;

type RefreshResult =
  | { status: "none" }
  | { status: "valid" | "refreshed"; tokens: McpOAuthTokensRecord }
  | { status: "auth_required"; reason: string; revision?: number; stale?: boolean };

const inflightRefreshes = new Map<string, Promise<RefreshResult>>();

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function collectKnownSecrets(
  record?: McpServerRecord,
  credential?: McpCredentialRecord,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const secrets: string[] = [];
  if (credential?.oauthTokens?.access_token) secrets.push(credential.oauthTokens.access_token);
  if (credential?.oauthTokens?.refresh_token) secrets.push(credential.oauthTokens.refresh_token);
  if (credential?.oauthClient && typeof credential.oauthClient.client_secret === "string") {
    secrets.push(credential.oauthClient.client_secret);
  }
  for (const val of Object.values(credential?.envSecrets ?? {})) secrets.push(val);
  for (const val of Object.values(credential?.headers ?? {})) secrets.push(val);
  if (record && record.transport.type !== "stdio" && record.transport.bearerTokenEnvVar) {
    const token = env[record.transport.bearerTokenEnvVar]?.trim();
    if (token) secrets.push(token);
  }
  return secrets;
}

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

function buildOAuthTokensRecord(tokens: OAuthTokens, previous?: McpOAuthTokensRecord, nowMs = Date.now()): McpOAuthTokensRecord {
  const expiresIn = typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) ? tokens.expires_in : undefined;
  const expiresAt = expiresIn !== undefined ? nowMs + expiresIn * 1000 : undefined;
  const issuer = typeof (tokens as Record<string, unknown>).issuer === "string"
    ? String((tokens as Record<string, unknown>).issuer)
    : previous?.issuer;
  return {
    access_token: tokens.access_token,
    token_type: tokens.token_type || "Bearer",
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : previous?.refresh_token ? { refresh_token: previous.refresh_token } : {}),
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(tokens.scope ? { scope: tokens.scope } : previous?.scope ? { scope: previous.scope } : {}),
    obtainedAt: nowMs,
    ...(issuer ? { issuer } : {}),
  };
}

/**
 * Verify stored OAuth tokens are bound to this server's identity + endpoint and not expired.
 * Coalesces in-flight refreshes, verifies `(serverId, endpoint, access_token)` CAS on write,
 * rejects stale writes after server edit/removal/recreation, and adopts newer tokens won by concurrent writers.
 */
export async function ensureFreshMcpOAuthTokens(
  record: McpServerRecord,
  credential: McpCredentialRecord | undefined,
  options: {
    baseDir?: string;
    signal?: AbortSignal;
    nowMs?: number;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
    expectedRevision?: number;
  } = {},
): Promise<RefreshResult> {
  if (record.transport.type === "stdio") return { status: "none" };
  if (!credential?.oauthTokens?.access_token) return { status: "none" };
  if (!isCredentialCompatible(record, credential)) {
    return {
      status: "auth_required",
      reason: `Stored OAuth credentials for "${record.name}" do not match its current endpoint; re-run 'pace mcp login ${record.name}'.`,
    };
  }
  const nowMs = options.nowMs ?? Date.now();
  if (!isOAuthTokenExpired(credential.oauthTokens, nowMs)) {
    return { status: "valid", tokens: credential.oauthTokens };
  }
  const staleAccessToken = credential.oauthTokens.access_token;
  const callerRevision = options.expectedRevision ?? credential.revision ?? serverCredentialRevision(record);
  const expectedBinding = mcpCredentialBinding(record);
  const flightKey = JSON.stringify([mcpBaseDir(options.baseDir), expectedBinding.serverId, expectedBinding.endpoint, staleAccessToken, callerRevision]);

  let pending = inflightRefreshes.get(flightKey);
  if (!pending) {
    pending = (async (): Promise<RefreshResult> => {
      // Check fresh storage snapshot first: adopt valid newer tokens from another winner,
      // but NEVER rebase stale credentials onto a concurrent writer's revision.
      const latestSnap = await readConsistentMcpSnapshot(options.baseDir);
      const latestRecord = latestSnap.registry.servers.find(s => s.id === expectedBinding.serverId);
      if (!latestRecord || latestRecord.transport.type === "stdio" || mcpCredentialBinding(latestRecord).endpoint !== expectedBinding.endpoint || latestRecord.transport.type !== expectedBinding.transportType) {
        return {
          status: "auth_required",
          stale: true,
          reason: `MCP server "${record.name}" changed or was removed; reauthorize the updated configuration.`,
        };
      }
      const latestRevision = serverCredentialRevision(latestRecord);
      const latestCred = resolveBoundCredential(latestRecord, latestSnap.creds).credential;
      if (latestRevision !== callerRevision) {
        if (
          latestCred?.oauthTokens?.access_token &&
          latestCred.oauthTokens.access_token !== staleAccessToken &&
          !isOAuthTokenExpired(latestCred.oauthTokens, options.nowMs ?? Date.now())
        ) {
          return { status: "refreshed", tokens: latestCred.oauthTokens };
        }
        return {
          status: "auth_required",
          stale: true,
          reason: `OAuth credentials for "${record.name}" were updated or cleared concurrently (revision ${latestRevision} !== ${callerRevision}); run 'pace mcp login ${record.name}'.`,
        };
      }
      const expectedRevision = callerRevision;
      if (!latestCred?.oauthTokens?.access_token) {
        return { status: "auth_required", stale: true, reason: `OAuth credentials for "${record.name}" were cleared; run 'pace mcp login ${record.name}'.` };
      }
      if (!isOAuthTokenExpired(latestCred.oauthTokens, options.nowMs ?? Date.now())) {
        return { status: "refreshed", tokens: latestCred.oauthTokens };
      }

      const activeCred = latestCred;
      const activeStaleToken = activeCred.oauthTokens!.access_token;
      const refreshToken = activeCred.oauthTokens!.refresh_token;
      if (!refreshToken) {
        return {
          status: "auth_required",
          reason: `OAuth access token for "${record.name}" expired and has no refresh token; run 'pace mcp login ${record.name}'.`,
        };
      }
      const clientInfo = activeCred.oauthClient as OAuthClientInformationMixed | undefined;
      if (!clientInfo || typeof clientInfo.client_id !== "string") {
        return {
          status: "auth_required",
          reason: `OAuth token for "${record.name}" expired and client registration metadata is missing; run 'pace mcp login ${record.name}'.`,
        };
      }

      const abortCtrl = new AbortController();
      const onAbort = () => abortCtrl.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => abortCtrl.abort(), options.timeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS);
      timer.unref?.();
      const baseFetch = options.fetchFn ?? fetch;
      const fetchWithAbort: typeof fetch = (input, init) => {
        const combined = init?.signal ? AbortSignal.any([init.signal, abortCtrl.signal]) : abortCtrl.signal;
        return baseFetch(input, { ...init, signal: combined });
      };

      try {
        const cachedDiscovery = activeCred.oauthDiscovery as OAuthDiscoveryState | undefined;
        const discovery = cachedDiscovery?.authorizationServerUrl
          ? cachedDiscovery
          : await discoverOAuthServerInfo(latestRecord.transport.url, { fetchFn: fetchWithAbort });
        const discoveredIssuer = discovery.authorizationServerMetadata?.issuer ?? discovery.authorizationServerUrl;
        if (activeCred.oauthTokens?.issuer && discoveredIssuer && activeCred.oauthTokens.issuer !== discoveredIssuer) {
          return {
            status: "auth_required",
            reason: `OAuth issuer changed for "${record.name}"; run 'pace mcp login ${record.name}' to reauthorize.`,
          };
        }
        const resource = await selectResourceURL(
          latestRecord.transport.url,
          {
            get redirectUrl() { return undefined; },
            get clientMetadata() { return { redirect_uris: [] }; },
            clientInformation: () => clientInfo,
            tokens: () => activeCred.oauthTokens as unknown as OAuthTokens,
            saveTokens: () => {},
            redirectToAuthorization: () => {},
            saveCodeVerifier: () => {},
            codeVerifier: () => "",
          },
          discovery.resourceMetadata,
        );
        const refreshed = await refreshAuthorization(discovery.authorizationServerUrl, {
          metadata: discovery.authorizationServerMetadata,
          clientInformation: clientInfo,
          refreshToken,
          resource,
          fetchFn: fetchWithAbort,
        });
        const nextTokens = buildOAuthTokensRecord(
          { ...refreshed, ...(discoveredIssuer ? { issuer: discoveredIssuer } : {}) } as OAuthTokens,
          activeCred.oauthTokens,
          options.nowMs ?? Date.now(),
        );
        const saved = await setMcpServerCredentials(
          record.name,
          {
            oauthTokens: nextTokens,
            oauthDiscovery: discovery as unknown as Record<string, unknown>,
          },
          options.baseDir,
          {
            expectedBinding,
            expectedRevision,
            expectedOAuthAccessToken: activeStaleToken,
            adoptNewerValidTokens: true,
            clearRequiresReauth: true,
            nowMs: options.nowMs,
          },
        );
        return {
          status: "refreshed",
          tokens: saved.credential.oauthTokens ?? nextTokens,
        };
      } catch (error) {
        if (error instanceof McpStaleMutationError) {
          return {
            status: "auth_required",
            stale: true,
            reason: error.message,
          };
        }
        const rawMsg = error instanceof Error ? error.message : String(error);
        const errorCode = typeof (error as { errorCode?: unknown })?.errorCode === "string"
          ? (error as { errorCode: string }).errorCode
          : "";
        // Check fresh snapshot: adopt winner's newer valid tokens on rotation race, or reject stale mutation if cleared/changed.
        const postSnap = await readConsistentMcpSnapshot(options.baseDir).catch(() => undefined);
        const postRec = postSnap?.registry.servers.find(s => s.id === expectedBinding.serverId);
        if (postRec && mcpCredentialBinding(postRec).endpoint === expectedBinding.endpoint) {
          const postRev = serverCredentialRevision(postRec);
          const postCred = resolveBoundCredential(postRec, postSnap!.creds).credential;
          if (
            postCred?.oauthTokens?.access_token &&
            postCred.oauthTokens.access_token !== activeStaleToken &&
            !isOAuthTokenExpired(postCred.oauthTokens, options.nowMs ?? Date.now())
          ) {
            return { status: "refreshed", tokens: postCred.oauthTokens };
          }
          if (postRev !== expectedRevision) {
            return {
              status: "auth_required",
              stale: true,
              reason: `OAuth credentials for "${record.name}" were updated or cleared concurrently; run 'pace mcp login ${record.name}'.`,
            };
          }
        }
        let clearedRevision: number | undefined;
        let clearedAttempted = false;
        if (/invalid_grant|invalid_token|invalid_client|unauthorized|\b400\b|\b401\b/i.test(`${errorCode} ${rawMsg}`)) {
          clearedAttempted = true;
          await clearMcpServerOAuth(record.name, options.baseDir, {
            expectedBinding,
            expectedRevision,
            expectedOAuthAccessToken: activeStaleToken,
            setRequiresReauth: true,
            ignoreStale: true,
            onResultRevision: r => { clearedRevision = r; },
          }).catch(() => {});
        }
        const safeMsg = redactMcpSecrets(rawMsg, collectKnownSecrets(record, activeCred));
        return {
          status: "auth_required",
          ...(clearedAttempted && clearedRevision === undefined ? { stale: true } : {}),
          ...(clearedRevision !== undefined ? { revision: clearedRevision } : {}),
          reason: `OAuth token refresh failed for "${record.name}" (${safeMsg.slice(0, 140)}); run 'pace mcp login ${record.name}'.`,
        };
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    })().finally(() => {
      if (inflightRefreshes.get(flightKey) === pending) inflightRefreshes.delete(flightKey);
    });
    inflightRefreshes.set(flightKey, pending);
  }

  return pending;
}

async function resolveHttpHeaders(
  record: McpServerRecord,
  credential: McpCredentialRecord | undefined,
  incompatibleCredential: boolean,
  env: NodeJS.ProcessEnv,
  options: { baseDir?: string; signal?: AbortSignal; nowMs?: number; fetchFn?: typeof fetch } = {},
): Promise<{ headers: Record<string, string>; missingAuthNotice?: string }> {
  if (record.transport.type === "stdio") return { headers: {} };
  if (incompatibleCredential) {
    return {
      headers: {},
      missingAuthNotice: `MCP server "${record.name}" credentials do not match its current endpoint; reauthorize before use.`,
    };
  }
  const bound = credential && isCredentialCompatible(record, credential) ? credential : undefined;
  const headers: Record<string, string> = { ...(bound?.headers ?? {}) };

  if (bound?.oauthTokens?.access_token) {
    const refreshed = await ensureFreshMcpOAuthTokens(record, bound, options);
    if (refreshed.status === "valid" || refreshed.status === "refreshed") {
      headers.Authorization = `${refreshed.tokens.token_type || "Bearer"} ${refreshed.tokens.access_token}`;
      return { headers };
    }
    if (refreshed.status === "auth_required") {
      return { headers: {}, missingAuthNotice: refreshed.reason };
    }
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
 * Uses crash-consistent locked reads, filters by enabled state, project scope, agent scope,
 * negotiated `mcpCapabilities`, auth validity/refresh, Codex native collision avoidance,
 * and prevents duplicates or shadowing of internal `pace_memory`.
 */
export async function buildSessionMcpServers(options: {
  agent: string;
  capabilities?: McpAgentCapabilities;
  project: string;
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
  env?: NodeJS.ProcessEnv;
  reservedNames?: ReadonlySet<string>;
  signal?: AbortSignal;
  nowMs?: number;
  fetchFn?: typeof fetch;
}): Promise<{ servers: McpServer[]; entries: McpSessionServerEntry[]; notices: string[] }> {
  const env = options.env ?? process.env;
  const reserved = new Set([...RESERVED_MCP_NAMES, ...(options.reservedNames ?? [])]);
  const notices: string[] = [];

  let nativeMap: Map<string, "enabled" | "disabled"> | undefined;
  let allNativeEntries: DiscoveredMcpEntry[] = [];
  let registry;
  let creds;
  try {
    const [nativeLookup, allNative, snap] = await Promise.all([
      readNativeMcpMapForAgent(options.agent, {
        project: options.project,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
      }),
      readAllNativeMcpEntries({
        project: options.project,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
      }),
      readConsistentMcpSnapshot(options.baseDir),
    ]);
    nativeMap = nativeLookup.map;
    allNativeEntries = allNative.entries;
    ({ registry, creds } = snap);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    notices.push(`External MCP servers skipped: ${redactMcpSecrets(msg)}`);
    return { servers: [], entries: [], notices };
  }

  const servers: McpServer[] = [];
  const entries: McpSessionServerEntry[] = [];
  const seen = new Set<string>();
  const presentByAgent = new Set(
    allNativeEntries.map(entry => `${entry.agent}\0${entry.name.toLowerCase()}`),
  );
  const presentByAgentAndPath = new Set(
    allNativeEntries.map(entry => `${entry.agent}\0${resolve(entry.sourcePath)}\0${entry.name.toLowerCase()}`),
  );

  for (const record of registry.servers) {
    if (!record.enabled) continue;
    if (!serverAppliesToProject(record, options.project)) continue;
    if (record.agents?.length && !record.agents.includes(options.agent as AgentName)) continue;
    const lower = record.name.toLowerCase();
    if (reserved.has(lower)) {
      notices.push(`MCP server "${record.name}" collides with a reserved internal server name; skipped.`);
      continue;
    }
    if (seen.has(lower)) {
      notices.push(`Duplicate MCP server "${record.name}" skipped.`);
      continue;
    }
    // Prevent both total and per-agent partial resurrection of removed native MCPs via stale imported copies.
    if (isImportedMcpRecord(record)) {
      const agentLabel = getNativeMcpDisplayName(options.agent);
      const sources = record.sources ?? [];
      const agentSources = sources.filter(src => src.agent === options.agent);
      if (agentSources.length > 0) {
        const stillPresentForAgent = agentSources.some(src => {
          const nativeName = (src.nativeName ?? record.name).toLowerCase();
          return src.sourcePath
            ? presentByAgentAndPath.has(`${src.agent}\0${resolve(src.sourcePath)}\0${nativeName}`)
            : presentByAgent.has(`${src.agent}\0${nativeName}`);
        });
        if (!stillPresentForAgent) {
          notices.push(
            `MCP server "${record.name}" was removed from ${agentLabel} native config; skipped to avoid resurrecting it.`,
          );
          continue;
        }
      } else if (sources.length > 0) {
        const anySourceStillPresent = sources.some(src => {
          const nativeName = (src.nativeName ?? record.name).toLowerCase();
          return src.sourcePath
            ? presentByAgentAndPath.has(`${src.agent}\0${resolve(src.sourcePath)}\0${nativeName}`)
            : presentByAgent.has(`${src.agent}\0${nativeName}`);
        });
        if (!anySourceStillPresent) {
          notices.push(`MCP server "${record.name}" was removed from native config; skipped to avoid resurrecting it.`);
          continue;
        }
      } else if (record.migratedFrom === options.agent && !presentByAgent.has(`${options.agent}\0${lower}`)) {
        notices.push(
          `MCP server "${record.name}" was removed from ${agentLabel} native config; skipped to avoid resurrecting it.`,
        );
        continue;
      }
    }
    const nativeKey = (record.sources?.find(src => src.agent === options.agent)?.nativeName ?? record.name).toLowerCase();
    if (nativeMap?.has(nativeKey)) {
      const nativeState = nativeMap.get(nativeKey);
      if (nativeState === "disabled") {
        const agentLabel = getNativeMcpDisplayName(options.agent);
        notices.push(
          `MCP server "${record.name}" is disabled in ${agentLabel} native config, which blocks Pace's ACP entry on ${agentLabel}.`,
        );
      }
      // Enabled native registrations take precedence silently (normal deduplication, not a warning).
      continue;
    }
    const compat = isTransportSupportedForAgent(record.transport.type, options.capabilities);
    if (!compat.supported) {
      notices.push(`MCP server "${record.name}" skipped for ${options.agent}: ${compat.reason}.`);
      continue;
    }
    const sourcesWithOptions = (record.sources ?? []).filter(src => src.unsupportedOptions?.length);
    if (sourcesWithOptions.length) {
      const formatAgent = (agent: string) => getNativeMcpDisplayName(agent);
      const restrictive: string[] = [];
      const nonRestrictive: string[] = [];
      const sourceAgents = new Set<string>();
      let includesSelf = false;
      for (const src of sourcesWithOptions) {
        for (const opt of src.unsupportedOptions ?? []) {
          if (isRestrictiveMcpOption(opt)) {
            restrictive.push(opt);
            sourceAgents.add(formatAgent(src.agent));
            if (src.agent === options.agent) includesSelf = true;
          } else if (isSecurityRelevantMcpOption(opt)) {
            nonRestrictive.push(opt);
            sourceAgents.add(formatAgent(src.agent));
          }
        }
      }
      const targetLabel = formatAgent(options.agent);
      const fromLabel = [...sourceAgents].join(", ");
      if (restrictive.length) {
        const reason = includesSelf ? "cannot be enforced by Pace" : "cannot be enforced across agents";
        notices.push(
          `MCP server "${record.name}" skipped for ${targetLabel}: native ${fromLabel} restriction(s) (${summarizeMcpOptions(restrictive).join(", ")}) ${reason}.`,
        );
        continue;
      }
      if (nonRestrictive.length) {
        notices.push(
          `MCP server "${record.name}" attached to ${targetLabel} without native ${fromLabel} option(s) (${summarizeMcpOptions(nonRestrictive).join(", ")}); ${targetLabel} uses its own approval policy.`,
        );
      }
    }
    const resolvedCred = resolveBoundCredential(record, creds);
    const fingerprint = mcpConfigFingerprint(record);
    if (record.transport.type === "stdio") {
      const command = resolveMcpCommandPath(record.transport.command, env);
      if (!command) {
        notices.push(`MCP server "${record.name}" executable "${record.transport.command}" was not found; skipped.`);
        continue;
      }
      const envEntries = Object.entries(resolvedCred.credential?.envSecrets ?? {}).map(([name, value]) => ({ name, value }));
      servers.push({
        name: record.name,
        command,
        args: [...record.transport.args],
        env: envEntries,
      });
      entries.push({ name: record.name, fingerprint });
      seen.add(lower);
      continue;
    }

    const { headers, missingAuthNotice } = await resolveHttpHeaders(
      record,
      resolvedCred.credential,
      resolvedCred.incompatible,
      env,
      { baseDir: options.baseDir, signal: options.signal, nowMs: options.nowMs, fetchFn: options.fetchFn },
    );
    if (missingAuthNotice) {
      notices.push(redactMcpSecrets(missingAuthNotice, collectKnownSecrets(record, resolvedCred.credential, env)));
      continue;
    }
    const headerList = Object.entries(headers).map(([name, value]) => ({ name, value }));
    if (record.transport.type === "http") {
      servers.push({ type: "http", name: record.name, url: record.transport.url, headers: headerList });
      entries.push({ name: record.name, fingerprint });
      seen.add(lower);
    } else if (record.transport.type === "sse") {
      servers.push({ type: "sse", name: record.name, url: record.transport.url, headers: headerList });
      entries.push({ name: record.name, fingerprint });
      seen.add(lower);
    }
  }

  return { servers, entries, notices };
}

function raceWithAbort<T>(
  promise: Promise<T>,
  controller: AbortController,
  callerSignal?: AbortSignal,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error(callerSignal?.aborted ? "MCP operation cancelled." : "MCP server test timed out.")),
        { once: true },
      ),
    ),
  ]);
}

async function listAllToolsPaginated(
  client: Client,
  controller: AbortController,
  callerSignal?: AbortSignal,
): Promise<{ toolDetails: McpToolInfo[]; truncated: boolean }> {
  const toolDetails: McpToolInfo[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const listed = await raceWithAbort(
      client.listTools(cursor ? { cursor } : undefined),
      controller,
      callerSignal,
    );
    for (const t of listed.tools) {
      const description = typeof t.description === "string" && t.description.trim() ? t.description.trim() : undefined;
      const inputSchema = t.inputSchema && typeof t.inputSchema === "object" && !Array.isArray(t.inputSchema)
        ? t.inputSchema as Record<string, unknown>
        : undefined;
      toolDetails.push({
        name: t.name,
        ...(description ? { description } : {}),
        ...(inputSchema ? { inputSchema } : {}),
      });
    }
    const nextCursor = typeof listed.nextCursor === "string" && listed.nextCursor.trim()
      ? listed.nextCursor
      : undefined;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor) || page === MAX_TOOL_PAGES - 1) {
      truncated = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { toolDetails, truncated };
}

export type McpTestTarget = {
  registrationKey?: string;
  id?: string;
  origin?: McpServerOrigin;
  agent?: AgentName;
  sourcePath?: string;
  sourceKind?: McpSourceKind;
  pluginId?: string;
  fingerprint?: string;
  project?: string;
};

/**
 * Independent MCP tool discovery and health check directly via `@modelcontextprotocol/sdk`.
 * Resolves exact registration identity (never prefers an unrelated Pace copy over a selected native registration).
 * Follows MCP `tools/list` pagination with cycle/page caps and redacts all credentials.
 */
export async function testMcpServer(
  name: string,
  options: {
    baseDir?: string;
    project?: string;
    codexHome?: string;
    agyHome?: string;
    adapters?: readonly NativeMcpAdapter[];
    target?: McpTestTarget;
    client?: Pick<Client, "connect" | "listTools" | "close">;
    signal?: AbortSignal;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<McpVerificationState> {
  const checkedAt = new Date().toISOString();
  const effectiveProject = options.project ?? options.target?.project;
  const normalizedProject = effectiveProject ? resolve(effectiveProject) : undefined;
  const target = options.target;
  const snap = await readConsistentMcpSnapshot(options.baseDir);

  let paceRecord: McpServerRecord | undefined;
  let nativeEntry: DiscoveredMcpEntry | undefined;
  let resolvedRegistrationKey = target?.registrationKey;

  try {
    const explicitlyPace = Boolean(target?.id || target?.registrationKey?.startsWith("pace:"));
    const explicitlyNative = Boolean(
      target?.registrationKey?.startsWith("native:")
      || target?.sourcePath
      || target?.sourceKind
      || (target?.origin === undefined && target?.agent),
    );

    if (explicitlyPace) {
      const targetId = target?.id ?? target!.registrationKey!.slice("pace:".length);
      paceRecord = snap.registry.servers.find(item => item.id === targetId);
      if (paceRecord) resolvedRegistrationKey = `pace:${paceRecord.id}`;
    } else if (explicitlyNative) {
      nativeEntry = await resolveNativeMcpEntryForTest(name, {
        project: effectiveProject,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
        agent: target?.agent,
        sourcePath: target?.sourcePath,
        sourceKind: target?.sourceKind,
        pluginId: target?.pluginId,
        registrationKey: target?.registrationKey,
        adapters: options.adapters,
      });
    } else {
      const matchingPace = snap.registry.servers.filter(item =>
        item.name === name && (!effectiveProject || serverAppliesToProject(item, effectiveProject)),
      );
      const nativeMatch = await resolveNativeMcpEntryForTest(name, {
        project: effectiveProject,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
        adapters: options.adapters,
      });
      if (matchingPace.length > 1 || (matchingPace.length === 1 && nativeMatch && isImportedMcpRecord(matchingPace[0]!) === false)) {
        return {
          status: "failed",
          detail: `Multiple distinct MCP registrations match "${name}". Select a specific registration in /mcp.`,
          checkedAt,
          ...(normalizedProject ? { project: normalizedProject } : {}),
        };
      }
      if (matchingPace.length === 1) {
        paceRecord = matchingPace[0];
        resolvedRegistrationKey = `pace:${paceRecord!.id}`;
      } else {
        nativeEntry = nativeMatch;
      }
    }
  } catch (error) {
    if (error instanceof McpAmbiguousTargetError) {
      return {
        status: "failed",
        detail: error.message,
        checkedAt,
        ...(normalizedProject ? { project: normalizedProject } : {}),
      };
    }
    throw error;
  }

  if (!paceRecord && !nativeEntry) {
    return {
      status: "failed",
      detail: `MCP server "${name}" was not found.`,
      checkedAt,
      ...(resolvedRegistrationKey ? { registrationKey: resolvedRegistrationKey } : {}),
      ...(normalizedProject ? { project: normalizedProject } : {}),
    };
  }

  const transportConfig: McpTransportConfig = paceRecord ? paceRecord.transport : nativeEntry!.transport;
  const resolvedCred = paceRecord ? resolveBoundCredential(paceRecord, snap.creds) : { credential: undefined, incompatible: false };
  const env = options.env ?? process.env;
  const nativeSecrets = nativeEntry
    ? [...Object.values(nativeEntry.envSecrets ?? {}), ...Object.values(nativeEntry.headers ?? {})]
    : [];
  const knownSecrets = [
    ...collectKnownSecrets(paceRecord, resolvedCred.credential, env),
    ...nativeSecrets,
  ];
  const fingerprint = paceRecord ? mcpConfigFingerprint(paceRecord) : target?.fingerprint;
  const metaStamp = {
    ...(fingerprint ? { fingerprint } : {}),
    ...(resolvedRegistrationKey ? { registrationKey: resolvedRegistrationKey } : {}),
    ...(normalizedProject ? { project: normalizedProject } : {}),
  };

  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const client = options.client ?? new Client({ name: "pace-mcp-test", version: "1" });
  try {
    if (options.signal?.aborted) throw new Error("MCP operation cancelled.");
    if (!options.client) {
      if (transportConfig.type === "stdio") {
        const command = resolveMcpCommandPath(transportConfig.command, env) ?? transportConfig.command;
        const inheritedEnv = Object.fromEntries(
          Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        );
        const stdioEnv = paceRecord
          ? (resolvedCred.credential?.envSecrets ?? {})
          : (nativeEntry?.envSecrets ?? {});
        const transport = new StdioClientTransport({
          command,
          args: transportConfig.args,
          env: { ...inheritedEnv, ...stdioEnv },
          stderr: "ignore",
        });
        await raceWithAbort(client.connect(transport), controller, options.signal);
      } else {
        let headers: Record<string, string> = {};
        if (paceRecord) {
          const resolved = await resolveHttpHeaders(
            paceRecord,
            resolvedCred.credential,
            resolvedCred.incompatible,
            env,
            { baseDir: options.baseDir, signal: controller.signal, nowMs: options.nowMs, fetchFn: options.fetchFn },
          );
          if (resolved.missingAuthNotice) {
            return {
              status: "auth_required",
              detail: redactMcpSecrets(resolved.missingAuthNotice, knownSecrets),
              checkedAt,
              ...metaStamp,
            };
          }
          headers = resolved.headers;
        } else if (nativeEntry) {
          headers = { ...(nativeEntry.headers ?? {}) };
          if (transportConfig.bearerTokenEnvVar) {
            const token = env[transportConfig.bearerTokenEnvVar]?.trim();
            if (!token) {
              return {
                status: "auth_required",
                detail: `MCP server "${name}" requires environment variable ${transportConfig.bearerTokenEnvVar}.`,
                checkedAt,
                ...metaStamp,
              };
            }
            headers.Authorization = `Bearer ${token}`;
          }
        }
        const url = new URL(transportConfig.url);
        const transport = transportConfig.type === "http"
          ? new StreamableHTTPClientTransport(url, { requestInit: { headers }, ...(options.fetchFn ? { fetch: options.fetchFn } : {}) })
          : new SSEClientTransport(url, { requestInit: { headers }, ...(options.fetchFn ? { fetch: options.fetchFn } : {}) });
        await raceWithAbort(client.connect(transport), controller, options.signal);
      }
    }

    const { toolDetails, truncated } = await listAllToolsPaginated(client as Client, controller, options.signal);
    const tools = toolDetails.map(t => t.name);
    const truncationNote = truncated ? " Tool list truncated at pagination limit." : "";
    return {
      status: "verified_independent",
      tools,
      toolDetails,
      source: "live",
      ...(truncated ? { truncated: true } : {}),
      detail: `Verified independently (${tools.length} tool${tools.length === 1 ? "" : "s"}).${truncationNote} Not yet verified inside an agent session.`,
      checkedAt,
      ...metaStamp,
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = redactMcpSecrets(rawMessage, knownSecrets);
    if (options.signal?.aborted || /cancelled/i.test(rawMessage)) {
      throw new Error("MCP operation cancelled.");
    }
    if (/\b401\b|\b403\b|unauthoriz|invalid_token|auth/i.test(rawMessage)) {
      return { status: "auth_required", detail: `Authentication required (${message.slice(0, 140)}).`, checkedAt, ...metaStamp };
    }
    return { status: "failed", detail: message.slice(0, 200), checkedAt, ...metaStamp };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
  }
}

/**
 * Cancellable OAuth 2.1 + PKCE login for Pace-managed HTTP/SSE MCP servers via `@modelcontextprotocol/sdk`.
 * Binds every asynchronous credential mutation to the exact `(serverId, transportType, endpoint)` captured
 * at login start so stale writes after edit, removal, or recreation are always rejected.
 */
export async function loginMcpServer(
  name: string,
  options: {
    baseDir?: string;
    signal?: AbortSignal;
    onOutput?: (text: string) => void;
    openBrowser?: boolean;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
    onAuthorizationUrl?: (url: URL) => void | Promise<void>;
  } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  const initialSnap = await readConsistentMcpSnapshot(options.baseDir);
  const record = initialSnap.registry.servers.find(item => item.name === name);
  if (!record) throw new Error(`MCP server "${name}" was not found.`);
  if (record.transport.type === "stdio") {
    throw new Error(`MCP server "${name}" uses stdio and does not support OAuth login.`);
  }

  const expectedBinding: McpCredentialBinding = mcpCredentialBinding(record);
  let expectedRevision = serverCredentialRevision(record);
  const resolved = resolveBoundCredential(record, initialSnap.creds);
  let savedClient: OAuthClientInformationMixed | undefined = resolved.credential?.oauthClient as OAuthClientInformationMixed | undefined;
  let savedTokens: OAuthTokens | undefined = resolved.credential?.oauthTokens as OAuthTokens | undefined;
  let savedDiscovery: OAuthDiscoveryState | undefined = resolved.credential?.oauthDiscovery as OAuthDiscoveryState | undefined;
  let codeVerifier = "";
  const expectedState = randomBytes(16).toString("hex");

  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = code => { if (!settled) { settled = true; resolve(code); } };
    rejectCode = error => { if (!settled) { settled = true; reject(error); } };
  });
  void codePromise.catch(() => {});

  const callbackServer = createServer((req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "text/plain" }).end("Method not allowed.");
      return;
    }
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") { res.writeHead(404).end(); return; }
    if (settled) {
      res.writeHead(409, { "content-type": "text/plain" }).end("Authorization callback already processed.");
      return;
    }
    const err = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");
    if (err) {
      res.writeHead(400, { "content-type": "text/plain" }).end("Authorization failed. You may close this tab.");
      rejectCode(new Error(`OAuth authorization failed: ${redactMcpSecrets(err)}`));
      return;
    }
    if (!code || !state || !timingSafeEqualString(state, expectedState)) {
      res.writeHead(400, { "content-type": "text/plain" }).end("Invalid OAuth callback (missing or mismatched state/code).");
      rejectCode(new Error("Invalid OAuth callback: missing or mismatched state parameter."));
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
  let timedOut = false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    abortCtrl.abort();
    rejectCode(new Error("OAuth authorization timed out."));
  }, timeoutMs);
  timeoutTimer.unref?.();

  const onAbort = () => {
    abortCtrl.abort();
    rejectCode(new Error("MCP operation cancelled."));
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const baseFetch = options.fetchFn ?? fetch;
  const fetchWithAbort: typeof fetch = (input, init) => {
    const combined = init?.signal ? AbortSignal.any([init.signal, abortCtrl.signal]) : abortCtrl.signal;
    return baseFetch(input, { ...init, signal: combined });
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
      const saved = await setMcpServerCredentials(
        name,
        { oauthClient: info as unknown as Record<string, unknown> },
        options.baseDir,
        { expectedBinding, expectedRevision },
      );
      expectedRevision = saved.revision;
    },
    tokens: () => {
      if (!savedTokens) return undefined;
      const rec = savedTokens as unknown as McpOAuthTokensRecord;
      if (isOAuthTokenExpired(rec) && !rec.refresh_token) return undefined;
      return savedTokens;
    },
    saveTokens: async tokens => {
      const normalized = buildOAuthTokensRecord(tokens, savedTokens as unknown as McpOAuthTokensRecord | undefined);
      savedTokens = normalized as unknown as OAuthTokens;
      const saved = await setMcpServerCredentials(
        name,
        { oauthTokens: normalized },
        options.baseDir,
        { expectedBinding, expectedRevision, clearRequiresReauth: true },
      );
      expectedRevision = saved.revision;
    },
    discoveryState: () => savedDiscovery,
    saveDiscoveryState: async state => {
      savedDiscovery = state;
      const saved = await setMcpServerCredentials(
        name,
        { oauthDiscovery: state as unknown as Record<string, unknown> },
        options.baseDir,
        { expectedBinding, expectedRevision },
      );
      expectedRevision = saved.revision;
    },
    invalidateCredentials: async scope => {
      if (scope === "all" || scope === "tokens") savedTokens = undefined;
      if (scope === "all" || scope === "client") savedClient = undefined;
      if (scope === "all" || scope === "discovery") savedDiscovery = undefined;
      if (scope === "verifier") codeVerifier = "";
      if (scope === "all") {
        await clearMcpServerOAuth(name, options.baseDir, {
          expectedBinding,
          expectedRevision,
          onResultRevision: rev => { expectedRevision = rev; },
        });
      }
    },
    redirectToAuthorization: async url => {
      authUrlShown = true;
      options.onOutput?.(`Authenticate: ${url.toString()}\n`);
      if (options.onAuthorizationUrl) await options.onAuthorizationUrl(url);
      if (options.openBrowser !== false) {
        await openLink(url.toString()).catch(() => {});
      }
    },
    saveCodeVerifier: value => { codeVerifier = value; },
    codeVerifier: () => codeVerifier,
  };

  try {
    const existing = savedTokens as unknown as McpOAuthTokensRecord | undefined;
    if (existing && isOAuthTokenExpired(existing)) {
      if (existing.refresh_token) {
        const refreshed = await ensureFreshMcpOAuthTokens(record, resolved.credential, {
          baseDir: options.baseDir,
          signal: abortCtrl.signal,
          fetchFn: fetchWithAbort,
          expectedRevision,
        });
        if (refreshed.status === "refreshed") {
          return `Refreshed OAuth credentials for "${name}". Credentials saved securely in Pace.`;
        }
        if (refreshed.status === "auth_required") {
          if (refreshed.stale) {
            throw new McpStaleMutationError(refreshed.reason);
          }
          if (refreshed.revision !== undefined) {
            expectedRevision = refreshed.revision;
          }
        }
      }
      savedTokens = undefined;
    }

    const first = await auth(provider, { serverUrl: record.transport.url, fetchFn: fetchWithAbort });
    if (first === "REDIRECT") {
      if (!authUrlShown) options.onOutput?.("Waiting for OAuth browser callback…\n");
      const code = await codePromise;
      const second = await auth(provider, { serverUrl: record.transport.url, authorizationCode: code, fetchFn: fetchWithAbort });
      if (second !== "AUTHORIZED") throw new Error("OAuth authorization did not complete.");
    }
    const postSnap = await readConsistentMcpSnapshot(options.baseDir);
    const postRecord = postSnap.registry.servers.find(item => item.id === expectedBinding.serverId);
    if (!postRecord || mcpCredentialBinding(postRecord).endpoint !== expectedBinding.endpoint) {
      throw new McpStaleMutationError(`MCP server "${name}" changed or was removed during login.`);
    }
    if (serverCredentialRevision(postRecord) !== expectedRevision) {
      throw new McpStaleMutationError(`OAuth credentials for "${name}" were updated or cleared concurrently during login.`);
    }
    const persisted = resolveBoundCredential(postRecord, postSnap.creds);
    if (!persisted.credential?.oauthTokens?.access_token || isOAuthTokenExpired(persisted.credential.oauthTokens)) {
      throw new Error("OAuth authorization did not produce a valid, unexpired access token.");
    }
    if (postRecord.requiresReauth) {
      await updateMcpServer(name, { requiresReauth: false, expectedBinding, expectedRevision }, options.baseDir);
    }
    return `Authenticated MCP server "${name}". Credentials saved securely in Pace.`;
  } catch (error) {
    if (error instanceof McpStaleMutationError) throw error;
    if (options.signal?.aborted) throw new Error("MCP operation cancelled.");
    if (timedOut) throw new Error("OAuth authorization timed out.");
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new Error(redactMcpSecrets(rawMsg, collectKnownSecrets(record, resolved.credential)));
  } finally {
    clearTimeout(timeoutTimer);
    options.signal?.removeEventListener("abort", onAbort);
    callbackServer.closeAllConnections?.();
    await new Promise<void>(resolve => callbackServer.close(() => resolve()));
  }
}

export async function logoutMcpServer(
  name: string,
  baseDir?: string,
  options: { expectedRevision?: number } = {},
): Promise<string> {
  const snap = await readConsistentMcpSnapshot(baseDir);
  const record = snap.registry.servers.find(item => item.name === name);
  if (!record) throw new Error(`MCP server "${name}" was not found.`);
  const removed = await clearMcpServerOAuth(name, baseDir, {
    expectedBinding: mcpCredentialBinding(record),
    expectedRevision: options.expectedRevision ?? serverCredentialRevision(record),
  });
  return removed ? `Cleared Pace OAuth credentials for "${name}".` : `No stored Pace OAuth credentials for "${name}".`;
}

export async function discoverAndListMcpViews(options: {
  project?: string;
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  nowMs?: number;
} = {}): Promise<{ views: McpServerView[]; pendingConsent: McpConsentCandidate[]; warnings: string[] }> {
  const inspected = await inspectNativeMcpDiscovery({
    baseDir: options.baseDir,
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    project: options.project,
    capabilitiesByAgent: options.capabilitiesByAgent,
    verifications: options.verifications,
    nowMs: options.nowMs,
  });
  return {
    views: inspected.views,
    pendingConsent: inspected.pendingConsent,
    warnings: inspected.warnings,
  };
}

export async function listAllMcpViews(options: {
  project?: string;
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  nowMs?: number;
} = {}): Promise<McpServerView[]> {
  return (await discoverAndListMcpViews(options)).views;
}

export function formatMcpListText(views: readonly McpServerView[]): string {
  if (!views.length) return "No external MCP servers configured.";
  return views.map(v => {
    const endpoint = v.transport.type === "stdio"
      ? `${v.transport.command} ${v.transport.args.join(" ")}`.trim()
      : v.transport.url;
    const state = v.nativeChange === "removed" ? "removed" : v.enabled ? "enabled" : "disabled";
    const compatAgents = [...new Set([...(Object.keys(v.compatibility) as AgentName[])])];
    const compat = compatAgents
      .map(a => `${a}:${v.compatibility[a]?.status === "supported" ? "ok" : v.compatibility[a]?.status === "unknown" ? "?" : "no"}`)
      .join(" ");
    const sourceLabel = v.sources?.length ? ` · ${[...new Set(v.sources.map(s => getNativeMcpDisplayName(s.agent)))].join(",")}` : " · Pace";
    return `${v.name} · ${v.transport.type} · ${state} · ${v.scope} · auth:${v.authStatus} · ${compat}${sourceLabel} · ${endpoint}`;
  }).join("\n");
}

const MCP_HELP = `Manage external MCP servers (Pace-owned registry; auto-discovers supported agent configs)

Usage:
  pace mcp [list [--json]]
  pace mcp get <name> [--json]
  pace mcp add <name> [--env KEY=VALUE ...] [--scope global|project] [--agent codex|agy ...] -- <command> [args...]
  pace mcp add <name> --url <http(s)-url> [--transport http|sse] [--bearer-token-env-var VAR] [--scope global|project] [--agent codex|agy ...]
  pace mcp edit <name> [--transport stdio|http|sse] [--url <url>] [--command <cmd>] [--arg <val> ...] [--clear-args] [--env KEY=VALUE ...] [--unset-env KEY ...] [--bearer-token-env-var VAR] [--scope global|project] [--agent codex|agy ... | --all-agents] [--enable|--disable]
  pace mcp enable <name> | disable <name>
  pace mcp remove <name>
  pace mcp test <name>
  pace mcp login <name> | logout <name>`;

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
  options: {
    baseDir?: string;
    codexHome?: string;
    agyHome?: string;
    signal?: AbortSignal;
    onOutput?: (text: string) => void;
    openBrowser?: boolean;
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const sub = args[0] ?? "list";
  const rest = args.slice(1);
  if (sub === "--help" || sub === "-h" || sub === "help") {
    return { code: 0, stdout: MCP_HELP, stderr: "" };
  }
  const argSecrets = args.filter(a => a.includes("=")).map(a => a.slice(a.indexOf("=") + 1));
  try {
    if (sub === "list") {
      const json = rest.includes("--json");
      const views = await listAllMcpViews({
        project,
        baseDir: options.baseDir,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
        capabilitiesByAgent: options.capabilitiesByAgent,
      });
      const out = json ? JSON.stringify(views, null, 2) : formatMcpListText(views);
      return { code: 0, stdout: out, stderr: "" };
    }
    if (sub === "get") {
      const name = rest.find(a => !a.startsWith("-"));
      const json = rest.includes("--json");
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp get <name> [--json]" };
      const inspected = await inspectNativeMcpDiscovery({
        baseDir: options.baseDir,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
        project,
        capabilitiesByAgent: options.capabilitiesByAgent,
      });
      const view = inspected.views.find(item => item.name === name);
      if (!view) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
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
      if (!name || name.startsWith("-")) {
        return {
          code: 2,
          stdout: "",
          stderr: "Usage: pace mcp edit <name> [--url ... | --command ... | --arg ... | --env K=V | --bearer-token-env-var ... | --scope global|project | --agent codex|agy | --all-agents | --enable | --disable]",
        };
      }
      const existing = await getMcpServer(name, options.baseDir);
      if (!existing) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
      let enabled: boolean | undefined;
      let scope: McpServerScope | undefined;
      let agents: AgentName[] | null | undefined;
      let nextTransport = structuredClone(existing.transport);
      const envSecrets: Record<string, string> = {};
      const unsetEnvKeys: string[] = [];
      let replaceArgs: string[] | undefined;

      for (let i = 1; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === "--enable") enabled = true;
        else if (tok === "--disable") enabled = false;
        else if (tok === "--transport") {
          const val = rest[++i];
          if (val !== "stdio" && val !== "http" && val !== "sse") {
            throw new Error("Invalid --transport: use stdio, http, or sse.");
          }
          if (val !== nextTransport.type) {
            nextTransport = val === "stdio"
              ? { type: "stdio", command: "", args: [] }
              : { type: val, url: "" };
          }
        } else if (tok === "--scope") {
          const val = rest[++i];
          if (val !== "global" && val !== "project") throw new Error("Invalid --scope: use global or project.");
          scope = val;
        } else if (tok === "--all-agents") {
          agents = null;
        } else if (tok === "--agent") {
          const val = rest[++i];
          if (val !== "codex" && val !== "agy") throw new Error("Invalid --agent: use codex or agy.");
          agents = [...(Array.isArray(agents) ? agents : []), val];
        } else if (tok === "--url" && nextTransport.type !== "stdio") {
          nextTransport = { ...nextTransport, url: rest[++i] ?? "" };
        } else if (tok === "--bearer-token-env-var" && nextTransport.type !== "stdio") {
          const val = rest[++i] ?? "";
          nextTransport = { ...nextTransport, bearerTokenEnvVar: val || undefined };
        } else if (tok === "--command" && nextTransport.type === "stdio") {
          nextTransport = { ...nextTransport, command: rest[++i] ?? "" };
        } else if (tok === "--arg" && nextTransport.type === "stdio") {
          replaceArgs ??= [];
          replaceArgs.push(rest[++i] ?? "");
        } else if (tok === "--clear-args" && nextTransport.type === "stdio") {
          replaceArgs = [];
        } else if (tok === "--env" && nextTransport.type === "stdio") {
          const pair = rest[++i] ?? "";
          const eq = pair.indexOf("=");
          if (eq <= 0 || !MCP_ENV_NAME_PATTERN.test(pair.slice(0, eq))) {
            throw new Error("Invalid --env entry. Use NAME=value.");
          }
          envSecrets[pair.slice(0, eq)] = pair.slice(eq + 1);
        } else if (tok === "--unset-env" && nextTransport.type === "stdio") {
          const key = (rest[++i] ?? "").trim();
          if (!MCP_ENV_NAME_PATTERN.test(key)) {
            throw new Error("Invalid --unset-env entry. Use an environment variable name.");
          }
          unsetEnvKeys.push(key);
        } else {
          throw new Error(`Unsupported edit option for ${nextTransport.type} server: ${tok}`);
        }
      }
      if (replaceArgs !== undefined && nextTransport.type === "stdio") {
        nextTransport = { ...nextTransport, args: replaceArgs };
      }
      const updated = await updateMcpServer(name, {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(scope !== undefined ? { scope, ...(scope === "project" ? { projectPath: project } : {}) } : {}),
        ...(agents !== undefined ? { agents } : {}),
        transport: nextTransport,
        ...(Object.keys(envSecrets).length ? { envSecrets } : {}),
        ...(unsetEnvKeys.length ? { unsetEnvKeys } : {}),
      }, options.baseDir);
      const reauthNote = updated.requiresReauth && !existing.requiresReauth
        ? " Endpoint changed: previous OAuth/header credentials were invalidated; reauthorize before use."
        : "";
      const msg = `Updated Pace MCP server "${name}".${reauthNote}`;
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
      const existing = await getMcpServer(name, options.baseDir);
      let removedDiscovery: { key: string; fingerprint: string; agents: string[] }[] | undefined;
      if (existing?.sources?.length) {
        const inspected = await inspectNativeMcpDiscovery({
          baseDir: options.baseDir,
          codexHome: options.codexHome,
          agyHome: options.agyHome,
          project,
        });
        const view = inspected.views.find(v => v.id === existing.id);
        if (view?.discoveryKey && view.discoveryFingerprint) {
          removedDiscovery = [{
            key: view.discoveryKey,
            fingerprint: view.discoveryFingerprint,
            agents: [...new Set((existing.sources ?? []).map(s => s.agent))],
          }];
        }
      }
      const removed = await removeMcpServer(name, options.baseDir, { removedDiscovery });
      if (!removed) return { code: 1, stdout: "", stderr: `MCP server "${name}" was not found.` };
      const nativeNote = existing?.sources?.length
        ? " Native config preserved; Pace will remember this removal unless the native entry changes."
        : "";
      const msg = `Removed Pace MCP server "${name}".${nativeNote}`;
      options.onOutput?.(msg + "\n");
      return { code: 0, stdout: msg, stderr: "" };
    }
    if (sub === "test") {
      const name = rest[0];
      if (!name) return { code: 2, stdout: "", stderr: "Usage: pace mcp test <name>" };
      const res = await testMcpServer(name, {
        baseDir: options.baseDir,
        project,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
        signal: options.signal,
        fetchFn: options.fetchFn,
      });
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
    return { code: 2, stdout: "", stderr: `unrecognized subcommand '${sub}'. Run 'pace mcp --help' for usage.` };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return { code: 1, stdout: "", stderr: redactMcpSecrets(rawMsg, argSecrets) };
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
    if (res.stdout && !["add", "edit", "enable", "disable", "remove", "test", "login", "logout"].includes(args[0] ?? "list")) {
      console.log(res.stdout);
    }
    if (res.stderr) console.error(res.stderr);
    return res.code;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
