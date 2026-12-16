import type { AcpConnectionState, AcpFailureKind, AcpFailureMetadata, AcpReconciliationState } from "../shared/acp-contracts.js";

export type AcpResiliencePolicy = {
  /** Timeout for control RPCs (initialize, session/new, session/load, setMode, setConfigOption, steering). */
  requestTimeoutMs: number;
  /** Hard upper bound on a single session/prompt operation (excluding user-interaction pauses). */
  promptTimeoutMs: number;
  /** Silence threshold (no active tool, no pending user prompt) before marking stream as stalled (monitoring). */
  streamIdleTimeoutMs: number;
  /** Silence threshold (no active tool, no pending user prompt) before terminating a blackholed stream. */
  streamStallKillMs: number;
  /** Faster diagnostic threshold after an observed OS network change before marking a silent stream stalled. */
  networkChangeIdleTimeoutMs: number;
  /** Faster kill threshold after an observed OS network change if the stream emits zero progress. */
  networkChangeStallKillMs: number;
  /** Faster kill threshold when host network connectivity is confirmed offline and the stream stays silent. */
  networkOfflineKillMs: number;
  /** Extended silence threshold while an agent tool call is in pending/in_progress state. */
  toolIdleTimeoutMs: number;
  /** Bounded automatic reconnect attempts ONLY for proven pre-prompt failures with zero side effects. */
  maxPrePromptRecoveries: number;
  /** Base exponential backoff delay (ms) between pre-prompt recovery attempts (capped at 8_000ms). */
  recoveryBackoffBaseMs: number;
  /** Timeout for bounded read-only session/load reconciliation after a mid-stream interruption. */
  reconcileTimeoutMs: number;
};

export const DEFAULT_ACP_RESILIENCE_POLICY: AcpResiliencePolicy = {
  requestTimeoutMs: 20_000,
  promptTimeoutMs: 30 * 60_000,
  streamIdleTimeoutMs: 90_000,
  streamStallKillMs: 180_000,
  networkChangeIdleTimeoutMs: 5_000,
  networkChangeStallKillMs: 15_000,
  networkOfflineKillMs: 10_000,
  toolIdleTimeoutMs: 10 * 60_000,
  maxPrePromptRecoveries: 2,
  recoveryBackoffBaseMs: 1_500,
  reconcileTimeoutMs: 10_000,
};

export function resolveAcpResiliencePolicy(
  requestTimeoutMs = DEFAULT_ACP_RESILIENCE_POLICY.requestTimeoutMs,
  promptTimeoutMs = DEFAULT_ACP_RESILIENCE_POLICY.promptTimeoutMs,
  overrides?: Partial<AcpResiliencePolicy>,
): AcpResiliencePolicy {
  const base: AcpResiliencePolicy = {
    ...DEFAULT_ACP_RESILIENCE_POLICY,
    requestTimeoutMs,
    promptTimeoutMs,
    ...overrides,
  };
  // Keep stream thresholds coherent when callers pass small promptTimeoutMs in tests.
  const kill = Math.min(Math.max(1, base.streamStallKillMs), Math.max(1, base.promptTimeoutMs));
  const idle = Math.min(Math.max(1, base.streamIdleTimeoutMs), kill);
  const networkChangeKill = Math.min(Math.max(1, base.networkChangeStallKillMs), kill);
  const networkChangeIdle = Math.min(Math.max(1, base.networkChangeIdleTimeoutMs), networkChangeKill);
  const networkOfflineKill = Math.min(Math.max(1, base.networkOfflineKillMs), kill);
  const toolIdle = Math.min(Math.max(idle, base.toolIdleTimeoutMs), Math.max(1, base.promptTimeoutMs));
  const backoff = overrides?.recoveryBackoffBaseMs !== undefined
    ? Math.max(10, overrides.recoveryBackoffBaseMs)
    : Math.min(base.recoveryBackoffBaseMs, Math.max(10, Math.floor(base.requestTimeoutMs / 2)));
  return {
    ...base,
    streamIdleTimeoutMs: idle,
    streamStallKillMs: kill,
    networkChangeIdleTimeoutMs: networkChangeIdle,
    networkChangeStallKillMs: networkChangeKill,
    networkOfflineKillMs: networkOfflineKill,
    toolIdleTimeoutMs: toolIdle,
    maxPrePromptRecoveries: Math.max(0, Math.min(5, Math.floor(base.maxPrePromptRecoveries))),
    recoveryBackoffBaseMs: backoff,
    reconcileTimeoutMs: Math.max(50, Math.min(base.reconcileTimeoutMs, base.requestTimeoutMs)),
  };
}

export function recoveryDelayMs(policy: AcpResiliencePolicy, attempt: number): number {
  return Math.min(8_000, policy.recoveryBackoffBaseMs * 2 ** Math.max(0, Math.min(attempt - 1, 4)));
}

