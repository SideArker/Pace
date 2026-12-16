import { describe, expect, it, vi } from "vitest";
import { planningPrompt, loadPlanningInstructions, executePlanPrompt, verifyPlanPrompt } from "../src/core/orchestrator-helpers.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTheme, GlobalColors } from "../src/shared/colors.js";
import { newSession } from "../src/core/session-model.js";
import { PaceStore } from "../src/core/sessions.js";
import { createPlanningActions } from "../src/components/app/planning-actions.js";
import type { Config, Session } from "../src/shared/types.js";

describe("Planning helpers and theme", () => {
  it("provides planning theme palette", () => {
    const defaultTheme = getTheme("normal");
    expect(defaultTheme.primary).toBe(GlobalColors.default.primary);

    const planningTheme = getTheme("planning");
    expect(planningTheme.primary).toBe(GlobalColors.planningAccent.primary);
    expect(planningTheme.accent).toBe(GlobalColors.planningAccent.accent);
    expect(planningTheme.border).toBe(GlobalColors.default.border);
    expect(getTheme("planning", "ocean").border).toBe(getTheme("normal", "ocean").border);
  });

  it("creates planning session with kind property", () => {
    const session = newSession("/test/project", "auto", "planning");
    expect(session.kind).toBe("planning");
    expect(session.turns).toEqual([]);
  });

  it("toggles an existing planning conversation back to normal workspace mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "pace-planning-toggle-"));
    try {
      const store = new PaceStore(root);
      const project = join(root, "project");
      const session = newSession(project, "auto", "planning");
      session.title = "Existing plan";
      session.threadId = "restricted-plan-thread";
      session.threadTurnCount = 4;
      session.turns.push({ prompt: "Plan feature", result: "Drafted plan", at: "2026-11-01" });
      session.activeTask = { originalRequest: "Plan feature", instructions: [], workflow: {
        version: 1, generation: 2, shape: "plan", stage: "plan", status: "completed",
        mainRoute: { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" }, mainThreadId: "restricted-plan-thread",
        scoutHandoff: "scout summary", source: "vex",
      } };
      let updated: Session | undefined;
      const add = vi.fn();
      const actions = createPlanningActions({
        session, config: {} as Config, store, project,
        thisPaceIds: { current: new Set<string>() }, switchingSession: { current: false },
        activeSessionId: { current: session.id }, sessionDrafts: { current: new Map<string, string>() },
        sessionLines: { current: new Map() }, runTurnRef: { current: undefined }, jobs: { current: new Map() },
        promptQueue: { current: {} as never }, onClear: vi.fn(),
        rememberSession: vi.fn(), showFreshSession: vi.fn(), add,
        setSession: value => { updated = typeof value === "function" ? value(session) : value; },
        setLines: vi.fn(), setQueueVersion: vi.fn(),
      });
      await actions.startOrTogglePlanning();
      expect(updated).toMatchObject({ kind: undefined, threadId: undefined, threadTurnCount: undefined, turns: [{ prompt: "Plan feature" }] });
      expect(updated?.activeTask?.workflow).toMatchObject({ generation: 3, shape: "single", stage: "final", status: "pending" });
      expect(updated?.activeTask?.workflow?.mainRoute).toBeUndefined();
      expect(updated?.activeTask?.workflow?.scoutHandoff).toBeUndefined();
      expect(add).toHaveBeenCalledWith("info", expect.stringContaining("Planning mode disabled"));
      const saved = await store.load(project, session.id);
      expect(saved?.kind).toBeUndefined();
      expect(saved?.threadId).toBeUndefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("switches an existing conversation into planning mode without losing its history", async () => {
    const root = await mkdtemp(join(tmpdir(), "pace-planning-enable-"));
    try {
      const store = new PaceStore(root);
      const project = join(root, "project");
      const session = newSession(project, "auto");
      session.title = "Existing conversation";
      session.threadId = "workspace-thread";
      session.threadTurnCount = 3;
      session.turns.push({ prompt: "Original request", result: "Previous answer", at: "2026-11-01" });
      session.activeTask = { originalRequest: "Original request", instructions: [], workflow: {
        version: 1, generation: 1, shape: "single", stage: "final", status: "completed",
        mainRoute: { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" }, mainThreadId: "workspace-thread",
        source: "vex",
      } };
      let updated: Session | undefined;
      const actions = createPlanningActions({
        session, config: {} as Config, store, project,
        thisPaceIds: { current: new Set<string>() }, switchingSession: { current: false },
        activeSessionId: { current: session.id }, sessionDrafts: { current: new Map<string, string>() },
        sessionLines: { current: new Map() }, runTurnRef: { current: undefined }, jobs: { current: new Map() },
        promptQueue: { current: {} as never }, onClear: vi.fn(),
        rememberSession: vi.fn(), showFreshSession: vi.fn(), add: vi.fn(),
        setSession: value => { updated = typeof value === "function" ? value(session) : value; },
        setLines: vi.fn(), setQueueVersion: vi.fn(),
      });

      await actions.startOrTogglePlanning();

      expect(updated).toMatchObject({
        id: session.id, kind: "planning", threadId: undefined, threadTurnCount: undefined,
        title: "Existing conversation", turns: [{ prompt: "Original request", result: "Previous answer" }],
      });
      expect(updated?.activeTask?.workflow).toMatchObject({ generation: 2, shape: "plan", stage: "plan", status: "pending" });
      expect(updated?.activeTask?.workflow?.mainRoute).toBeUndefined();
      expect(updated?.activeTask?.workflow?.mainThreadId).toBeUndefined();
      const saved = await store.load(project, session.id);
      expect(saved?.kind).toBe("planning");
      expect(saved?.threadId).toBeUndefined();
      expect(saved?.turns).toMatchObject([{ prompt: "Original request" }]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("formats planning prompt with artifact scope and existing plan", () => {
    const prompt = planningPrompt("Add user authentication", "/project", "/artifacts/plan.md", "# Existing plan", "custom guidance");
    expect(prompt).toContain("Add user authentication");
    expect(prompt).toContain("Only /artifacts is writable");
    expect(prompt).toContain("# Existing plan");
    expect(prompt).toContain("custom guidance");
    expect(prompt).toContain("Answer questions directly in chat");
    expect(prompt).toContain("use a filesystem tool to create or edit that exact Markdown file");
    expect(prompt).toContain("Pace shows your reply unchanged");
  });

  it("seeds instructions once and reloads user edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "pace-planning-instructions-"));
    const file = join(root, "planning-instructions.md");
    try {
      expect(await loadPlanningInstructions(file)).toContain("fresh agent");
      expect(await readFile(file, "utf8")).toContain("Proposed Changes");
      await writeFile(file, "My custom instructions\n");
      expect(await loadPlanningInstructions(file)).toBe("My custom instructions");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("formats execution prompt with explore then implement phases", () => {
    const plan = "1. Add User model\n2. Add Auth controller";
    const prompt = executePlanPrompt(plan);
    expect(prompt).toContain("PHASE 1 (EXPLORE & GROUND)");
    expect(prompt).toContain("PHASE 2 (IMPLEMENT & VERIFY)");
    expect(prompt).toContain("cannot access that conversation");
    expect(prompt).toContain("acceptance criteria");
    expect(prompt).toContain(plan);
  });

  it("formats verification prompt with review instructions", () => {
    const plan = "Draft plan";
    const prompt = verifyPlanPrompt(plan, "User goal", "Check migration risks");
    expect(prompt).toContain("User goal");
    expect(prompt).toContain("Check migration risks");
    expect(prompt).toContain("Draft plan");
    expect(prompt).toContain("Work read-only; do not implement or edit code");
    expect(prompt).toContain("Do not edit or save the plan");
  });
  it("reads an existing plan file or returns undefined", async () => {
    const { tryReadPlanFile } = await import("../src/core/orchestrator-helpers.js");
    const result = tryReadPlanFile("package.json", process.cwd());
    expect(result).toBeDefined();
    expect(result?.content).toContain("pace");

    const missing = tryReadPlanFile("non-existent-plan-file-12345.md", process.cwd());
    expect(missing).toBeUndefined();
  });
});
