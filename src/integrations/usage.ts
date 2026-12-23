import type { Route, Session, UsageDisplayConfig } from '../shared/types.js';
import {
  activeUsageTarget,
  filterModelsByUsage,
  isPoolExhausted,
  isWindowExhausted,
  usageGroupLabel,
  usageLimitsForRoute,
  usagePoolId,
  usagePoolWindows,
  type AgentUsage,
  type UsageLimits,
  type UsageWindow,
} from '../shared/usage.js';
import { readAgyUsage, readCodexStatus } from './agent-status.js';
import { inspectAgentInstallation } from './agent-login.js';
import type { AcpAgent } from './acp-process.js';

export {
  activeUsageTarget,
  filterModelsByUsage,
  isPoolExhausted,
  isWindowExhausted,
  usageGroupLabel,
  usageLimitsForRoute,
  usagePoolId,
  usagePoolWindows,
  type AgentUsage,
  type UsageLimits,
  type UsageWindow,
};

export const LOW_QUOTA_THRESHOLD = 25;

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

  // Without an explicit user limit, selection includes every real window. The
  // renderer applies the terminal-height budget after prioritizing the bars.
  const configuredLimit = display?.maxBars ?? allBars.length;
  const limit = Math.max(1, options?.maxBars !== undefined ? Math.min(configuredLimit, options.maxBars) : configuredLimit);

  if (mode === "pinned" && display?.pinned?.length) {
    const byKey = new Map(allBars.map(bar => [bar.key, bar]));
    const pinnedBars = display.pinned.map(key => byKey.get(key)).filter((bar): bar is UsageBarEntry => !!bar);
    if (pinnedBars.length) {
      const bars = pinnedBars.slice(0, Math.min(pinnedBars.length, options?.maxBars ?? display?.maxBars ?? pinnedBars.length));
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

/** Strictly unambiguous fixed-offset timezone abbreviations (in minutes from UTC). Ambiguous ones like CST/IST are intentionally omitted. */
const UNAMBIGUOUS_TZ_OFFSETS_MIN: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  WET: 0,
  WEST: 60,
  CET: 60,
  CEST: 120,
  EET: 120,
  EEST: 180,
  PST: -480,
  PDT: -420,
  MST: -420,
  MDT: -360,
  EST: -300,
  EDT: -240,
  JST: 540,
  KST: 540,
};

function parseTimezoneOffsetMinutes(tz: string): number | undefined {
  const upper = tz.trim().toUpperCase();
  if (upper in UNAMBIGUOUS_TZ_OFFSETS_MIN) return UNAMBIGUOUS_TZ_OFFSETS_MIN[upper];
  const numeric = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(upper);
  if (numeric) {
    const sign = numeric[1] === '-' ? -1 : 1;
    const hours = Number(numeric[2]);
    const mins = Number(numeric[3] ?? 0);
    if (hours <= 14 && mins < 60) return sign * (hours * 60 + mins);
  }
  return undefined;
}

/**
 * Parse a reset timestamp strictly without ever reinterpreting an unrecognized or ambiguous
 * explicit timezone suffix as host local time.
 */
export function parseResetTimestamp(raw?: string): { resetsAt?: number; resetText?: string } {
  const cleaned = raw?.trim().replace(/^resets?\s+/i, '').trim();
  if (!cleaned) return {};

  // Match YYYY-MM-DD[T ]HH:MM(:SS(.sss)?) with optional explicit timezone suffix (offset or name).
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:(Z|[+-]\d{2}:?\d{2})|\s+([A-Za-z0-9_/:+-]+))?$/.exec(cleaned);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6] ?? 0);
    const tzToken = match[7] ?? match[8];
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return { resetText: cleaned };
    }
    if (tzToken) {
      const offsetMin = parseTimezoneOffsetMinutes(tzToken);
      if (offsetMin === undefined) {
        // Explicit timezone present but unrecognized or ambiguous — preserve text only, never guess local time.
        return { resetText: cleaned };
      }
      const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMin * 60_000;
      return Number.isFinite(utcMs) ? { resetsAt: utcMs / 1000 } : { resetText: cleaned };
    }
    // No timezone designator at all: interpret as local wall clock.
    const localDt = new Date(year, month - 1, day, hour, minute, second);
    return Number.isFinite(localDt.getTime()) ? { resetsAt: localDt.getTime() / 1000 } : { resetText: cleaned };
  }
  return { resetText: cleaned };
}

