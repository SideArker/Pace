import { basename } from "node:path";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  getNativeMcpDisplayName,
  type McpAgentCapabilities,
  type McpServerScope,
  type McpServerView,
  type McpSessionAttachment,
  type McpToolInfo,
  type McpTransportType,
} from "../../core/mcp/index.js";
import { isSelectableAgentId, listSelectableCatalogAgents } from "../../shared/agent-catalog.js";
import type { AgentName } from "../../shared/usage.js";
import type { BadgeTone } from "../../ui/primitives/index.js";

export type McpAgentInfo = {
  agent: AgentName;
  status?: string;
  installed?: boolean;
};

export type McpAuthMode = "none" | "bearer" | "oauth";

export type McpFormDraft = {
  mode: "add" | "edit";
  originalName?: string;
  name: string;
  transport: McpTransportType;
  url: string;
  command: string;
  args: string[];
  argInput: string;
  scope: McpServerScope;
  authMode: McpAuthMode;
  bearer: string;
  agents: AgentName[];
  existingEnvKeys: string[];
  unsetEnvKeys: string[];
  envEntries: Array<{ name: string; value: string }>;
  envNameInput: string;
  envValueInput: string;
  dirty: boolean;
  credentialsReset?: boolean;
  nativeRegistrationKeys?: string[];
};

export type McpSchemaField = {
  name: string;
  type: string;
  required: boolean;
  description?: string;
};

export type HitRegion = {
  row: number;
  colStart: number;
  colEnd: number;
  onClick: () => void;
};

export function findHitRegion(regions: readonly HitRegion[], row: number, col: number): HitRegion | undefined {
  for (let i = regions.length - 1; i >= 0; i--) {
    const region = regions[i]!;
    if (row === region.row && col >= region.colStart && col <= region.colEnd) {
      return region;
    }
  }
  return undefined;
}

export function agentDisplayName(agent: AgentName): string {
  return getNativeMcpDisplayName(agent);
}

export function resolveDiscoveredAgents(
  servers: readonly McpServerView[],
  availableAgents?: readonly McpAgentInfo[],
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>,
): AgentName[] {
  const ordered: AgentName[] = [];
  const push = (agent: AgentName) => {
    if (!ordered.includes(agent)) ordered.push(agent);
  };
  if (availableAgents?.length) {
    for (const info of availableAgents) push(info.agent);
  } else {
    for (const entry of listSelectableCatalogAgents()) {
      if (isSelectableAgentId(entry.id)) push(entry.id);
    }
  }
  for (const agent of Object.keys(capabilitiesByAgent ?? {}) as AgentName[]) push(agent);
  for (const agent of Object.keys(sessionMcp ?? {}) as AgentName[]) push(agent);
  for (const server of servers) {
    for (const agent of server.agents ?? []) push(agent);
    for (const src of server.sources ?? []) push(src.agent);
    for (const agent of Object.keys(server.nativeCollisions ?? {}) as AgentName[]) push(agent);
  }
  return ordered;
}

export function isAgentEnabledForServer(item: McpServerView, agent: AgentName): boolean {
  const effective = item.effectiveAgents?.[agent];
  if (effective) {
    return effective.configured === "enabled";
  }
  if (item.nativeChange === "removed" || item.origin === "imported") return false;
  return item.enabled && (!item.agents?.length || item.agents.includes(agent));
}

export function assignedAgentsSummary(item: McpServerView, agents: readonly AgentName[]): string {
  if (item.effectiveAgents) {
    const active = agents.filter(agent => item.effectiveAgents?.[agent]?.configured === "enabled");
    if (active.length) return active.map(agentDisplayName).join(" · ");
    const configured = agents.filter(agent => {
      const cfg = item.effectiveAgents?.[agent]?.configured;
      return cfg === "enabled" || cfg === "disabled";
    });
    if (configured.length) return configured.map(agentDisplayName).join(" · ");
    if (item.origin === "imported") return "None";
  }
  if (item.agents?.length) {
    return item.agents.map(agentDisplayName).join(" · ");
  }
  return agents.map(agentDisplayName).join(" · ");
}

