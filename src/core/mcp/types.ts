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
  | "auth_required";

export type McpVerificationStatus =
  | "not_verified"
  | "verified_independent"
  | "verified_in_session"
  | "auth_required"
  | "failed";

export type McpVerificationState = {
  status: McpVerificationStatus;
  tools?: string[];
  detail?: string;
  checkedAt?: string;
};

export type McpServerRecord = {
  name: string;
  enabled: boolean;
  scope: McpServerScope;
  projectPath?: string;
  /** When omitted, server applies to all compatible agents. */
  agents?: AgentName[];
  transport: McpTransportConfig;
  migratedFrom?: "codex";
  requiresReauth?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type McpOAuthTokensRecord = {
  access_token: string;
  token_type: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  obtainedAt?: number;
  issuer?: string;
};

export type McpCredentialRecord = {
  oauthTokens?: McpOAuthTokensRecord;
  oauthClient?: Record<string, unknown>;
  /** Sensitive stdio environment values stored strictly in 0600 credentials file. */
  envSecrets?: Record<string, string>;
  /** Optional secret HTTP/SSE headers stored strictly in 0600 credentials file. */
  headers?: Record<string, string>;
};

export type McpRegistryFile = {
  schemaVersion: 1;
  servers: McpServerRecord[];
};

export type McpCredentialsFile = {
  schemaVersion: 1;
  credentials: Record<string, McpCredentialRecord>;
};

export type McpAgentCompatibility = {
  supported: boolean;
  reason?: string;
};

export type McpServerView = {
  name: string;
  enabled: boolean;
  owner: "pace" | "codex-config";
  scope: McpServerScope;
  projectPath?: string;
  agents?: AgentName[];
  transport: McpTransportConfig;
  authStatus: McpAuthStatus;
  verification: McpVerificationState;
  migratedFrom?: "codex";
  compatibility: Record<AgentName, McpAgentCompatibility>;
};

export type McpMigrationResult = {
  sourcePath: string;
  found: number;
  imported: string[];
  skippedExisting: string[];
  skippedReserved: string[];
  needsReauth: string[];
  warnings: string[];
};
