import type { AgentName } from "../../shared/usage.js";

export type McpTransportType = "stdio" | "http" | "sse";

export type McpTransportConfig =
  | { type: "stdio"; command: string; args: string[]; envKeys?: string[] }
  | { type: "http"; url: string; bearerTokenEnvVar?: string; headerNames?: string[] }
  | { type: "sse"; url: string; bearerTokenEnvVar?: string; headerNames?: string[] };

export type McpServerScope = "global" | "project";

export type McpAgentCapabilities = {
  http?: boolean;
  sse?: boolean;
  acp?: boolean;
};

export type McpAuthStatus =
  | "not_required"
  | "env_configured"
  | "env_missing"
  | "oauth_authenticated"
  | "oauth_expired"
  | "auth_required";

export type McpSourceKind = "user" | "project" | "plugin" | "legacy";

export type McpVerificationStatus =
  | "not_verified"
  | "cached_metadata"
  | "verified_independent"
  | "verified_in_session"
  | "auth_required"
  | "failed";

export type McpToolInfo = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type McpVerificationState = {
  status: McpVerificationStatus;
  tools?: string[];
  toolDetails?: McpToolInfo[];
  detail?: string;
  checkedAt?: string;
  /** Config fingerprint at the time of verification so edits invalidate stale results. */
  fingerprint?: string;
  /** Unambiguous registration identity this verification belongs to. */
  registrationKey?: string;
  /** Normalized project path this verification was performed under. */
  project?: string;
  /** Origin of tool metadata: live connection probe or cached agent metadata. */
  source?: "live" | "cached";
  sourceLabel?: string;
  truncated?: boolean;
};

export type McpProvenance = {
  agent: AgentName;
  sourcePath: string;
  sourceKind?: McpSourceKind;
  pluginId?: string;
  readOnly?: boolean;
  /** Original server name in the native config when renamed to avoid colliding with an unrelated server. */
  nativeName?: string;
  unsupportedOptions?: string[];
  /** SHA-256 digest (hex slice) of security-relevant native option values (never raw values or secrets). */
  securityDigest?: string;
};

export type McpEffectiveAgentState = {
  configured: "enabled" | "disabled" | "unconfigured" | "removed";
  registrationKey?: string;
  activeNatively: boolean;
  sourceKind?: McpSourceKind;
  sourcePath?: string;
  pluginId?: string;
  readOnly?: boolean;
  restartRequired?: boolean;
  canEnableDisable?: boolean;
  canEdit?: boolean;
  canRemove?: boolean;
};

export type McpServerOrigin = "standalone" | "imported";

export type McpServerRecord = {
  /** Stable unique identity used to bind credentials (never just the server name). */
  id: string;
  name: string;
  enabled: boolean;
  scope: McpServerScope;
  projectPath?: string;
  /** When omitted, server applies to all compatible agents. */
  agents?: AgentName[];
  transport: McpTransportConfig;
  /** Explicitly separates standalone Pace servers from legacy imported native copies. */
  origin?: McpServerOrigin;
  migratedFrom?: AgentName;
  /** Native agent config sources that auto-registered this server (never mutated by Pace). */
  sources?: McpProvenance[];
  requiresReauth?: boolean;
  /** Monotonic revision incremented on every credential/OAuth write or clear to prevent TOCTOU overwrites/resurrection. */
  credentialRevision?: number;
  createdAt: string;
  updatedAt: string;
};

export type McpCredentialBinding = {
  serverId: string;
  transportType: McpTransportType;
  /** Canonical endpoint fingerprint (origin + path + query for HTTP/SSE; command + args JSON for stdio). */
  endpoint: string;
};

export type McpOAuthTokensRecord = {
  access_token: string;
  token_type: string;
  refresh_token?: string;
  expires_in?: number;
  /** Absolute epoch ms when access_token expires (derived from obtainedAt + expires_in * 1000). */
  expiresAt?: number;
  scope?: string;
  obtainedAt?: number;
  issuer?: string;
};

export type McpCredentialRecord = {
  binding?: McpCredentialBinding;
  revision?: number;
  oauthTokens?: McpOAuthTokensRecord;
  oauthClient?: Record<string, unknown>;
  oauthDiscovery?: Record<string, unknown>;
  /** Sensitive stdio environment values stored strictly in 0600 credentials file. */
  envSecrets?: Record<string, string>;
  /** Optional secret HTTP/SSE headers stored strictly in 0600 credentials file. */
  headers?: Record<string, string>;
};

export type McpConsentAction = "adopted" | "native_only" | "removed";

