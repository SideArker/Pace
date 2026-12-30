import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { acquireProcessLock } from './process-lock.js';

const run = promisify(execFile);
export type RuleFile = {
  path: string;
  scope: 'Global' | 'Project';
  agent?: 'Shared' | 'Codex' | 'AGY';
  content: string | null;
  mode?: number;
  error?: string;
  shadowedBy?: string;
};

const ALLOWED_RULE_NAMES = ['AGENTS.md', 'AGENTS.override.md', 'GEMINI.md'] as const;

async function readRule(path: string): Promise<Pick<RuleFile, 'content' | 'mode'>> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('Open this path in your editor: only regular files can be edited here (no symlinks).');
    return { content: await readFile(path, 'utf8'), mode: info.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: null };
    throw error;
  }
}

export async function loadRules(
  project: string,
  codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  agyHome = process.env.GEMINI_HOME ?? join(homedir(), '.gemini'),
): Promise<RuleFile[]> {
  const cwd = await realpath(project);
  let root = cwd;
  try { root = await realpath((await run('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 5000 })).stdout.trim()); }
  catch { /* Outside Git, check only the working directory. */ }
  const projectDirs = [root];
  const nested = relative(root, cwd);
  if (nested && nested !== '..' && !nested.startsWith(`..${sep}`)) {
    let directory = root;
    for (const part of nested.split(sep)) { directory = join(directory, part); projectDirs.push(directory); }
  }
  const files: RuleFile[] = [];
  // Global Codex rules
  const globalCodex = await Promise.all(['AGENTS.override.md', 'AGENTS.md'].map(async (name): Promise<RuleFile> => {
    const path = join(resolve(codexHome), name);
    try { return { path, scope: 'Global', agent: 'Codex', ...await readRule(path) }; }
    catch (error) { return { path, scope: 'Global', agent: 'Codex', content: null, error: String(error) }; }
  }));
  if (globalCodex[0]!.content?.trim()) globalCodex[1]!.shadowedBy = globalCodex[0]!.path;
  files.push(globalCodex[1]!, globalCodex[0]!);

  // Global AGY / Gemini rules
  const globalAgyPath = join(resolve(agyHome), 'GEMINI.md');
  try { files.push({ path: globalAgyPath, scope: 'Global', agent: 'AGY', ...await readRule(globalAgyPath) }); }
  catch (error) { files.push({ path: globalAgyPath, scope: 'Global', agent: 'AGY', content: null, error: String(error) }); }

  // Project shared AGENTS.md / AGENTS.override.md + AGY GEMINI.md
  for (const directory of projectDirs) {
    const [override, standard, gemini] = await Promise.all(['AGENTS.override.md', 'AGENTS.md', 'GEMINI.md'].map(async (name): Promise<RuleFile> => {
      const path = join(directory, name);
      const agent = name === 'GEMINI.md' ? 'AGY' as const : 'Shared' as const;
      try { return { path, scope: 'Project', agent, ...await readRule(path) }; }
      catch (error) { return { path, scope: 'Project', agent, content: null, error: String(error) }; }
    }));
    if (override!.content?.trim()) standard!.shadowedBy = override!.path;
    files.push(standard!, override!, gemini!);
  }
  return files;
}

export async function saveRule(file: RuleFile, content: string): Promise<void> {
  if (!ALLOWED_RULE_NAMES.includes(basename(file.path) as typeof ALLOWED_RULE_NAMES[number])) {
    throw new Error('Select an AGENTS.md, AGENTS.override.md, or GEMINI.md instruction file.');
  }
  if (file.error) throw new Error(file.error);
  await mkdir(dirname(file.path), { recursive: true, mode: 0o700 });
  const lock = await acquireProcessLock(`${file.path}.pace-lock`);
  const temp = `${file.path}.${randomUUID()}.tmp`;
  try {
    const current = await readRule(file.path);
    if (current.content !== file.content) throw new Error('This file changed elsewhere. Your draft is preserved; reopen Rules to load the latest version before saving.');
    await writeFile(temp, content, { encoding: 'utf8', mode: current.mode ?? 0o644, flag: 'wx' });
    if (current.mode !== undefined) await chmod(temp, current.mode);
    // Recheck after writing the temporary file, including edits from external editors.
    if ((await readRule(file.path)).content !== file.content) throw new Error('This file changed elsewhere. Your draft is preserved; reload before saving.');
    await rename(temp, file.path);
  } finally {
    try { await rm(temp, { force: true }); }
    finally { await lock.release(); }
  }
}

export const rulesService = { load: loadRules, save: saveRule };
