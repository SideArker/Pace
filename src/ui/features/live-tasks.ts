import type { Progress } from "../../core/agent.js";
import type { AcpConnectionState } from "../../shared/acp-contracts.js";
import type { Session, Task } from "../../shared/types.js";

export type LiveTaskEntityKind = "acp_tool" | "pace_shell" | "acp_subagent";
export type LiveTaskStatus =
  | "running"
  | "waiting_for_user"
  | "stalled"
  | "reconnecting"
  | "interrupted"
  | "disconnected"
  | "unknown";

export type RunningProcess = {
  id: string;
  sessionId: string;
  attemptId?: string;
  owner: "acp_tool" | "pace_shell";
  command: string;
  startedAt: number;
};

export type LiveTaskCapabilities = {
  /** True only when Pace directly owns the child process (explicit `pace_shell` job). */
  canStopTask: boolean;
  /** True only when a verified interactive stdin channel exists (false on pinned v1 ACP adapters). */
  canSendInput: boolean;
};

export type LiveTaskItem = {
  key: string;
  id: string;
  sessionId: string;
  attemptId?: string;
  entityKind: LiveTaskEntityKind;
  title: string;
  startedAt?: number;
  status: LiveTaskStatus;
  capabilities: LiveTaskCapabilities;
  detailLines: string[];
};

export type PlanTaskSummary = {
  title: string;
  items: { id: string; text: string; status: string; priority?: string; completed: boolean }[];
  doneCount: number;
  totalCount: number;
};

