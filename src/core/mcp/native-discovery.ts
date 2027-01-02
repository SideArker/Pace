import { createHash } from "node:crypto";
import type { AgentName } from "../../shared/usage.js";
import {
  McpAmbiguousTargetError,
  NATIVE_MCP_ADAPTERS,
  getNativeMcpAdapter,
  getNativeMcpDisplayName,
  type NativeMcpAdapter,
  type NativeMcpTargetRef,
} from "./adapters/index.js";
import {
  RESERVED_MCP_NAMES,
  canonicalMcpEndpoint,
  hashSecurityOptionValues,
  isImportedMcpRecord,
  isSecurityRelevantMcpOption,
  listMcpServerViews,
  mcpCompatibilityForAgents,
  mcpVerificationCacheKey,
  mcpViewKey,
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
  McpEffectiveAgentState,
  McpNativeChangeKind,
  McpProvenance,
  McpServerRecord,
  McpServerView,
  McpSourceKind,
  McpTransportConfig,
  McpVerificationState,
} from "./types.js";

const SOURCE_PRIORITY: Record<McpSourceKind, number> = {
  user: 4,
  project: 3,
  plugin: 2,
  legacy: 1,
};

function sourcePriority(kind?: McpSourceKind): number {
  return kind ? SOURCE_PRIORITY[kind] : SOURCE_PRIORITY.user;
}

export async function readAllNativeMcpEntries(options: {
  project?: string;
  codexHome?: string;
  agyHome?: string;
  agents?: readonly string[];
  adapters?: readonly NativeMcpAdapter[];
} = {}): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const adapters = options.adapters ?? NATIVE_MCP_ADAPTERS;

  for (const adapter of adapters) {
    if (options.agents && !options.agents.includes(adapter.id)) continue;
    const result = await adapter.read({
      project: options.project,
      codexHome: options.codexHome,
      agyHome: options.agyHome,
    });
    entries.push(...result.entries);
    warnings.push(...result.warnings);
  }

  return { entries, warnings: [...new Set(warnings)] };
}

/**
 * Pick the highest-precedence native entry per (agent, lowercased server name).
 * Order: user > project > plugin > legacy so legacy read-only configs never mask live settings.
 */
function pickEffectiveEntry(current: DiscoveredMcpEntry | undefined, next: DiscoveredMcpEntry): DiscoveredMcpEntry {
  if (!current) return next;
  const curPrio = sourcePriority(current.sourceKind);
  const nextPrio = sourcePriority(next.sourceKind);
  if (nextPrio !== curPrio) return nextPrio > curPrio ? next : current;
  if (next.enabled && !current.enabled) return next;
  return current;
}

/** Build per-agent native MCP name -> enabled/disabled maps for collision avoidance. */
export function buildNativeCollisionMaps(
  entries: readonly DiscoveredMcpEntry[],
): Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> {
  const chosen = new Map<string, DiscoveredMcpEntry>();
  for (const entry of entries) {
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const key = `${entry.agent}\0${entry.name.toLowerCase()}`;
    chosen.set(key, pickEffectiveEntry(chosen.get(key), entry));
  }
  const out: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> = {};
  for (const entry of chosen.values()) {
    const bucket = (out[entry.agent] ??= {});
    bucket[entry.name.toLowerCase()] = entry.enabled ? "enabled" : "disabled";
  }
  return out;
}

/**
 * Pure read-only native MCP map for one agent (used by buildSessionMcpServers to skip duplicate ACP registrations).
 * Unknown/future ACP agents without a native adapter simply return an empty map.
 */
