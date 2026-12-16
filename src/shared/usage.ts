import { agentLabel } from "./agents.js";
import type { ModelOption, Route, Usage } from "./types.js";

export type AgentName = "codex" | "agy";

export type UsageWindow = {
  label?: string;
  group?: string;
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt?: number;
  resetText?: string;
};

export type UsageLimits = {
  primary?: UsageWindow;
  secondary?: UsageWindow;
  windows?: UsageWindow[];
};

export type AgentUsage = {
  agent: AgentName;
  limits?: UsageLimits;
  error?: string;
};

export function sumUsage(left: Usage, right: Usage): Usage {
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    cached_input_tokens: left.cached_input_tokens + right.cached_input_tokens,
    cache_write_input_tokens: left.cache_write_input_tokens + right.cache_write_input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    reasoning_output_tokens: left.reasoning_output_tokens + right.reasoning_output_tokens,
  };
}

export function usageGroupLabel(agent: AgentName, group?: string): string {
  const base = agentLabel(agent);
  return group ? `${base} ${group}` : base;
}

export function activeUsageTarget(route?: Pick<Route, "agent" | "model">): { agent: AgentName; group: string } | undefined {
  if (!route) return undefined;
  if (route.agent === "codex") return { agent: "codex", group: "" };
  if (route.agent === "agy") {
    const model = route.model ?? "";
    const group = /claude|gpt/i.test(model) ? "Claude" : "";
    return { agent: "agy", group };
  }
  return undefined;
}

export function usagePoolId(route?: Pick<Route, "agent" | "model">): string | undefined {
  const target = activeUsageTarget(route);
  return target ? `${target.agent}:${target.group || "default"}` : undefined;
}

export function usageLimitsForRoute(limits: UsageLimits | undefined, route?: Pick<Route, "agent" | "model">): UsageLimits | undefined {
  const target = activeUsageTarget(route);
  if (!limits || !target) return limits;
  const all = limits.windows?.length ? limits.windows : [limits.primary, limits.secondary].filter((item): item is UsageWindow => !!item);
  if (!all.length) return undefined;
  const matching = all.filter(window => (window.group ?? "") === target.group);
  return matching.length ? { primary: matching[0], secondary: matching[1], windows: matching } : undefined;
}

export function usagePoolWindows(
  providers: readonly AgentUsage[] | undefined,
  route: Pick<Route, "agent" | "model">,
): { pool: string; agent: AgentName; label: string; windows: UsageWindow[]; error?: string } | undefined {
  const target = activeUsageTarget(route);
  if (!target || !providers?.length) return undefined;
  const reading = providers.find(item => item.agent === target.agent);
  if (!reading) return undefined;
  const scoped = usageLimitsForRoute(reading.limits, route);
  const windows = scoped?.windows ?? [];
  return {
    pool: `${target.agent}:${target.group || "default"}`,
    agent: target.agent,
    label: usageGroupLabel(target.agent, target.group || undefined),
    windows,
    ...(reading.error ? { error: reading.error } : {}),
  };
}

export function isWindowExhausted(window: UsageWindow, nowMs = Date.now()): boolean {
  if (window.usedPercent < 99.9) return false;
  if (window.resetsAt !== undefined && Number.isFinite(window.resetsAt) && window.resetsAt * 1000 <= nowMs) return false;
  return true;
}

export function isPoolExhausted(windows: readonly UsageWindow[], nowMs = Date.now()): boolean {
  return windows.some(window => isWindowExhausted(window, nowMs));
}

export function filterModelsByUsage<T extends Pick<ModelOption, "agent" | "model">>(
  models: readonly T[],
  providers?: readonly AgentUsage[],
  nowMs = Date.now(),
): { models: T[]; excludedExhaustedPools: string[] } {
  if (!providers?.length) return { models: [...models], excludedExhaustedPools: [] };
  const exhaustedPools = new Set<string>();
  const available = models.filter(model => {
    const pool = usagePoolWindows(providers, model);
    if (pool && pool.windows.length > 0 && isPoolExhausted(pool.windows, nowMs)) {
      exhaustedPools.add(pool.pool);
      return false;
    }
    return true;
  });
  if (!available.length) return { models: [...models], excludedExhaustedPools: [] };
  return { models: available, excludedExhaustedPools: [...exhaustedPools] };
}
