import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type ProcessIdentity = { pid: number; start?: string };
export type LockOwner = ProcessIdentity & { host: string; nonce: string; child?: ProcessIdentity & { worker?: "acp" }; idle?: boolean };

export async function processIdentity(pid: number): Promise<ProcessIdentity & { zombie?: boolean }> {
  if (process.platform !== 'linux') return { pid };
  const fields = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ').at(-1)!.split(' ');
  return { pid, start: fields[19], zombie: fields[0] === 'Z' };
}
export async function processIsLive(owner: ProcessIdentity): Promise<boolean> {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
  if (owner.start !== undefined && typeof owner.start !== 'string') return true;
  try {
    process.kill(owner.pid, 0);
    const current = await processIdentity(owner.pid);
    return !current.zombie && (!owner.start || !current.start || current.start === owner.start);
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    return true; // Permission/identity failures never establish that an owner died.
  }
}
export async function ownerIsLive(owner: LockOwner): Promise<boolean> {
  if (owner.host !== hostname()) return true;
  if (await processIsLive(owner)) return true;
  if (!owner.child || !await processIsLive(owner.child)) return false;
  // ACP workers are exclusive to this lease, never shared or reusable after the owner dies.
  if (owner.child.worker !== "acp" || !owner.child.start || process.platform !== "linux" || owner.child.pid === process.pid) return true;
  const child = await processIdentity(owner.child.pid).catch(() => undefined);
  if (!child || child.start !== owner.child.start) return false;
  const stat = (await readFile(`/proc/${child.pid}/stat`, "utf8")).split(") ").at(-1)!.split(" ");
  if (Number(stat[2]) !== child.pid) return true; // Unknown process group: preserve it.
  // Recheck identity immediately before signalling a group created by our detached worker.
  if (!await processIsLive(owner.child) || await processIsLive(owner)) return await processIsLive(owner);
  process.kill(-child.pid, "SIGTERM");
  for (let i = 0; i < 12 && await processIsLive(child); i++) await delay(50);
  if (await processIsLive(child)) process.kill(-child.pid, "SIGKILL");
  return await processIsLive(child);
}
export async function readOwner(path: string): Promise<LockOwner | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as LockOwner;
    if (!value || typeof value.host !== 'string' || typeof value.nonce !== 'string' || !/^[\w-]+$/.test(value.nonce) || !Number.isSafeInteger(value.pid) || value.pid <= 0)
      throw new Error(`Unknown lock owner: ${path}`);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
export type ProcessLock = { owner: LockOwner; release: () => Promise<void>; registerChild: (pid: number, worker?: "acp") => Promise<void> };
/** Exclusive creation, with nonce-owned release and serialized, conservative dead-owner recovery. */
export async function acquireProcessLock(input: string, wait = false, idle = false): Promise<ProcessLock> {
  await mkdir(dirname(input), { recursive: true });
  const path = join(await realpath(dirname(input)), basename(input));
  const owner: LockOwner = { ...await processIdentity(process.pid), host: hostname(), nonce: randomUUID(), ...(idle ? { idle: true } : {}) };
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const file = await open(path, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(owner)); } finally { await file.close(); }
      const replace = async () => {
        if ((await readOwner(path))?.nonce !== owner.nonce) throw new Error('Execution ownership changed');
        const temp = `${path}.${owner.nonce}.tmp`;
        try { await writeFile(temp, JSON.stringify(owner), { mode: 0o600 }); await rename(temp, path); }
        finally { await unlink(temp).catch(() => {}); }
      };
      return { owner, release: async () => { if ((await readOwner(path))?.nonce === owner.nonce) await unlink(path); },
        registerChild: async (pid, worker) => { owner.child = { ...await processIdentity(pid), ...(worker ? { worker } : {}) }; await replace(); } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let saved: LockOwner | undefined;
    try { saved = await readOwner(path); }
    catch (error) {
      // A creator may still be writing its identity. Never remove an unreadable lease.
      if (!wait || Date.now() >= deadline) throw error;
      await delay(10); continue;
    }
    if (!saved) continue;
    if (!await ownerIsLive(saved)) {
      const recovery = await acquireProcessLock(`${path}.recovery`, true);
      try {
        const current = await readOwner(path);
        if (current?.nonce === saved.nonce && !await ownerIsLive(current)) await unlink(path);
      } finally { await recovery.release(); }
      continue;
    }

    if (!wait || Date.now() >= deadline) throw new Error(`Session execution is owned by another process (${path}); wait for its Pace/App Server to finish`);
    await delay(10);
  }
}