export function isServerEffectivelyEnabled(item: McpServerView, agents: readonly AgentName[]): boolean {
  if (item.nativeChange === "removed") return false;
  if (item.effectiveAgents) {
    if (Object.values(item.effectiveAgents).some(eff => eff?.activeNatively)) return true;
    if (Object.keys(item.effectiveAgents).length > 0 && item.origin !== "standalone") return false;
  }
  return item.enabled || agents.some(agent => item.effectiveAgents?.[agent]?.activeNatively);
}

export function isTransportUnsupportedForAllTargets(item: McpServerView, agents: readonly AgentName[]): boolean {
  const targets = item.agents?.length ? item.agents : agents;
  return targets.length > 0 && targets.every(agent => item.compatibility[agent]?.status === "unsupported");
}

function getSessionEntry(
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
  item: McpServerView,
  agent: AgentName,
): { stale: boolean; interrupted: boolean; lifecycle: McpSessionAttachment["lifecycle"] } | undefined {
  const attachment = sessionMcp?.[agent];
  if (!attachment || (sessionId && attachment.sessionId !== sessionId)) return undefined;
  const entry = attachment.servers.find(s => s.name === item.name);
  if (!entry) return undefined;
  const stale = Boolean(item.fingerprint && entry.fingerprint !== item.fingerprint);
  return {
    stale,
    interrupted: attachment.lifecycle === "interrupted",
    lifecycle: attachment.lifecycle,
  };
}

function hasAuthIssue(item: McpServerView): boolean {
  return item.verification.status === "auth_required"
    || item.authStatus === "auth_required"
    || item.authStatus === "oauth_expired"
    || item.authStatus === "env_missing";
}

export function serverListStatus(
  item: McpServerView,
  agents: readonly AgentName[],
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
): { label: string; tone: BadgeTone } {
  if (item.nativeChange === "removed") return { label: "Removed", tone: "warning" };
  if (!isServerEffectivelyEnabled(item, agents)) return { label: "Disabled", tone: "muted" };
  if (item.verification.status === "failed") return { label: "Failed", tone: "error" };
  if (hasAuthIssue(item)) return { label: "Auth", tone: "warning" };
  if (isTransportUnsupportedForAllTargets(item, agents)) return { label: "Unsupp.", tone: "warning" };
  for (const agent of agents) {
    const entry = getSessionEntry(sessionMcp, sessionId, item, agent);
    if (entry?.stale) return { label: "Stale", tone: "warning" };
    if (entry?.interrupted) return { label: "Paused", tone: "warning" };
  }
  if (item.verification.status === "verified_in_session") return { label: "Verified", tone: "success" };
  if (item.verification.status === "verified_independent") return { label: "Tested", tone: "success" };
  return { label: "Enabled", tone: "success" };
}

export function serverDetailStatus(
  item: McpServerView,
  agents: readonly AgentName[],
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
): { label: string; tone: BadgeTone } {
  if (item.nativeChange === "removed") return { label: "Removed", tone: "warning" };
  if (!isServerEffectivelyEnabled(item, agents)) return { label: "Disabled", tone: "muted" };
  if (item.verification.status === "failed") return { label: "Failed", tone: "error" };
  if (hasAuthIssue(item)) {
    return { label: item.authStatus === "oauth_expired" ? "Auth expired" : "Auth required", tone: "warning" };
  }
  if (isTransportUnsupportedForAllTargets(item, agents)) return { label: "Unsupported", tone: "warning" };
  for (const agent of agents) {
    const entry = getSessionEntry(sessionMcp, sessionId, item, agent);
    if (entry?.stale) return { label: "Stale", tone: "warning" };
    if (entry?.interrupted) return { label: "Interrupted", tone: "warning" };
  }
  if (item.verification.status === "verified_in_session") return { label: "Verified", tone: "success" };
  if (item.verification.status === "verified_independent") {
    const count = getServerTools(item).length;
    return { label: count ? `Tested (${count})` : "Tested", tone: "success" };
  }
  return { label: "Enabled", tone: "success" };
}