const AUTH_PATTERN = /(?:authentication required|unauthenticated|unauthorized|not logged in|please log in|sign in|invalid[_ ]api[_ ]key|\b401\b|\b403\b)/i;
const USAGE_LIMIT_PATTERN = /(?:usage|rate|quota|credit).{0,60}(?:limit|exhaust|exceed)|(?:limit|exhaust|exceed).{0,60}(?:usage|rate|quota|credit)|try again at .{1,30}(?:AM|PM)/i;
const CAPACITY_PATTERN = /(?:model.{0,40}(?:at capacity|overloaded|unavailable)|(?:server|service).{0,30}(?:overloaded|at capacity)|(?:HTTP|status)\s*(?:429|503|529)\b|too many requests|temporarily unavailable)/i;
const NETWORK_PATTERN = /(?:ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|EPIPE|ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ConnectTimeoutError|socket hang up|fetch failed|broken pipe|unexpected EOF|proxyconnect|http2:[^\n]*connection|network (?:error|unavailable|is unreachable|changed|change|offline)|internet connection|connection (?:error|lost|timed out|refused|reset|closed|dropped)|stream disconnected|DNS lookup|TLS handshake|SSL)/i;

export function classifyAcpError(
  error: unknown,
  context: {
    aborted?: boolean;
    stalled?: boolean;
    processExited?: boolean;
    requestTimedOut?: boolean;
    authRequired?: boolean;
    stopReason?: string;
  } = {},
): AcpFailureKind {
  if (context.aborted || context.stopReason === "cancelled") return "cancelled";
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;

  if (/Agent turn cancelled/i.test(message)) return "cancelled";
  if (context.authRequired || (code === -32000 && /auth/i.test(message)) || AUTH_PATTERN.test(message)) return "auth_required";
  if (USAGE_LIMIT_PATTERN.test(message)) return "usage_limit";
  if (CAPACITY_PATTERN.test(message)) return "capacity";
  if (context.stalled || /ACP stream stalled/i.test(message)) return "stream_stall";
  if (context.requestTimedOut || /ACP request timed out/i.test(message)) return "request_timeout";
  if (NETWORK_PATTERN.test(message)) return "network";
  if (context.processExited || /ACP process exited/i.test(message)) return "process_exit";
  if (/(?:ndjson|json-?rpc|stdio|stream closed|transport)/i.test(message)) return "transport_error";
  return "unknown";
}

/**
 * Positive protocol evidence that a prompt never started executing remotely.
 * Audited against pinned `@agentclientprotocol/sdk@2.12.1`, `@agentclientprotocol/codex-acp@2.13.0`,
 * and `agy acp@1.5.31`: none define a post-dispatch "not executed" field in JSON-RPC error `data`.
 * Generic unverified fields like `data.executed === false` MUST NOT unlock automatic replay.
 */
export function hasPositiveNotExecutedEvidence(_error: unknown): boolean {
  return false;
}

export function buildAcpFailureMetadata(
  kind: AcpFailureKind,
  opts: {
    promptDispatched: boolean;
    confirmedNotExecuted?: boolean;
    hadPartialOutput: boolean;
    hadToolExecution: boolean;
    reconciled?: boolean;
    reconciliation?: AcpReconciliationState;
    replayedUpdates?: number;
    attempt?: number;
  },
): AcpFailureMetadata {
  const retryable =
    kind === "network" ||
    kind === "capacity" ||
    kind === "usage_limit" ||
    kind === "stream_stall" ||
    kind === "request_timeout" ||
    kind === "process_exit" ||
    kind === "transport_error";

  // Positive evidence is required before allowing automatic replay:
  // either session/prompt was never dispatched, or a verified protocol contract proved execution never started.
  // Any observed execution activity (output or tool call) ALWAYS overrides and blocks automatic replay.
  const observedExecution = opts.hadPartialOutput || opts.hadToolExecution;
  const confirmedNotExecuted = !observedExecution && (!opts.promptDispatched || opts.confirmedNotExecuted === true);
  const safeAutoRetry = retryable && confirmedNotExecuted;
  const interrupted = retryable && (opts.promptDispatched || observedExecution) && !safeAutoRetry;

  return {
    kind,
    retryable,
    safeAutoRetry,
    confirmedNotExecuted,
    interrupted,
    ...(opts.reconciled !== undefined ? { reconciled: opts.reconciled } : {}),
    ...(opts.reconciliation !== undefined ? { reconciliation: opts.reconciliation } : {}),
    ...(opts.replayedUpdates !== undefined ? { replayedUpdates: opts.replayedUpdates } : {}),
    hadPartialOutput: opts.hadPartialOutput,
    hadToolExecution: opts.hadToolExecution,
    ...(opts.attempt !== undefined ? { attempt: opts.attempt } : {}),
  };
}

export function formatConnectionStatus(
  state: AcpConnectionState,
  detail?: string,
  attempt?: number,
  maxAttempts?: number,
): string {
  switch (state) {
    case "connected":
      return detail || "Connected to agent";
    case "stalled":
      return detail || "Stream quiet — monitoring agent connection…";
    case "reconnecting": {
      const suffix = attempt && maxAttempts ? ` (${attempt}/${maxAttempts})` : "";
      return detail ? `${detail}${suffix}` : `Reconnecting to agent${suffix}…`;
    }
    case "waiting_for_user":
      return detail || "Waiting for user response";
    case "interrupted":
      return detail || "Interrupted — review state and use /retry to continue";
    case "disconnected":
      return detail || "Agent connection lost";
  }
}
