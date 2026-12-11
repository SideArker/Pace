import type { ContextMeasurement, Usage } from "../shared/types.js";
import { sumUsage } from "../shared/usage.js";
import type { Execution } from "../core/agent.js";
import { isRecord } from "./app-server-process.js";
import { appUsage } from "./app-server-protocol.js";

/** App Server thread/tokenUsage/updated reports the last model request separately
 * from cumulative thread usage. Only the former describes occupied context. */
export function contextMeasurement(value: unknown, model?: string): ContextMeasurement | undefined {
  if (!isRecord(value) || !isRecord(value.last)) return undefined;
  const tokens = value.last.totalTokens;
  const windowTokens = value.modelContextWindow;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0 ||
      typeof windowTokens !== "number" || !Number.isFinite(windowTokens) || windowTokens <= 0)
    return undefined;
  return { tokens, windowTokens, ...(model ? { model } : {}) };
}

/** A cumulative total identifies one model request within an identified turn.
 * Repeated readings update that request; they are not additional inference. */
export class TurnUsage {
  private readonly requests = new Map<number, Usage | undefined>();
  private unidentified = false;
  private fallback?: Usage;
  private billingStopped = false;
  context?: Execution["context"];
  private contextTotal = -1;

  markUnknown(): void { this.unidentified = true; }

  stopBilling(): void {
    // Without per-request model metadata, later inference cannot be priced on
    // the requested route. Preserve only the subtotal observed before reroute.
    this.billingStopped = true;
    this.markUnknown();
    this.context = undefined;
  }

  observe(value: unknown, model?: string): void {
    if (this.billingStopped) return;
    const raw = isRecord(value) ? value : {};
    const total = isRecord(raw.total) ? raw.total.totalTokens : undefined;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
      this.markUnknown();
      this.context = undefined;
      return;
    }
    this.requests.set(total, billableUsage(raw));
    if (total >= this.contextTotal) {
      this.contextTotal = total;
      this.context = contextMeasurement(raw, model);
    }
  }

  complete(...values: unknown[]): void {
    // Completion usage is a compatibility fallback, never a second charge.
    if (!this.requests.size && !this.billingStopped) this.fallback = values.map(billableUsage).find(value => value !== undefined);
  }

  get knownUsage(): Usage | undefined {
    let sum = this.fallback;
    for (const reading of this.requests.values()) if (reading) sum = sum ? sumUsage(sum, reading) : reading;
    return sum;
  }

  get usageComplete(): boolean {
    return !this.unidentified && (this.requests.size > 0
      ? [...this.requests.values()].every(reading => reading !== undefined)
      : this.fallback !== undefined);
  }

  get usage(): Usage | undefined { return this.usageComplete ? this.knownUsage : undefined; }
}

function billableUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const last = isRecord(value.last) ? value.last : value;
  const keys = [
    ["input_tokens", "inputTokens"], ["cached_input_tokens", "cachedInputTokens"],
    ["cache_write_input_tokens", "cacheWriteInputTokens"], ["output_tokens", "outputTokens"],
    ["reasoning_output_tokens", "reasoningOutputTokens"],
  ];
  if (keys.some(([snake, camel]) => {
    const number = last[snake!] ?? last[camel!];
    return typeof number !== "number" || !Number.isSafeInteger(number) || number < 0;
  })) return undefined;
  const usage = appUsage(value);
  if (!usage || usage.cached_input_tokens + usage.cache_write_input_tokens > usage.input_tokens ||
      usage.reasoning_output_tokens > usage.output_tokens) return undefined;
  // Native compaction can report context size with no billing measurement.
  if (typeof last.totalTokens === "number" && last.totalTokens > 0 &&
      usage.input_tokens === 0 && usage.output_tokens === 0) return undefined;
  return usage;
}
