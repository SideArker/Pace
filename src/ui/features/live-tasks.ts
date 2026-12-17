import type { AcpConnectionState } from "../../shared/acp-contracts.js";
import type { Session, Task } from "../../shared/types.js";

export type LiveTaskEntityKind = "acp_tool" | "pace_shell" | "acp_subagent";
export type LiveTaskStatus = "running" | "waiting_for_user" | "stalled" | "reconnecting";

export type LiveTaskCapabilities = {
  /** True only when Pace directly owns the child process (e.g. `!` shell command). */
  canStopTask: boolean;
  /** True only when a verified interactive stdin channel exists (false on pinned v1 ACP adapters). */
  canSendInput: boolean;
};

export type LiveTaskItem = {
  key: string;
  id: string;
  sessionId: string;
  entityKind: LiveTaskEntityKind;
  title: string;
  startedAt: number;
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

type ObservedProcess = { id: string; sessionId: string; command: string; startedAt: number };
type ObservedLine = { sourceId?: string; activity?: { detail?: string } };

function boundedOutput(detail: string | null | undefined, maxLines = 4): string[] {
  if (!detail) return [];
  return detail
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
    .slice(-maxLines);
}

/**
 * Derive session-scoped live tasks using A10-verified ACP capabilities.
 * Plans remain excluded here so they surface solely in the contextual Tasks dock.
 */
export function buildSessionLiveTasks({
  session,
  processes,
  lines,
  connectionState,
}: {
  session?: Pick<Session, "id" | "threadId" | "acpSessions">;
  processes: readonly ObservedProcess[];
  lines: readonly ObservedLine[];
  connectionState?: AcpConnectionState;
}): LiveTaskItem[] {
  if (!session) return [];
  const baseStatus: LiveTaskStatus =
    connectionState === "waiting_for_user"
      ? "waiting_for_user"
      : connectionState === "reconnecting"
        ? "reconnecting"
        : connectionState === "stalled"
          ? "stalled"
          : "running";

  const items: LiveTaskItem[] = [];
  for (const process of processes) {
    if (process.sessionId !== session.id) continue;
    const isPaceShell = process.id.startsWith("shell-");
    const detail = lines.find(line => line.sourceId === process.id)?.activity?.detail;
    items.push({
      key: `${session.id}:${isPaceShell ? "pace_shell" : "acp_tool"}:${process.id}`,
      id: process.id,
      sessionId: session.id,
      entityKind: isPaceShell ? "pace_shell" : "acp_tool",
      title: process.command,
      startedAt: process.startedAt,
      status: isPaceShell ? "running" : baseStatus,
      capabilities: {
        canStopTask: isPaceShell,
        canSendInput: false,
      },
      detailLines: boundedOutput(detail),
    });
  }

  const acpState = session.threadId ? session.acpSessions?.[session.threadId] : undefined;
  if (acpState) {
    for (const [subId, subagent] of Object.entries(acpState.subagents ?? {})) {
      const subStatus = subagent.state?.state;
      if (!subStatus || subStatus === "idle") continue;
      items.push({
        key: `${session.id}:acp_subagent:${subId}`,
        id: subId,
        sessionId: session.id,
        entityKind: "acp_subagent",
        title: subagent.title ?? `Subagent ${subId}`,
        startedAt: Date.now(),
        status: baseStatus,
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
