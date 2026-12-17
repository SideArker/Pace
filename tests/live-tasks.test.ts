import { describe, expect, it } from "vitest";
import { buildSessionLiveTasks, extractPlanTasks } from "../src/ui/features/live-tasks.js";
import type { Session } from "../src/shared/types.js";

function sessionFixture(overrides: Partial<Session> = {}): Session {
  return {
    schemaVersion: 2,
    id: "sess-a",
    projectPath: "/tmp/proj",
    createdAt: "2026-12-17T00:00:00Z",
    updatedAt: "2026-12-17T00:00:00Z",
    kind: "chat",
    route: { agent: "codex", backend: "acp", model: "gpt-6.1-sol" },
    routingMode: "manual",
    turns: [],
    ...overrides,
  };
}

describe("A10-verified live task projection", () => {
  it("scopes processes per session and separates Pace-owned stoppable shells from read-only ACP commands", () => {
    const sessionA = sessionFixture({ id: "sess-a" });
    const processes = [
      { id: "turn-1-exec-1", sessionId: "sess-a", command: "npm test", startedAt: 1000 },
      { id: "shell-1", sessionId: "sess-a", command: "Bash: sleep 10", startedAt: 2000 },
      { id: "turn-2-exec-1", sessionId: "sess-b", command: "other-session-cmd", startedAt: 3000 },
    ];
    const lines = [
      { sourceId: "turn-1-exec-1", activity: { detail: "line1\nline2\nline3\nline4\nline5" } },
      { sourceId: "shell-1", activity: { detail: "running shell" } },
    ];

    const tasks = buildSessionLiveTasks({
      session: sessionA,
      processes,
      lines,
      connectionState: "stalled",
    });

    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({
      key: "sess-a:acp_tool:turn-1-exec-1",
      entityKind: "acp_tool",
      status: "stalled",
      capabilities: { canStopTask: false, canSendInput: false },
      detailLines: ["line2", "line3", "line4", "line5"],
    });
    expect(tasks[1]).toMatchObject({
      key: "sess-a:pace_shell:shell-1",
      entityKind: "pace_shell",
      status: "running",
      capabilities: { canStopTask: true, canSendInput: false },
    });
  });

  it("extracts ACP plans for the contextual Tasks dock without mixing them into live jobs", () => {
    const session = sessionFixture({
      threadId: "t1",
      acpSessions: {
        t1: {
          plan: {
            sessionUpdate: "plan",
            entries: [
              { content: "Audit ACP", status: "completed", priority: "high" },
              { content: "Implement dock", status: "in_progress", priority: "high" },
            ],
          },
          compactions: {},
          subagents: {
            sub1: { sessionId: "sub1", title: "Worker A", state: { state: "working" } },
            subIdle: { sessionId: "subIdle", title: "Finished B", state: { state: "idle" } },
          },
          messages: {},
          cursors: {},
        },
      },
    });

    const live = buildSessionLiveTasks({ session, processes: [], lines: [] });
    expect(live.map(item => item.id)).toEqual(["sub1"]);
    expect(live[0]?.capabilities).toEqual({ canStopTask: false, canSendInput: false });

    const plan = extractPlanTasks(session);
    expect(plan).toEqual({
      title: "Tasks",
      doneCount: 1,
      totalCount: 2,
      items: [
        { id: "acp-plan-0", text: "Audit ACP", status: "completed", priority: "high", completed: true },
        { id: "acp-plan-1", text: "Implement dock", status: "in_progress", priority: "high", completed: false },
      ],
    });

    expect(extractPlanTasks(sessionFixture())).toBeUndefined();
  });
});
