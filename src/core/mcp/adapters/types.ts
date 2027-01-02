import type { AgentName } from "../../../shared/usage.js";
import type {
  DiscoveredMcpEntry,
  McpServerScope,
  McpSourceKind,
  McpToolInfo,
  McpTransportConfig,
} from "../types.js";

export type NativeMcpAdapterOptions = {
  project?: string;
  codexHome?: string;
  agyHome?: string;
};

export type NativeMcpAdapterCapabilities = {
  canDiscover: boolean;
  canEnableDisable: boolean;
  canEdit: boolean;
  canRemove: boolean;
  canAdd: boolean;
  supportsProjectScope: boolean;
  supportsPluginDiscovery: boolean;
  restartRequired: boolean;
  /** Honest descriptions of discovery or mutation sources this agent does not support. */
  unsupportedSources?: readonly string[];
};

export type NativeMcpChangeKind = "enable" | "disable" | "add" | "edit" | "remove";

export type NativeMcpTargetRef = {
  agent: AgentName;
  name: string;
  sourcePath: string;
  sourceKind?: McpSourceKind;
  pluginId?: string;
  registrationKey?: string;
  expectedEntryFingerprint?: string;
  expectedFileHash?: string;
  project?: string;
};

export type NativeMcpChangeRequest = {
  kind: NativeMcpChangeKind;
  name: string;
  target?: DiscoveredMcpEntry;
  targetRef?: Partial<NativeMcpTargetRef>;
  transport?: McpTransportConfig;
  allowCredentialReuse?: boolean;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  unsetEnvKeys?: string[];
  scope?: McpServerScope;
  projectPath?: string;
};

export type NativeMcpChangePlan = {
  agent: AgentName;
  agentDisplayName: string;
  kind: NativeMcpChangeKind;
  serverName: string;
  registrationKey?: string;
  targetPath: string;
  sourceKind: McpSourceKind;
  pluginId?: string;
  affectsWholePlugin?: boolean;
  /** Content hash of target config file captured when plan was built (for concurrency detection). */
  expectedFileHash?: string;
  /** Fingerprint of target entry captured when plan was built (or "ABSENT" for add). */
  expectedEntryFingerprint?: string;
  summary: string;
  /** Human-readable description of requested changes (never includes secret values). */
  changes: string[];
  restartRequired: boolean;
  writable: boolean;
  reason?: string;
  /** Adapter-internal opaque mutation payload; callers treat as read-only. */
  applyData?: unknown;
  targetRef?: Partial<NativeMcpTargetRef>;
};

export type NativeMcpApplyResult = {
  changed: boolean;
  summary: string;
  restartRequired: boolean;
};

export type NativeMcpReadResult = {
  entries: DiscoveredMcpEntry[];
  warnings: string[];
};

export type NativeMcpCachedTools = {
  tools: McpToolInfo[];
  sourceLabel: string;
};

export type NativeMcpAdapter = {
  id: AgentName;
  /** Backward-compatible alias matching existing `adapter.agent` consumers. */
  agent: AgentName;
  displayName: string;
  capabilities: NativeMcpAdapterCapabilities;
  read: (options: NativeMcpAdapterOptions) => Promise<NativeMcpReadResult>;
  watchPaths?: (options: NativeMcpAdapterOptions) => string[];
  readCachedTools?: (
    entry: DiscoveredMcpEntry,
    options: NativeMcpAdapterOptions,
  ) => Promise<NativeMcpCachedTools | undefined>;
  planChange?: (
    request: NativeMcpChangeRequest,
    options: NativeMcpAdapterOptions,
  ) => Promise<NativeMcpChangePlan>;
  applyChange?: (
    plan: NativeMcpChangePlan,
    consent: { approved: boolean },
  ) => Promise<NativeMcpApplyResult>;
};

export class McpConsentRequiredError extends Error {
  constructor(message = "Explicit user consent is required before modifying native agent configuration.") {
    super(message);
    this.name = "McpConsentRequiredError";
  }
}

export class McpAmbiguousTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpAmbiguousTargetError";
  }
}
