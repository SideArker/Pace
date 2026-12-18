import { describe, expect, it, vi } from "vitest";
import { CompletionNotifier, historicalCompletionKeys, type TaskCompletionEvent } from "../src/core/completion-events.js";
import { newSession } from "../src/core/sessions.js";

describe("CompletionNotifier", () => {
  it("emits once per verified outcome and deduplicates across reconnect/replay/multiple subscribers", () => {
    const notifier = new CompletionNotifier();
    const a: TaskCompletionEvent[] = [];
    const b: TaskCompletionEvent[] = [];
    const unsub = notifier.subscribe(e => a.push(e));
    notifier.subscribe(e => b.push(e));

    const first = notifier.recordOutcome({
      dedupeKey: "turn:sess-1:attempt-1",
      kind: "turn",
      sessionId: "sess-1",
      attemptId: "attempt-1",
      title: "Fix bug",
      outcome: "success",
      background: true,
    });
    expect(first?.outcome).toBe("success");
    expect(first?.background).toBe(true);

    // Duplicate delivery for same session/attempt is suppressed
    expect(
      notifier.recordOutcome({
        dedupeKey: "turn:sess-1:attempt-1",
        kind: "turn",
        sessionId: "sess-1",
        attemptId: "attempt-1",
        title: "Fix bug",
        outcome: "success",
        background: true,
      }),
    ).toBeUndefined();

    // Unknown or replayed outcomes never emit
    expect(
      notifier.recordOutcome({
        dedupeKey: "turn:sess-1:attempt-2",
        kind: "turn",
        sessionId: "sess-1",
        title: "Interrupted",
        outcome: "unknown",
        background: false,
      }),
    ).toBeUndefined();
    expect(
      notifier.recordOutcome({
        dedupeKey: "turn:sess-1:attempt-3",
        kind: "turn",
        sessionId: "sess-1",
        title: "Old turn",
        outcome: "success",
        background: false,
        replayed: true,
      }),
    ).toBeUndefined();

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    unsub();

    // Independent background job & failure/cancelled outcomes emit distinctly
    const job = notifier.recordOutcome({
      dedupeKey: "job:sess-1:shell-7",
      kind: "background_job",
      sessionId: "sess-1",
      jobId: "shell-7",
      title: "npm test",
      outcome: "cancelled",
      background: false,
    });
    expect(job?.outcome).toBe("cancelled");
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);
  });

  it("isolates listener exceptions and honors seeded historical keys", () => {
    const notifier = new CompletionNotifier();
    notifier.seedKeys(["turn:sess-1:old-attempt"]);
    const ok = vi.fn();
    notifier.subscribe(() => { throw new Error("notify failed"); });
    notifier.subscribe(ok);

    expect(
      notifier.recordOutcome({
        dedupeKey: "turn:sess-1:old-attempt",
        kind: "turn",
        sessionId: "sess-1",
        title: "Old",
        outcome: "failure",
        background: false,
      }),
    ).toBeUndefined();

    expect(
      notifier.recordOutcome({
        dedupeKey: "turn:sess-1:new-attempt",
        kind: "turn",
        sessionId: "sess-1",
        title: "New",
        outcome: "failure",
        background: false,
      })?.outcome,
    ).toBe("failure");
    expect(ok).toHaveBeenCalledOnce();
  });

  it("wires Pace-owned shell jobs into CompletionNotifier cleanly without duplicate emissions", async () => {
    const { createShellRunner } = await import("../src/components/shell-runner.js");
    const notifier = new CompletionNotifier();
    const received: TaskCompletionEvent[] = [];
    notifier.subscribe(event => received.push(event));

    const runShell = createShellRunner({
      project: process.cwd(),
      sessionId: "sess-bg",
      directories: { current: new Map() },
      nextId: { current: 1 },
      shells: { current: new Set() },
      setShellJobs: () => {},
      approvalMode: "full-access",
      requestApproval: async () => true,
      activity: () => {},
      add: () => {},
      onJobComplete: event => notifier.recordOutcome({
        dedupeKey: `${event.sessionId}:job:${event.jobId}`,
        kind: "background_job",
        sessionId: event.sessionId,
        jobId: event.jobId,
        title: event.title,
        outcome: event.outcome,
        background: true,
      }),
    });

    await runShell("echo hello-p06");
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({
      kind: "background_job",
      sessionId: "sess-bg",
      jobId: "shell-1",
      outcome: "success",
      background: true,
    });
  });

  it("seeds only terminal historical completion keys and skips unfinished or active-job sessions", () => {
    const session = newSession(process.cwd(), "manual");
    session.turns = [{ prompt: "Done", result: "OK", at: "t1", attemptIds: ["att-done"] }];
    session.attempts = [
      { id: "att-done", taskId: "task", generation: 0, stage: "main", role: "main", status: "completed", route: session.route, startedAt: "t0", observations: [] },
      { id: "att-fail", taskId: "task", generation: 0, stage: "main", role: "main", status: "failed", route: session.route, startedAt: "t1", observations: [] },
      { id: "att-cancel", taskId: "task", generation: 0, stage: "main", role: "main", status: "cancelled", route: session.route, startedAt: "t2", observations: [] },
      { id: "att-running", taskId: "task", generation: 0, stage: "main", role: "main", status: "running", route: session.route, startedAt: "t3", observations: [] },
      { id: "att-pending", taskId: "task", generation: 0, stage: "main", role: "main", status: "pending", route: session.route, startedAt: "t4", observations: [] },
      { id: "att-wait", taskId: "task", generation: 0, stage: "main", role: "main", status: "awaiting_user", route: session.route, startedAt: "t5", observations: [] },
    ];

    const keys = historicalCompletionKeys(session);
    expect(keys).toContain(`${session.id}:turn:t1`);
    expect(keys).toContain(`${session.id}:attempt:att-done`);
    expect(keys).toContain(`${session.id}:attempt:att-fail`);
    expect(keys).toContain(`${session.id}:attempt:att-cancel`);
    expect(keys).not.toContain(`${session.id}:attempt:att-running`);
    expect(keys).not.toContain(`${session.id}:attempt:att-pending`);
    expect(keys).not.toContain(`${session.id}:attempt:att-wait`);
    expect(historicalCompletionKeys(session, { activeJobSession: true })).toEqual([]);
  });

  it("redacts inline credentials, URL passwords, and ANSI escapes from completion event titles", async () => {
    const { createShellRunner } = await import("../src/components/shell-runner.js");
    const notifier = new CompletionNotifier();
    const received: TaskCompletionEvent[] = [];
    notifier.subscribe(event => received.push(event));

    notifier.recordOutcome({
      dedupeKey: "sess-red:turn:1",
      kind: "turn",
      sessionId: "sess-red",
      title: "\x1b[31mDeploy\x1b[0m Bearer supersecret999 ghp_12345678901234567890 https://alice:pass123@example.com/repo",
      outcome: "success",
      background: true,
    });
    expect(received[0]?.title).not.toContain("supersecret999");
    expect(received[0]?.title).not.toContain("ghp_12345678901234567890");
    expect(received[0]?.title).not.toContain("alice:pass123");
    expect(received[0]?.title).not.toContain("\x1b");
    expect(received[0]?.title).toContain("[REDACTED]");
    expect(received[0]?.title).toContain("[redacted credential]");
    expect(received[0]?.title).toContain("https://[redacted]@example.com/repo");

    const runShell = createShellRunner({
      project: process.cwd(),
      sessionId: "sess-red-shell",
      directories: { current: new Map() },
      nextId: { current: 1 },
      shells: { current: new Set() },
      setShellJobs: () => {},
      approvalMode: "full-access",
      requestApproval: async () => true,
      activity: () => {},
      add: () => {},
      onJobComplete: event => notifier.recordOutcome({
        dedupeKey: `${event.sessionId}:job:${event.jobId}`,
        kind: "background_job",
        sessionId: event.sessionId,
        jobId: event.jobId,
        title: event.title,
        outcome: event.outcome,
        background: true,
      }),
    });

    await runShell("echo ok Bearer tokensecret123 sk-antigravitysecret12");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]?.title).not.toContain("tokensecret123");
    expect(received[1]?.title).not.toContain("sk-antigravitysecret12");
  });
});
