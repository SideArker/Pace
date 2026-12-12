import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { controlRequest, shapeRequest, stageRequest, type VexRequest } from "../src/core/vex/requests.js";
import { createCachedUsageReader, filterModelsByUsage, usageLimitsForRoute, usagePoolId, usagePoolWindows, type AgentUsage } from "../src/integrations/usage.js";
import { createTurnRunner } from "../src/components/turn-runner.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import type { AgentRunner } from "../src/core/agent.js";
import type { Config } from "../src/shared/types.js";
import { decision } from "./routing-fixture.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const mixedModels: Config["models"] = [
  { agent: "codex", backend: "acp", model: "gpt-6.1-sol", efforts: ["medium", "high"] },
  { agent: "agy", backend: "acp", model: "gemini-4-hydrogen", efforts: ["medium", "high"] },
  { agent: "agy", backend: "acp", model: "claude-opus-5-5", efforts: ["medium", "high"] },
];

const mixedConfig: Config = {
  schemaVersion: 2,
  routingMode: "auto",
  defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" },
  models: mixedModels,
};

function makeProviders({ codexUsed = 94, agyGeminiUsed = 1, agyClaudeUsed = 0, codexResetAt }: {
  codexUsed?: number; agyGeminiUsed?: number; agyClaudeUsed?: number; codexResetAt?: number;
} = {}): AgentUsage[] {
  return [
    {
      agent: "codex",
      limits: {
        windows: [
          { label: "codex 5h limit", usedPercent: codexUsed, windowDurationMins: 300, resetText: "17:56", ...(codexResetAt !== undefined ? { resetsAt: codexResetAt } : {}) },
          { label: "codex Weekly limit", usedPercent: 15, windowDurationMins: 10080, resetText: "19 Dec" },
        ],
      },
    },
    {
      agent: "agy",
      limits: {
        windows: [
          { usedPercent: agyGeminiUsed, windowDurationMins: 300, resetText: "18:00" },
          { usedPercent: 48, windowDurationMins: 10080, resetText: "15 Dec" },
          { group: "Claude", usedPercent: agyClaudeUsed, windowDurationMins: 300 },
          { group: "Claude", usedPercent: 0, windowDurationMins: 10080 },
        ],
      },
    },
  ];
}

it("maps routes to quota pools, isolates missing pools, and excludes exhausted pools unless all are exhausted", () => {
  expect(usagePoolId({ agent: "codex", model: "gpt-6.1-sol" })).toBe("codex:default");
  expect(usagePoolId({ agent: "agy", model: "gemini-4-hydrogen" })).toBe("agy:default");
  expect(usagePoolId({ agent: "agy", model: "claude-opus-5-5" })).toBe("agy:Claude");

  const providers = makeProviders({ codexUsed: 100, agyGeminiUsed: 20, agyClaudeUsed: 80 });
  const filtered = filterModelsByUsage(mixedModels, providers);
  expect(filtered.excludedExhaustedPools).toEqual(["codex:default"]);
  expect(filtered.models.map(item => item.model)).toEqual(["gemini-4-hydrogen", "claude-opus-5-5"]);

  const allExhausted = makeProviders({ codexUsed: 100, agyGeminiUsed: 100, agyClaudeUsed: 100 });
  expect(filterModelsByUsage(mixedModels, allExhausted)).toEqual({ models: mixedModels, excludedExhaustedPools: [] });

  const pastReset = makeProviders({ codexUsed: 100, codexResetAt: Math.floor(Date.now() / 1000) - 60 });
  expect(filterModelsByUsage(mixedModels, pastReset).models).toEqual(mixedModels);

  // Missing Claude group in Agy response must never inherit exhausted Gemini windows
  const geminiOnlyExhausted: AgentUsage[] = [
    { agent: "agy", limits: { windows: [{ usedPercent: 100, windowDurationMins: 300 }] } },
  ];
  expect(usageLimitsForRoute(geminiOnlyExhausted[0]!.limits, { agent: "agy", model: "claude-opus-5-5" })).toBeUndefined();
  expect(usagePoolWindows(geminiOnlyExhausted, { agent: "agy", model: "claude-opus-5-5" })?.windows).toEqual([]);
  const claudePreserved = filterModelsByUsage(mixedModels.filter(m => m.agent === "agy"), geminiOnlyExhausted);
  expect(claudePreserved.excludedExhaustedPools).toEqual(["agy:default"]);
  expect(claudePreserved.models.map(item => item.model)).toEqual(["claude-opus-5-5"]);
});