export function agentAvailability(
  item: McpServerView,
  agent: AgentName,
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
  agentInfo?: McpAgentInfo,
): { label: string; tone: BadgeTone } {
  const effective = item.effectiveAgents?.[agent];
  if (effective?.configured === "removed" || (item.nativeChange === "removed" && !effective?.activeNatively)) {
    return { label: "Removed", tone: "warning" };
  }
  if (effective && effective.configured === "unconfigured") {
    return { label: "—", tone: "muted" };
  }
  if (effective && effective.configured === "disabled") {
    return { label: effective.readOnly ? "Read-only" : "—", tone: "muted" };
  }
  if (!isAgentEnabledForServer(item, agent)) {
    return { label: "—", tone: "muted" };
  }
  if (item.verification.status === "failed") {
    return { label: "Failed", tone: "error" };
  }
  if (hasAuthIssue(item)) {
    return { label: item.authStatus === "oauth_expired" ? "Auth expired" : "Auth required", tone: "warning" };
  }
  if (!effective && item.nativeCollisions?.[agent] === "disabled") {
    return { label: "Blocked natively", tone: "warning" };
  }
  const compat = item.compatibility[agent];
  if (compat?.status === "unsupported" && !effective?.activeNatively) {
    return { label: "Unsupported", tone: "warning" };
  }
  if (agentInfo?.installed === false || agentInfo?.status === "missing" || agentInfo?.status === "unavailable") {
    return { label: "Unavailable", tone: "warning" };
  }
  const sessionEntry = getSessionEntry(sessionMcp, sessionId, item, agent);
  if (sessionEntry?.stale) {
    return { label: "Stale", tone: "warning" };
  }
  if (sessionEntry?.interrupted) {
    return { label: "Interrupted", tone: "warning" };
  }
  if (item.verification.status === "verified_in_session") {
    return { label: "Verified", tone: "success" };
  }
  if (effective?.readOnly) {
    return { label: "Read-only", tone: "warning" };
  }
  if (effective?.activeNatively) {
    return { label: "Available", tone: "success" };
  }
  if (item.verification.status === "verified_independent") {
    return { label: "Available", tone: "success" };
  }
  if (compat?.status === "unknown") {
    return { label: "Unverified", tone: "muted" };
  }
  return { label: "Available", tone: "muted" };
}

export function formatAuthDetail(item: McpServerView): string {
  const bearer = item.transport.type !== "stdio" ? item.transport.bearerTokenEnvVar : undefined;
  switch (item.authStatus) {
    case "not_required":
      return "None";
    case "oauth_authenticated":
      return "OAuth · connected";
    case "oauth_expired":
      return "OAuth · expired";
    case "env_configured":
      return bearer ? `Env · ${bearer}` : "Env token set";
    case "env_missing":
      return bearer ? `Missing env (${bearer})` : "Env token missing";
    case "auth_required":
      return "Sign-in required";
    default:
      return item.authStatus;
  }
}

export function formatSourceDetail(item: McpServerView): string {
  if (item.nativeChange === "removed") return "Removed from native configuration";
  if (item.sources?.length) {
    const pluginSources = [...new Set(item.sources.filter(src => src.sourceKind === "plugin").map(src => agentDisplayName(src.agent)))];
    const uniqueAgents = [...new Set(item.sources.map(src => agentDisplayName(src.agent)))];
    if (pluginSources.length === uniqueAgents.length) {
      return `Plugin (${uniqueAgents.join(", ")})`;
    }
    return `Native configuration (${uniqueAgents.join(", ")})`;
  }
  return "Pace configuration";
}

