import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AcpProcessFactory } from '../src/integrations/acp-process.js';
export type IsolatedAcp = { factory: AcpProcessFactory; env: NodeJS.ProcessEnv; close: () => Promise<void> };

export const ACP_SMOKE_ISOLATION_BLOCKED_REASON =
  'ACP smoke agent isolation is blocked: Pace removed the direct native Codex CLI sandbox dependency and no agent-independent sandbox currently isolates child-tool network and credential reads while permitting ACP model transport. No unsandboxed fallback is permitted.';

const exec = promisify(execFile);
export async function checkSmokeIsolation(): Promise<void> {
  if (process.platform !== 'linux') throw new Error('ACP smoke tests require Linux bubblewrap isolation; no uncontrolled fallback is permitted');
  try { await exec('bwrap', ['--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--unshare-net', '/usr/bin/true'], { timeout: 5000 }); }
  catch (error) { throw new Error(`Smoke isolation is unavailable: ${String(error)}`); }
}
export async function isolatedAcp(_workspace: string, _root: string): Promise<IsolatedAcp> {
  await checkSmokeIsolation();
  throw new Error(ACP_SMOKE_ISOLATION_BLOCKED_REASON);
}