it("does not send usage percentages or quota fields to Vex requests", () => {
  const session = newSession("/project", "auto");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" };

  const shape = shapeRequest("Fix bug", [], mixedModels);
  const stage = stageRequest("Fix bug", [], mixedModels, "complete");
  const control = controlRequest("Continue", session);

  for (const request of [shape, stage, control]) {
    expect(request.context).not.toHaveProperty("usageQuotas");
    expect(request.context).not.toHaveProperty("currentRouteQuotaPool");
    expect(JSON.stringify(request.context)).not.toContain("quotaPool");
  }
});

it("deduplicates slow probes in createCachedUsageReader and suppresses post-timeout rejections", async () => {
  let rejectProbe!: (error: Error) => void;
  const reader = vi.fn(() => new Promise<AgentUsage[]>((_, reject) => { rejectProbe = reject; }));
  const cached = createCachedUsageReader(60_000, 20, reader);

  // First call hits timeout (returns []), second concurrent call shares the same probe without spawning another
  const first = await cached("/proj");
  expect(first).toEqual([]);
  const second = await cached("/proj");
  expect(second).toEqual([]);
  expect(reader).toHaveBeenCalledTimes(1);

  // Rejecting after timeout must not cause an unhandled rejection, and once settled a new probe can run
  rejectProbe(new Error("probe failed after timeout"));
  await new Promise(resolve => setTimeout(resolve, 10));
  reader.mockResolvedValueOnce(makeProviders({ codexUsed: 10 }));
  expect(await cached("/proj")).toHaveLength(2);
  expect(reader).toHaveBeenCalledTimes(2);
  // Fresh TTL cache returns immediately without invoking reader again
  expect(await cached("/proj")).toHaveLength(2);
  expect(reader).toHaveBeenCalledTimes(2);
});

it("filters exhausted pools locally in Orchestrator and overrides stale exhausted saved routes without exposing usage to Vex", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-usage-routing-"));
  roots.push(root);
  const store = new PaceStore(root);
  const session = newSession(root, "auto");
  const requests: VexRequest[] = [];
  const calls: { agent: string; model?: string; prompt: string }[] = [];

  let currentProviders = makeProviders({ codexUsed: 94, agyGeminiUsed: 1, agyClaudeUsed: 0 });
  const vex = {
    choose: async (request: VexRequest) => {
      requests.push(structuredClone(request));
      if (request.options.some(item => item.id === "reroute")) return decision(request, "continue");
      if (request.options.some(item => item.id === "single")) return decision(request, "single");
      const codexOpt = request.options.find(item => item.description.includes("Codex/"));
      const agyOpt = request.options.find(item => item.description.includes("Agy/gemini-4-hydrogen"));
      return decision(request, (codexOpt ?? agyOpt ?? request.options[0]!).id);
    },
  };
  const runner: AgentRunner = {
    run: async (prompt, _project, route, _thread, progress) => {
      calls.push({ agent: route.agent, model: route.model, prompt });
      await progress({ kind: "thread", text: `${route.agent}-thread` });
      return { result: "ok", completed: true, route, threadId: `${route.agent}-thread` };
    },
  };

  const orchestrator = new Orchestrator(store, runner, vex, async () => currentProviders);

  // Turn 1: Codex has 6% left (not exhausted) -> Codex remains eligible; Vex sees no usageQuotas
  const t1 = await orchestrator.turn("Initial task", session, mixedConfig, () => {});
  expect(t1.route.agent).toBe("codex");
  expect(requests.every(req => !("usageQuotas" in req.context))).toBe(true);

  // Turn 2: Codex hits 100% used (0% left). Even when control says "continue", Pace excludes codex:default locally and routes to Agy with handoff.
  currentProviders = makeProviders({ codexUsed: 100, agyGeminiUsed: 1, agyClaudeUsed: 0 });
  requests.length = 0;
  const systemNotices: string[] = [];
  const loaded = (await store.load(root, session.id))!;
  const t2 = await orchestrator.turn("Finish task", loaded, mixedConfig, event => {
    if (event.kind === "system") systemNotices.push(event.text);
  });
  expect(t2.route.agent).toBe("agy");
  expect(t2.route.model).toBe("gemini-4-hydrogen");
  expect(requests.at(-1)?.options.every(option => !option.description.includes("Codex/"))).toBe(true);
  expect(requests.every(req => !("usageQuotas" in req.context))).toBe(true);
  expect(systemNotices.some(text => text.includes("Quota exhausted for codex:default"))).toBe(true);
  expect(calls.at(-1)?.prompt).toContain("Pace task handoff");
});