export function formatSourceFilesSummary(item: McpServerView): string {
  if (!item.sources?.length) return "Pace configuration";
  const byAgent = new Map<AgentName, Set<string>>();
  for (const src of item.sources) {
    const files = byAgent.get(src.agent) ?? new Set<string>();
    files.add(basename(src.sourcePath));
    byAgent.set(src.agent, files);
  }
  return [...byAgent.entries()]
    .map(([agent, files]) => `${agentDisplayName(agent)} (${[...files].join(", ")})`)
    .join(" · ");
}

export function formatEndpoint(item: McpServerView): string {
  if (item.transport.type === "stdio") {
    return `${item.transport.command} ${item.transport.args.join(" ")}`.trim();
  }
  return item.transport.url;
}

export function serverHasDiagnostics(item: McpServerView | undefined): boolean {
  if (!item) return false;
  return Boolean(
    item.hasConflict
    || item.nativeChange === "removed"
    || item.sources?.some(src => src.unsupportedOptions?.length || src.sourceKind === "plugin" || src.sourceKind === "legacy"),
  );
}

export function getServerTools(item: McpServerView): McpToolInfo[] {
  if (item.verification.toolDetails?.length) {
    return item.verification.toolDetails;
  }
  if (item.verification.tools?.length) {
    return item.verification.tools.map(name => ({ name }));
  }
  return [];
}

export function filterTools(tools: readonly McpToolInfo[], query: string): McpToolInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tools];
  return tools.filter(tool =>
    tool.name.toLowerCase().includes(q)
    || (tool.description?.toLowerCase().includes(q) ?? false),
  );
}

export function summarizeToolSchema(schema: Record<string, unknown> | undefined): McpSchemaField[] {
  if (!schema) return [];
  const props = schema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return [];
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  return Object.entries(props as Record<string, unknown>).map(([name, raw]) => {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const type = typeof obj.type === "string"
      ? obj.type
      : Array.isArray(obj.type)
        ? obj.type.filter(t => typeof t === "string").join(" | ")
        : Array.isArray(obj.enum)
          ? `enum(${obj.enum.length})`
          : "any";
    const description = typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim()
      : undefined;
    return {
      name,
      type,
      required: requiredSet.has(name),
      ...(description ? { description } : {}),
    };
  });
}

export function buildAllAgentsToggleArgs(
  item: McpServerView,
  allAgents: readonly AgentName[],
): string[] {
  const allEnabled = allAgents.length > 0 && allAgents.every(a => isAgentEnabledForServer(item, a));
  if (allEnabled) {
    return ["disable", item.name];
  }
  return ["edit", item.name, "--enable", "--all-agents"];
}

export function buildAgentToggleArgs(
  item: McpServerView,
  agent: AgentName,
  allAgents: readonly AgentName[],
): string[] {
  const enabledNow = isAgentEnabledForServer(item, agent);
  if (enabledNow) {
    const remaining = allAgents.filter(a => a !== agent && isAgentEnabledForServer(item, a));
    if (remaining.length === 0) {
      return ["disable", item.name];
    }
    return ["edit", item.name, ...remaining.flatMap(a => ["--agent", a])];
  }
  if (!item.enabled) {
    return ["edit", item.name, "--enable", "--agent", agent];
  }
  const next = allAgents.filter(a => a === agent || isAgentEnabledForServer(item, a));
  if (allAgents.length > 0 && next.length === allAgents.length) {
    return ["edit", item.name, "--all-agents"];
  }
  return ["edit", item.name, ...next.flatMap(a => ["--agent", a])];
}

export function createAddDraft(allAgents: readonly AgentName[]): McpFormDraft {
  return {
    mode: "add",
    name: "",
    transport: "http",
    url: "",
    command: "",
    args: [],
    argInput: "",
    scope: "global",
    authMode: "none",
    bearer: "",
    agents: [...allAgents],
    existingEnvKeys: [],
    unsetEnvKeys: [],
    envEntries: [],
    envNameInput: "",
    envValueInput: "",
    dirty: false,
  };
}

