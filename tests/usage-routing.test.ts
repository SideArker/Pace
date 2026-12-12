import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { controlRequest, shapeRequest, stageRequest, type VexRequest } from "../src/core/vex/requests.js";
import { projectVexRequest } from "../src/core/vex/context.js";
import { filterModelsByUsage, summarizeUsageForVex, usageLimitsForRoute, usagePoolId, type AgentUsage } from "../src/integrations/usage.js";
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

it("maps routes to quota pools, summarizes pool status, and excludes exhausted pools unless all are exhausted", () => {
  expect(usagePoolId({ agent: "codex", model: "gpt-6.1-sol" })).toBe("codex:default");
  expect(usagePoolId({ agent: "agy", model: "gemini-4-hydrogen" })).toBe("agy:default");
  expect(usagePoolId({ agent: "agy", model: "claude-opus-5-5" })).toBe("agy:Claude");

  const providers = makeProviders({ codexUsed: 100, agyGeminiUsed: 20, agyClaudeUsed: 80 });
  const summary = summarizeUsageForVex(providers);
  expect(summary).toEqual([
    expect.objectContaining({ pool: "codex:default", status: "exhausted" }),
    expect.objectContaining({ pool: "agy:default", status: "ok" }),
    expect.objectContaining({ pool: "agy:Claude", status: "low" }),
  ]);

  const filtered = filterModelsByUsage(mixedModels, providers);
  expect(filtered.excludedExhaustedPools).toEqual(["codex:default"]);
  expect(filtered.models.map(item => item.model)).toEqual(["gemini-4-hydrogen", "claude-opus-5-5"]);

  const allExhausted = makeProviders({ codexUsed: 100, agyGeminiUsed: 100, agyClaudeUsed: 100 });
  expect(filterModelsByUsage(mixedModels, allExhausted)).toEqual({ models: mixedModels, excludedExhaustedPools: [] });

  const pastReset = makeProviders({ codexUsed: 100, codexResetAt: Math.floor(Date.now() / 1000) - 60 });
  expect(filterModelsByUsage(mixedModels, pastReset).models).toEqual(mixedModels);
});

it("includes usageQuotas and quotaPool in shape, stage, and control Vex requests within budget", () => {
  const providers = makeProviders({ codexUsed: 94, agyGeminiUsed: 1, agyClaudeUsed: 0 });
  const session = newSession("/project", "auto");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" };

  const shape = shapeRequest("Fix bug", [], mixedModels, undefined, undefined, providers);
  const stage = stageRequest("Fix bug", [], mixedModels, "complete", undefined, mixedModels, undefined, undefined, providers);
  const control = controlRequest("Continue", session, undefined, providers);

  expect(shape.context.usageQuotas).toHaveLength(3);
  expect((stage.context.availableModels as { id: string; quotaPool?: string }[]).map(item => [item.id, item.quotaPool])).toEqual([
    ["gpt-6.1-sol", "codex:default"],
    ["gemini-4-hydrogen", "agy:default"],
    ["claude-opus-5-5", "agy:Claude"],
  ]);
  expect(control.context.currentRouteQuotaPool).toBe("codex:default");
  expect(control.context.usageQuotas).toEqual(stage.context.usageQuotas);
  expect(projectVexRequest(stage).projection.truncated).toBe(false);
});

it("excludes exhausted pools in Orchestrator, overrides stale exhausted saved routes, and supports usage-driven reroute and /btw", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-usage-routing-"));
  roots.push(root);
  const store = new PaceStore(root);
  const session = newSession(root, "auto");
  const requests: VexRequest[] = [];
  const calls: { agent: string; model?: string; prompt: string }[] = [];

  let currentProviders = makeProviders({ codexUsed: 94, agyGeminiUsed: 1, agyClaudeUsed: 0 });
  let controlChoice = "continue";

  const vex = {
    choose: async (request: VexRequest) => {
      requests.push(structuredClone(request));
      if (request.options.some(item => item.id === "reroute")) return decision(request, controlChoice);
      if (request.options.some(item => item.id === "single")) return decision(request, "single");
      const codexOpt = request.options.find(item => item.description.includes("Codex/"));
      const agyOpt = request.options.find(item => item.description.includes("Agy/gemini-4-hydrogen"));
      const preferAgy = controlChoice === "reroute" && agyOpt;
      return decision(request, (preferAgy ? agyOpt : (codexOpt ?? agyOpt ?? request.options[0]!)).id);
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

  // Turn 1: Codex has 6% left (not exhausted), Vex chooses Codex; usageQuotas is visible in requests
  const t1 = await orchestrator.turn("Initial task", session, mixedConfig, () => {});
  expect(t1.route.agent).toBe("codex");
  expect(requests[0]?.context.usageQuotas).toBeDefined();

  // Turn 2: Codex is still low (6% left), Vex control picks reroute and stage moves to Agy with public handoff
  controlChoice = "reroute";
  requests.length = 0;
  const loaded = (await store.load(root, session.id))!;
  const t2 = await orchestrator.turn("Continue on healthier quota", loaded, mixedConfig, () => {});
  expect(requests[0]?.context.currentRouteQuotaPool).toBe("codex:default");
  expect(requests.some(req => req.context.stageObjective)).toBe(true);
  expect(t2.route.agent).toBe("agy");
  expect(t2.route.model).toBe("gemini-4-hydrogen");
  expect(calls.at(-1)?.prompt).toContain("Pace task handoff");

  // Turn 3: Switch back to a Codex saved route, then Codex hits 100% used (0% left).
  // Even if control says "continue", Pace excludes codex:default and switches to Agy!
  const loadedForExhausted = (await store.load(root, session.id))!;
  loadedForExhausted.route = { agent: "codex", backend: "acp", model: "gpt-6.1-sol", effort: "high" };
  loadedForExhausted.activeTask!.workflow!.mainRoute = { ...loadedForExhausted.route };
  await store.saveChanges(loadedForExhausted);
  currentProviders = makeProviders({ codexUsed: 100, agyGeminiUsed: 1, agyClaudeUsed: 0 });
  controlChoice = "continue";
  requests.length = 0;
  const systemNotices: string[] = [];
  const loaded2 = (await store.load(root, session.id))!;
  const t3 = await orchestrator.turn("Finish task", loaded2, mixedConfig, event => {
    if (event.kind === "system") systemNotices.push(event.text);
  });
  expect(t3.route.agent).toBe("agy");
  expect(t3.route.model).toBe("gemini-4-hydrogen");
  expect(requests.at(-1)?.options.every(option => !option.description.includes("Codex/"))).toBe(true);
  expect(systemNotices.some(text => text.includes("Quota exhausted for codex:default"))).toBe(true);

  // /btw also excludes exhausted Codex pool
  requests.length = 0;
  const aside = await orchestrator.aside("Quick question", loaded2, mixedConfig, () => {});
  expect(aside.route.agent).toBe("agy");
  expect(requests[0]?.options.every(option => !option.description.includes("Codex/"))).toBe(true);
});

it("excludes exhausted pools from scout stage routing in runPlanningStage", async () => {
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
  expect(scoutReq?.context.usageQuotas).toHaveLength(3);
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
    setLiveUsage: () => {}, getConfig: () => config, readLimits: async agent => agent === "agy" ? agyLimits : undefined,
  });

  await runTurn("Run on Agy", session, config);
  expect(session.deferredTurn?.reason).toBe("usage");
  expect(Date.parse(session.deferredTurn!.retryAt)).toBe((geminiResetSec + 5) * 1000);
  expect(statuses.at(-1)).toBe("Waiting for Agy usage reset");
});