it("excludes exhausted pools locally from scout stage routing in runPlanningStage", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-usage-scout-"));
  roots.push(root);
  const store = new PaceStore(root);
  const session = newSession(root, "auto");
  const requests: VexRequest[] = [];
  const providers = makeProviders({ codexUsed: 100, agyGeminiUsed: 5, agyClaudeUsed: 10 });
  const orchestrator = new Orchestrator(
    store,
    {
      run: async (_p, _cwd, route, _thread, _progress, _sig, mode) => ({
        result: mode === "side" ? JSON.stringify({ summary: "Checked", findings: [], nextSteps: [], checks: [], risks: [] }) : "done",
        completed: true,
        route,
      }),
    },
    {
      choose: async req => {
        requests.push(structuredClone(req));
        if (req.options.some(o => o.id === "scout")) return decision(req, "scout");
        return decision(req, req.options[0]!.id);
      },
    },
    async () => providers,
  );
  const outcome = await orchestrator.turn("Inspect codebase and implement", session, mixedConfig, () => {});
  expect(outcome.stages.map(stage => stage.route.agent)).toEqual(["agy", "agy"]);
  const scoutReq = requests.find(req => req.context.stageObjective === "Read-only repository scout");
  expect(scoutReq?.options.every(option => !option.description.includes("Codex/"))).toBe(true);
  expect(scoutReq?.context).not.toHaveProperty("usageQuotas");
});

it("does not block turns if reading usage fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-usage-error-"));
  roots.push(root);
  const store = new PaceStore(root);
  const session = newSession(root, "auto");
  const orchestrator = new Orchestrator(
    store,
    { run: async (_p, _cwd, route) => ({ result: "ok", completed: true, route }) },
    { choose: async req => decision(req, req.options.some(o => o.id === "single") ? "single" : req.options[0]!.id) },
    async () => { throw new Error("usage probe crashed"); },
  );
  const outcome = await orchestrator.turn("Work", session, mixedConfig, () => {});
  expect(outcome.result).toBe("ok");
});

it("scopes usage-limit retry timing to the active Agy pool in turn-runner", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-agy-retry-"));
  roots.push(root);
  const session = newSession(root, "manual");
  session.route = { agent: "agy", backend: "acp", model: "gemini-4-hydrogen", effort: "high" };
  const config: Config = { ...mixedConfig, routingMode: "manual", defaultRoute: session.route };
  const geminiResetSec = Math.floor(Date.now() / 1000) + 1800;
  const claudeResetSec = Math.floor(Date.now() / 1000) + 7200;
  const agyLimits = {
    windows: [
      { usedPercent: 100, windowDurationMins: 300, resetsAt: geminiResetSec },
      { group: "Claude", usedPercent: 100, windowDurationMins: 300, resetsAt: claudeResetSec },
    ],
  };
  expect(usageLimitsForRoute(agyLimits, session.route)?.windows?.map(w => w.resetsAt)).toEqual([geminiResetSec]);

  const statuses: string[] = [];
  const readLimits = vi.fn(async (agent?: string) => agent === "agy" ? agyLimits : undefined);
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId: { current: session.id }, jobs: { current: new Map() }, sessionLines: { current: new Map() },
    promptQueue: { current: new PromptQueue() }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() },
    pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() },
    runner: { run: async () => { throw new Error("Quota limit exceeded"); } },
    orchestrator: new Orchestrator(new PaceStore(root), { run: async () => { throw new Error("Quota limit exceeded"); } }),
    store: new PaceStore(root), rememberSession: () => {}, onTurnStart: () => {}, setRunningIds: () => {},
    addFor: () => {}, activityFor: () => {}, recordThoughtUsage: () => {}, resetThoughtUsage: () => {}, getTurnActivities: () => [],
    setStatusFor: (_id, status) => statuses.push(status), showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {},
    setSession: () => {}, setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {},
    setLiveUsage: () => {}, getConfig: () => config, readLimits,
  });

  await runTurn("Run on Agy", session, config);
  expect(readLimits).toHaveBeenCalledWith("agy", root);
  expect(session.deferredTurn?.reason).toBe("usage");
  expect(Date.parse(session.deferredTurn!.retryAt)).toBe((geminiResetSec + 5) * 1000);
  expect(statuses.at(-1)).toBe("Waiting for Agy usage reset");
});
