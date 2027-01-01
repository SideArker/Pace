import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import { readCodexConfigMcpEntries } from "./codex-migration.js";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  canonicalMcpEndpoint,
  hashSecurityOptionValues,
  isSecurityRelevantMcpOption,
  listMcpServerViews,
  mcpCompatibilityForAgents,
  readConsistentMcpSnapshot,
  resolveBoundCredential,
  sameMcpTransport,
  summarizeMcpOptions,
  syncDiscoveredMcpServers,
} from "./registry.js";
import type {
  DiscoveredMcpEntry,
  McpAgentCapabilities,
  McpConsentAction,
  McpConsentCandidate,
  McpCredentialsFile,
  McpDiscoveryDecision,
  McpDiscoveryInspection,
  McpDiscoveryResult,
  McpNativeChangeKind,
  McpProvenance,
  McpServerRecord,
  McpServerView,
  McpTransportConfig,
  McpVerificationState,
} from "./types.js";

const SUPPORTED_AGY_MCP_KEYS = new Set([
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "type",
  "transport",
  "disabled",
  "enabled",
]);

const AGY_OAUTH_INDICATOR_KEYS = new Set([
  "oauth",
  "scopes",
  "oauth_resource",
]);

export type NativeMcpAdapter = {
  agent: AgentName;
  read: (options: { codexHome?: string; agyHome?: string }) => Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }>;
};

/** Verified user-level AGY / Gemini CLI MCP config locations (no invented project paths). */
export function agyMcpConfigPaths(agyHome?: string): string[] {
  const dir = agyHome ?? process.env.GEMINI_HOME ?? join(homedir(), ".gemini");
  return [
    join(dir, "config", "mcp_config.json"),
    join(dir, "settings.json"),
  ];
}

function toStringRecord(raw: unknown, filterKey?: (key: string) => boolean): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (filterKey && !filterKey(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Pure file-only parser for AGY / Gemini JSON `mcpServers` entries (`~/.gemini/config/mcp_config.json`, `~/.gemini/settings.json`).
 * Never spawns native CLIs, never mutates the file, and never copies foreign OAuth tokens.
 */
export function parseAgyMcpJson(
  content: string,
  sourcePath: string,
): { entries: DiscoveredMcpEntry[]; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    return {
      entries: [],
      warnings: [`Could not parse AGY MCP config ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: [], warnings: [`AGY MCP config ${sourcePath} is not a JSON object.`] };
  }
  const mcpServers = (parsed as Record<string, unknown>).mcpServers;
  if (mcpServers === undefined) return { entries: [], warnings: [] };
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return { entries: [], warnings: [`AGY MCP config ${sourcePath} has an invalid mcpServers section.`] };
  }

  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];

  for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    if (!MCP_NAME_PATTERN.test(name)) {
      warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid server name).`);
      continue;
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid entry format).`);
      continue;
    }
    const data = rawEntry as Record<string, unknown>;
    const unsupportedOptions = Object.keys(data)
      .filter(key => !SUPPORTED_AGY_MCP_KEYS.has(key))
      .sort();
    const securityValues: Record<string, unknown> = {};
    for (const opt of unsupportedOptions) {
      if (isSecurityRelevantMcpOption(opt)) securityValues[opt] = data[opt];
    }
    const securityOptionDigest = hashSecurityOptionValues(securityValues);
    const enabled = data.enabled !== false && data.disabled !== true;

    if (typeof data.command === "string" && data.command.trim()) {
      const args = Array.isArray(data.args) ? data.args.map(v => String(v)) : [];
      const envSecrets = toStringRecord(data.env, k => MCP_ENV_NAME_PATTERN.test(k));
      const transport: McpTransportConfig = {
        type: "stdio",
        command: data.command.trim(),
        args,
        ...(envSecrets ? { envKeys: Object.keys(envSecrets).sort() } : {}),
      };
      entries.push({
        agent: "agy",
        sourcePath,
        name,
        enabled,
        scope: "global",
        transport,
        ...(envSecrets ? { envSecrets } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
      });
      continue;
    }

    const urlCandidate = [data.url, data.serverUrl, data.httpUrl].find(v => typeof v === "string" && v.trim()) as string | undefined;
    if (urlCandidate) {
      const url = urlCandidate.trim();
      try {
        const protocol = new URL(url).protocol;
        if (protocol !== "http:" && protocol !== "https:") throw new Error("unsupported protocol");
      } catch {
        warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid HTTP/HTTPS URL).`);
        continue;
      }
      const declaredType = typeof data.type === "string"
        ? data.type.toLowerCase()
        : typeof data.transport === "string"
          ? data.transport.toLowerCase()
          : undefined;
      if (declaredType && declaredType !== "http" && declaredType !== "sse" && declaredType !== "streamable-http") {
        warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (unsupported transport "${declaredType}").`);
        continue;
      }
      const transportType: "http" | "sse" = declaredType === "sse" ? "sse" : "http";
      const headers = toStringRecord(data.headers, k => k.trim().length > 0);
      const hasOAuthIndicator = Object.keys(data).some(k => AGY_OAUTH_INDICATOR_KEYS.has(k));
      const requiresReauth = !headers && hasOAuthIndicator;
      const transport: McpTransportConfig = {
        type: transportType,
        url,
        ...(headers ? { headerNames: Object.keys(headers).sort() } : {}),
      };
      entries.push({
        agent: "agy",
        sourcePath,
        name,
        enabled,
        scope: "global",
        transport,
        ...(headers ? { headers } : {}),
        ...(requiresReauth ? { requiresReauth: true } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
      });
      continue;
    }

    warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (missing command or url).`);
  }

  return { entries, warnings };
}

