import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agentLabel } from '../shared/agents.js';
import type { ModelOption, Route, Session, UsageDisplayConfig } from '../shared/types.js';
import { readCodexStatus } from './agent-status.js';
import { inspectAgentInstallation } from './agent-login.js';
import type { AcpAgent } from './acp-process.js';

export const DEFAULT_USAGE_MAX_BARS = 4;
export const LOW_QUOTA_THRESHOLD = 25;

export type UsageWindow = {
  label?: string;
  group?: string;
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt?: number;
  resetText?: string;
};

export function usageWindowShortLabel(window: UsageWindow): string {
  const minutes = window.windowDurationMins;
  if (minutes === null) return window.label?.trim() || "unknown";
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

export function usageWindowLabel(window: UsageWindow): string {
  const minutes = window.windowDurationMins;
  const duration = minutes === null ? "Unknown window" : usageWindowShortLabel(window);
  return minutes === null ? duration : `${duration} limit`;
}

export type UsageLimits = { primary?: UsageWindow; secondary?: UsageWindow; windows?: UsageWindow[] };
export function usageGroups(limits?: UsageLimits): [string, UsageWindow[]][] {
  const groups = new Map<string, UsageWindow[]>();
  const windows = limits?.windows ?? [limits?.primary, limits?.secondary].filter((item): item is UsageWindow => !!item);
  for (const window of windows) {
    const group = window.group ?? '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(window);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, windows]) =>
    [group, windows.sort((a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity))]);
}

export function usageBarKey(agent: AcpAgent, window: UsageWindow): string {
  const group = window.group?.trim() || 'default';
  const duration = window.windowDurationMins ?? (window.label?.trim().toLowerCase() || 'unknown');
  return `${agent}:${group}:${duration}`;
}

export function usageGroupLabel(agent: AcpAgent, group?: string): string {
  const base = agentLabel(agent);
  return group ? `${base} ${group}` : base;
}

export type UsageBarEntry = {
  key: string;
  agent: AcpAgent;
  group: string;
  groupLabel: string;
  shortLabel: string;
  windowLabel: string;
  window: UsageWindow;
  usedPercent: number;
  remainingPercent: number;
  low: boolean;
  stale: boolean;
};

export function flattenUsageBars(providers: readonly AgentUsage[] = []): UsageBarEntry[] {
  const entries: UsageBarEntry[] = [];
  const seen = new Set<string>();
  for (const reading of providers) {
    for (const [group, windows] of usageGroups(reading.limits)) {
      for (const window of windows) {
        const key = usageBarKey(reading.agent, window);
        if (seen.has(key)) continue;
        seen.add(key);
        const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
        const remainingPercent = 100 - usedPercent;
        entries.push({
          key,
          agent: reading.agent,
          group,
          groupLabel: usageGroupLabel(reading.agent, group || undefined),
          shortLabel: usageWindowShortLabel(window),
          windowLabel: usageWindowLabel(window),
          window,
          usedPercent,
          remainingPercent,
          low: remainingPercent < LOW_QUOTA_THRESHOLD,
          stale: !!reading.error,
        });
      }
    }
  }
  return entries;
}

export function sessionUsageRoute(session?: Pick<Session, "routingMode" | "route" | "turns">): Route | undefined {
  if (!session) return undefined;
  if (session.routingMode === "auto") {
    for (let index = session.turns.length - 1; index >= 0; index -= 1) {
      if (session.turns[index]?.route) return session.turns[index]!.route;
    }
  }
  return session.route;
}

export function activeUsageTarget(route?: Pick<Route, "agent" | "model">): { agent: AcpAgent; group: string } | undefined {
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
  const matching = all.filter(window => (window.group ?? "") === target.group);
  return matching.length ? { primary: matching[0], secondary: matching[1], windows: matching } : limits;
}

export function usagePoolWindows(
  providers: readonly AgentUsage[] | undefined,
  route: Pick<Route, "agent" | "model">,
): { pool: string; agent: AcpAgent; label: string; windows: UsageWindow[]; error?: string } | undefined {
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

export type UsagePoolStatus = "ok" | "low" | "critical" | "exhausted" | "error";
export type UsageQuotaWindowSummary = { window: string; remainingPercent: number; usedPercent: number; reset?: string };
export type UsagePoolSummary = {
  pool: string;
  agent: AcpAgent;
  label: string;
  status: UsagePoolStatus;
  windows: UsageQuotaWindowSummary[];
  stale?: boolean;
  error?: string;
};

export function summarizeUsageForVex(
  providers?: readonly AgentUsage[],
  nowMs = Date.now(),
): UsagePoolSummary[] {
  if (!providers?.length) return [];
  const round = (value: number) => Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
  const summaries: UsagePoolSummary[] = [];
  for (const reading of providers) {
    const groups = usageGroups(reading.limits);
    if (!groups.length) {
      if (reading.error) {
        summaries.push({
          pool: `${reading.agent}:default`,
          agent: reading.agent,
          label: usageGroupLabel(reading.agent),
          status: "error",
          windows: [],
          error: reading.error,
        });
      }
      continue;
    }
    for (const [group, windows] of groups) {
      const remaining = windows.map(w => Math.max(0, Math.min(100, 100 - w.usedPercent)));
      const minRemaining = remaining.length ? Math.min(...remaining) : 100;
      const status: UsagePoolStatus = isPoolExhausted(windows, nowMs)
        ? "exhausted"
        : minRemaining < 10
          ? "critical"
          : minRemaining < LOW_QUOTA_THRESHOLD
            ? "low"
            : "ok";
      summaries.push({
        pool: `${reading.agent}:${group || "default"}`,
        agent: reading.agent,
        label: usageGroupLabel(reading.agent, group || undefined),
        status,
        windows: windows.map(w => {
          const reset = formatCompactReset(w, nowMs);
          return {
            window: usageWindowShortLabel(w),
            remainingPercent: round(100 - w.usedPercent),
            usedPercent: round(w.usedPercent),
            ...(reset ? { reset } : {}),
          };
        }),
        ...(reading.error ? { stale: true, error: reading.error } : {}),
      });
    }
  }
  return summaries;
}

export type SelectedUsageBars = {
  mode: "smart" | "pinned" | "off";
  bars: UsageBarEntry[];
  allBars: UsageBarEntry[];
  hiddenCount: number;
  errors: AgentUsage[];
  target?: { agent: AcpAgent; group: string };
};

export function selectUsageBars(
  providers: readonly AgentUsage[] = [],
  options?: {
    display?: UsageDisplayConfig;
    activeRoute?: Pick<Route, "agent" | "model">;
    maxBars?: number;
  },
): SelectedUsageBars {
  const display = options?.display;
  const mode = display?.mode ?? "smart";
  const allBars = flattenUsageBars(providers);
  const errors = providers.filter(reading => !!reading.error && !reading.limits);
  const target = activeUsageTarget(options?.activeRoute);
  if (mode === "off") {
    return { mode, bars: [], allBars, hiddenCount: allBars.length, errors, target };
  }

  const configuredLimit = display?.maxBars ?? DEFAULT_USAGE_MAX_BARS;
  const limit = Math.max(1, options?.maxBars !== undefined ? Math.min(configuredLimit, options.maxBars) : configuredLimit);

  if (mode === "pinned" && display?.pinned?.length) {
    const byKey = new Map(allBars.map(bar => [bar.key, bar]));
    const pinnedBars = display.pinned.map(key => byKey.get(key)).filter((bar): bar is UsageBarEntry => !!bar);
    if (pinnedBars.length) {
      const bars = pinnedBars.slice(0, options?.maxBars ?? pinnedBars.length);
      return { mode, bars, allBars, hiddenCount: Math.max(0, allBars.length - bars.length), errors, target };
    }
  }

  // Smart mode: active conversation's pool first, then any low-quota alerts (<25%), then fill remaining slots.
  const picked = new Map<string, UsageBarEntry>();
  const addBar = (bar: UsageBarEntry) => {
    if (picked.size < limit && !picked.has(bar.key)) picked.set(bar.key, bar);
  };

  if (target) {
    const exact = allBars.filter(bar => bar.agent === target.agent && bar.group === target.group);
    for (const bar of exact) addBar(bar);
    if (!exact.length) {
      for (const bar of allBars.filter(bar => bar.agent === target.agent)) addBar(bar);
    }
  }

  const lowBars = allBars
    .filter(bar => bar.low && !picked.has(bar.key))
    .sort((a, b) => a.remainingPercent - b.remainingPercent);
  for (const bar of lowBars) addBar(bar);

  for (const bar of allBars) addBar(bar);

  // Preserve clean grouping: active target group first, then natural provider order; 5h before 7d inside each group.
  const groupOrder: string[] = [];
  if (target) groupOrder.push(`${target.agent}:${target.group}`);
  for (const bar of picked.values()) {
    const id = `${bar.agent}:${bar.group}`;
    if (!groupOrder.includes(id)) groupOrder.push(id);
  }
  const bars = [...picked.values()].sort((a, b) => {
    const groupDiff = groupOrder.indexOf(`${a.agent}:${a.group}`) - groupOrder.indexOf(`${b.agent}:${b.group}`);
    if (groupDiff !== 0) return groupDiff;
    return (a.window.windowDurationMins ?? Infinity) - (b.window.windowDurationMins ?? Infinity);
  });

  return { mode, bars, allBars, hiddenCount: Math.max(0, allBars.length - bars.length), errors, target };
}

export function formatCompactReset(window: UsageWindow, nowMs = Date.now()): string | undefined {
  if (window.resetsAt !== undefined && Number.isFinite(window.resetsAt)) {
    const date = new Date(window.resetsAt * 1000);
    if (!Number.isFinite(date.getTime())) return undefined;
    const diffMs = date.getTime() - nowMs;
    const pad = (n: number) => String(n).padStart(2, '0');
    if (diffMs >= -60_000 && diffMs < 24 * 60 * 60 * 1000) {
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${months[date.getMonth()]} ${date.getDate()}`;
  }
  const raw = window.resetText?.trim();
  return raw ? raw.replace(/^resets?\s+/i, '').slice(0, 16) : undefined;
}

export function formatFullReset(window: UsageWindow): string | undefined {
  if (window.resetsAt !== undefined && Number.isFinite(window.resetsAt)) {
    const date = new Date(window.resetsAt * 1000);
    return Number.isFinite(date.getTime()) ? `Resets ${date.toLocaleString()}` : undefined;
  }
  const raw = window.resetText?.trim();
  return raw ? `Resets ${raw.replace(/^resets?\s+/i, '')}` : undefined;
}

export type UsageWarningLevels = Partial<Record<"5h" | "7d", 50 | 25 | 10>>;

export function usageWarnings(limits: UsageLimits, previous: UsageWarningLevels, agent = "Codex"): {
  levels: UsageWarningLevels;
  messages: string[];
} {
  const levels = { ...previous };
  const messages: string[] = [];
  const candidates = limits.windows?.length ? limits.windows : [limits.primary, limits.secondary].filter((item): item is UsageWindow => !!item);
  for (const [label, minutes] of [["5h", 300], ["7d", 10080]] as const) {
    const matching = candidates.filter(item => item.windowDurationMins === minutes);
    if (!matching.length) continue;
    const lowest = matching.reduce((min, item) => (100 - item.usedPercent < 100 - min.usedPercent ? item : min));
    const remaining = 100 - lowest.usedPercent;
    const threshold = ([10, 25, 50] as const).find(value => remaining < value);
    if (threshold && (!previous[label] || threshold < previous[label])) {
      const scope = lowest.group ? `${agent} ${lowest.group}` : agent;
      messages.push(`${scope} ${label} usage warning: ${remaining.toFixed(1)}% remaining (below ${threshold}%).`);
    }
    if (threshold) levels[label] = threshold;
    else delete levels[label];
  }
  return { levels, messages };
}

type RateLimitResponse = {
  rateLimits?: { primary?: UsageWindow | null; secondary?: UsageWindow | null };
};

function parseWindow(value: unknown): UsageWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const window = value as Partial<UsageWindow>;
  if (typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent) ||
    (window.windowDurationMins !== null && typeof window.windowDurationMins !== "number")) return undefined;
  return {
    usedPercent: window.usedPercent,
    windowDurationMins: window.windowDurationMins,
    ...(typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) ? { resetsAt: window.resetsAt } : {}),
  };
}

export function parseUsageLimits(value: unknown): UsageLimits | undefined {
  const limits = (value as RateLimitResponse | null)?.rateLimits;
  if (!limits || typeof limits !== "object") return undefined;
  const primary = parseWindow(limits.primary);
  const secondary = parseWindow(limits.secondary);
  return primary || secondary ? { primary, secondary } : undefined;
}

function parseCodexReset(raw?: string): { resetsAt?: number; resetText?: string } {
  const cleaned = raw?.trim().replace(/^resets?\s+/i, '').trim();
  if (!cleaned) return {};
  if (/\d{4}-\d{2}-\d{2}/.test(cleaned)) {
    const parsed = Date.parse(cleaned);
    if (Number.isFinite(parsed)) return { resetsAt: parsed / 1000 };
  }
  return { resetText: cleaned };
}

export function parseCodexStatus(text: string): UsageLimits | undefined {
  const windows: UsageWindow[] = [];
  for (const match of text.matchAll(/\*\*([^*]+):\*\*\s*(\d+(?:\.\d+)?)%\s*left(?:\s*\(([^)\n]+)\))?/gi)) {
    const label = match[1]!;
    const count = /([\d.]+)([mhd]) limit/i.exec(label);
    const minutes = /weekly/i.test(label) ? 10080 : count ? Number(count[1]) * ({ m: 1, h: 60, d: 1440 }[count[2]!.toLowerCase()] ?? 1) : null;
    const left = Number(match[2]);
    const resetRaw = match[3] && /reset/i.test(match[3]) ? match[3] : undefined;
    if (left <= 100) {
      windows.push({
        label,
        usedPercent: 100 - left,
        windowDurationMins: minutes,
        ...parseCodexReset(resetRaw),
      });
    }
  }
  return windows.length ? { primary: windows[0], secondary: windows[1], windows } : undefined;
}

export function parseJsonPayload(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try { return JSON.parse(trimmed); } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { return undefined; }
    }
    return undefined;
  }
}

export function parseAgyUsage(value: unknown): UsageLimits | undefined {
  const groups = (value as { command?: { data?: { groups?: unknown } } })?.command?.data?.groups;
  if (!Array.isArray(groups)) return;
  const windows: UsageWindow[] = [];
  for (const group of groups) {
    if (!group || typeof group.name !== 'string' || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) / 1000 : NaN;
      windows.push({ group: /claude/i.test(group.name) ? 'Claude' : /gemini/i.test(group.name) ? undefined : group.name, usedPercent: (1 - fraction) * 100,
        windowDurationMins: bucket.window === 'weekly' ? 10080 : bucket.window === '5h' ? 300 : null,
        ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) });
    }
  }
  return windows.length ? { primary: windows[0], secondary: windows[1], windows } : undefined;
}

export async function readUsageLimits(agent: AcpAgent = 'codex', project = process.cwd()): Promise<UsageLimits | undefined> {
  if (agent === 'codex') return parseCodexStatus(await readCodexStatus(project));
  const result = await promisify(execFile)('agy', ['usage', '--json'], { cwd: project, timeout: 15_000, maxBuffer: 256 * 1024 });
  return parseAgyUsage(parseJsonPayload(result.stdout));
}

export type AgentUsage = { agent: AcpAgent; limits?: UsageLimits; error?: string };
export async function readInstalledUsage(project = process.cwd()): Promise<AgentUsage[]> {
  const readings = await Promise.all((['codex', 'agy'] as const).map(async agent => {
    const installation = await inspectAgentInstallation(agent, project, false);
    if (!installation.installed) return undefined;
    try {
      const limits = await readUsageLimits(agent, project);
      return { agent, limits, ...(!limits ? { error: 'Account limits unavailable' } : {}) };
    } catch { return { agent, error: 'Account limits unavailable; check /agents' }; }
  }));
  return readings.filter((item): item is NonNullable<typeof item> => !!item);
}

export function createCachedUsageReader(ttlMs = 60_000, timeoutMs = 6_000): (project?: string) => Promise<AgentUsage[]> {
  const cache = new Map<string, { at: number; value: AgentUsage[] }>();
  const inflight = new Map<string, Promise<AgentUsage[]>>();
  return async (project = process.cwd()) => {
    const cached = cache.get(project);
    if (cached && Date.now() - cached.at < ttlMs) return cached.value;
    const pending = inflight.get(project);
    if (pending) return pending;
    let timer: NodeJS.Timeout | undefined;
    const run = Promise.race([
      readInstalledUsage(project).then(result => {
        cache.set(project, { at: Date.now(), value: result });
        return result;
      }),
      new Promise<AgentUsage[]>(resolve => {
        timer = setTimeout(() => resolve(cached?.value ?? []), timeoutMs);
      }),
    ]).catch(() => cached?.value ?? []).finally(() => {
      if (timer) clearTimeout(timer);
      inflight.delete(project);
    });
    inflight.set(project, run);
    return run;
  };
}
