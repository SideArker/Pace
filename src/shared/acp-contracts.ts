import type {
  AuthAccount,
  AvailableCommand,
  CompactionUpdate,
  ContentBlock,
  ContentChunk,
  CursorUpdate,
  Plan,
  PlanUpdateContent,
  SessionConfigOption,
  SessionInfoUpdate,
  SessionMessage,
  SubagentUpdate,
  UsageUpdate,
} from "@agentclientprotocol/sdk/unstable";

export type CapabilityStatus = "available" | "partial" | "unknown" | "unavailable";
export type AgentCapabilities = { [feature: string]: { status: CapabilityStatus; detail?: string } };
export type RunnerMode = "main" | "side" | "planning";

export type AcpSessionState = {
  configOptions?: SessionConfigOption[];
  currentModeId?: string;
  usage?: UsageUpdate;
  userMessages?: Record<string, Omit<ContentChunk, "content"> & { content: ContentBlock[] }>;
  plan?: Plan;
  plans?: Record<string, PlanUpdateContent>;
  commands?: AvailableCommand[];
  info?: SessionInfoUpdate;
  compactions: Record<string, CompactionUpdate>;
  subagents: Record<string, SubagentUpdate>;
  messages: Record<string, SessionMessage>;
  cursors: Record<string, CursorUpdate>;
};

export type AgentAuthState = "authenticated" | "unauthenticated" | "not_required" | "unknown";

export type AgentAuthMethod = {
  id: string;
  name: string;
  description?: string;
  type: "agent" | "terminal";
  args?: string[];
  env?: Record<string, string>;
};

export type AgentAuthSnapshot = {
  state: AgentAuthState;
  accounts: AuthAccount[];
  methods: AgentAuthMethod[];
  canCheckStatus: boolean;
  canLogout: boolean;
};

export type AcpConnectionState =
  | "connected"
  | "stalled"
  | "reconnecting"
  | "waiting_for_user"
  | "interrupted"
  | "disconnected";

export type AcpFailureKind =
  | "process_exit"
  | "transport_error"
  | "request_timeout"
  | "stream_stall"
  | "network"
  | "capacity"
  | "usage_limit"
  | "auth_required"
  | "cancelled"
  | "unknown";

export type AcpFailureMetadata = {
  kind: AcpFailureKind;
  retryable: boolean;
  safeAutoRetry: boolean;
  interrupted: boolean;
  reconciled?: boolean;
  hadPartialOutput: boolean;
  hadToolExecution: boolean;
  attempt?: number;
};

export type AgentReadyState = "ready" | "auth_required" | "partial" | "unknown" | "unavailable";

export type AgentModeOption = {
  id: string;
  name: string;
  description?: string;
};

export type AgentCommandCollision = {
  command: string;
  source: "pace" | "skill";
  agentCommand: AvailableCommand;
};

export type ProcessIdentity = { pid: number; start?: string };
export type LockOwner = ProcessIdentity & {
  host: string;
  nonce: string;
  child?: ProcessIdentity & { worker?: "acp" };
  idle?: boolean;
};

export type PromptSection = { source: string; text: string; replaced?: string };
export type Rates = { input: number; cachedInput: number; cacheWriteInput: number; output: number };
export type PriceSnapshot = {
  checkedAt: string;
  source: string;
  processing: "standard";
  context: string;
  rates: Record<string, Rates>;
};
