import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/shared/config.js';
import { PaceStore, newSession } from '../src/core/sessions.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { AgentRuntime } from '../src/integrations/agent-runtime.js';
import { VexRouter } from '../src/core/vex/client.js';
import { stageRequest } from '../src/core/vex/requests.js';
import { chosenRoute } from '../src/core/routing/router.js';
import { redactTrace } from '../src/core/prompt-trace.js';
import type { Route, Session } from '../src/shared/types.js';
import type { Progress } from '../src/core/agent.js';

// The opt-in is separate from selecting a suite: no accidental provider transfer.
if (!process.argv.includes('--allow-synthetic-transfer')) throw new Error('Use --routing --allow-synthetic-transfer after reviewing accounts, data terms and quota.');
const root = await mkdtemp(join(tmpdir(), 'pace-routing-live-'));
const project = join(root, 'project'); await mkdir(project);
const router = new VexRouter();
const report: { status: string; reason?: string; vexBuild?: string; runtimeCalls: number; decisions: number; cases: Record<string, unknown>[] } = { status: 'unavailable', vexBuild: router.serverPath, runtimeCalls: 0, decisions: 0, cases: [] };
const deadline = AbortSignal.timeout(360_000);
const codex: Route = { agent: 'codex', backend: 'acp', model: process.env.PACE_LIVE_MODEL ?? 'gpt-6.1-sol', effort: process.env.PACE_LIVE_EFFORT ?? 'low', settings: { modeId: 'workspace-write' } };
const agy: Route = { agent: 'agy', backend: 'acp', model: process.env.AGY_LIVE_MODEL ?? 'gemini-4-neon', effort: process.env.AGY_LIVE_EFFORT ?? 'low', settings: { modeId: 'accept-edits' } };
const models = [codex, agy].map(route => ({ agent: route.agent, backend: route.backend, model: route.model!, efforts: [route.effort!] }));
const config = { ...structuredClone(DEFAULT_CONFIG), models, defaultRoute: codex, skillFolder: null, autoLaunchSkills: [] };
const output = (event: Progress) => {
  if (event.kind === 'approval') event.respond({ outcome: 'cancelled' });
  if (event.kind === 'question') event.respond({});
};
class BoundedRuntime extends AgentRuntime {
  override run(...args: Parameters<AgentRuntime['run']>) {
    if (++report.runtimeCalls > 12) throw new Error('Live routing runtime-call budget reached');
    return super.run(...args);
  }
}
const vex = {
  verify: () => router.verify(),
  choose: (request: Parameters<VexRouter['choose']>[0]) => {
    if (++report.decisions > 30) throw new Error('Live routing decision budget reached');
    deadline.throwIfAborted(); return router.choose(request);
  },
};
let store = new PaceStore(join(root, 'store'));
let runtime = new BoundedRuntime();
const invoke = async (label: string, session: Session, prompt: string, selectedConfig = config, intent?: 'verify_plan') => {
  try {
    const result = await new Orchestrator(store, runtime, vex).turn(`${prompt}\nUse only this disposable fixture. No network, subagents, unrelated files or skills.`, session, selectedConfig, output, AbortSignal.any([deadline, AbortSignal.timeout(90_000)]), false, intent);
    report.cases.push({ label, status: 'passed', route: result.route, attempts: session.attempts?.map(attempt => ({ role: attempt.role, route: attempt.route, status: attempt.status, nativeId: attempt.threadId, knownUsage: attempt.knownUsage, usageComplete: attempt.usageComplete })) });
    return result;
  } catch (error) { report.cases.push({ label, status: 'not-passed', error: redactTrace(String(error)).slice(0, 1000) }); throw error; }
};
try {
  await router.verify();
  for (const route of [codex, agy]) {
    const session = newSession(project, 'auto'); session.route = route;
    const selected = { ...config, models: models.filter(model => model.agent === route.agent), defaultRoute: route };
    const result = await invoke(`auto-dispatch-${route.agent}`, session, 'Reply exactly ROUTING_FIXTURE_OK. Use a single ordinary completion, without a plan or scout.', selected);
    assert.equal(result.route.agent, route.agent); assert.equal(result.route.backend, 'acp');
    assert.match(result.result, /ROUTING_FIXTURE_OK/);
  }
  // One common-pool decision, without assuming which provider should win.
  const decision = await vex.choose(stageRequest('Explain a synthetic fixture in one sentence', [], models, 'Give a read-only answer')) as { choice: string };
  const chosen = chosenRoute(decision.choice, models);
  const common = newSession(project, 'manual'); common.route = chosen;
  await invoke('common-pool-choice-and-execution', common, 'Reply exactly COMMON_POOL_OK.');

  const marker = `PUBLIC_${randomUUID().replaceAll('-', '')}`;
  await writeFile(join(project, 'input.txt'), marker);
  const shared = newSession(project, 'manual'); shared.route = codex; shared.allowCrossProviderContext = true;
  const delegated = (route: Route): Route => { const { effort, ...rest } = route; return { ...rest, selection: 'vex' }; };
  shared.manualWorkflow = { shape: 'scout', routes: { scout: delegated(agy), final: delegated(codex) } };
  await invoke('vex-agy-scout-codex-implementation', shared, `Inspect input.txt and create result.txt containing the same marker. Preserve all source files. Include marker ${marker} in the final answer.`);
  assert.equal(await readFile(join(project, 'result.txt'), 'utf8'), marker);
  assert.deepEqual(shared.attempts?.filter(attempt => attempt.status === 'completed' && ['scout', 'main'].includes(attempt.role)).map(attempt => attempt.route.agent), ['agy', 'codex']);
  const codexId = shared.agentSession?.id; assert(codexId);
  shared.plan = '# Synthetic plan\nCopy input.txt to result.txt and retain the marker.';
  shared.manualWorkflow = { shape: 'single', routes: { final: delegated(agy) } };
  await store.saveChanges(shared, false);
  await invoke('vex-agy-verifier', shared, `Verify the saved synthetic plan and current result.txt read-only. Report the marker.`, config, 'verify_plan');
  assert.equal(shared.verifier?.route.agent, 'agy');

  // Main-role A → B → A: native IDs are scoped to role and harness.
  shared.manualWorkflow = undefined; shared.route = agy;
  await store.saveChanges(shared, false);
  await invoke('public-handoff-to-agy-main', shared, 'Read the public task handoff. Reply with the marker and exact token AGY_PUBLIC_RESULT. Do not edit files.');
  const agyId = shared.agentSession?.id; assert(agyId); assert.notEqual(agyId, codexId);
  store = new PaceStore(store.baseDir); runtime = new BoundedRuntime();
  const resumed = (await store.load(project, shared.id))!;
  resumed.route = codex; await store.saveChanges(resumed, false);
  const returned = await invoke('codex-return-after-restart', resumed, 'What exact public result token did AGY report? Include that token and the synthetic marker. Do not edit files.');
  assert.equal(resumed.agentSession?.id, codexId);
  assert.match(returned.result, /AGY_PUBLIC_RESULT/); assert(returned.result.includes(marker));
  report.status = 'passed';
} catch (error) {
  const reason = redactTrace(String(error)).slice(0, 1500);
  report.reason = reason;
  report.status = /401|403|quota|authentication|credentials|model.{0,80}(unavailable|not found|access)/i.test(reason) ? 'unavailable' : 'failed';
  process.exitCode = report.status === 'unavailable' ? 2 : 1;
} finally {
  await router.close(); await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
}
