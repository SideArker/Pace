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

export type TrackedSubagentUpdate = SubagentUpdate & { startedAt?: number };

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
  subagents: Record<string, TrackedSubagentUpdate>;
  messages: Record<string, SessionMessage>;
  cursors: Record<string, CursorUpdate>;
};

/** Undefined keeps a field; null is retained as an explicit clear. */
export function patchAcpRecord<T extends object>(prior: T | undefined, patch: Partial<T>): T {
  return { ...prior, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) } as T;
}

/**
 * Merge incoming ACP state into previously known state without wiping omitted fields on incomplete replay.
 * Respects explicit null clears and explicit `plan_removed` deletions, and avoids duplicating chunk arrays
 * when the same session is reconciled repeatedly.
 */
export function mergeAcpState(
  prior: AcpSessionState | undefined,
  incoming: AcpSessionState,
  options?: { removedPlanIds?: readonly string[] },
): AcpSessionState {
  const removed = options?.removedPlanIds ?? [];
  const merged: AcpSessionState = prior
    ? structuredClone(prior)
    : {
        compactions: Object.create(null),
        subagents: Object.create(null),
        messages: Object.create(null),
        cursors: Object.create(null),
      };

  if (incoming.configOptions !== undefined) merged.configOptions = structuredClone(incoming.configOptions);
  if (incoming.currentModeId !== undefined) merged.currentModeId = incoming.currentModeId;
  if (incoming.usage !== undefined) merged.usage = patchAcpRecord(merged.usage, incoming.usage);
  if (incoming.plan !== undefined) merged.plan = structuredClone(incoming.plan);
  if (incoming.commands !== undefined) merged.commands = structuredClone(incoming.commands);
  if (incoming.info !== undefined) merged.info = patchAcpRecord(merged.info, incoming.info);

  if (incoming.plans) {
    merged.plans ??= Object.create(null);
    for (const [id, plan] of Object.entries(incoming.plans)) {
      merged.plans![id] = structuredClone(plan);
    }
  }
  if (merged.plans && removed.length) {
    for (const id of removed) delete merged.plans[id];
  }

  for (const [id, item] of Object.entries(incoming.compactions ?? {})) {
    merged.compactions[id] = patchAcpRecord(merged.compactions[id], structuredClone(item));
  }
  for (const [id, item] of Object.entries(incoming.subagents ?? {})) {
    const existing = merged.subagents[id];
    const cloned = structuredClone(item);
    const patched = patchAcpRecord(existing, cloned);
    if (!patched.state?.state || patched.state.state === "idle") patched.startedAt = undefined;
    else patched.startedAt = existing?.startedAt ?? cloned.startedAt;
    merged.subagents[id] = patched;
  }
  for (const [id, item] of Object.entries(incoming.messages ?? {})) {
    merged.messages[id] = patchAcpRecord(merged.messages[id], structuredClone(item));
  }
  for (const [id, item] of Object.entries(incoming.cursors ?? {})) {
    const existing = merged.cursors[id];
    const cloned = structuredClone(item);
    merged.cursors[id] = { ...patchAcpRecord(existing, cloned), anchor: existing?.anchor ?? cloned.anchor };
  }
  if (incoming.userMessages) {
    merged.userMessages ??= Object.create(null);
    for (const [id, item] of Object.entries(incoming.userMessages)) {
      merged.userMessages![id] = structuredClone(item);
    }
  }

  return merged;
}

/** Settle any non-idle subagents on an ACP state snapshot while preserving historical metadata. */
export function settleAcpSubagents(acpState: AcpSessionState | undefined, stopReason?: string): void {
  if (!acpState?.subagents) return;
  for (const subagent of Object.values(acpState.subagents)) {
    const currentState = subagent.state?.state;
    subagent.startedAt = undefined;
    if (!currentState || currentState === "idle") continue;
    subagent.state = {
      state: "idle",
      ...(stopReason ? { stopReason } : {}),
    } as TrackedSubagentUpdate["state"];
  }
}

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

export type AcpReconciliationState = "none" | "session_reloaded" | "failed";

export type AcpFailureDiagnostics = {
  adapter: string;
  adapterVersion?: string;
  requestMethod: string;
  sessionId?: string;
  attemptId?: string;
  turnId: string;
  classification: AcpFailureKind;
  elapsedMs: number;
  lastMeaningfulProgressAgoMs: number;
  activeTools: string[];
  activeSubagents: number;
  pendingUserInteractions: number;
  hostNetwork: "online" | "offline" | "inconclusive" | "unknown";
  networkEvent?: { kind: string; confirmed: boolean; ageMs: number };
  eventLoopDelayMs: number;
  recoveryOutcome: AcpReconciliationState;
};

export type AcpFailureMetadata = {
  kind: AcpFailureKind;
  retryable: boolean;
  safeAutoRetry: boolean;
  confirmedNotExecuted: boolean;
  interrupted: boolean;
  reconciled?: boolean;
  reconciliation?: AcpReconciliationState;
  replayedUpdates?: number;
  hadPartialOutput: boolean;
  hadToolExecution: boolean;
  attempt?: number;
  diagnostics?: AcpFailureDiagnostics;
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
