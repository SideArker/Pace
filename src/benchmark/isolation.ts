import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { AcpProcessFactory } from '../integrations/acp-process.js';
export type IsolatedAcp = { factory: AcpProcessFactory; env: NodeJS.ProcessEnv; close: () => Promise<void> };

export const ACP_BENCHMARK_ISOLATION_BLOCKED_REASON =
  'Memory benchmark agent isolation is blocked: Pace removed the direct native Codex CLI sandbox dependency and no agent-independent sandbox currently isolates child-tool network and credential reads while permitting ACP model transport. No unsandboxed fallback is permitted.';

const exec = promisify(execFile);
export async function isolatedCommand(workspace: string, command: string, commandArgs: string[], signal?: AbortSignal) {
  const node = await realpath(process.execPath);
  const args = ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  for (const path of ['/usr', '/lib', '/lib64', node]) if (await stat(path).catch(() => undefined)) args.push('--ro-bind', path, path);
  args.push('--bind', workspace, workspace, '--chdir', workspace, command, ...commandArgs);
  return exec('bwrap', args, { signal, timeout: 20_000, maxBuffer: 1_000_000,
    env: { PATH: '/usr/bin', HOME: '/tmp', LANG: 'C.UTF-8', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
}
export async function checkMemoryIsolation(): Promise<void> {
  if (process.platform !== 'linux') throw new Error('Memory benchmarks require Linux bubblewrap isolation; no uncontrolled fallback is permitted');
  try { await exec('bwrap', ['--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--unshare-net', '/usr/bin/true'], { timeout: 5000 }); }
  catch (error) { throw new Error(`Memory isolation is unavailable: ${String(error)}`); }
}
export async function isolatedAcp(_workspace: string, _root: string): Promise<IsolatedAcp> {
  await checkMemoryIsolation();
  throw new Error(ACP_BENCHMARK_ISOLATION_BLOCKED_REASON);
}
