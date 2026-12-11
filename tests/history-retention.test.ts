import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Orchestrator } from '../src/core/orchestrator.js';
import { newSession, PaceStore, SessionConflictError } from '../src/core/sessions.js';
import { changeConversationHistory } from '../src/core/file-history.js';
import { linesFromSession } from '../src/components/session-transcript.js';
import { retainedConversationPrompt } from '../src/core/orchestrator-helpers.js';
import { transcriptRevision, activityPage } from '../src/remote/session-projection.js';
import { durableRunner } from '../src/core/task-execution.js';
import type { AgentRunner } from "../src/core/agent.js";
import type { Config } from '../src/shared/types.js';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'pace-history-retained-')); roots.push(root);
  const project = join(root, 'project'); await mkdir(project); const store = new PaceStore(join(root, 'store'));
  const session = newSession(project, 'manual'); session.route = { agent: "codex", backend: "app-server", model: 'gpt-6.1-sol', effort: 'medium' };
  const config: Config = { schemaVersion: 2, routingMode: 'manual', defaultRoute: session.route, models: [{ agent: "codex", backend: "app-server", model: session.route.model!, efforts: ['medium'] }], skillFolder: null };
  return { root, project, store, session, config };
}
it('retains 25 turns, file snapshots and canonical messages through reload and 25 undo/redo operations', async () => {
  const { project, store, config, session: initial } = await fixture(); let session = initial; let count = 0;
  const file = join(project, 'value.txt'); await writeFile(file, 'initial');
  const runner: AgentRunner = { run: async (_prompt, _project, _route, _thread, progress) => {
    await writeFile(file, `value-${count++}`);
    await progress({ kind: 'message', id: 'comment', text: `comment-${count}`, completed: true });
    return { completed: true, result: `final-${count}` };
  } };
  const orchestrator = new Orchestrator(store, runner);
  for (let index = 0; index < 25; index++) await orchestrator.turn(`request-${index}`, session, config, () => {});
  session = (await store.load(project, session.id))!;
  expect(session.turns).toHaveLength(25);
  expect(linesFromSession(session, 1, p => p).lines.filter(line => line.role === 'codex')).toHaveLength(50);
  const context = retainedConversationPrompt('followup', session);
  expect(context).not.toContain('"user":"request-0"');
  expect(context).toContain('"originalRequest":"request-0"'); expect(context).toContain('request-5');
  for (let index = 0; index < 25; index++) { await changeConversationHistory(store, session, 'undo'); session = (await store.load(project, session.id))!; }
  expect(session.turns).toHaveLength(0); expect(session.undoneTurns).toHaveLength(25);
  expect(await readFile(file, 'utf8')).toBe('initial');
  expect(linesFromSession(session, 1, p => p).lines.filter(line => line.role === 'codex')).toEqual([]);
  for (let index = 0; index < 25; index++) { await changeConversationHistory(store, session, 'redo'); session = (await store.load(project, session.id))!; }
  expect(session.turns).toHaveLength(25); expect(await readFile(file, 'utf8')).toBe('value-24');
  const messages = linesFromSession(session, 1, p => p).lines.filter(line => line.role === 'codex').map(line => line.text);
  expect(messages).toHaveLength(50); expect(new Set(messages).size).toBe(50);
}, 30_000);
it('keeps public messages from repeated failed retries, cancellation and later success without duplicate finals', async () => {
  const env = await fixture(); let count = 0;
  const runner: AgentRunner = { run: async (_p, _cwd, _r, _t, output) => {
    const n = ++count; await output({ kind: 'message', id: 'comment', text: `partial-${n}`, completed: false });
    if (n < 4) throw new Error(`failure-${n}`);
    await output({ kind: 'message', id: 'final', text: 'completed', completed: true }); return { completed: true, result: 'completed' };
  } };
  const orchestrator = new Orchestrator(env.store, runner);
  for (let i = 0; i < 3; i++) await expect(orchestrator.turn('same request', env.session, env.config, () => {})).rejects.toThrow('failure');
  await orchestrator.turn('same request', env.session, env.config, () => {});
  const loaded = (await env.store.load(env.project, env.session.id))!;
  const failed = loaded.turns.find(turn => turn.failed)!;
  expect(failed.attemptIds).toHaveLength(3);
  for (const id of failed.attemptIds!) expect(loaded.attempts!.find(attempt => attempt.id === id)?.publicTurnAt).toBe(failed.at);
  const messages = linesFromSession(loaded, 1, p => p).lines.map(line => line.text).join('\n');
  for (let i = 1; i <= 4; i++) expect(messages).toContain(`partial-${i}`);
  expect(messages.match(/completed/g)).toHaveLength(1);
});
it.each([false, true])('redacts distinct secret question/header/options/answer markers before persistence and recovery (cancel=%s)', async cancel => {
  const env = await fixture(); const controller = new AbortController();
  const markers = ['QUESTION_MARKER_8bd', 'HEADER_MARKER_7cb', 'OPTION_MARKER_6ac', 'DESCRIPTION_MARKER_5da', 'ANSWER_MARKER_4ef'];
  const runner: AgentRunner = { run: async (_p, _cwd, _r, _t, output) => {
    await output({ kind: 'question', id: 'q', questions: [{ id: 'secret', question: markers[0], header: markers[1], options: [{ label: markers[2], description: markers[3] }], isSecret: true, isOther: true }], respond: () => {} });
    await output({ kind: 'message', id: 'echo', text: `Echo ${markers[4]}`, completed: false });
    await output({ kind: 'activity', id: 'tool', category: 'tool', title: 'Echo', detail: markers.join('\n'), completed: true });
    if (cancel) { controller.abort(); throw new Error(markers[4]); }
    return { completed: true, result: markers.join('\n') };
  } };
  await new Orchestrator(env.store, runner).turn('request', env.session, env.config, event => { if (event.kind === 'question') event.respond({ secret: { answers: [markers[4]] } }); }, controller.signal).catch(() => {});
  const raw = await readFile(join(env.store.sessionDir(env.project), `${env.session.id}.json`), 'utf8');
  for (const marker of markers) expect(raw).not.toContain(marker);
  const loaded = (await env.store.load(env.project, env.session.id))!;
  const recovery = await env.store.recoverConflict({ ...loaded, title: markers[4] }, new SessionConflictError('title'));
  const recovered = await readFile(recovery.snapshotPath, 'utf8');
  for (const marker of markers) expect(recovered).not.toContain(marker);
  expect(JSON.parse(recovered).recoveryDiagnostics).toMatchObject({ field: 'title', baseRevision: loaded.revision, latestRevision: loaded.revision });
  expect(JSON.stringify(linesFromSession(loaded, 1, p => p))).not.toContain(markers[4]);
});
it('persists an interrupted attempt transcript through the existing progress save and invalidates only public Remote changes', async () => {
  const env = await fixture(); await env.store.save(env.session);
  let savedRevision = '';
  const runner: AgentRunner = { run: async (_p, _cwd, _r, _t, progress) => {
    await progress({ kind: 'message', id: 'partial', text: 'Recover this partial', completed: false });
    savedRevision = transcriptRevision(env.session);
    await env.store.saveChanges(env.session);
    expect(transcriptRevision(env.session)).toBe(savedRevision);
    await progress({ kind: 'message', id: 'partial', text: 'Recover this updated partial', completed: false });
    expect(transcriptRevision(env.session)).not.toBe(savedRevision);
    return { completed: true, result: 'Recover this updated partial' };
  } };
  await durableRunner(runner, env.store, env.session, 'main', 'final', false).run('work', env.project, { agent: "codex", backend: "app-server" }, undefined, () => {});
  const loaded = (await env.store.load(env.project, env.session.id))!;
  expect(linesFromSession(loaded, 1, p => p).lines.map(line => line.text)).toContain('Recover this updated partial');
  const publicBefore = transcriptRevision(loaded); loaded.attempts![0].observations.push({ kind: 'activity', text: 'private bookkeeping' });
  expect(transcriptRevision(loaded)).toBe(publicBefore);
  expect(activityPage(loaded).items.filter(item => item.kind === 'answer')).toHaveLength(1);
});