export function createEditDraft(item: McpServerView, allAgents: readonly AgentName[]): McpFormDraft {
  const transport = item.transport;
  const authMode: McpAuthMode = transport.type === "stdio"
    ? "none"
    : transport.bearerTokenEnvVar
      ? "bearer"
      : item.authStatus === "oauth_authenticated" || item.authStatus === "oauth_expired" || item.authStatus === "auth_required"
        ? "oauth"
        : "none";
  return {
    mode: "edit",
    nativeRegistrationKeys: Object.values(item.effectiveAgents ?? {}).flatMap(eff => eff?.registrationKey ? [eff.registrationKey] : []).sort(),
    originalName: item.name,
    name: item.name,
    transport: transport.type,
    url: transport.type === "stdio" ? "" : transport.url,
    command: transport.type === "stdio" ? transport.command : "",
    args: transport.type === "stdio" ? [...transport.args] : [],
    argInput: "",
    scope: item.scope,
    authMode,
    bearer: transport.type === "stdio" ? "" : (transport.bearerTokenEnvVar ?? ""),
    agents: item.agents?.length ? [...item.agents] : [...allAgents],
    existingEnvKeys: transport.type === "stdio" ? [...(transport.envKeys ?? [])] : [],
    unsetEnvKeys: [],
    envEntries: [],
    envNameInput: "",
    envValueInput: "",
    dirty: false,
  };
}

export function finalizeFormDraft(draft: McpFormDraft): McpFormDraft {
  const nextArgs = draft.argInput ? [...draft.args, draft.argInput] : draft.args;
  const trimmedEnvName = draft.envNameInput.trim();
  const nextEnvEntries = trimmedEnvName && MCP_ENV_NAME_PATTERN.test(trimmedEnvName)
    ? [...draft.envEntries.filter(e => e.name !== trimmedEnvName), { name: trimmedEnvName, value: draft.envValueInput }]
    : draft.envEntries;
  return {
    ...draft,
    args: nextArgs,
    argInput: "",
    envEntries: nextEnvEntries,
    envNameInput: trimmedEnvName && MCP_ENV_NAME_PATTERN.test(trimmedEnvName) ? "" : draft.envNameInput,
    envValueInput: trimmedEnvName && MCP_ENV_NAME_PATTERN.test(trimmedEnvName) ? "" : draft.envValueInput,
  };
}

export function validateFormDraft(
  draft: McpFormDraft,
  servers: readonly McpServerView[],
): { ok: true } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (draft.mode === "add") {
    if (!MCP_NAME_PATTERN.test(name)) {
      return { ok: false, error: "Use letters, numbers, hyphens, or underscores for the server name." };
    }
    if (RESERVED_MCP_NAMES.has(name.toLowerCase())) {
      return { ok: false, error: `"${name}" is reserved for Pace's internal memory MCP server.` };
    }
    if (servers.some(item => item.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: "That server already exists. Choose a different name." };
    }
  }
  if (draft.transport === "stdio") {
    if (!draft.command.trim()) {
      return { ok: false, error: "Enter an executable, such as node or npx." };
    }
    const pendingEnv = draft.envNameInput.trim();
    if (pendingEnv && !MCP_ENV_NAME_PATTERN.test(pendingEnv)) {
      return { ok: false, error: "Enter a valid environment variable name (e.g. API_KEY)." };
    }
    if (!pendingEnv && draft.envValueInput) {
      return { ok: false, error: "Enter an environment variable name before saving its value." };
    }
  } else {
    try {
      const protocol = new URL(draft.url.trim()).protocol;
      if (protocol !== "http:" && protocol !== "https:") throw new Error("protocol");
    } catch {
      return { ok: false, error: "Enter a valid http:// or https:// URL." };
    }
    if (draft.authMode === "bearer") {
      const bearer = draft.bearer.trim();
      if (!bearer || !MCP_ENV_NAME_PATTERN.test(bearer)) {
        return { ok: false, error: "Enter a valid bearer token environment variable name (e.g. MCP_TOKEN)." };
      }
    }
  }
  if (draft.agents.length === 0) {
    return { ok: false, error: "Select at least one agent." };
  }
  return { ok: true };
}