export async function readNativeMcpMapForAgent(
  agent: string,
  options: { project?: string; codexHome?: string; agyHome?: string; adapters?: readonly NativeMcpAdapter[] } = {},
): Promise<{ map: Map<string, "enabled" | "disabled">; warnings: string[] }> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    project: options.project,
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    agents: [agent],
    adapters: options.adapters,
  });
  const chosen = new Map<string, DiscoveredMcpEntry>();
  for (const entry of entries) {
    if (entry.agent !== agent || RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const key = entry.name.toLowerCase();
    chosen.set(key, pickEffectiveEntry(chosen.get(key), entry));
  }
  const map = new Map<string, "enabled" | "disabled">();
  for (const [key, entry] of chosen) {
    map.set(key, entry.enabled ? "enabled" : "disabled");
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
  rawEntries: DiscoveredMcpEntry[];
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
      ...(entry.sourceKind ? { sourceKind: entry.sourceKind } : {}),
      ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
      ...(entry.readOnly ? { readOnly: true } : {}),
      ...(entry.unsupportedOptions?.length ? { unsupportedOptions: [...entry.unsupportedOptions].sort() } : {}),
      ...(entry.securityOptionDigest ? { securityDigest: entry.securityOptionDigest } : {}),
    };
    if (existing) {
      const existingSrcIdx = existing.sources.findIndex(s => s.agent === source.agent && s.sourcePath === source.sourcePath);
      if (existingSrcIdx < 0) {
        existing.sources.push(source);
      } else if (sourcePriority(source.sourceKind) > sourcePriority(existing.sources[existingSrcIdx]!.sourceKind)) {
        existing.sources[existingSrcIdx] = source;
      }
      if (!existing.agents.includes(entry.agent)) {
        existing.agents.push(entry.agent);
      }
      existing.rawEntries.push(entry);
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
      rawEntries: [entry],
      fingerprint: "",
      securityFingerprint: "",
    };
    groups.push(base);
  }
  for (const group of groups) {
    group.agents.sort();
    // Compute group enabled from highest-precedence entry per agent so disabled user config isn't masked by legacy config.
    const perAgent = new Map<AgentName, DiscoveredMcpEntry>();
    for (const raw of group.rawEntries) {
      perAgent.set(raw.agent, pickEffectiveEntry(perAgent.get(raw.agent), raw));
    }
    group.enabled = [...perAgent.values()].some(e => e.enabled);
    const fps = computeGroupFingerprints(group);
    group.fingerprint = fps.fingerprint;
    group.securityFingerprint = fps.securityFingerprint;
  }
  return groups;
}

