import { describe, expect, it } from "vitest";
import { buildSessionLiveTasks, extractPlanTasks, sanitizeTerminalOutput, updateProcesses, type RunningProcess } from "../src/ui/features/live-tasks.js";
import { applyAcpState, mergeAcpState, newAcpState } from "../src/integrations/acp-state.js";
import { createTranscriptActions } from "../src/components/app/transcript-actions.js";
import { createShellRunner, type RunningShell } from "../src/components/shell-runner.js";
import type { Line } from "../src/components/Transcript.js";
import type { Session } from "../src/shared/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaceStore } from "../src/core/sessions.js";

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
  it("uses the transcript source index for current process details instead of rescanning published history", () => {
    const process: RunningProcess = { id: "tool-1", sessionId: "sess-a", owner: "pace_shell", command: "sleep 1", startedAt: 1 };
    const currentLine = { sourceId: "tool-1", activity: { detail: "latest output" } };
    const lines = [] as { sourceId?: string; activity?: { detail?: string } }[];
    Object.defineProperty(lines, "find", { value: () => { throw new Error("published history scan"); } });
    const tasks = buildSessionLiveTasks({
      session: sessionFixture(),
      processes: [process],
      lines,
      lineSourceIndex: { lines: [currentLine], indexes: new Map([["tool-1", 0]]) },
    });
    expect(tasks[0]?.detailLines).toEqual(["latest output"]);
  });

  it("scopes processes per session/attempt/owner without string-prefix heuristics and maps interrupted/disconnected honestly", () => {
    const sessionA = sessionFixture({ id: "sess-a" });
    const processes: RunningProcess[] = [
      { id: "shell-named-acp", sessionId: "sess-a", attemptId: "att-1", owner: "acp_tool", command: "npm test", startedAt: 1000 },
      { id: "job-custom-id", sessionId: "sess-a", owner: "pace_shell", command: "Bash: sleep 10", startedAt: 2000 },
      { id: "turn-2-exec-1", sessionId: "sess-b", owner: "acp_tool", command: "other-session-cmd", startedAt: 3000 },
    ];
    const lines = [
      { sourceId: "shell-named-acp", activity: { detail: "\x1b[31mline1\x1b[0m\nBearer secret123456789\nline3\nline4\nline5" } },
      { sourceId: "job-custom-id", activity: { detail: "\x1b]0;title\x07running shell token=abc12345" } },
    ];

    const interrupted = buildSessionLiveTasks({
      session: sessionA,
      processes,
      lines,
      connectionState: "interrupted",
      turnActive: true,
    });
    expect(interrupted).toHaveLength(2);
    expect(interrupted[0]).toMatchObject({
      key: "sess-a:att-1:acp_tool:shell-named-acp",
      entityKind: "acp_tool",
      status: "interrupted",
      startedAt: 1000,
      capabilities: { canStopTask: false, canSendInput: false },
      detailLines: ["[REDACTED]", "line3", "line4", "line5"],
    });
    expect(interrupted[1]).toMatchObject({
      key: "sess-a:main:pace_shell:job-custom-id",
      entityKind: "pace_shell",
      status: "running",
      capabilities: { canStopTask: true, canSendInput: false },
      detailLines: ["running shell [REDACTED]"],
    });

    const disconnected = buildSessionLiveTasks({
      session: sessionA,
      processes,
      lines,
      connectionState: "disconnected",
      turnActive: true,
    });
    expect(disconnected[0]?.status).toBe("disconnected");

    const waiting = buildSessionLiveTasks({
      session: sessionFixture({
        id: "sess-a",
        threadId: "t-wait",
        acpSessions: {
          "t-wait": {
            compactions: {},
            messages: {},
            cursors: {},
            subagents: {
              sub1: { sessionUpdate: "subagent_update", sessionId: "sub1", title: "Subagent W", state: { state: "working" }, startedAt: 2500 } as never,
            },
          },
        },
      }),
      processes,
      lines,
      connectionState: "waiting_for_user",
      turnActive: true,
    });
    expect(waiting.find(item => item.id === "shell-named-acp")?.status).toBe("unknown");
    expect(waiting.find(item => item.id === "sub1")?.status).toBe("unknown");
    expect(waiting.find(item => item.id === "job-custom-id")?.status).toBe("running");

    expect(sanitizeTerminalOutput("curl -u user https://bob:secretpass@example.com ghp_12345678901234567890")).toBe(
      "curl -u user https://[redacted]@example.com [redacted credential]",
    );
  });

  it("hides persisted subagents when idle/reloaded or interrupted and preserves real startedAt timestamps", () => {
    const acp = newAcpState();
    applyAcpState(acp, { sessionUpdate: "subagent_update", sessionId: "sub1", title: "Worker A", state: { state: "working" } } as never);
    const firstStartedAt = acp.subagents.sub1?.startedAt;
    expect(typeof firstStartedAt).toBe("number");

    const merged = mergeAcpState(acp, {
      ...newAcpState(),
      subagents: { sub1: { sessionUpdate: "subagent_update", sessionId: "sub1", title: "Worker A updated", state: { state: "working" } } as never },
    });
    expect(merged.subagents.sub1?.startedAt).toBe(firstStartedAt);

    const session = sessionFixture({
      threadId: "t1",
      acpSessions: {
        t1: {
          ...merged,
          plan: {
            sessionUpdate: "plan",
            entries: [
              { content: "Audit ACP", status: "completed", priority: "high" },
              { content: "Implement dock", status: "in_progress", priority: "high" },
            ],
          },
        },
      },
    });

    expect(buildSessionLiveTasks({ session, processes: [], lines: [], turnActive: false })).toEqual([]);
    expect(buildSessionLiveTasks({ session, processes: [], lines: [], turnActive: true, connectionState: "interrupted" })).toEqual([]);

    const active = buildSessionLiveTasks({ session, processes: [], lines: [], turnActive: true, connectionState: "connected" });
    expect(active).toHaveLength(1);
    expect(active[0]?.startedAt).toBe(firstStartedAt);
    expect(active[0]?.capabilities).toEqual({ canStopTask: false, canSendInput: false });

    const plan = extractPlanTasks(session);
    expect(plan).toMatchObject({ title: "Tasks", doneCount: 1, totalCount: 2 });
    expect(extractPlanTasks(sessionFixture())).toBeUndefined();
    expect(sanitizeTerminalOutput("\x1b[32mOK\x1b[0m\x1b]2;evil\x07")).toBe("OK");
  });

  it("wires shell-runner producer through transcript-actions into live tasks and isolates per-job stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pace-live-shells-"));
    try {
      const store = new PaceStore(dir);
      const nextId = { current: 1 };
      const linesMap = new Map<string, Line[]>();
      let processes: RunningProcess[] = [];
      const setProcesses = (updater: React.SetStateAction<RunningProcess[]>) => {
        processes = typeof updater === "function" ? updater(processes) : updater;
      };
      const transcript = createTranscriptActions({
        store,
        nextId,
        activeSessionId: { current: "sess-a" },
        sessionLines: { current: linesMap },
        preSessionLines: { current: [] },
        lastReasoningTokens: { current: new Map() },
        setLines: () => {},
        setProcesses,
      });

      const shells = new Set<RunningShell>();
      const completed: { jobId: string; outcome: string }[] = [];
      const runShell = createShellRunner({
        project: dir,
        sessionId: "sess-a",
        directories: { current: new Map() },
        nextId,
        shells: { current: shells },
        setShellJobs: () => {},
        approvalMode: "full-access",
        requestApproval: async () => true,
        activity: (ev, sid) => transcript.activityFor(sid ?? "sess-a", ev),
        add: () => {},
        onJobComplete: ev => completed.push({ jobId: ev.jobId, outcome: ev.outcome }),
      });

      await runShell("sleep 5");
      await runShell("sleep 0.25 && echo keep-running");

      const live = buildSessionLiveTasks({
        session: sessionFixture({ id: "sess-a" }),
        processes,
        lines: linesMap.get("sess-a") ?? [],
        turnActive: false,
      });
      expect(live).toHaveLength(2);
      expect(live.every(item => item.entityKind === "pace_shell" && item.capabilities.canStopTask)).toBe(true);

      const shellA = [...shells].find(s => s.command === "sleep 5")!;
      const shellB = [...shells].find(s => s.command.includes("keep-running"))!;
      expect(shellA).toBeTruthy();
      expect(shellB).toBeTruthy();
      expect(shellA.kill()).toBe(true);

      await new Promise(resolve => setTimeout(resolve, 600));
      expect(completed.find(c => c.jobId === shellA.id)?.outcome).toBe("cancelled");
      expect(completed.find(c => c.jobId === shellB.id)?.outcome).toBe("success");
      expect(processes).toEqual([]);
      expect(updateProcesses([], "sess-a", { kind: "activity", id: "x", category: "command", title: "Running: echo hi", owner: "pace_shell", completed: false }, 10)[0]?.owner).toBe("pace_shell");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
