import { validateDecision } from "../src/core/routing/router.js";
import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { PaceStore, newSession } from '../src/core/sessions.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { AcpRunner } from '../src/integrations/acp-runner.js';
import { VexRouter } from '../src/core/vex/client.js';
import { isolatedAcp } from '../src/benchmark/isolation.js';
import { DEFAULT_CONFIG, parseConfig } from '../src/shared/config.js';
import type { Progress } from "../src/core/agent.js";

if (process.argv.includes("--routing")) {
  await import("./routing-live-smoke.js");
} else if (process.argv.includes("--acp")) {
  await import("./acp-live-smoke.js");
} else {
// Deliberately separate from Vitest/default tests and release gates. No model output is stubbed.
const selected = process.argv.slice(2);
const report: Record<string, unknown> = { suite: 'opt-in live inference', status: 'unavailable', cases: [], accounting: 'Only observed usage; missing usage is unknown' };
const cases = report.cases as Record<string, unknown>[];
let root: string | undefined;
let router: VexRouter | undefined;
let closeProfile: (() => Promise<void>) | undefined;
const suite = new AbortController(); const timer = setTimeout(() => suite.abort(new Error('Live suite timeout (180 seconds)')), 180_000);
const stop = () => suite.abort(new Error('Live smoke interrupted'));
process.once('SIGINT', stop); process.once('SIGTERM', stop);
try {
  if (selected.length !== 1 || !['--codex', '--vex'].includes(selected[0])) throw new Error('Select exactly one provider call set: --codex (at most three invocations) or --vex (one decision)');
  if (selected[0] === '--vex') {
    router = new VexRouter();
    const request = { question: 'Choose one fixture route', context: { task: 'A bounded live protocol smoke' }, constraints: 'Choose only from supplied choices.', decisionType: 'routing' as const, options: [{ id: 'inspect', description: 'Inspect the fixture' }, { id: 'test', description: 'Test the fixture' }] };
    const rawDecision = await Promise.race([router.choose(request), new Promise<never>((_, reject) => { const timeout = setTimeout(() => reject(new Error('Live Vex timeout (45 seconds)')), 45_000); timeout.unref(); })]);
    const decision = validateDecision(rawDecision, request.options);
    assert(request.options.some(choice => choice.id === decision.choice));
    cases.push({ case: 'vex-decision', choice: decision.choice, contractVersion: decision.contractVersion, usage: 'unknown', cost: 'unknown', status: 'passed' });
  } else {
    const raw = await readFile(join(homedir(), '.pace', 'v2', 'config.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return JSON.stringify(DEFAULT_CONFIG); throw error; });
    const configured = parseConfig(JSON.parse(raw));
    const selectedRoute = process.env.PACE_LIVE_MODEL ? { agent: "codex", backend: "acp", model: process.env.PACE_LIVE_MODEL, effort: process.env.PACE_LIVE_EFFORT ?? configured.defaultRoute.effort ?? 'medium' as const } : configured.defaultRoute;
    const route = { ...selectedRoute, settings: { ...selectedRoute.settings, modeId: 'permission-profile:pace-memory' } };
    if (!route.model || route.agent !== 'codex' || route.backend !== 'acp') throw new Error('Select an available Codex ACP model with PACE_LIVE_MODEL');
    root = await mkdtemp(join(tmpdir(), 'pace-live-smoke-'));
    const project = join(root, 'fixture'); await mkdir(project); await writeFile(join(project, 'value.txt'), 'before\n');
    // Existing isolation path copies only auth into a disposable profile and verifies denied host access.
    const launch = await isolatedAcp(project, root); closeProfile = launch.close;
    const store = new PaceStore(join(root, 'store'));
    let session = newSession(project, 'manual'); session.route = route; session.title = 'Disposable live smoke';
    const config = { ...configured, routingMode: 'manual' as const, approvalMode: 'request-approval' as const, defaultRoute: route, models: [{ agent: route.agent, backend: route.backend, model: route.model, efforts: [route.effort ?? 'medium' as const] }], skillFolder: null, autoLaunchSkills: [] };
    const runner = new AcpRunner('codex', launch.factory);
    const orchestrator = new Orchestrator(store, runner);
    let questions = 0;
    const output = (event: Progress) => {
      if (event.kind === 'approval') event.respond('decline');
      if (event.kind === 'question') { questions++; event.respond(Object.fromEntries(event.questions.map(question => [question.id, { answers: [question.options[0]?.label ?? 'fixture-confirmed'] }]))); }
    };
    const invoke = async (name: string, prompt: string, callback = output) => {
      const call = AbortSignal.any([suite.signal, AbortSignal.timeout(60_000)]);
      try { await orchestrator.turn(prompt, session, config, callback, call, false); }
      finally {
        const attempt = session.attempts?.at(-1);
        cases.push({ case: name, model: attempt?.route.model ?? route.model, threadId: attempt?.threadId ?? null, turnId: attempt?.turnId ?? null, completion: attempt?.status ?? 'not-started', usage: attempt?.knownUsage ?? 'unknown', usageComplete: attempt?.usageComplete ?? false });
      }
    };
    await invoke('fixture-tool-and-question', 'In this disposable fixture, use a filesystem tool to replace value.txt with exactly after followed by a newline. Then call request_user_input to ask me to confirm the fixture. Wait for the answer and finish in at most 20 words. Only touch value.txt; do not make a plan or use subagents.');
    assert.equal(await readFile(join(project, 'value.txt'), 'utf8'), 'after\n'); assert(questions > 0, 'No real agent question was observed');
    const thread = session.threadId; assert(thread, 'No real thread ID was returned');
    const restarted = new PaceStore(store.baseDir);
    session = (await restarted.load(project, session.id))!;
    assert(session, 'New-format session did not reload');
    assert.deepEqual((await restarted.listSummaries(project))[0]?.route, route);
    assert.equal(session.agentSession?.backend, 'acp');
    await invoke('real-thread-followup', 'Use a filesystem tool to read value.txt, verify the previous change, then replace it with exactly followup followed by a newline. Only touch that fixture file. Keep the final response under 20 words.');
    assert.equal(session.threadId, thread); assert.equal(await readFile(join(project, 'value.txt'), 'utf8'), 'followup\n');
    const cancel = new AbortController(); let requestedCancel = false;
    await invoke('cancellation', 'Run a command that waits 20 seconds (node -e "setTimeout(()=>{},20000)") and then read value.txt. Do not edit any file.', event => {
      output(event);
      if (event.kind === 'activity' && event.category === 'command' && !event.completed) { requestedCancel = true; cancel.abort(); }
      if (cancel.signal.aborted) suite.abort(new Error('Intentional live cancellation'));
    }).catch(error => { if (!requestedCancel) throw error; });
    assert(requestedCancel, 'No active command was observed for cancellation');
    assert.equal(session.attempts?.length, 3, 'Unexpected additional execution');
    assert.equal(session.attempts?.at(-1)?.status, 'cancelled');
    const { undoConversationTurn } = await import('../src/core/session-model.js');
    undoConversationTurn(session); await store.saveChanges(session, false);
    const undone = await new PaceStore(store.baseDir).load(project, session.id);
    assert.equal(undone?.threadId, undefined); assert.equal(undone?.agentSessions, undefined);
    cases.push({ case: 'v2-restart-metadata-undo', status: 'passed' });
  }
  report.status = 'passed';
} catch (error) {
  const message = String(error);
  report.status = !cases.length || /(?:401|403|unauthorized|authentication|credentials|model.{0,80}(?:unavailable|not found|access))/i.test(message) ? 'unavailable' : 'failed';
  // Provider errors can contain arbitrary response data. Keep the report free of credentials.
  report.reason = (await import('../src/core/prompt-trace.js')).redactTrace(message).slice(0, 1500);
  process.exitCode = report.status === 'unavailable' ? 2 : 1;
} finally {
  clearTimeout(timer); process.off('SIGINT', stop); process.off('SIGTERM', stop);
  await router?.close();
  await closeProfile?.();
  if (root) await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 2));
}

}