type ObservedLine = { sourceId?: string; activity?: { detail?: string } };

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const INLINE_SECRET_RE = /\b(Bearer\s+[A-Za-z0-9._\-+/=]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|(?:token|api[_-]?key|password|secret)=[^\s&"']+)/gi;

/** Strip ANSI/OSC terminal escapes and obvious inline secrets before displaying bounded task output. */
export function sanitizeTerminalOutput(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "")
    .replace(CONTROL_CHARS_RE, "")
    .replace(INLINE_SECRET_RE, "[REDACTED]");
}

function boundedOutput(detail: string | null | undefined, maxLines = 4, maxLineLength = 180): string[] {
  if (!detail) return [];
  return sanitizeTerminalOutput(detail)
    .split("\n")
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
    .slice(-maxLines)
    .map(line => (line.length > maxLineLength ? `${line.slice(0, maxLineLength - 1)}…` : line));
}

export function updateProcesses(
  processes: RunningProcess[],
  sessionId: string,
  event: Extract<Progress, { kind: "activity" }>,
  now: number,
): RunningProcess[] {
  if (event.category !== "command") return processes;
  if (event.completed) return processes.filter(process => !(process.id === event.id && process.sessionId === sessionId));
  if (processes.some(process => process.id === event.id && process.sessionId === sessionId)) return processes;
  return [
    ...processes,
    {
      id: event.id,
      sessionId,
      ...(event.attemptId ? { attemptId: event.attemptId } : {}),
      owner: event.owner ?? "acp_tool",
      command: sanitizeTerminalOutput(event.title.replace(/^Running: /, "")),
      startedAt: now,
    },
  ];
}

function acpStatusFromConnection(connectionState: AcpConnectionState | undefined, turnActive: boolean): LiveTaskStatus {
  switch (connectionState) {
    case "waiting_for_user":
      return "waiting_for_user";
    case "reconnecting":
      return "reconnecting";
    case "stalled":
      return "stalled";
    case "interrupted":
      return "interrupted";
    case "disconnected":
      return "disconnected";
    default:
      return turnActive ? "running" : "unknown";
  }
}

/**
 * Derive session-scoped live tasks using A10-verified ACP capabilities.
 * - Pace-owned shells are tracked by explicit `owner === "pace_shell"`, never string prefixes.
 * - Persisted subagents are only projected while an active turn is actually running on a non-disconnected stream.
 * - Plans remain excluded here so they surface solely in the contextual Tasks dock.
 */
export function buildSessionLiveTasks({
  session,
  processes,
  lines,
  connectionState,
  turnActive = false,
}: {
  session?: Pick<Session, "id" | "threadId" | "acpSessions">;
  processes: readonly RunningProcess[];
  lines: readonly ObservedLine[];
  connectionState?: AcpConnectionState;
  turnActive?: boolean;
}): LiveTaskItem[] {
  if (!session) return [];
  const acpStatus = acpStatusFromConnection(connectionState, turnActive);
  const items: LiveTaskItem[] = [];

  for (const process of processes) {
    if (process.sessionId !== session.id) continue;
    const isPaceShell = process.owner === "pace_shell";
    if (!isPaceShell && !turnActive) continue;
    const detail = lines.find(line => line.sourceId === process.id)?.activity?.detail;
    items.push({
      key: `${session.id}:${process.attemptId ?? "main"}:${process.owner}:${process.id}`,
      id: process.id,
      sessionId: session.id,
      ...(process.attemptId ? { attemptId: process.attemptId } : {}),
      entityKind: isPaceShell ? "pace_shell" : "acp_tool",
      title: sanitizeTerminalOutput(process.command),
      startedAt: process.startedAt,
      status: isPaceShell ? "running" : acpStatus,
      capabilities: {
        canStopTask: isPaceShell,
        canSendInput: false,
      },
      detailLines: boundedOutput(detail),
    });
  }

  const acpHealthyOrRecovering =
    turnActive && connectionState !== "interrupted" && connectionState !== "disconnected";
  const acpState = session.threadId ? session.acpSessions?.[session.threadId] : undefined;
  if (acpState && acpHealthyOrRecovering) {
    for (const [subId, subagent] of Object.entries(acpState.subagents ?? {})) {
      const subStatus = subagent.state?.state;
      if (!subStatus || subStatus === "idle") continue;
      items.push({
        key: `${session.id}:acp_subagent:${subId}`,
        id: subId,
        sessionId: session.id,
        entityKind: "acp_subagent",
        title: sanitizeTerminalOutput(subagent.title ?? `Subagent ${subId}`),
        ...(subagent.startedAt !== undefined ? { startedAt: subagent.startedAt } : {}),
        status: acpStatus,
        capabilities: { canStopTask: false, canSendInput: false },
        detailLines: boundedOutput(subagent.description),
      });
    }
  }

  return items;
}

/**
 * Extract structured agent plan entries cleanly for the contextual Tasks dock.
 * Excludes Pace shell jobs and returns undefined when no meaningful plan items exist.
 */
export function extractPlanTasks(session?: Pick<Session, "threadId" | "acpSessions" | "tasks">): PlanTaskSummary | undefined {
  if (!session) return undefined;
  const acpState = session.threadId ? session.acpSessions?.[session.threadId] : undefined;
  const items: PlanTaskSummary["items"] = [];
  let title = "Tasks";

  if (acpState) {
    const planEntries = [
      ...(acpState.plan?.entries ?? []),
      ...Object.values(acpState.plans ?? {}).flatMap(plan => (plan.type === "items" ? plan.entries : [])),
    ];
    for (const [index, entry] of planEntries.entries()) {
      items.push({
        id: `acp-plan-${index}`,
        text: entry.content,
        status: entry.status,
        priority: entry.priority,
        completed: entry.status === "completed",
      });
    }
  }

  if (!items.length) {
    const stored: Task[] = (session.tasks ?? []).filter(task => task.source === "agent");
    for (const task of stored) {
      items.push({
        id: task.id,
        text: task.text,
        status: task.status ?? (task.completed ? "completed" : "pending"),
        priority: task.priority,
        completed: task.completed,
      });
    }
  }

  if (!items.length) return undefined;
  const doneCount = items.filter(item => item.completed).length;
  return {
    title,
    items,
    doneCount,
    totalCount: items.length,
  };
}
