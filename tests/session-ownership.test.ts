import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { PaceStore, newSession } from '../src/core/sessions.js';
import { acquireProcessLock, processIdentity } from '../src/core/process-lock.js';
import { hostname } from 'node:os';

const roots: string[] = [], children: ChildProcess[] = [];
afterEach(async () => { for (const child of children.splice(0)) if (child.exitCode === null) child.kill(); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup() { const root = await mkdtemp(join(tmpdir(), 'pace-ownership-')); roots.push(root); const store = new PaceStore(root); const session = newSession(root, 'manual'); await store.save(session); return { root, store, session }; }
function worker(root: string, id: string, action: string) {
  const child = fork(fileURLToPath(new URL('./fixtures/session-worker.ts', import.meta.url)), [root, root, id, action], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.push(child);
  const messages: unknown[] = []; const pending: (() => void)[] = [];
  child.on('message', value => { messages.push(value); pending.splice(0).forEach(fn => fn()); });
  return { child, messages, async message(value: unknown) { while (!messages.includes(value)) { const error = messages.find(item => item && typeof item === 'object' && 'error' in item); if (error) throw new Error(JSON.stringify(error)); await new Promise<void>(resolve => pending.push(resolve)); } } };
}
it('serializes two real processes from a barrier before the transaction and preserves both changes', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'update'); await child.message('ready');
  child.child.send('go'); await store.update(session, latest => { latest.pinned = true; }); await child.message('done');
  expect(await store.load(root, session.id)).toMatchObject({ title: 'child title', pinned: true, revision: 3 });
});
it('holds a queued operation claim across independent processes until completion', async () => {
  const { root, store, session } = await setup();
  const { operation } = await import('../src/core/operations.js');
  const item = operation('run once', session.id);
  await store.update(session, latest => { latest.queuedPrompts = [item]; }, false);
  const child = worker(root, session.id, 'queue-claim'); await child.message('ready');
  child.child.send('go'); await child.message('claimed');
  let duplicate = false;
  await expect(store.withQueuedOperation(session, item, async () => { duplicate = true; })).rejects.toThrow('owned');
  expect(duplicate).toBe(false);
  child.child.send('release'); await child.message('done');
  const saved = await store.load(root, session.id);
  expect(saved?.queuedPrompts).toEqual([]);
  expect(saved?.dispatchedOperations).toContainEqual(expect.objectContaining({ id: item.id, state: 'completed', outcome: 'succeeded' }));
});
it('does not enter a second transaction callback while a child owns the write lock', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'hold'); await child.message('entered');
  let entered = false; const update = store.update(session, latest => { entered = true; expect(latest.pinned).toBe(true); latest.title = 'second'; });
  // IPC round-trip proves the child still holds the transaction; no timing sleep/barrier inside two callbacks.
  child.child.send('probe'); await child.message('holding');
  expect(entered).toBe(false); child.child.send('release'); await child.message('done'); await update;
  expect(await store.load(root, session.id)).toMatchObject({ pinned: true, title: 'second', revision: 3 });
});
it('preserves foreign running attempts and blocks another lead and destructive admission', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'lead'); await child.message('running');
  expect((await store.load(root, session.id))?.attempts?.[0]?.status).toBe('running');
  expect((await store.list(root))[0]?.attempts?.[0]?.status).toBe('running');
  await expect(store.withExecution(session, async () => {})).rejects.toThrow('owned');
  await expect(store.delete(session)).rejects.toThrow('owned');
  await expect(store.withIdleSession(session, async () => {})).rejects.toThrow('owned');
  const { changeConversationHistory } = await import('../src/core/file-history.js');
  const { saveRoutingSelection } = await import('../src/core/operations.js');
  await expect(changeConversationHistory(store, session, 'undo')).rejects.toThrow('owned');
  await expect(saveRoutingSelection(store, session, 'auto')).rejects.toThrow('owned');
  expect((await store.load(root, session.id))?.attempts?.[0]?.status).toBe('running');
  child.child.send('release'); await child.message('done');
});
it('recovers a dead execution owner after a crash', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'lead'); await child.message('running'); const exit = once(child.child, 'exit'); child.child.kill(); await exit;
  expect((await store.load(root, session.id))?.attempts?.[0]?.status).toBe('failed');
  await store.withExecution(session, async () => {});
});
it('blocks new side/title attempts throughout a foreign history or context change', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'idle'); await child.message('idle');
  await expect(store.ownAttempt(session, 'side')).rejects.toThrow('owned');
  await expect(store.ownAttempt(session, 'title')).rejects.toThrow('owned');
  child.child.send('release'); await child.message('done');
  await store.withExecution(session, async () => { const side = await store.ownAttempt(session, 'side'); await side.release(); });
});
it('protects an admitted attempt before its initial durable record is written', async () => {
  const { store, session } = await setup(); const attempt = await store.ownAttempt(session, 'title');
  try { await expect(store.withIdleSession(session, async () => {})).rejects.toThrow('owned'); }
  finally { await attempt.release(); }
  await store.withIdleSession(session, async () => {});
});
it('does not reuse execution ownership in an async task after its lease ends', async () => {
  const { root, store, session } = await setup();
  const other = new PaceStore(root);
  let releaseTask!: () => void;
  const gate = new Promise<void>(resolve => { releaseTask = resolve; });
  let detached!: Promise<void>;
  await store.withExecution(session, async () => {
    detached = gate.then(() => store.withExecution(session, async () => {}));
  });
  let releaseOwner!: () => void, entered!: () => void;
  const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
  const ownerEntered = new Promise<void>(resolve => { entered = resolve; });
  const owner = other.withExecution(session, async () => { entered(); await ownerGate; });
  await ownerEntered;
  const rejected = expect(detached).rejects.toThrow('owned');
  releaseTask(); await rejected;
  releaseOwner(); await owner;
});
it('allows reentry for the execution owner but not during an idle history change', async () => {
  const { store, session } = await setup();
  await store.withExecution(session, () => store.withExecution(session, async () => {}));
  await store.withIdleSession(session, async () => {
    await expect(store.withExecution(session, async () => {})).rejects.toThrow('owned');
  });
});
it('keeps a surviving child and unknown remote owner protected, and detects PID reuse where available', async () => {
  const { root } = await setup(); const path = join(root, 'lease');
  await writeFile(path, JSON.stringify({ host: hostname(), pid: 2147483647, nonce: 'dead', child: await processIdentity(process.pid) }));
  await expect(acquireProcessLock(path)).rejects.toThrow('owned');
  await writeFile(path, JSON.stringify({ host: 'another-host', pid: 2147483647, nonce: 'remote' }));
  await expect(acquireProcessLock(path)).rejects.toThrow('owned');
  await writeFile(path, JSON.stringify({ host: hostname(), pid: process.pid, start: 123, nonce: 'unknown-identity' }));
  await expect(acquireProcessLock(path)).rejects.toThrow('owned');
  if (process.platform === 'linux') {
    await writeFile(path, JSON.stringify({ host: hostname(), pid: process.pid, start: 'reused-pid', nonce: 'reused' }));
    const lock = await acquireProcessLock(path); await lock.release();
  }
});
it('preserves queue add/add, remove/add and clear of observed IDs across processes', async () => {
  const { root, store, session } = await setup();
  const { operation } = await import('../src/core/operations.js');
  const { applyQueueMutation } = await import('../src/core/prompt-queue.js');
  const parent = operation('parent', session.id);
  const child = worker(root, session.id, 'queue-add'); await child.message('ready'); child.child.send('go');
  await store.update(session, latest => { latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], { kind: 'add', item: parent }); });
  await child.message('done'); let saved = (await store.load(root, session.id))!;
  expect(saved.queuedPrompts).toHaveLength(2);
  const next = worker(root, session.id, 'queue-add'); await next.message('ready'); next.child.send('go');
  await store.update(session, latest => { latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], { kind: 'remove', ids: [parent.id] }); });
  await next.message('done'); saved = (await store.load(root, session.id))!;
  expect(saved.queuedPrompts).toHaveLength(2); expect(saved.queuedPrompts?.some(item => typeof item !== 'string' && item.id === parent.id)).toBe(false);
  const observed = saved.queuedPrompts!.map(item => (item as { id: string }).id);
  const later = operation('unseen', session.id); await store.update(session, latest => { latest.queuedPrompts!.push(later); });
  await store.update(session, latest => { latest.queuedPrompts = applyQueueMutation(latest.queuedPrompts ?? [], { kind: 'remove', ids: observed }); });
  expect((await store.load(root, session.id))?.queuedPrompts).toEqual([later]);
});

