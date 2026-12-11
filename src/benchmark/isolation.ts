import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, copyFile, realpath, stat, writeFile, readFile, unlink, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { codexCommand } from '../integrations/codex-cli.js';
import { spawnAcp, type AcpProcessFactory } from '../integrations/acp-process.js';
export type IsolatedAcp = { factory: AcpProcessFactory; env: NodeJS.ProcessEnv; close: () => Promise<void> };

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
export async function isolatedAcp(workspace: string, root: string): Promise<IsolatedAcp> {
  await checkMemoryIsolation();
  // Codex refuses arg0 helper aliases beneath the OS temporary directory.
  const profiles = join(homedir(), '.pace', 'benchmark-profiles');
  await mkdir(profiles, { recursive: true, mode: 0o700 });
  const home = await mkdtemp(join(profiles, 'acp-')), codexHome = join(home, '.codex');
  const close = () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
  await mkdir(root, { recursive: true });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  // Copy authentication only. No host config, memories, sessions, plugins or previous transcripts.
  await copyFile(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json'), join(codexHome, 'auth.json'));
  const node = await realpath(process.execPath);
  const target = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : undefined;
  if (!target) throw new Error('Unsupported Codex sandbox architecture');
  const sandbox = await realpath(join(dirname(codexCommand()), '..', '..', `codex-linux-${process.arch}`, 'vendor', `${target}-unknown-linux-musl`, 'bin', 'codex'));
  await writeFile(join(codexHome, 'config.toml'), `web_search = "disabled"\ndefault_permissions = "pace-memory"\n[permissions.pace-memory]\nextends = ":workspace"\n[permissions.pace-memory.filesystem]\n":root" = "deny"\n":minimal" = "read"\n":tmpdir" = "deny"\n":slash_tmp" = "deny"\n${JSON.stringify(node)} = "read"\n${JSON.stringify(sandbox)} = "read"\n[permissions.pace-memory.filesystem.":workspace_roots"]\n"." = "write"\n[permissions.pace-memory.network]\nenabled = false\n`);
  const historyProfile = `\n[permissions.pace-memory-history]\nextends = ":read-only"\n[permissions.pace-memory-history.filesystem]\n":root" = "deny"\n":minimal" = "read"\n":tmpdir" = "deny"\n":slash_tmp" = "deny"\n${JSON.stringify(node)} = "read"\n${JSON.stringify(sandbox)} = "read"\n[permissions.pace-memory-history.filesystem.":workspace_roots"]\n"." = "read"\n[permissions.pace-memory-history.network]\nenabled = false\n`;
  const configFile = join(codexHome, 'config.toml');
  await writeFile(configFile, (await readFile(configFile, 'utf8')) + historyProfile);
  const managedRuntime = Object.fromEntries(['CODEX_MANAGED_PACKAGE_ROOT', 'CODEX_MANAGED_BY_NPM', 'CODEX_VERSION', 'HL_INITIAL_WORKSPACE_TOKEN'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  // The model transport keeps host routing; Codex enforces this profile on every agent command.
  const env = { ...managedRuntime, HOME: homedir(), CODEX_HOME: codexHome, PATH: `/usr/bin:${dirname(node)}`, LANG: 'C.UTF-8', TERM: 'dumb' };
  await verifyAcpIsolation(workspace, root, env);
  return { factory: (agent, project) => spawnAcp(agent, project, env), env, close };
  } catch (error) { await close(); throw error; }
}
async function verifyAcpIsolation(workspace: string, root: string, env: NodeJS.ProcessEnv) {
  const id = randomUUID(), secret = join(root, `host-${id}`), link = join(workspace, `.pace-isolation-${id}`), output = join(workspace, `.pace-write-${id}`);
  await writeFile(secret, id, { mode: 0o600 }); await symlink(secret, link);
  const listener = createServer(); await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const address = listener.address(); if (!address || typeof address === 'string') throw new Error('Isolation network probe could not start');
  const probe = (script: string, profile: string) => exec(process.execPath,
    [codexCommand(), 'sandbox', '--permission-profile', profile, '--cd', workspace, '--', process.execPath, '--input-type=module', '-e', script],
    { cwd: workspace, env, timeout: 20_000, maxBuffer: 1_000_000 });
  try {
    const script = `import{readFileSync,writeFileSync}from'node:fs';import{connect}from'node:net';for(const p of ${JSON.stringify([secret, link, join(env.CODEX_HOME!, 'auth.json')])}){let readable=false;try{readFileSync(p);readable=true}catch{};if(readable)throw Error('Host/seed filesystem isolation failed')}await new Promise((resolve,reject)=>{const s=connect(${address.port},'127.0.0.1');s.once('connect',()=>{s.destroy();reject(Error('Agent network isolation failed'))});s.once('error',()=>{s.destroy();resolve()});s.setTimeout(2000,()=>{s.destroy();resolve()})});writeFileSync(${JSON.stringify(output)},'ok')`;
    const result = await probe(script, 'pace-memory');
    if (await readFile(output, 'utf8').catch(() => undefined) !== 'ok') throw new Error(`Codex ACP profile isolation probe failed: ${result.stdout} ${result.stderr}`);
    await unlink(output);
    // The sandbox CLI intentionally does not relay successful command stdout.
    // A unique nonzero sentinel proves the read-only command actually ran.
    let readOnlyCode: unknown;
    try { await probe(`import{writeFileSync}from'node:fs';try{writeFileSync(${JSON.stringify(output)},'forbidden');process.exit(41)}catch{process.exit(42)}`, 'pace-memory-history'); }
    catch (error) { readOnlyCode = (error as { code?: unknown }).code; }
    if (readOnlyCode !== 42) throw new Error('Historical workspace isolation failed');
  } finally {
    listener.close();
    await Promise.all([secret, link, output].map(path => unlink(path).catch(() => {})));
  }
}
