import type { Usage } from "../shared/types.js";
import type { Route } from "../shared/types.js";
import { costForUsage } from "../core/routing/pricing.js";
import { usageGroups, usageWindowLabel, type UsageLimits, type UsageWindow } from "../integrations/usage.js";

const compact = (count: number) =>
  count >= 1000
    ? `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`
    : String(count);
const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

function formatWindow(window: UsageWindow): string {
  return `${window.group ? `${window.group} · ` : ''}${usageWindowLabel(window)} ${Math.max(0, Math.min(100, 100 - window.usedPercent))}% left`;
}

export function formatUsageLimits(limits?: UsageLimits): string {
  if (!limits) return "Usage unavailable";
  const windows = usageGroups(limits).flatMap(([, windows]) => windows);
  return windows.length
    ? `Usage: ${windows.map(formatWindow).join(" · ")}`
    : "Usage unavailable";
}

export function modelName(route?: Route): string {
  const model = route?.model ?? "Codex default";
  const family = /^gpt-[\d.]+-(.+)$/.exec(model)?.[1];
  return family ? title(family) : model;
}

export function formatLiveUsage(usage: Usage, route: Route): string {
  let cost: number | undefined;
  try { cost = costForUsage(route, usage); }
  catch { cost = undefined; }
  return `${compact(usage.input_tokens)} input tokens · ${compact(usage.output_tokens)} output tokens · ${cost === undefined ? "API estimate unavailable" : `~$${cost.toFixed(4)} API est. (USD)`}`;
}

function routeSource(note?: string): string {
  if (!note) return "saved";
  if (note.startsWith('Vex chose')) return 'auto';
  if (note.startsWith("Selected by Vex")) return "auto";
  if (note.startsWith("Policy route")) return "auto (policy)";
  if (note.startsWith("Selected from Vex model consensus"))
    return "auto (consensus)";
  if (note.startsWith("Policy fallback")) return "auto (policy)";
  if (
    note.startsWith("Vex abstained") ||
    note.startsWith("Auto needs") ||
    note.startsWith("Vex supports")
  )
    return "auto (default)";
  if (
    note.includes("manual") ||
    note === "Manual route" ||
    note === "Configured default"
  )
    return "manual";
  return "saved";
}

export function formatTurnFooter(
  route?: Route,
  note?: string,
  usage?: Usage,
  durationMs?: number,
  estimatedCostUsd?: number,
): string {
  const model = modelName(route);
  const first = [model, title(route?.effort ?? "default")];
  if (durationMs !== undefined)
    first.push(`${(durationMs / 1000).toFixed(1)}s`);
  if (usage)
    first.push(
      `${compact(usage.input_tokens)} input tokens`,
      `${compact(usage.output_tokens)} output tokens`,
    );
  if (estimatedCostUsd !== undefined) first.push(`~$${estimatedCostUsd.toFixed(4)} API est. (USD)`);
  const second = [
    usage ? `Cache: ${compact(usage.cached_input_tokens)} hit, ${compact(usage.cache_write_input_tokens)} write` : undefined,
    `Route: ${routeSource(note)} → ${model}`,
  ].filter(Boolean);
  return `Completed · ${first.join(" · ")}\n${second.join(" · ")}`;
}
