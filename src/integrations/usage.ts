import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readCodexStatus } from './agent-status.js';
import { inspectAgentInstallation } from './agent-login.js';
import type { AcpAgent } from './acp-process.js';
export type UsageWindow = { label?: string; group?: string; usedPercent: number; windowDurationMins: number | null; resetsAt?: number };
export function usageWindowLabel(window: UsageWindow): string {
  const minutes = window.windowDurationMins;
  const duration = minutes === null ? "Unknown window" : minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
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

export type UsageWarningLevels = Partial<Record<"5h" | "7d", 50 | 25 | 10>>;

export function usageWarnings(limits: UsageLimits, previous: UsageWarningLevels, agent = "Codex"): {
  levels: UsageWarningLevels;
  messages: string[];
} {
  const levels = { ...previous };
  const messages: string[] = [];
  for (const [label, minutes] of [["5h", 300], ["7d", 10080]] as const) {
    const window = [limits.primary, limits.secondary].find(item => item?.windowDurationMins === minutes);
    if (!window) continue;
    const remaining = 100 - window.usedPercent;
    const threshold = ([10, 25, 50] as const).find(value => remaining < value);
    if (threshold && (!previous[label] || threshold < previous[label])) {
      messages.push(`${agent} ${label} usage warning: ${remaining.toFixed(1)}% remaining (below ${threshold}%).`);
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


export function parseCodexStatus(text: string): UsageLimits | undefined {
  const windows: UsageWindow[] = [];
  for (const match of text.matchAll(/\*\*([^*]+):\*\*\s*(\d+(?:\.\d+)?)% left/g)) {
    const label = match[1]!;
    const count = /([\d.]+)([mhd]) limit/i.exec(label);
    const minutes = /weekly/i.test(label) ? 10080 : count ? Number(count[1]) * ({ m: 1, h: 60, d: 1440 }[count[2]!.toLowerCase()] ?? 1) : null;
    const left = Number(match[2]);
    if (left <= 100) windows.push({ label, usedPercent: 100 - left, windowDurationMins: minutes });
  }
  return windows.length ? { primary: windows[0], secondary: windows[1], windows } : undefined;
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
  return parseAgyUsage(JSON.parse(result.stdout));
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
