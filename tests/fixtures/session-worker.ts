import { PaceStore } from '../../src/core/sessions.js';
import { durableRunner } from '../../src/core/task-execution.js';
const [root, project, id, action] = process.argv.slice(2);
const store = new PaceStore(root);
const identity = { projectPath: project, id };
const wait = (command: string) => new Promise<void>(resolve => { const listen = (value: unknown) => { if (value === command) { process.off('message', listen); resolve(); } }; process.on('message', listen); });
try {
  if (action === 'queue-claim') {
    const saved = (await store.load(project, id))!;
    const item = saved.queuedPrompts?.find(value => typeof value !== 'string');
    if (!item || typeof item === 'string') throw new Error('Missing queued operation');
    process.send!('ready'); await wait('go');
    await store.withQueuedOperation(identity, item, async current => {
      process.send!('claimed'); await wait('release');
      await store.update(current, latest => {
        const record = latest.dispatchedOperations!.find(entry => entry.id === item.id)!;
        record.state = 'completed'; record.outcome = 'succeeded';
      }, false);
    });
  } else if (action === 'queue-add') {
    const { operation } = await import('../../src/core/operations.js');
    process.send!('ready'); await wait('go');
    await store.update(identity, latest => { latest.queuedPrompts = [...latest.queuedPrompts ?? [], operation('child', id)]; });
  } else if (action === 'update') {
    process.send!('ready'); await wait('go');
    await store.update(identity, latest => { latest.title = 'child title'; });
  } else if (action === 'append-observation') {
    const session = (await store.load(project, id))!;
    session.attempts![0]!.observations.push({ kind: 'artifacts', eventId: 'competing', paths: ['evidence.md'] });
    process.send!('ready'); await wait('go');
    await store.saveChanges(session, false);
    process.send!('saved', () => process.disconnect!());
  } else if (action === 'hold') {
    await store.update(identity, async latest => {
      const probe = (value: unknown) => { if (value === 'probe') process.send!('holding'); };
      process.on('message', probe); process.send!('entered'); await wait('release'); process.off('message', probe); latest.pinned = true;
    });
  } else if (action === 'idle') {
    await store.withIdleSession(identity, async () => { process.send!('idle'); await wait('release'); });
  } else if (action === 'lead' || action === 'lead-child') {
    const session = (await store.load(project, id))!;
    await store.withExecution(session, async () => {
      await durableRunner({ run: async (_p, _cwd, _r, _t, output) => {
        if (action === 'lead-child') {
          const { spawn } = await import('node:child_process');
          const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
          server.unref(); await output({ kind: 'process', pid: server.pid! }); process.send!({ childPid: server.pid });
        }
        process.send!('running'); await wait('release'); return { completed: true, result: 'done' }; } }, store, session, 'main', 'final', false).run('work', project, { agent: 'codex', backend: 'acp' }, undefined, () => {});
    });
  } else if (action === 'read') {
    process.send!((await store.load(project, id))?.attempts?.[0]?.status);
    await store.list(project);
  }
  process.send!('done'); process.disconnect!();
} catch (error) { process.send!({ error: String(error) }); process.exitCode = 1; process.disconnect!(); }