export function buildAddCommandArgs(rawDraft: McpFormDraft, allAgents: readonly AgentName[]): string[] {
  const draft = finalizeFormDraft(rawDraft);
  const name = draft.name.trim();
  const isAllAgents = allAgents.length > 0 && draft.agents.length === allAgents.length;
  const common = [
    ...(draft.scope === "project" ? ["--scope", "project"] : []),
    ...(!isAllAgents ? draft.agents.flatMap(a => ["--agent", a]) : []),
  ];
  if (draft.transport === "stdio") {
    return [
      "add",
      name,
      ...common,
      ...draft.envEntries.flatMap(entry => ["--env", `${entry.name}=${entry.value}`]),
      "--",
      draft.command.trim(),
      ...draft.args,
    ];
  }
  return [
    "add",
    name,
    ...common,
    "--url",
    draft.url.trim(),
    ...(draft.transport === "sse" ? ["--transport", "sse"] : []),
    ...(draft.authMode === "bearer" && draft.bearer.trim() ? ["--bearer-token-env-var", draft.bearer.trim()] : []),
  ];
}

export function buildEditCommandArgs(
  rawDraft: McpFormDraft,
  original: McpServerView,
  allAgents: readonly AgentName[],
): string[] {
  const draft = finalizeFormDraft(rawDraft);
  const args = ["edit", original.name];
  const transportChanged = draft.transport !== original.transport.type;
  if (transportChanged) {
    args.push("--transport", draft.transport);
  }
  if (draft.scope !== original.scope) {
    args.push("--scope", draft.scope);
  }
  const isAllAgents = allAgents.length > 0 && draft.agents.length === allAgents.length;
  if (isAllAgents) {
    if (original.agents?.length) args.push("--all-agents");
  } else {
    const prev = [...(original.agents ?? [])].sort().join(",");
    const next = [...draft.agents].sort().join(",");
    if (prev !== next) {
      for (const a of draft.agents) args.push("--agent", a);
    }
  }
  if (draft.transport === "stdio") {
    const command = draft.command.trim();
    if (transportChanged || original.transport.type !== "stdio" || command !== original.transport.command) {
      args.push("--command", command);
    }
    const prevArgs = original.transport.type === "stdio" ? original.transport.args : [];
    const argsChanged = transportChanged
      || prevArgs.length !== draft.args.length
      || prevArgs.some((val, idx) => val !== draft.args[idx]);
    if (argsChanged) {
      if (draft.args.length === 0) args.push("--clear-args");
      else for (const val of draft.args) args.push("--arg", val);
    }
    const addedNames = new Set(draft.envEntries.map(e => e.name));
    for (const key of draft.unsetEnvKeys) {
      if (!addedNames.has(key)) args.push("--unset-env", key);
    }
    for (const entry of draft.envEntries) {
      args.push("--env", `${entry.name}=${entry.value}`);
    }
  } else {
    const url = draft.url.trim();
    if (transportChanged || original.transport.type === "stdio" || url !== original.transport.url) {
      args.push("--url", url);
    }
    const prevBearer = original.transport.type === "stdio" ? "" : (original.transport.bearerTokenEnvVar ?? "");
    const nextBearer = draft.authMode === "bearer" ? draft.bearer.trim() : "";
    if (transportChanged || prevBearer !== nextBearer) {
      if (nextBearer || prevBearer) {
        args.push("--bearer-token-env-var", nextBearer);
      }
    }
  }
  return args;
}

export function clampText(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen === 1) return "…";
  return `${text.slice(0, maxLen - 1)}…`;
}

export function formatInlineDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}
