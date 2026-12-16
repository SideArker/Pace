import type { UsageLimits } from "../integrations/usage.js";
import type { AcpFailureMetadata } from "../shared/acp-contracts.js";
import type { Session } from "../shared/types.js";
import { AgentRunError } from "./agent.js";
import { classifyAcpError } from "./acp-resilience.js";
import { getSharedNetworkMonitor } from "./network/index.js";

const RETRY_INTERVAL_MS = 5 * 60_000;
export type RetryReason = NonNullable<Session["deferredTurn"]>["reason"];

export type TurnRetryClassification = {
  reason?: RetryReason;
  safeAutoRetry: boolean;
  interrupted: boolean;
  failure?: AcpFailureMetadata;
};

export function isSafeAutoRetry(error: unknown): boolean {
  if (error instanceof AgentRunError && error.failure) return error.failure.safeAutoRetry;
  return true;
}

export function transientRetryReason(error: unknown): "network" | "capacity" | undefined {
  if (error instanceof AgentRunError && error.failure) {
    if (error.failure.kind === "capacity") return "capacity";
    if (
      error.failure.kind === "network" ||
      error.failure.kind === "stream_stall" ||
      error.failure.kind === "request_timeout" ||
      error.failure.kind === "process_exit" ||
      error.failure.kind === "transport_error"
    ) {
      return "network";
    }
    return undefined;
  }
  const kind = classifyAcpError(error);
  if (kind === "capacity") return "capacity";
  if (kind === "network" || kind === "stream_stall" || kind === "request_timeout") return "network";
  return undefined;
}

/**
 * Canonical turn retry classification shared across TUI, headless exec, and queue recovery.
 * Automatic retry is suppressed whenever ACP failure metadata cannot prove the prompt never executed.
 */
export function classifyTurnRetry(error: unknown, preDispatchReason?: RetryReason): TurnRetryClassification {
  if (preDispatchReason) {
    return { reason: preDispatchReason, safeAutoRetry: true, interrupted: false };
  }
  if (error instanceof AgentRunError && error.failure) {
    const failure = error.failure;
    const reason: RetryReason | undefined =
      failure.kind === "usage_limit"
        ? "usage"
        : failure.kind === "capacity"
          ? "capacity"
          : failure.kind === "network" ||
              failure.kind === "stream_stall" ||
              failure.kind === "request_timeout" ||
              failure.kind === "process_exit" ||
              failure.kind === "transport_error"
            ? "network"
            : undefined;
    return {
      reason: failure.safeAutoRetry ? reason : undefined,
      safeAutoRetry: failure.safeAutoRetry,
      interrupted: failure.interrupted,
      failure,
    };
  }
  const reason: RetryReason | undefined = isUsageLimitError(error) ? "usage" : transientRetryReason(error);
  return { reason, safeAutoRetry: Boolean(reason), interrupted: false };
}

export function transientRetryAt(reason: "network" | "capacity", attempt: number, now = new Date()): Date {
  const delay = reason === "network" ? 15_000 : Math.min(120_000, 10_000 * 2 ** Math.min(attempt - 1, 4));
  return new Date(now.getTime() + delay);
}

/**
 * Provider-neutral host network availability check backed by the shared NetworkMonitor.
 * Note: host network availability is distinct from adapter-to-provider connection health.
 */
export async function networkReachable(_agent?: string): Promise<boolean> {
  return getSharedNetworkMonitor().checkAvailability({ force: true });
}

export function isUsageLimitError(error: unknown): boolean {
  return /(?:usage|rate|quota|credit).{0,60}(?:limit|exhaust|exceed)|(?:limit|exhaust|exceed).{0,60}(?:usage|rate|quota|credit)|try again at .{1,30}(?:AM|PM)/i.test(String(error));
}

export function usageRetryAt(error: unknown, limits: UsageLimits | undefined, now = new Date()): Date {
  const minimum = now.getTime() + 15_000;
  const candidates = limits?.windows?.length ? limits.windows : [limits?.primary, limits?.secondary];
  const fullWindows = candidates
    .filter(window => window && window.usedPercent >= 99.9 && window.resetsAt && window.resetsAt > 0)
    .map(window => window!.resetsAt! > 1_000_000_000_000 ? window!.resetsAt! : window!.resetsAt! * 1000)
    .filter(value => value > minimum && value < now.getTime() + 8 * 24 * 60 * 60_000);
  if (fullWindows.length) return new Date(Math.max(...fullWindows) + 5_000);

  const match = String(error).match(/try again at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (match) {
    const hour = Number(match[1]) % 12 + (match[3]!.toUpperCase() === "PM" ? 12 : 0);
    const minute = Number(match[2]);
    if (Number(match[1]) >= 1 && Number(match[1]) <= 12 && minute < 60) {
      const reset = new Date(now);
      reset.setHours(hour, minute, 5, 0);
      if (reset.getTime() > minimum) return reset;
    }
  }
  return new Date(now.getTime() + RETRY_INTERVAL_MS);
}
