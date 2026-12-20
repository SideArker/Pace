import { strict as assert } from 'node:assert';
import { deflateSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRuntime } from '../src/integrations/agent-runtime.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { PaceStore, newSession } from '../src/core/sessions.js';
import { saveRoutingSelection } from '../src/core/operations.js';
import { compactSession } from '../src/core/task-execution.js';
import { projectKey } from '../src/core/session-model.js';
import { DEFAULT_CONFIG, isRecord } from '../src/shared/config.js';
import type { Progress } from '../src/core/agent.js';
import { redactTrace } from '../src/core/prompt-trace.js';

function solidRedPng(width = 32, height = 32): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row[1 + x * 3] = 255;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Synthetic independent fixtures only: never transfers user/provider history to another agent.
const name = process.argv.find(arg => arg.startsWith('--agent='))?.split('=')[1];
if (name !== 'codex' && name !== 'agy') throw new Error('Use --acp --agent=codex or --acp --agent=agy');
const root = await mkdtemp(join(tmpdir(), `pace-${name}-acp-`));
const project = join(root, 'project'); await mkdir(project); await writeFile(join(project, 'value.txt'), 'before\n');
const modeOverride = process.argv.find(arg => arg.startsWith('--mode='))?.split('=')[1];
const approvalProbe = process.argv.includes('--approval-probe');
const route = {
  agent: name,
  backend: 'acp',
  model: process.env.PACE_LIVE_MODEL ?? (name === 'codex' ? 'gpt-6.1-sol' : 'gemini-4-neon'),
  effort: process.env.PACE_LIVE_EFFORT ?? 'low',
  ...(!approvalProbe ? { settings: { modeId: modeOverride ?? (name === 'codex' ? 'workspace-write' : 'accept-edits') } } : {}),
};
const config = { ...structuredClone(DEFAULT_CONFIG), routingMode: 'manual' as const, defaultRoute: route, models: [{ agent: route.agent, backend: route.backend, model: route.model, efforts: [route.effort] }], skillFolder: null, autoLaunchSkills: [] };
const cases: Record<string, unknown>[] = [];
let session = newSession(project, 'manual'); session.route = route;
let store = new PaceStore(join(root, 'store'));
let runtime = new AgentRuntime();
let questions = 0, approvals = 0, effectiveModeId: string | undefined;
const output = (event: Progress) => {
  if (event.kind === 'acpState' && event.state.currentModeId) effectiveModeId = event.state.currentModeId;
  if (event.kind === 'approval') {
    approvals++;
    const once = event.options?.find(option => option.kind === 'allow_once');
    event.respond(once ? { outcome: 'selected', optionId: once.optionId } : 'decline');
  }
  if (event.kind === 'question') { questions++; event.respond(Object.fromEntries(event.questions.map(question => [question.id, { answers: ['fixture-confirmed'] }]))); }
};
const invoke = async (label: string, prompt: string, callback: (event: Progress) => void = output, signal?: AbortSignal) => {
  const priorAttempts = session.attempts?.length ?? 0;
  try { return await new Orchestrator(store, runtime).turn(`${prompt}\nOnly use this disposable fixture. Do not use subagents, network, skills or unrelated files.`, session, config, callback, AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]), false); }
  finally {
    const attempt = (session.attempts?.length ?? 0) > priorAttempts ? session.attempts!.at(-1) : undefined;
    cases.push({ label, status: attempt?.status ?? 'not-started', threadId: attempt?.threadId, agent: attempt?.route.agent ?? route.agent, effectiveModeId, usage: attempt?.knownUsage ?? null, usageComplete: attempt?.usageComplete ?? false });
    console.error(`${name}: ${label}: ${attempt?.status ?? 'not-started'}`);
  }
};
let status = 'passed'; let reason: string | undefined;
try {
  if (process.argv.includes('--imported')) {
    assert.equal(name, 'codex');
    const nativeRoute = route;
    const sourceStore = new PaceStore(join(root, 'source-store'));
    const source = newSession(project, 'manual'); source.route = nativeRoute;
    const nativeConfig = { ...config, defaultRoute: nativeRoute, models: [{ agent: nativeRoute.agent, backend: nativeRoute.backend, model: nativeRoute.model, efforts: [route.effort] }] };
    await new Orchestrator(sourceStore, new AgentRuntime()).turn('Remember synthetic native marker NATIVE_IMPORT_42. Reply acknowledged. Do not use tools or subagents.', source, nativeConfig, output, AbortSignal.timeout(90_000), false);
    // Seed a real native Codex session through ACP, then encode the historical
    // Pace format. Continuation never launches the removed transport.
    const legacy = JSON.parse(JSON.stringify(source).replaceAll('"backend":"acp"', '"backend":"app-server"')) as Record<string, unknown>;
    delete legacy.schemaVersion; delete legacy.legacySourceId; delete legacy.agentSession; delete legacy.agentSessions;
    if (isRecord(legacy.activeTask) && isRecord(legacy.activeTask.workflow)) delete legacy.activeTask.workflow.mainAgentSession;
    for (const key of ['turns', 'attempts']) if (Array.isArray(legacy[key])) for (const item of legacy[key] as Record<string, unknown>[]) delete item.agentSession;
    if (source.contextByThread && source.threadId) legacy.contextByThread = { [source.threadId]: Object.values(source.contextByThread)[0] };
    const legacyDir = join(store.baseDir, 'sessions', projectKey(project)); await mkdir(legacyDir, { recursive: true });
    const legacyFile = join(legacyDir, `${source.id}.json`), bytes = JSON.stringify(legacy);
    await writeFile(legacyFile, bytes);
    session = (await store.load(project, source.id))!;
    const nativeId = session.threadId;
    session = await saveRoutingSelection(store, session, route, false);
    const result = await invoke('imported-native-to-acp', 'Which synthetic native marker did I ask you to remember? Reply with that marker only.');
    assert.equal(session.threadId, nativeId); assert.match(result.result, /NATIVE_IMPORT_42/);
    assert.equal(await readFile(legacyFile, 'utf8'), bytes);
    cases.push({ label: 'import-source-unchanged', status: 'passed' });
  } else if (process.argv.includes('--features')) {
    const pngPath = join(project, 'fixture-red.png');
    await writeFile(pngPath, solidRedPng());
    const imgTurn = await invoke('image-input', `Remember synthetic marker IMG_MARKER_99. What primary color is this solid color square? [Pace image: ${pngPath}] Reply in under 15 words.`);
    assert.match(imgTurn.result.toLowerCase(), /red/);
    let steerFn: ((prompt: string) => Promise<void>) | undefined;
    let steered = false;
    const steerStarted = join(project, 'steer-started.txt');
    const steerWatcher = setInterval(() => {
      if (steered || !steerFn) return;
      void readFile(steerStarted).then(() => {
        if (steered || !steerFn) return;
        steered = true;
        void steerFn('Include exact synthetic token STEERED_77 in your final response.');
      }).catch(() => {});
    }, 100);
    let steerOutcome;
    try {
      steerOutcome = await invoke('live-steering', `Run exactly this command once: node -e 'require("fs").writeFileSync("steer-started.txt","ok"); setTimeout(()=>{},3500)'. Wait for it to finish, then reply in one short sentence.`, event => {
        output(event);
        if (event.kind === 'steering') steerFn = event.steer;
      });
    } finally { clearInterval(steerWatcher); }
    assert(steered, 'Steering was never triggered while command was active');
    assert.match(steerOutcome.result, /STEERED_77/);
    if (name === 'codex') {
      const compacted = await compactSession(store, session, runtime, output, AbortSignal.timeout(90_000), false);
      cases.push({ label: 'native-compaction', status: compacted.outcome, threadId: compacted.threadId, usageComplete: compacted.usageComplete });
      assert.equal(compacted.outcome, 'completed');
      const afterCompact = await invoke('post-compaction-recall', 'What synthetic marker did I ask you to remember during the image check? Reply with that marker.');
      assert.match(afterCompact.result, /IMG_MARKER_99/);
    }
  } else {
    await invoke('write-and-question', 'Remember synthetic marker PACE_ACP_42. Use a filesystem tool to replace value.txt with exactly after followed by a newline. Ask me one question using your structured user input tool if available, then finish under 20 words.');
    assert.equal(await readFile(join(project, 'value.txt'), 'utf8'), 'after\n');
    if (approvalProbe) {
      assert.equal(effectiveModeId, name === 'codex' ? 'read-only' : 'default', 'Global Request Approval did not select the discovered native mode before the turn');
      if (name === 'codex') assert(approvals > 0, 'The disposable write did not produce an inspectable native permission request');
      else assert.equal(approvals, 0, 'AGY default unexpectedly appeared to request approval for its disposable workspace edit');
    }
    const id = session.threadId; assert(id);
    store = new PaceStore(store.baseDir); runtime = new AgentRuntime(); session = (await store.load(project, session.id))!;
    const resumed = await invoke('restart-and-resume', 'What synthetic marker did I ask you to remember? Reply with that marker. Also read value.txt and verify it contains after. Do not change files.');
    assert.equal(session.threadId, id); assert.match(resumed.result, /PACE_ACP_42/);
    assert(!resumed.result.includes('OLD REPLAY'));
    const cancel = new AbortController(); let requestedCancel = false;
    const started = join(project, 'started.txt'), forbidden = join(project, 'after-cancel.txt');
    const watcher = setInterval(() => { void readFile(started).then(() => { requestedCancel = true; cancel.abort(); }).catch(() => {}); }, 100);
    try {
      await invoke('cancel-command', `Run exactly this command once: node -e 'require("fs").writeFileSync("started.txt","started"); setTimeout(()=>require("fs").writeFileSync("after-cancel.txt","bad"),8000)'. Wait for it to finish.`, output, cancel.signal).catch(error => { if (!requestedCancel) throw error; });
    } finally { clearInterval(watcher); }
    assert(requestedCancel, 'No running command marker observed');
    await delay(8500);
    await assert.rejects(readFile(forbidden), { code: 'ENOENT' });
    assert.equal(session.attempts?.at(-1)?.status, 'cancelled');
    cases.push({ label: 'command-deadline-check', status: 'passed' });
  }
} catch (error) { status = 'failed'; reason = redactTrace(String(error)).slice(0, 1500); process.exitCode = 1; }
finally {
  console.log(JSON.stringify({ suite: 'Pace ACP product smoke', agent: name, status, reason, questions, approvals, cases }, null, 2));
  await rm(root, { recursive: true, force: true });
}