it('does not recover a crashed Pace execution while its registered App Server child survives', async () => {
  const { root, store, session } = await setup(); const child = worker(root, session.id, 'lead-child'); await child.message('running');
  const descendant = child.messages.find(item => item && typeof item === 'object' && 'childPid' in item) as { childPid: number };
  try {
    const exited = once(child.child, 'exit'); child.child.kill(); await exited;
    expect((await store.load(root, session.id))?.attempts?.[0]?.status).toBe('running');
    await expect(store.withExecution(session, async () => {})).rejects.toThrow('owned');
    process.kill(descendant.childPid);
    const { processIsLive } = await import('../src/core/process-lock.js');
    await vi.waitFor(async () => expect(await processIsLive({ pid: descendant.childPid })).toBe(false));
    expect((await store.load(root, session.id))?.attempts?.[0]?.status).toBe('failed');
  } finally { try { process.kill(descendant.childPid); } catch {} }
});

it('reaps a verified orphan ACP worker before recovering its lease, while preserving reused PIDs', async () => {
  if (process.platform !== 'linux') return;
  const { spawn } = await import('node:child_process');
  const { root } = await setup();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  children.push(child);
  await once(child, 'spawn');
  const identity = await processIdentity(child.pid!);
  const path = join(root, 'orphan-lease');
  try {
    await writeFile(path, JSON.stringify({ host: hostname(), pid: 2147483647, nonce: 'orphan', child: { ...identity, worker: 'acp' } }));
    const lock = await acquireProcessLock(path);
    expect(await (await import('../src/core/process-lock.js')).processIsLive(identity)).toBe(false);
    await lock.release();
    await writeFile(path, JSON.stringify({ host: hostname(), pid: 2147483647, nonce: 'reused', child: { pid: process.pid, start: 'reused', worker: 'acp' } }));
    const recovered = await acquireProcessLock(path); await recovered.release();
  } finally { child.kill(); }
});
