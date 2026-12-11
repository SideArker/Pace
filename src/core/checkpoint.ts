import { sameAgent } from "../shared/config.js";
import { contextKey } from "./context.js";
import type { ApprovalMode, CheckpointNote, Session, CheckpointRecord, CheckpointGeneration, Usage } from "../shared/types.js";
import { sumUsage } from "../shared/usage.js";
import type { AgentRunner, Progress } from "./agent.js";
import { AgentRunError } from "./agent.js";
import { costForUsage } from "./routing/pricing.js";
import { contextPercent, measuredContext } from "./context.js";
import { TransitionSaveError } from "./task-execution.js";
export type { CheckpointNote } from "../shared/types.js";

export const CHECKPOINT_MAX_CHARS = 10_000;
export const CHECKPOINT_CONTEXT_PERCENT = 75;

export function checkpointPrompt(): string {
  return `Create a checkpoint for continuing this coding task in a fresh agent session. Use the tool results and conversation still visible to you. Return exactly one JSON object, no Markdown fence, with these fields: complete (boolean), goal (string), constraints (string[]), findings ({detail,file?}[]), changes ({detail,file?}[]), checks ({command,outcome}[]), unfinished (string[]), questions (string[]), risks (string[]). Include exact user constraints, verified findings with file references, changes and check outcomes, and remaining work. Do not perform new work. Aim for roughly 2,000 tokens and keep the JSON under ${CHECKPOINT_MAX_CHARS} characters. Complete means this note faithfully captures all known relevant state; it does not mean the task is finished or that open questions are resolved. Set complete to false only if the state cannot fit or known relevant facts are missing; never silently omit them.`;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim().length > 0);
}

function entries(value: unknown): value is { detail: string; file?: string }[] {
  return Array.isArray(value) && value.every(item => item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.detail === "string" && item.detail.trim().length > 0 &&
    (item.file === undefined || typeof item.file === "string"));
}

export function parseCheckpoint(text: string): CheckpointNote {
  const source = text.trim();
  if (source.length > CHECKPOINT_MAX_CHARS) throw new Error(`Checkpoint exceeds ${CHECKPOINT_MAX_CHARS} characters`);
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("Checkpoint is not JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Checkpoint must be an object");
  const note = value as Record<string, unknown>;
  if (note.complete !== true || typeof note.goal !== "string" || !note.goal.trim() ||
    !strings(note.constraints) || !entries(note.findings) || !entries(note.changes) ||
    !Array.isArray(note.checks) || !note.checks.every(item => item && typeof item === "object" &&
      typeof item.command === "string" && item.command.trim() &&
      typeof item.outcome === "string" && item.outcome.trim()) ||
    !strings(note.unfinished) || !strings(note.questions) || !strings(note.risks))
    throw new Error("Checkpoint is missing required structured fields");
  return note as CheckpointNote;
}

export function checkpointHandoff(note: CheckpointNote, recent: { user: string; assistant: string }[], request: string): string {
  return `Start a fresh agent session using this validated checkpoint as conversation context. The current user request controls the task. Verify important repository state before editing.\n\nCheckpoint:\n${JSON.stringify(note)}\n\nRecent exchanges:\n${JSON.stringify(recent.slice(-3))}\n\nCurrent user request:\n${request}`;
}

export function checkpointDue(session: Session): boolean {
  if (!session.threadId || !session.turns.length || session.agentSession && !sameAgent(session.agentSession, session.route)) return false;
  if ((session.threadTurnCount ?? session.turns.length) < 16 &&
    (contextPercent(measuredContext(session)) ?? 0) < CHECKPOINT_CONTEXT_PERCENT) return false;
  const checkpoint = session.checkpoint;
  if (!checkpoint || checkpoint.threadId !== session.threadId) {
    const lastAttempt = [...(session.checkpointGenerations ?? [])].reverse()
      .find(item => item.threadId === session.threadId);
    if (!lastAttempt) return true;
    const source = session.turns.findIndex(turn => turn.at === lastAttempt.sourceTurnAt);
    return source < 0 || session.turns.length - source - 1 >= 4;
  }
  const source = session.turns.findIndex(turn => turn.at === checkpoint.sourceTurnAt);
  return source < 0 || session.turns.length - source - 1 >= 4;
}