function buildEffectiveAgentsForGroup(
  group: DiscoveredGroup,
  adapters: readonly NativeMcpAdapter[],
): Partial<Record<AgentName, McpEffectiveAgentState>> {
  const chosen = new Map<AgentName, DiscoveredMcpEntry>();
  for (const raw of group.rawEntries) {
    chosen.set(raw.agent, pickEffectiveEntry(chosen.get(raw.agent), raw));
  }
  const out: Partial<Record<AgentName, McpEffectiveAgentState>> = {};
  for (const [agent, entry] of chosen) {
    const adapter = getNativeMcpAdapter(agent, adapters);
    const sourceKind = entry.sourceKind ?? "user";
    const isPlugin = sourceKind === "plugin";
    const isLegacy = sourceKind === "legacy" || Boolean(entry.readOnly);
    const canEnableDisable = Boolean(adapter?.capabilities.canEnableDisable && !isLegacy);
    const canEdit = Boolean(adapter?.capabilities.canEdit && !isLegacy && !isPlugin);
    const canRemove = Boolean(adapter?.capabilities.canRemove && !isLegacy && !isPlugin);
    out[agent] = {
      configured: entry.enabled ? "enabled" : "disabled",
      registrationKey: entryRegistrationKey(entry),
      activeNatively: entry.enabled,
      sourceKind,
      sourcePath: entry.sourcePath,
      ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
      ...(isLegacy ? { readOnly: true } : {}),
      restartRequired: Boolean(adapter?.capabilities.restartRequired),
      canEnableDisable,
      canEdit,
      canRemove,
    };
  }
  return out;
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

async function resolveCachedVerification(
  group: DiscoveredGroup,
  adapters: readonly NativeMcpAdapter[],
  options: { project?: string; codexHome?: string; agyHome?: string },
): Promise<McpVerificationState | undefined> {
  for (const raw of group.rawEntries) {
    const adapter = getNativeMcpAdapter(raw.agent, adapters);
    if (!adapter?.readCachedTools) continue;
    const cached = await adapter.readCachedTools(raw, options).catch(() => undefined);
    if (!cached?.tools.length) continue;
    return {
      status: "cached_metadata",
      tools: cached.tools.map(t => t.name),
      toolDetails: cached.tools,
      detail: `${cached.sourceLabel} (${cached.tools.length} tool${cached.tools.length === 1 ? "" : "s"}; not live-verified).`,
      source: "cached",
      sourceLabel: cached.sourceLabel,
    };
  }
  return undefined;
}

/**
 * Pure read-only discovery & consent diff against Pace's existing registry.
 * Never writes to `mcp.json`, never modifies native configs, never launches MCP processes,
 * and never copies foreign OAuth tokens.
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
  const adapters = options.adapters ?? NATIVE_MCP_ADAPTERS;
  const [{ entries, warnings }, { registry, creds }] = await Promise.all([
    readAllNativeMcpEntries({
      project: options.project,
      codexHome: options.codexHome,
      agyHome: options.agyHome,
      adapters,
    }),
    readConsistentMcpSnapshot(options.baseDir),
  ]);
  const nativeCollisions = buildNativeCollisionMaps(entries);
  const groups = groupDiscoveredEntries(entries);
  const decisions = registry.discoveryDecisions ?? [];

  // Track server names that appear in multiple distinct groups (different transport or credentials).
  const groupCountByName = new Map<string, number>();
  for (const g of groups) {
    const k = g.name.toLowerCase();
    groupCountByName.set(k, (groupCountByName.get(k) ?? 0) + 1);
  }
  const conflictDetailForName = (name: string): string | undefined => {
    const matches = groups.filter(g => g.name.toLowerCase() === name.toLowerCase());
    if (matches.length <= 1) return undefined;
    const summary = matches
      .map(g => `${g.agents.map(a => getNativeMcpDisplayName(a, adapters)).join(",")} (${g.transport.type})`)
      .join(" vs ");
    return `Separate registrations with different config or credentials: ${summary}.`;
  };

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
    effectiveAgents?: Partial<Record<AgentName, McpEffectiveAgentState>>;
    nativeEnabled?: boolean;
    nativeTransport?: McpTransportConfig;
    hasConflict?: boolean;
    conflictDetail?: string;
    cachedVerification?: McpVerificationState;
  }>();

  for (const group of groups) {
    const decision = decisionForGroup(decisions, group);
    const matched = matchedByGroupKey.get(group.key);
    const effectiveAgents = buildEffectiveAgentsForGroup(group, adapters);
    if (matched && isImportedMcpRecord(matched)) {
      for (const src of matched.sources ?? []) {
        if (!effectiveAgents[src.agent]) {
          effectiveAgents[src.agent] = { configured: "removed", activeNatively: false, readOnly: true };
        }
      }
    }
    const hasConflict = (groupCountByName.get(group.name.toLowerCase()) ?? 0) > 1;
    const conflictDetail = hasConflict ? conflictDetailForName(group.name) : undefined;
    const groupRegKey = matched
      ? `pace:${matched.id}`
      : mcpViewKey({
        discoveryKey: group.key,
        name: group.name,
        scope: group.scope,
        ...(group.projectPath ? { projectPath: group.projectPath } : {}),
      });
    const scopedVerKey = mcpVerificationCacheKey(groupRegKey, options.project);
    const liveVerification = options.verifications?.get(scopedVerKey)
      ?? options.verifications?.get(groupRegKey)
      ?? (!hasConflict && matched && (groupCountByName.get(matched.name.toLowerCase()) ?? 0) === 1
        ? options.verifications?.get(matched.name)
        : !hasConflict && (groupCountByName.get(group.name.toLowerCase()) ?? 0) === 1
          ? options.verifications?.get(group.name)
          : undefined);
    const cachedVerification = liveVerification
      ? undefined
      : await resolveCachedVerification(group, adapters, {
        project: options.project,
        codexHome: options.codexHome,
        agyHome: options.agyHome,
      });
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
      const isManuallyCreatedPace = !isImportedMcpRecord(matched);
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
            enabled: group.enabled,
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
            enabled: group.enabled,
            scope: matched.scope,
            ...(matched.projectPath ? { projectPath: matched.projectPath } : {}),
            agents: [...new Set([...(matched.agents ?? []), ...group.agents])].sort() as AgentName[],
            newAgents: newAgents as AgentName[],
            transport: structuredClone(matched.transport),
            fingerprint: group.fingerprint,
            sources: group.sources.map(s => ({ ...s })),
            existingServerId: matched.id,
            existingServerName: matched.name,
            summary: `Also configured in ${newAgents.map(a => getNativeMcpDisplayName(a, adapters)).join(", ")}`,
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
        effectiveAgents,
        nativeEnabled: group.enabled,
        nativeTransport: structuredClone(group.transport),
        ...(hasConflict ? { hasConflict, conflictDetail } : {}),
        ...(cachedVerification ? { cachedVerification } : {}),
      });
      continue;
    }

    // No Pace-managed record owns this group (native-only, credential-isolated sibling, or diverged from a shared record).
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
    const nativeRegKey = mcpViewKey({
      discoveryKey: group.key,
      name: group.name,
      scope: group.scope,
      ...(group.projectPath ? { projectPath: group.projectPath } : {}),
    });
    nativeOnlyViews.push({
      registrationKey: nativeRegKey,
      name: group.name,
      enabled: group.enabled,
      owner: "pace",
      ownership: "native",
      scope: group.scope,
      ...(group.projectPath ? { projectPath: group.projectPath } : {}),
      agents: [...group.agents],
      transport: structuredClone(group.transport),
      authStatus,
      verification: liveVerification ?? cachedVerification ?? { status: "not_verified" },
      sources: group.sources.map(s => ({ ...s })),
      nativePrecedence: [...group.agents],
      effectiveAgents,
      ...(hasConflict ? { hasConflict, conflictDetail } : {}),
      discoveryKey: group.key,
      discoveryFingerprint: group.fingerprint,
      consentStatus,
      ...(!declinedUnchanged && (priorDeclinedDecision || divergedFrom) ? { nativeChange: "changed" as const } : {}),
      compatibility: mcpCompatibilityForAgents(group.transport.type, group.agents, options.capabilitiesByAgent),
    });
  }

  // Flag imported Pace records whose recorded native source(s) disappeared from disk (never resurrected in sessions).
  for (const record of registry.servers) {
    if (matchedRecordIds.has(record.id) || !isImportedMcpRecord(record)) continue;
    const inactiveAgents: Partial<Record<AgentName, McpEffectiveAgentState>> = {};
    for (const src of record.sources ?? []) {
      inactiveAgents[src.agent] = {
        configured: "removed",
        activeNatively: false,
        sourceKind: src.sourceKind,
        sourcePath: src.sourcePath,
        ...(src.pluginId ? { pluginId: src.pluginId } : {}),
        readOnly: true,
      };
    }
    recordMeta.set(record.id, {
      ownership: "pace",
      nativePrecedence: [],
      nativeChange: "removed",
      effectiveAgents: inactiveAgents,
      nativeEnabled: false,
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
    const effectiveEnabled = meta.nativeChange === "removed"
      ? false
      : meta.nativeEnabled !== undefined
        ? Boolean(meta.nativeEnabled)
        : view.enabled;
    const nextVerification = view.verification.status === "not_verified" && meta.cachedVerification
      ? meta.cachedVerification
      : view.verification;
    return {
      ...view,
      enabled: effectiveEnabled,
      ...(meta.nativeTransport ? { transport: meta.nativeTransport } : {}),
      ownership: meta.ownership,
      nativePrecedence: meta.nativePrecedence,
      verification: nextVerification,
      ...(meta.effectiveAgents ? { effectiveAgents: meta.effectiveAgents } : {}),
      ...(meta.hasConflict ? { hasConflict: meta.hasConflict, conflictDetail: meta.conflictDetail } : {}),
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

function entryRegistrationKey(entry: DiscoveredMcpEntry): string {
  return mcpViewKey({
    discoveryKey: stableGroupKey(entry.name, entry),
    name: entry.name,
    scope: entry.scope,
    ...(entry.projectPath ? { projectPath: entry.projectPath } : {}),
  });
}

function sameEntryIdentity(a: DiscoveredMcpEntry, b: DiscoveredMcpEntry): boolean {
  return a.name.toLowerCase() === b.name.toLowerCase()
    && sameMcpTransport(a.transport, b.transport)
    && sameEntryAuth(a, b)
    && a.scope === b.scope
    && (a.projectPath ?? "") === (b.projectPath ?? "");
}

/**
 * Resolve a live native DiscoveredMcpEntry (including in-memory credentials) unambiguously.
 * Never silently picks the first matching name when distinct registrations conflict;
 * throws `McpAmbiguousTargetError` if more than one distinct registration matches.
 */
export async function resolveNativeMcpEntryForTest(
  name: string,
  options: {
    project?: string;
    codexHome?: string;
    agyHome?: string;
    agent?: AgentName;
    sourcePath?: string;
    sourceKind?: McpSourceKind;
    pluginId?: string;
    registrationKey?: string;
    adapters?: readonly NativeMcpAdapter[];
  } = {},
): Promise<DiscoveredMcpEntry | undefined> {
  const { entries } = await readAllNativeMcpEntries({
    project: options.project,
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    agents: options.agent ? [options.agent] : undefined,
    adapters: options.adapters,
  });
  const matching = entries.filter(e =>
    e.name.toLowerCase() === name.toLowerCase()
    && (!options.agent || e.agent === options.agent)
    && (!options.sourcePath || e.sourcePath === options.sourcePath)
    && (!options.sourceKind || e.sourceKind === options.sourceKind)
    && (options.pluginId === undefined || e.pluginId === options.pluginId)
    && (!options.registrationKey || entryRegistrationKey(e) === options.registrationKey),
  );
  if (!matching.length) return undefined;

  // Group by (agent, registration identity) and pick highest-precedence entry per agent for identical configs.
  const distinctGroups: DiscoveredMcpEntry[] = [];
  for (const candidate of matching) {
    const idx = distinctGroups.findIndex(item => sameEntryIdentity(item, candidate));
    if (idx < 0) {
      distinctGroups.push(candidate);
    } else if (options.agent && candidate.agent === options.agent) {
      distinctGroups[idx] = pickEffectiveEntry(distinctGroups[idx], candidate);
    } else if (!options.agent && sourcePriority(candidate.sourceKind) > sourcePriority(distinctGroups[idx]!.sourceKind)) {
      distinctGroups[idx] = candidate;
    }
  }

  if (distinctGroups.length > 1) {
    const desc = distinctGroups
      .map(e => `${e.agent}:${e.sourceKind ?? "user"}:${e.sourcePath} (${e.transport.type})`)
      .join(", ");
    throw new McpAmbiguousTargetError(
      `Multiple distinct MCP registrations match "${name}": ${desc}. Select a specific registration.`,
    );
  }
  return distinctGroups[0];
}

/** Resolve an exact native target reference unambiguously for mutations or connection testing. */
export async function resolveNativeMcpTarget(
  target: Pick<NativeMcpTargetRef, "agent" | "name" | "sourcePath" | "sourceKind" | "pluginId" | "registrationKey" | "project">,
  options: { codexHome?: string; agyHome?: string; adapters?: readonly NativeMcpAdapter[] } = {},
): Promise<DiscoveredMcpEntry | undefined> {
  return resolveNativeMcpEntryForTest(target.name, {
    project: target.project,
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    agent: target.agent,
    sourcePath: target.sourcePath,
    sourceKind: target.sourceKind,
    pluginId: target.pluginId,
    registrationKey: target.registrationKey,
    adapters: options.adapters,
  });
}

/**
 * Legacy helper retained only for callers/tests explicitly exercising direct sync.
 * Startup and `/mcp` discovery use read-only `inspectNativeMcpDiscovery()` without mutating registries.
 */
export async function discoverAndSyncNativeMcpServers(options: {
  project?: string;
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
} = {}): Promise<McpDiscoveryResult> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    project: options.project,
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