export type McpDiscoveryDecision = {
  /** Stable key identifying a native MCP group (name + normalized transport + auth/credential digest). */
  key: string;
  name: string;
  decision: McpConsentAction;
  /** Fingerprint of transport, auth hints, credential digests, and security-relevant options at decision time. */
  fingerprint: string;
  /** Last adopted fingerprint for this server/group, distinct from any later declined fingerprint. */
  adoptedFingerprint?: string;
  /** Last declined/removed fingerprint so unchanged rejections stay silent while new changes re-prompt. */
  declinedFingerprint?: string;
  /** Agents whose native definitions were covered by this decision. */
  agents: string[];
  /** Pace server ID when decision is `"adopted"` or linked to an adopted server record. */
  serverId?: string;
  decidedAt: string;
};

export type McpOwnershipStatus = "pace" | "native" | "both";

export type McpNativeChangeKind = "changed" | "removed" | "expanded_agents";

export type McpRegistryFile = {
  schemaVersion: 1;
  servers: McpServerRecord[];
  /** Remembered user consent decisions for discovered native MCP definitions. */
  discoveryDecisions?: McpDiscoveryDecision[];
};

export type McpCredentialsFile = {
  schemaVersion: 1;
  credentials: Record<string, McpCredentialRecord>;
};

export type McpAgentCompatibilityStatus = "supported" | "unsupported" | "unknown";

export type McpAgentCompatibility = {
  status: McpAgentCompatibilityStatus;
  supported: boolean;
  reason?: string;
};

export type McpServerView = {
  id?: string;
  /** Stable, unambiguous identity for this registration (unique across conflicts and Pace/native entries). */
  registrationKey?: string;
  name: string;
  enabled: boolean;
  owner: "pace";
  ownership?: McpOwnershipStatus;
  origin?: McpServerOrigin;
  scope: McpServerScope;
  projectPath?: string;
  agents?: AgentName[];
  transport: McpTransportConfig;
  authStatus: McpAuthStatus;
  verification: McpVerificationState;
  migratedFrom?: AgentName;
  sources?: McpProvenance[];
  /** Native agent configs containing the same server name (used to avoid duplicate ACP registrations). */
  nativeCollisions?: Partial<Record<AgentName, "enabled" | "disabled">>;
  /** Effective per-agent configuration and native runtime availability derived directly from adapters. */
  effectiveAgents?: Partial<Record<AgentName, McpEffectiveAgentState>>;
  /** True when another registration shares this server name with distinct transport or credentials. */
  hasConflict?: boolean;
  conflictDetail?: string;
  /** Agents where an equivalent native registration takes precedence over Pace's ACP copy. */
  nativePrecedence?: AgentName[];
  nativeChange?: McpNativeChangeKind;
  discoveryKey?: string;
  discoveryFingerprint?: string;
  consentStatus?: "pending" | McpConsentAction;
  /** Stable fingerprint of config fields that affect runtime connectivity/auth. */
  fingerprint?: string;
  compatibility: Record<AgentName, McpAgentCompatibility>;
};

export type DiscoveredMcpEntry = {
  agent: AgentName;
  sourcePath: string;
  sourceKind?: McpSourceKind;
  pluginId?: string;
  readOnly?: boolean;
  name: string;
  enabled: boolean;
  scope: McpServerScope;
  projectPath?: string;
  transport: McpTransportConfig;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  requiresReauth?: boolean;
  unsupportedOptions?: string[];
  /** In-memory SHA-256 digest of security-relevant option values (never persisted verbatim). */
  securityOptionDigest?: string;
};

export type McpConsentCandidate = {
  key: string;
  name: string;
  kind: "new" | "changed" | "expanded_agents";
  enabled: boolean;
  scope: McpServerScope;
  projectPath?: string;
  /** Agents represented by the native discovery group. */
  agents: AgentName[];
  /** Additional agents not yet covered by the existing record/decision (for `expanded_agents`). */
  newAgents?: AgentName[];
  transport: McpTransportConfig;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  requiresReauth?: boolean;
  fingerprint: string;
  sources: McpProvenance[];
  existingServerId?: string;
  existingServerName?: string;
  /** Set when a shared native entry diverged from an existing server that still has a matching source. */
  divergedFromServerId?: string;
  securityChange?: boolean;
  summary?: string;
};

export type McpDiscoveryInspection = {
  views: McpServerView[];
  pendingConsent: McpConsentCandidate[];
  warnings: string[];
  nativeCollisions: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>>;
};

export type McpDiscoveryResult = {
  added: string[];
  merged: string[];
  skippedReserved: string[];
  needsReauth: string[];
  warnings: string[];
  nativeCollisions: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>>;
};

export type McpSessionLifecycle = "active" | "completed" | "interrupted" | "reloaded";

export type McpSessionServerEntry = {
  name: string;
  fingerprint: string;
};

export type McpSessionAttachment = {
  sessionId: string;
  agent: AgentName;
  lifecycle: McpSessionLifecycle;
  servers: McpSessionServerEntry[];
  updatedAt: string;
};