/** Generates inside the current agent session so its tool results remain visible. */
export async function createCheckpointIfDue(
  session: Session,
  runner: AgentRunner,
  onProgress: (progress: Progress) => void | Promise<void>,
  signal?: AbortSignal,
  approvalMode: ApprovalMode = "request-approval",
): Promise<CheckpointRecord | undefined> {
  if (!checkpointDue(session)) return undefined;
  const threadId = session.threadId!;
  const sourceTurnAt = session.turns.at(-1)!.at;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Context checkpoint timed out after 30 seconds")), 30_000);
  const checkpointSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  let prompt = checkpointPrompt();
  let combinedUsage: Usage | undefined;
  let allUsageKnown = true;
  let totalDurationMs = 0;
  let totalCost = 0;
  let allCostsKnown = true;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = performance.now();
      let usage: Usage | undefined;
      let outcome: CheckpointGeneration["outcome"] = "failed";
      let error: string | undefined;
      let note: CheckpointNote | undefined;
      let answer: string | undefined;
      try {
        await onProgress({ kind: "status", text: attempt === 1 ? "Creating context checkpoint…" : "Correcting context checkpoint…" });
        checkpointSignal.throwIfAborted();
        const execution = await runner.run(prompt, session.projectPath, session.route, threadId,
          progress => progress.kind === "status" ? undefined : onProgress(progress), checkpointSignal, "main", [], approvalMode);
        if (execution.threadId !== threadId) throw new Error("Checkpoint changed agent session");
        usage = execution.usage;
        answer = execution.result;
        session.contextByThread ??= {};
        if (execution.context) session.contextByThread[contextKey(session.route, threadId)] = execution.context;
        else delete session.contextByThread[contextKey(session.route, threadId)];
        note = parseCheckpoint(answer);
        outcome = "valid";
      } catch (cause) {
        if (cause instanceof TransitionSaveError) throw cause;
        if (cause instanceof AgentRunError) {
          usage = cause.usage;
          if (cause.context) {
            session.contextByThread ??= {};
            session.contextByThread[contextKey(session.route, threadId)] = cause.context;
          }
        }
        error = String(deadline.signal.aborted ? deadline.signal.reason : cause);
        outcome = signal?.aborted ? "cancelled" : answer !== undefined ? "invalid" : "failed";
        if (session.contextByThread && answer === undefined && !(cause instanceof AgentRunError && cause.context)) delete session.contextByThread[contextKey(session.route, threadId)];
      }
      const durationMs = Math.round(performance.now() - started);
      totalDurationMs += durationMs;
      if (usage) combinedUsage = combinedUsage ? sumUsage(combinedUsage, usage) : usage;
      else allUsageKnown = false;
      const cost = costForUsage(session.route, usage);
      if (cost === undefined) allCostsKnown = false;
      else totalCost += cost;
      const generation: CheckpointGeneration = {
        at: new Date().toISOString(), sourceTurnAt, threadId, agentSession: session.agentSession, route: session.route,
        durationMs, outcome, usage, estimatedCostUsd: cost, error,
      };
      session.checkpointGenerations = [...(session.checkpointGenerations ?? []), generation].slice(-50);
      if (note) {
        const checkpoint: CheckpointRecord = {
          createdAt: generation.at, sourceTurnAt, threadId, agentSession: session.agentSession, route: session.route, note,
          durationMs: totalDurationMs,
          usage: allUsageKnown ? combinedUsage : undefined,
          estimatedCostUsd: allCostsKnown ? totalCost : undefined,
        };
        session.checkpoint = checkpoint;
        return checkpoint;
      }
      if (outcome !== "invalid" || attempt === 2) return undefined;
      prompt = checkpointPrompt() + `\n\nPrevious note failed validation: ${error}. Rewrite it from the thread context. ${answer!.length <= CHECKPOINT_MAX_CHARS ? `Previous note:\n${answer}` : "The previous note exceeded the size limit; start over."}`;
    }
    return undefined;
  } finally { clearTimeout(timer); }
}
