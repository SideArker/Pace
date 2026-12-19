import { modelLabel } from "../shared/agents.js";
import type { Usage } from "../shared/types.js";
import type { Route } from "../shared/types.js";
import { costForUsage } from "../core/routing/pricing.js";
import { usageGroups, usageWindowLabel, type UsageLimits, type UsageWindow } from "../integrations/usage.js";

const compact = (count: number) =>
  count >= 1000
    ? `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`
    : String(count);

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
  return modelLabel(route ?? { agent: "codex" });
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
  _note?: string,
  usage?: Usage,
  durationMs?: number,
  _estimatedCostUsd?: number,
): string {
  const parts = [modelName(route)];
  if (durationMs !== undefined) parts.push(`${(durationMs / 1000).toFixed(1)}s`);
  if (usage) {
    const total = usage.input_tokens + usage.output_tokens;
    parts.push(`${compact(total)} tokens`);
  }
  return parts.join(" · ");
}

export function formatTurnFooterDetails(
  route?: Route,
  note?: string,
  usage?: Usage,
  _durationMs?: number,
  estimatedCostUsd?: number,
): string | undefined {
  const model = modelName(route);
  const lines: string[] = [];
  if (usage) {
    const usageParts = [`${compact(usage.input_tokens)} in`, `${compact(usage.output_tokens)} out`];
    if (usage.reasoning_output_tokens) usageParts.push(`${compact(usage.reasoning_output_tokens)} reasoning`);
    if (estimatedCostUsd !== undefined) usageParts.push(`~$${estimatedCostUsd.toFixed(4)} API est. (USD)`);
    lines.push(`Usage: ${usageParts.join(" · ")}`);
    lines.push(`Cache: ${compact(usage.cached_input_tokens)} hit, ${compact(usage.cache_write_input_tokens)} write`);
  } else if (estimatedCostUsd !== undefined) {
    lines.push(`Cost: ~$${estimatedCostUsd.toFixed(4)} API est. (USD)`);
  }
  const source = routeSource(note);
  lines.push(`Route: ${source} → ${model}${note ? ` (${note})` : ""}`);
  return lines.join("\n");
}
