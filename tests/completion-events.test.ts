import { describe, expect, it, vi } from "vitest";
import { CompletionNotifier, type TaskCompletionEvent } from "../src/core/completion-events.js";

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
});