function parseCodexReset(raw?: string): { resetsAt?: number; resetText?: string } {
  return parseResetTimestamp(raw);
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

function parseAgyReset(raw?: string): { resetsAt?: number; resetText?: string } {
  return parseResetTimestamp(raw);
}

/**
 * Parse the `### Quota` section returned by AGY ACP `/usage` (zero model inference).
 * Ignores `### Session` token counts so context/token totals are never substituted for account quotas.
 */
export function parseAgyAcpUsage(text: string): UsageLimits | undefined {
  const quotaIdx = text.search(/^###\s+Quota\b/im);
  if (quotaIdx < 0) return undefined;
  const rest = text.slice(quotaIdx);
  const nextSection = rest.slice(3).search(/^###\s+/m);
  const section = nextSection >= 0 ? rest.slice(0, nextSection + 3) : rest;

  const windows: UsageWindow[] = [];
  let currentGroup: string | undefined;
  for (const rawLine of section.split('\n')) {
    const groupMatch = /^\s*-\s+\*\*([^*]+)\*\*\s*$/.exec(rawLine);
    if (groupMatch) {
      const name = groupMatch[1]!.trim();
      currentGroup = /claude/i.test(name) ? 'Claude' : /gemini/i.test(name) ? undefined : name;
      continue;
    }
    const bucketMatch = /^\s*-\s+([^:]+):\s*(\d+(?:\.\d+)?)%(?:\s*\(([^)\n]+)\))?/i.exec(rawLine);
    if (!bucketMatch) continue;
    const label = bucketMatch[1]!.trim();
    if (!/remaining|left/i.test(label)) continue;
    const remaining = Number(bucketMatch[2]);
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
    const minutes = /weekly|7\s*d/i.test(label)
      ? 10080
      : /five\s*hour|5\s*h/i.test(label)
        ? 300
        : null;
    const resetRaw = bucketMatch[3] && /reset/i.test(bucketMatch[3]) ? bucketMatch[3] : undefined;
    windows.push({
      ...(currentGroup ? { group: currentGroup } : {}),
      label,
      usedPercent: 100 - remaining,
      windowDurationMins: minutes,
      ...parseAgyReset(resetRaw),
    });
  }
  return windows.length ? { primary: windows[0], secondary: windows[1], windows } : undefined;
}

export async function readUsageLimits(agent: AcpAgent = 'codex', project = process.cwd(), signal?: AbortSignal): Promise<UsageLimits | undefined> {
  if (agent === 'codex') return parseCodexStatus(await readCodexStatus(project, undefined, signal));
  return parseAgyAcpUsage(await readAgyUsage(project, undefined, signal));
}

export type SingleAgentUsageResult = {
  agent: AcpAgent;
  installed: boolean;
  reading?: AgentUsage;
  workerBusy?: boolean;
};

export async function readAgentUsageReading(
  agent: AcpAgent,
  project = process.cwd(),
  signal?: AbortSignal,
): Promise<SingleAgentUsageResult> {
  const installation = await inspectAgentInstallation(agent, project, false, signal);
  if (!installation.installed || signal?.aborted) {
    return { agent, installed: false };
  }
  try {
    const limits = await readUsageLimits(agent, project, signal);
    return {
      agent,
      installed: true,
      reading: { agent, limits, ...(!limits ? { error: 'Account limits unavailable' } : {}) },
    };
  } catch (error) {
    if (signal?.aborted) return { agent, installed: true };
    const message = error instanceof Error ? error.message : String(error);
    const workerBusy = /worker limit reached/i.test(message);
    return {
      agent,
      installed: true,
      workerBusy,
      reading: { agent, error: workerBusy ? 'Usage busy; retrying…' : 'Account limits unavailable; check /agents' },
    };
  }
}

export async function readInstalledUsage(
  project = process.cwd(),
  signal?: AbortSignal,
  options?: {
    agents?: readonly AcpAgent[];
    onReading?: (agent: AcpAgent, reading: AgentUsage | undefined, info: { installed: boolean; workerBusy?: boolean }) => void;
  },
): Promise<AgentUsage[]> {
  const agents = options?.agents ?? (['codex', 'agy'] as const);
  const readings = await Promise.all(agents.map(async agent => {
    const result = await readAgentUsageReading(agent, project, signal);
    if (!signal?.aborted) {
      options?.onReading?.(agent, result.reading, { installed: result.installed, workerBusy: result.workerBusy });
    }
    return result.reading;
  }));
  return readings.filter((item): item is NonNullable<typeof item> => !!item);
}

export function mergeStaleUsageReadings(previous: readonly AgentUsage[] | undefined, next: readonly AgentUsage[]): AgentUsage[] {
  if (!previous?.length) return [...next];
  const prevByAgent = new Map(previous.map(item => [item.agent, item]));
  return next.map(reading => {
    if (reading.limits) return reading;
    const prev = prevByAgent.get(reading.agent);
    if (prev?.limits) {
      return {
        agent: reading.agent,
        limits: prev.limits,
        error: reading.error ?? 'Stale quota (refresh unavailable)',
      };
    }
    return reading;
  });
}

export function createCachedUsageReader(
  ttlMs = 60_000,
  timeoutMs = 15_000,
  reader: (project?: string) => Promise<AgentUsage[]> = readInstalledUsage,
): (project?: string) => Promise<AgentUsage[]> {
  const cache = new Map<string, { at: number; value: AgentUsage[] }>();
  const inflight = new Map<string, Promise<AgentUsage[]>>();
  return async (project = process.cwd()) => {
    const cached = cache.get(project);
    if (cached && Date.now() - cached.at < ttlMs) return cached.value;
    let probe = inflight.get(project);
    if (!probe) {
      probe = Promise.resolve()
        .then(() => reader(project))
        .then(result => {
          const merged = mergeStaleUsageReadings(cached?.value, result);
          cache.set(project, { at: Date.now(), value: merged });
          return merged;
        })
        .catch(() => {
          if (!cached?.value.length) return [];
          const stale = cached.value.map(item => ({
            ...item,
            error: item.error ?? 'Stale quota (refresh failed)',
          }));
          cache.set(project, { at: Date.now(), value: stale });
          return stale;
        })
        .finally(() => {
          if (inflight.get(project) === probe) inflight.delete(project);
        });
      inflight.set(project, probe);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        probe,
        new Promise<AgentUsage[]>(resolve => {
          timer = setTimeout(() => resolve(cached?.value ?? []), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