const codexNativeMcpAdapter: NativeMcpAdapter = {
  agent: "codex",
  async read(options) {
    const warnings: string[] = [];
    const entries: DiscoveredMcpEntry[] = [];
    try {
      const codex = await readCodexConfigMcpEntries(options.codexHome);
      warnings.push(...codex.warnings);
      for (const item of codex.entries) {
        entries.push({
          agent: "codex",
          sourcePath: codex.sourcePath,
          name: item.name,
          enabled: item.enabled,
          scope: "global",
          transport: item.transport,
          ...(item.envSecrets ? { envSecrets: item.envSecrets } : {}),
          ...(item.headers ? { headers: item.headers } : {}),
          ...(item.requiresReauth ? { requiresReauth: true } : {}),
          ...(item.unsupportedOptions?.length ? { unsupportedOptions: item.unsupportedOptions } : {}),
          ...(item.securityOptionDigest ? { securityOptionDigest: item.securityOptionDigest } : {}),
        });
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
    return { entries, warnings };
  },
};

const agyNativeMcpAdapter: NativeMcpAdapter = {
  agent: "agy",
  async read(options) {
    const warnings: string[] = [];
    const entries: DiscoveredMcpEntry[] = [];
    for (const path of agyMcpConfigPaths(options.agyHome)) {
      try {
        const content = await readFile(path, "utf8");
        const parsed = parseAgyMcpJson(content, path);
        entries.push(...parsed.entries);
        warnings.push(...parsed.warnings);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        warnings.push(`Cannot read AGY MCP config ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { entries, warnings };
  },
};

export const NATIVE_MCP_ADAPTERS: readonly NativeMcpAdapter[] = [
  codexNativeMcpAdapter,
  agyNativeMcpAdapter,
];

export async function readAllNativeMcpEntries(options: {
  codexHome?: string;
  agyHome?: string;
  agents?: readonly string[];
  adapters?: readonly NativeMcpAdapter[];
} = {}): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const adapters = options.adapters ?? NATIVE_MCP_ADAPTERS;

  for (const adapter of adapters) {
    if (options.agents && !options.agents.includes(adapter.agent)) continue;
    const result = await adapter.read({ codexHome: options.codexHome, agyHome: options.agyHome });
    entries.push(...result.entries);
    warnings.push(...result.warnings);
  }

  return { entries, warnings: [...new Set(warnings)] };
}

/** Build per-agent native MCP name -> enabled/disabled maps for collision avoidance. */
export function buildNativeCollisionMaps(
  entries: readonly DiscoveredMcpEntry[],
): Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> {
  const out: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> = {};
  for (const entry of entries) {
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const bucket = (out[entry.agent] ??= {});
    const key = entry.name.toLowerCase();
    // If multiple native files for the same agent define the same name, an enabled entry wins over disabled.
    if (bucket[key] !== "enabled") {
      bucket[key] = entry.enabled ? "enabled" : "disabled";
    }
  }
  return out;
}

/**
 * Pure read-only native MCP map for one agent (used by buildSessionMcpServers to skip duplicate ACP registrations).
 * Unknown/future ACP agents without a native adapter simply return an empty map.
 */
export async function readNativeMcpMapForAgent(
  agent: string,
  options: { codexHome?: string; agyHome?: string; adapters?: readonly NativeMcpAdapter[] } = {},
): Promise<{ map: Map<string, "enabled" | "disabled">; warnings: string[] }> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    agents: [agent],
    adapters: options.adapters,
  });
  const map = new Map<string, "enabled" | "disabled">();
  for (const entry of entries) {
    if (entry.agent !== agent || RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const key = entry.name.toLowerCase();
    if (map.get(key) !== "enabled") {
      map.set(key, entry.enabled ? "enabled" : "disabled");
    }
  }
  return { map, warnings };
}

type DiscoveredGroup = {
  key: string;
  name: string;
  enabled: boolean;
  scope: "global" | "project";
  projectPath?: string;
  agents: AgentName[];
  transport: McpTransportConfig;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  requiresReauth?: boolean;
  sources: McpProvenance[];
  fingerprint: string;
  securityFingerprint: string;
};

function canonicalTransportFingerprint(transport: McpTransportConfig): string {
  if (transport.type === "stdio") {
    return JSON.stringify({
      type: "stdio",
      command: transport.command.trim(),
      args: transport.args,
      envKeys: [...(transport.envKeys ?? [])].sort(),
    });
  }
  let endpoint = transport.url.trim();
  try { endpoint = canonicalMcpEndpoint(transport); } catch { /* leave trimmed */ }
  return JSON.stringify({
    type: transport.type,
    endpoint,
    bearerTokenEnvVar: transport.bearerTokenEnvVar ?? null,
    headerNames: [...(transport.headerNames ?? [])].sort(),
  });
}

function sameStringRecord(a?: Record<string, string>, b?: Record<string, string>): boolean {
  const entriesA = Object.entries(a ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
  const entriesB = Object.entries(b ?? {}).sort(([ka], [kb]) => ka.localeCompare(kb));
  return entriesA.length === entriesB.length
    && entriesA.every(([ka, va], idx) => ka === entriesB[idx]![0] && va === entriesB[idx]![1]);
}

function bearerEnvFor(transport: McpTransportConfig): string {
  return transport.type !== "stdio" ? (transport.bearerTokenEnvVar ?? "") : "";
}

function sameEntryAuth(
  left: Pick<DiscoveredMcpEntry, "transport" | "envSecrets" | "headers" | "requiresReauth">,
  right: Pick<DiscoveredMcpEntry, "transport" | "envSecrets" | "headers" | "requiresReauth">,
): boolean {
  if (Boolean(left.requiresReauth) !== Boolean(right.requiresReauth)) return false;
  if (bearerEnvFor(left.transport) !== bearerEnvFor(right.transport)) return false;
  return sameStringRecord(left.envSecrets, right.envSecrets) && sameStringRecord(left.headers, right.headers);
}

function entryAuthMatchesRecord(
  entry: Pick<DiscoveredMcpEntry, "transport" | "envSecrets" | "headers" | "requiresReauth">,
  record: McpServerRecord,
  creds: McpCredentialsFile,
): boolean {
  if (bearerEnvFor(entry.transport) !== bearerEnvFor(record.transport)) return false;
  const bound = resolveBoundCredential(record, creds).credential;
  const recordHasOAuth = Boolean(bound?.oauthTokens?.access_token);
  if (Boolean(entry.requiresReauth) !== Boolean(record.requiresReauth) && !(entry.requiresReauth && recordHasOAuth)) {
    return false;
  }
  return sameStringRecord(entry.envSecrets, bound?.envSecrets) && sameStringRecord(entry.headers, bound?.headers);
}

function authIdentityDigest(
  entry: Pick<DiscoveredMcpEntry, "transport" | "envSecrets" | "headers" | "requiresReauth">,
): string | undefined {
  const bearer = bearerEnvFor(entry.transport);
  const envDigest = entry.envSecrets ? hashSecurityOptionValues(entry.envSecrets) : undefined;
  const headerDigest = entry.headers ? hashSecurityOptionValues(entry.headers) : undefined;
  if (!bearer && !entry.requiresReauth && !envDigest && !headerDigest) return undefined;
  return createHash("sha256").update(JSON.stringify({
    bearer,
    requiresReauth: Boolean(entry.requiresReauth),
    envDigest: envDigest ?? null,
    headerDigest: headerDigest ?? null,
  })).digest("hex").slice(0, 16);
}

function stableGroupKey(
  name: string,
  entry: Pick<DiscoveredMcpEntry, "transport" | "envSecrets" | "headers" | "requiresReauth">,
): string {
  const { transport } = entry;
  const transportId = transport.type === "stdio"
    ? `stdio:${transport.command.trim()}:${JSON.stringify(transport.args)}`
    : `${transport.type}:${(() => { try { return canonicalMcpEndpoint(transport); } catch { return transport.url.trim(); } })()}`;
  const authDigest = authIdentityDigest(entry);
  const hashInput = authDigest ? `${transportId}\0${authDigest}` : transportId;
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 12);
  return `${name.toLowerCase()}#${hash}`;
}

function computeGroupFingerprints(group: Pick<DiscoveredGroup, "transport" | "requiresReauth" | "sources" | "envSecrets" | "headers">): {
  fingerprint: string;
  securityFingerprint: string;
} {
  const securityOptions = [...new Set(
    group.sources.flatMap(src => (src.unsupportedOptions ?? []).filter(isSecurityRelevantMcpOption)),
  )].sort();
  const securityDigests = group.sources
    .filter(src => src.securityDigest)
    .map(src => `${src.agent}:${src.sourcePath}:${src.securityDigest}`)
    .sort();
  const envDigest = group.envSecrets ? hashSecurityOptionValues(group.envSecrets) : undefined;
  const headerDigest = group.headers ? hashSecurityOptionValues(group.headers) : undefined;
  const baseTransport = canonicalTransportFingerprint(group.transport);
  const securityPayload = JSON.stringify({
    transport: baseTransport,
    requiresReauth: Boolean(group.requiresReauth),
    securityOptions,
    securityDigests,
  });
  const securityFingerprint = createHash("sha256").update(securityPayload).digest("hex").slice(0, 16);
  const fingerprint = createHash("sha256").update(JSON.stringify({
    securityPayload,
    envKeys: group.transport.type === "stdio" ? [...(group.transport.envKeys ?? [])].sort() : [],
    headerNames: group.transport.type !== "stdio" ? [...(group.transport.headerNames ?? [])].sort() : [],
    envDigest: envDigest ?? null,
    headerDigest: headerDigest ?? null,
  })).digest("hex").slice(0, 16);
  return { fingerprint, securityFingerprint };
}

function groupDiscoveredEntries(entries: readonly DiscoveredMcpEntry[]): DiscoveredGroup[] {
  const groups: DiscoveredGroup[] = [];
  for (const entry of entries) {
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const existing = groups.find(group =>
      group.name.toLowerCase() === entry.name.toLowerCase()
      && sameMcpTransport(group.transport, entry.transport)
      && sameEntryAuth(group, entry),
    );
    const source: McpProvenance = {
      agent: entry.agent,
      sourcePath: entry.sourcePath,
      ...(entry.unsupportedOptions?.length ? { unsupportedOptions: [...entry.unsupportedOptions].sort() } : {}),
      ...(entry.securityOptionDigest ? { securityDigest: entry.securityOptionDigest } : {}),
    };
    if (existing) {
      if (!existing.sources.some(s => s.agent === source.agent && s.sourcePath === source.sourcePath)) {
        existing.sources.push(source);
      }
      if (!existing.agents.includes(entry.agent)) {
        existing.agents.push(entry.agent);
      }
      if (entry.enabled) existing.enabled = true;
      continue;
    }
    const base: DiscoveredGroup = {
      key: stableGroupKey(entry.name, entry),
      name: entry.name,
      enabled: entry.enabled,
      scope: entry.scope,
      ...(entry.projectPath ? { projectPath: entry.projectPath } : {}),
      agents: [entry.agent],
      transport: structuredClone(entry.transport),
      ...(entry.envSecrets ? { envSecrets: { ...entry.envSecrets } } : {}),
      ...(entry.headers ? { headers: { ...entry.headers } } : {}),
      ...(entry.requiresReauth ? { requiresReauth: true } : {}),
      sources: [source],
      fingerprint: "",
      securityFingerprint: "",
    };
    groups.push(base);
  }
  for (const group of groups) {
    group.agents.sort();
    const fps = computeGroupFingerprints(group);
    group.fingerprint = fps.fingerprint;
    group.securityFingerprint = fps.securityFingerprint;
  }
  return groups;
}

function decisionForGroup(
  decisions: readonly McpDiscoveryDecision[],
  group: DiscoveredGroup,
): McpDiscoveryDecision | undefined {
  return decisions.find(d => d.key === group.key);
}

function findCandidateRecord(
  servers: readonly McpServerRecord[],
  group: DiscoveredGroup,
  decision?: McpDiscoveryDecision,
): McpServerRecord | undefined {
  if (decision?.serverId) {
    const byId = servers.find(s => s.id === decision.serverId);
    if (byId) return byId;
  }
  const byExactProvenance = servers.find(record =>
    record.sources?.some(src =>
      group.sources.some(g =>
        src.agent === g.agent
        && src.sourcePath === g.sourcePath
        && (src.nativeName ?? record.name).toLowerCase() === group.name.toLowerCase(),
      ),
    ),
  );
  if (byExactProvenance) return byExactProvenance;
  return servers.find(record =>
    record.name.toLowerCase() === group.name.toLowerCase()
    && sameMcpTransport(record.transport, group.transport),
  );
}

function findTransportMatchingRecord(
  servers: readonly McpServerRecord[],
  creds: McpCredentialsFile,
  group: DiscoveredGroup,
  decision: McpDiscoveryDecision | undefined,
  matchedRecordIds: ReadonlySet<string>,
): McpServerRecord | undefined {
  if (decision?.serverId) {
    const byId = servers.find(s => s.id === decision.serverId && !matchedRecordIds.has(s.id));
    if (byId && sameMcpTransport(byId.transport, group.transport) && entryAuthMatchesRecord(group, byId, creds)) {
      return byId;
    }
  }
  const byExactProvenance = servers.find(record =>
    !matchedRecordIds.has(record.id)
    && sameMcpTransport(record.transport, group.transport)
    && entryAuthMatchesRecord(group, record, creds)
    && record.sources?.some(src =>
      group.sources.some(g =>
        src.agent === g.agent
        && src.sourcePath === g.sourcePath
        && (src.nativeName ?? record.name).toLowerCase() === group.name.toLowerCase(),
      ),
    ),
  );
  if (byExactProvenance) return byExactProvenance;
  return servers.find(record =>
    !matchedRecordIds.has(record.id)
    && record.name.toLowerCase() === group.name.toLowerCase()
    && sameMcpTransport(record.transport, group.transport)
    && entryAuthMatchesRecord(group, record, creds),
  );
}

function sourceOptionsChanged(record: McpServerRecord, group: DiscoveredGroup): boolean {
  for (const gSrc of group.sources) {
    const rSrc = record.sources?.find(s =>
      s.agent === gSrc.agent
      && s.sourcePath === gSrc.sourcePath
      && (s.nativeName ?? record.name).toLowerCase() === group.name.toLowerCase(),
    );
    if (!rSrc) continue;
    const prevSec = (rSrc.unsupportedOptions ?? []).filter(isSecurityRelevantMcpOption).sort();
    const curSec = (gSrc.unsupportedOptions ?? []).filter(isSecurityRelevantMcpOption).sort();
    if (JSON.stringify(prevSec) !== JSON.stringify(curSec)) return true;
    if (rSrc.securityDigest && gSrc.securityDigest && rSrc.securityDigest !== gSrc.securityDigest) {
      return true;
    }
  }
  return false;
}

function hasNewEnvOrHeaderKeys(record: McpServerRecord, group: DiscoveredGroup): boolean {
  if (record.transport.type === "stdio" && group.transport.type === "stdio") {
    const known = new Set(record.transport.envKeys ?? []);
    return (group.transport.envKeys ?? []).some(k => !known.has(k));
  }
  if (record.transport.type !== "stdio" && group.transport.type !== "stdio") {
    const known = new Set(record.transport.headerNames ?? []);
    return (group.transport.headerNames ?? []).some(k => !known.has(k));
  }
  return false;
}

/**
 * Pure read-only discovery & consent diff against Pace's existing registry.
 * Never writes to `mcp.json`, never modifies native configs, and never copies foreign OAuth tokens.
 */
export async function inspectNativeMcpDiscovery(options: {
  project?: string;
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  verifications?: ReadonlyMap<string, McpVerificationState>;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  adapters?: readonly NativeMcpAdapter[];
} = {}): Promise<McpDiscoveryInspection> {
  const env = options.env ?? process.env;
  const [{ entries, warnings }, { registry, creds }] = await Promise.all([
    readAllNativeMcpEntries({
      codexHome: options.codexHome,
      agyHome: options.agyHome,
      adapters: options.adapters,
    }),
    readConsistentMcpSnapshot(options.baseDir),
  ]);
  const nativeCollisions = buildNativeCollisionMaps(entries);
  const groups = groupDiscoveredEntries(entries);
  const decisions = registry.discoveryDecisions ?? [];

  const matchedRecordIds = new Set<string>();
  const matchedByGroupKey = new Map<string, McpServerRecord>();
  const unmatchedCandidateByGroupKey = new Map<string, McpServerRecord>();
  const unmatchedCountByRecordId = new Map<string, number>();

  // Pass 1: pair transport-and-credential-matching groups first so diverged agents never hijack or leak credentials across records.
  for (const group of groups) {
    const decision = decisionForGroup(decisions, group);
    const match = findTransportMatchingRecord(registry.servers, creds, group, decision, matchedRecordIds);
    if (match) {
      matchedRecordIds.add(match.id);
      matchedByGroupKey.set(group.key, match);
    }
  }

  // Pass 2: classify remaining unmatched groups into single-record edits vs multi-agent divergence.
  for (const group of groups) {
    if (matchedByGroupKey.has(group.key)) continue;
    const decision = decisionForGroup(decisions, group);
    const candidate = findCandidateRecord(registry.servers, group, decision);
    if (!candidate) continue;
    unmatchedCandidateByGroupKey.set(group.key, candidate);
    unmatchedCountByRecordId.set(candidate.id, (unmatchedCountByRecordId.get(candidate.id) ?? 0) + 1);
  }

  for (const group of groups) {
    if (matchedByGroupKey.has(group.key)) continue;
    const candidate = unmatchedCandidateByGroupKey.get(group.key);
    if (!candidate) continue;
    const isDiverged = matchedRecordIds.has(candidate.id) || (unmatchedCountByRecordId.get(candidate.id) ?? 0) > 1;
    if (!isDiverged) {
      matchedRecordIds.add(candidate.id);
      matchedByGroupKey.set(group.key, candidate);
    }
  }

  const pendingConsent: McpConsentCandidate[] = [];
  const nativeOnlyViews: McpServerView[] = [];
  const recordMeta = new Map<string, {
    ownership: "pace" | "both";
    nativePrecedence: AgentName[];
    nativeChange?: McpNativeChangeKind;
    discoveryKey?: string;
    discoveryFingerprint?: string;
    consentStatus?: "pending" | McpConsentAction;
  }>();

  for (const group of groups) {
    const decision = decisionForGroup(decisions, group);
    const matched = matchedByGroupKey.get(group.key);
    const decisionCoversAgents = Boolean(decision && group.agents.every(a => decision.agents.includes(a)));
    const lastDeclinedFingerprint = decision?.declinedFingerprint
      ?? (decision && (decision.decision === "native_only" || decision.decision === "removed") ? decision.fingerprint : undefined);
    const declinedUnchanged = Boolean(
      decision
      && (decision.decision === "native_only" || decision.decision === "removed")
      && lastDeclinedFingerprint === group.fingerprint
      && decisionCoversAgents,
    );

    if (matched) {
      const nativePrecedence = [...group.agents];
      const isManuallyCreatedPace = !matched.sources?.length && !matched.migratedFrom;
      const transportDiffers = !sameMcpTransport(matched.transport, group.transport);
      const authDiffers = !isManuallyCreatedPace && !entryAuthMatchesRecord(group, matched, creds);
      const adoptedDecision = decision?.decision === "adopted"
        ? decision
        : decisions.find(d => d.serverId === matched.id && d.decision === "adopted");
      const lastAdoptedFingerprint = decision?.adoptedFingerprint
        ?? adoptedDecision?.adoptedFingerprint
        ?? adoptedDecision?.fingerprint;
      const decisionAgentsShrank = Boolean(
        adoptedDecision
        && group.agents.length < adoptedDecision.agents.length
        && group.agents.every(a => adoptedDecision.agents.includes(a)),
      );
      const optChanged = !isManuallyCreatedPace && sourceOptionsChanged(matched, group);
      const newKeys = !isManuallyCreatedPace && hasNewEnvOrHeaderKeys(matched, group);
      const knownSecurity = [...new Set(
        (matched.sources ?? []).flatMap(src => (src.unsupportedOptions ?? []).filter(isSecurityRelevantMcpOption)),
      )].sort();
      const currentSecurity = [...new Set(
        group.sources.flatMap(src => (src.unsupportedOptions ?? []).filter(isSecurityRelevantMcpOption)),
      )].sort();
      const securityChanged = !isManuallyCreatedPace
        && (
          optChanged
          || (!decisionAgentsShrank && JSON.stringify(knownSecurity) !== JSON.stringify(currentSecurity))
        );
      const knownSourceAgents = new Set((matched.sources ?? []).map(src => src.agent));
      const newAgents = !isManuallyCreatedPace && matched.agents?.length
        ? group.agents.filter(agent => !matched.agents!.includes(agent) && !knownSourceAgents.has(agent))
        : [];
      const fingerprintChanged = !isManuallyCreatedPace && Boolean(
        lastAdoptedFingerprint
        && lastAdoptedFingerprint !== group.fingerprint
        && !(decisionAgentsShrank && !optChanged && !newKeys && !transportDiffers && !authDiffers),
      );
      const changedSinceDecision = !isManuallyCreatedPace
        && Boolean(transportDiffers || securityChanged || authDiffers || fingerprintChanged);

      let nativeChange: McpNativeChangeKind | undefined;
      let consentStatus: "pending" | McpConsentAction = "adopted";
      if (changedSinceDecision) {
        nativeChange = "changed";
        if (declinedUnchanged) {
          consentStatus = decision!.decision;
        } else {
          consentStatus = "pending";
          pendingConsent.push({
            key: group.key,
            name: matched.name,
            kind: "changed",
            enabled: matched.enabled,
            scope: matched.scope,
            ...(matched.projectPath ? { projectPath: matched.projectPath } : {}),
            agents: [...new Set([...(matched.agents ?? []), ...group.agents])].sort() as AgentName[],
            ...(newAgents.length ? { newAgents: newAgents as AgentName[] } : {}),
            transport: structuredClone(group.transport),
            ...(group.envSecrets ? { envSecrets: { ...group.envSecrets } } : {}),
            ...(group.headers ? { headers: { ...group.headers } } : {}),
            ...(group.requiresReauth ? { requiresReauth: true } : {}),
            fingerprint: group.fingerprint,
            sources: group.sources.map(s => ({ ...s })),
            existingServerId: matched.id,
            existingServerName: matched.name,
            securityChange: securityChanged || transportDiffers || authDiffers || fingerprintChanged,
            summary: securityChanged
              ? `Security options changed (${summarizeMcpOptions(currentSecurity).join(", ") || "updated"})`
              : transportDiffers
                ? "Native command or endpoint changed"
                : authDiffers
                  ? "Native credentials or auth config changed"
                  : "Native configuration changed",
          });
        }
      } else if (newAgents.length) {
        nativeChange = "expanded_agents";
        if (declinedUnchanged) {
          consentStatus = decision!.decision;
        } else {
          consentStatus = "pending";
          pendingConsent.push({
            key: group.key,
            name: matched.name,
            kind: "expanded_agents",
            enabled: matched.enabled,
            scope: matched.scope,
            ...(matched.projectPath ? { projectPath: matched.projectPath } : {}),
            agents: [...new Set([...(matched.agents ?? []), ...group.agents])].sort() as AgentName[],
            newAgents: newAgents as AgentName[],
            transport: structuredClone(matched.transport),
            fingerprint: group.fingerprint,
            sources: group.sources.map(s => ({ ...s })),
            existingServerId: matched.id,
            existingServerName: matched.name,
            summary: `Also configured in ${newAgents.map(a => a === "codex" ? "Codex" : a === "agy" ? "AGY" : a).join(", ")}`,
          });
        }
      }

      recordMeta.set(matched.id, {
        ownership: "both",
        nativePrecedence,
        ...(nativeChange ? { nativeChange } : {}),
        discoveryKey: group.key,
        discoveryFingerprint: group.fingerprint,
        consentStatus,
      });
      continue;
    }

    // No Pace-managed record owns this group (either genuinely new, credential-isolated sibling, or diverged from a shared record).
    const divergedFrom = unmatchedCandidateByGroupKey.get(group.key);
    const priorDeclinedDecision = decision ?? decisions.find(d =>
      (d.decision === "native_only" || d.decision === "removed")
      && d.name.toLowerCase() === group.name.toLowerCase()
      && group.agents.some(a => d.agents.includes(a)),
    );
    const consentStatus = declinedUnchanged ? decision!.decision : "pending";
    if (!declinedUnchanged) {
      pendingConsent.push({
        key: group.key,
        name: group.name,
        kind: priorDeclinedDecision?.decision === "native_only" || priorDeclinedDecision?.decision === "removed" ? "changed" : "new",
        enabled: group.enabled,
        scope: group.scope,
        ...(group.projectPath ? { projectPath: group.projectPath } : {}),
        agents: [...group.agents],
        transport: structuredClone(group.transport),
        ...(group.envSecrets ? { envSecrets: { ...group.envSecrets } } : {}),
        ...(group.headers ? { headers: { ...group.headers } } : {}),
        ...(group.requiresReauth ? { requiresReauth: true } : {}),
        fingerprint: group.fingerprint,
        sources: group.sources.map(s => ({ ...s })),
        ...(divergedFrom ? {
          divergedFromServerId: divergedFrom.id,
          securityChange: true,
          summary: `Diverged from "${divergedFrom.name}"; adopting creates an independent copy`,
        } : priorDeclinedDecision ? {
          securityChange: true,
          summary: "Native credentials or config changed since previous decision",
        } : {}),
      });
    }
    const authStatus = group.transport.type === "stdio"
      ? "not_required" as const
      : group.transport.bearerTokenEnvVar
        ? (env[group.transport.bearerTokenEnvVar]?.trim() ? "env_configured" as const : "env_missing" as const)
        : group.requiresReauth
          ? "auth_required" as const
          : "not_required" as const;
    nativeOnlyViews.push({
      name: group.name,
      enabled: group.enabled,
      owner: "pace",
      ownership: "native",
      scope: group.scope,
      ...(group.projectPath ? { projectPath: group.projectPath } : {}),
      agents: [...group.agents],
      transport: structuredClone(group.transport),
      authStatus,
      verification: { status: "not_verified" },
      sources: group.sources.map(s => ({ ...s })),
      nativePrecedence: [...group.agents],
      discoveryKey: group.key,
      discoveryFingerprint: group.fingerprint,
      consentStatus,
      ...(!declinedUnchanged && (priorDeclinedDecision || divergedFrom) ? { nativeChange: "changed" as const } : {}),
      compatibility: mcpCompatibilityForAgents(group.transport.type, group.agents, options.capabilitiesByAgent),
    });
  }

  // Flag Pace-managed servers whose recorded native source(s) disappeared from disk.
  for (const record of registry.servers) {
    if (matchedRecordIds.has(record.id) || !record.sources?.length) continue;
    recordMeta.set(record.id, {
      ownership: "pace",
      nativePrecedence: [],
      nativeChange: "removed",
    });
  }

  const basePaceViews = await listMcpServerViews({
    baseDir: options.baseDir,
    project: options.project,
    capabilitiesByAgent: options.capabilitiesByAgent,
    verifications: options.verifications,
    nativeCollisionMaps: nativeCollisions,
    env,
    nowMs: options.nowMs,
  });

  const paceViews: McpServerView[] = basePaceViews.map(view => {
    const meta = view.id ? recordMeta.get(view.id) : undefined;
    if (!meta) return { ...view, ownership: view.ownership ?? "pace" };
    return {
      ...view,
      ownership: meta.ownership,
      nativePrecedence: meta.nativePrecedence,
      ...(meta.nativeChange ? { nativeChange: meta.nativeChange } : {}),
      ...(meta.discoveryKey ? { discoveryKey: meta.discoveryKey } : {}),
      ...(meta.discoveryFingerprint ? { discoveryFingerprint: meta.discoveryFingerprint } : {}),
      ...(meta.consentStatus ? { consentStatus: meta.consentStatus } : {}),
    };
  });

  return {
    views: [...paceViews, ...nativeOnlyViews],
    pendingConsent,
    warnings,
    nativeCollisions,
  };
}

/**
 * Legacy helper retained only for callers/tests explicitly exercising direct sync.
 * Startup and `/mcp` discovery use read-only `inspectNativeMcpDiscovery()` + explicit user consent.
 */
export async function discoverAndSyncNativeMcpServers(options: {
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
} = {}): Promise<McpDiscoveryResult> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    codexHome: options.codexHome,
    agyHome: options.agyHome,
  });
  const nativeCollisions = buildNativeCollisionMaps(entries);
  const synced = await syncDiscoveredMcpServers(entries, options.baseDir);
  return {
    added: synced.added,
    merged: synced.merged,
    skippedReserved: synced.skippedReserved,
    needsReauth: synced.needsReauth,
    warnings: [...new Set([...warnings, ...synced.warnings])],
    nativeCollisions,
  };
}
