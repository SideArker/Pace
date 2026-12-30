import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadRules, saveRule } from '../src/core/rules.js';

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pace-rules-'))); roots.push(root);
  const project = join(root, 'project'), home = join(root, 'codex');
  await mkdir(project); await mkdir(home);
  return { root, project, home };
}

it('respects CODEX_HOME, GEMINI_HOME and reports non-empty overrides without combining their contents', async () => {
  const { root, project, home } = await fixture();
  const geminiHome = join(root, 'gemini');
  await mkdir(geminiHome);
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('GEMINI_HOME', geminiHome);
  await writeFile(join(home, 'AGENTS.md'), 'Global rules');
  await writeFile(join(home, 'AGENTS.override.md'), 'Temporary rules');
  await writeFile(join(geminiHome, 'GEMINI.md'), 'AGY global rules');
  await writeFile(join(project, 'AGENTS.md'), 'Project rules');
  await writeFile(join(project, 'AGENTS.override.md'), '  \n');
  await writeFile(join(project, 'GEMINI.md'), 'AGY project rules');
  const files = await loadRules(project);
  expect(files).toHaveLength(6);
  expect(files[0]).toMatchObject({ scope: 'Global', agent: 'Codex', content: 'Global rules', shadowedBy: join(home, 'AGENTS.override.md') });
  expect(files[2]).toMatchObject({ scope: 'Global', agent: 'AGY', content: 'AGY global rules' });
  expect(files[3]).toMatchObject({ scope: 'Project', agent: 'Shared', content: 'Project rules' }); expect(files[3]!.shadowedBy).toBeUndefined();
  expect(files[5]).toMatchObject({ scope: 'Project', agent: 'AGY', content: 'AGY project rules' });
});

it('lists the Git root to working-directory chain, without unrelated sibling rules', async () => {
  const { project, home } = await fixture(); execFileSync('git', ['init', '-q', project]);
  const cwd = join(project, 'src', 'app'); await mkdir(cwd, { recursive: true });
  await writeFile(join(project, 'src', 'AGENTS.md'), 'Source rules');
  const files = await loadRules(cwd, home);
  expect(files.filter(file => file.scope === 'Project').map(file => file.path)).toEqual([
    join(project, 'AGENTS.md'), join(project, 'AGENTS.override.md'), join(project, 'GEMINI.md'),
    join(project, 'src', 'AGENTS.md'), join(project, 'src', 'AGENTS.override.md'), join(project, 'src', 'GEMINI.md'),
    join(cwd, 'AGENTS.md'), join(cwd, 'AGENTS.override.md'), join(cwd, 'GEMINI.md'),
  ]);
});

it('checks only the working directory outside Git and creates files without changing memory', async () => {
  const { root, project, home } = await fixture();
  await writeFile(join(root, 'AGENTS.md'), 'Parent outside Git');
  const files = await loadRules(project, home);
  expect(files.some(file => file.path === join(root, 'AGENTS.md'))).toBe(false);
  const projectFile = files.find(file => file.path === join(project, 'AGENTS.md'))!;
  const content = '# Rules\r\n\r\nUse Polish: zażółć.\r\n';
  await saveRule(projectFile, content);
  expect(await readFile(projectFile.path, 'utf8')).toBe(content);
  await expect(saveRule(projectFile, 'Stale create')).rejects.toThrow('changed elsewhere');
  expect(await readdir(project)).toEqual(['AGENTS.md']);
});

it('preserves file mode, accepts an empty edit and rejects an external replacement', async () => {
  const { project, home } = await fixture(), path = join(project, 'AGENTS.md');
  await writeFile(path, 'Original'); await chmod(path, 0o600);
  const file = (await loadRules(project, home)).find(file => file.path === path)!;
  await saveRule(file, '');
  expect(await readFile(path, 'utf8')).toBe('');
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
  await expect(saveRule(file, 'Old draft')).rejects.toThrow('changed elsewhere');
  expect(await readdir(project)).toEqual(['AGENTS.md']);
});

it('allows only one concurrent editor to save the same baseline', async () => {
  const { project, home } = await fixture();
  const file = (await loadRules(project, home)).find(file => file.path === join(project, 'AGENTS.md'))!;
  const results = await Promise.allSettled([saveRule(file, 'First'), saveRule(file, 'Second')]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(['First', 'Second']).toContain(await readFile(file.path, 'utf8'));
  expect(await readdir(project)).toEqual(['AGENTS.md']);
});

it('refuses symlinks and preserves the linked target', async () => {
  const { root, project, home } = await fixture();
  const target = join(root, 'original'); await writeFile(target, 'Keep me'); await symlink(target, join(project, 'AGENTS.md'));
  const file = (await loadRules(project, home)).find(file => file.path === join(project, 'AGENTS.md'))!;
  expect(file.error).toContain('symlinks');
  await expect(saveRule(file, 'Replace')).rejects.toThrow('symlinks');
  expect(await readFile(target, 'utf8')).toBe('Keep me');
});
