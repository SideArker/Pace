import { expect, it, vi } from "vitest";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Progress } from "../src/core/agent.js";

it("suppresses repeated routine authenticated status notices while surfacing unauthenticated and recovery transitions", async () => {
  const statuses: string[] = [];
  let emitAuth!: (progress: Progress) => void;
  const session = newSession("/tmp/auth-test", "manual");
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 },
    activeSessionId: { current: session.id },
    jobs: { current: new Map() },
    promptQueue: { current: new PromptQueue() },
    titleAborts: { current: new Map() },
    pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() },
    unreadCompletions: { current: new Set() },
    sessionLines: { current: new Map([[session.id, []]]) },
    runner: { run: vi.fn(), close: vi.fn() } as never,
    orchestrator: {
      turn: vi.fn(async (_text, s, _cfg, onProgress) => {
        emitAuth = onProgress;
        onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }], agent: "codex" });
        onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }], agent: "codex" });
        onProgress({ kind: "auth", state: "unauthenticated", accounts: [], agent: "codex" });
        onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }], agent: "codex" });
        onProgress({ kind: "auth", state: "authenticated", accounts: [{ label: "Plus", active: true }], agent: "codex" });
        return { session: s, result: "ok", route: s.route, note: "", stages: [], artifacts: [], durationMs: 1 };
      }),
    } as never,
    store: {
      saveChanges: vi.fn(async () => {}),
      update: vi.fn(async (_s, fn) => { fn(session); return session; }),
      refreshQueue: vi.fn(),
    } as unknown as PaceStore,
    rememberSession: () => {},
    onTurnStart: () => {},
    setRunningIds: () => {},
    addFor: () => {},
    activityFor: () => {},
    recordThoughtUsage: () => {},
    resetThoughtUsage: () => {},
    getTurnActivities: () => [],
    setStatusFor: (_id, value) => { statuses.push(value); },
    showApproval: () => {},
    showQuestion: () => {},
    dismissQuestion: () => {},
    setSession: () => {},
    setVexState: () => {},
    refreshUsage: () => {},
    setQueueVersion: () => {},
    setProcesses: () => {},
    setLiveUsage: () => {},
    getConfig: () => structuredClone(DEFAULT_CONFIG),
  });

  await runTurn("hello", session, structuredClone(DEFAULT_CONFIG));
  expect(emitAuth).toBeTypeOf("function");
  const authStatuses = statuses.filter(status => status.startsWith("Agent authentication:"));
  expect(authStatuses).toEqual([
    "Agent authentication: unauthenticated",
    "Agent authentication: authenticated — Plus (active)",
  ]);
});
