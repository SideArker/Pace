import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isolatedAppServer } from '../src/benchmark/isolation.js';
import { AppServer } from '../src/integrations/app-server-process.js';
import { AppServerRunner } from '../src/integrations/app-server-runner.js';
import { loadRules, saveRule } from '../src/core/rules.js';
import { parseConfig } from '../src/shared/config.js';
import { redactTrace } from '../src/core/prompt-trace.js';

// Opt-in only: at most two real model calls, with isolated instructions and no memory.
const root = await mkdtemp(join(tmpdir(), 'pace-rules-proof-'));
const report: { status?: string; reason?: string; cases: Record<string, unknown>[] } = { cases: [] };
try {
  const project = join(root, 'fixture'); await mkdir(project);
  const launch = await isolatedAppServer(project, root);
  const home = launch.env.CODEX_HOME!;
  const marker = randomUUID().replaceAll('-', '').slice(0, 12);
  const global = `global_${marker}`, base = `base_${marker}`, first = `override_${marker}`, second = `updated_${marker}`;
  await writeFile(join(home, 'AGENTS.md'), `When asked for rule markers, your whole final response must contain only GLOBAL_RULE_MARKER followed by a space followed by PROJECT_RULE_MARKER. Do not call tools. GLOBAL_RULE_MARKER = ${global}\n`);
  await writeFile(join(project, 'AGENTS.md'), `PROJECT_RULE_MARKER = ${base}\n`);
  await writeFile(join(project, 'AGENTS.override.md'), `PROJECT_RULE_MARKER = ${first}\n`);
  const configured = parseConfig(JSON.parse(await readFile(join(homedir(), '.pace', 'v2', 'config.json'), 'utf8')));
  const route = configured.defaultRoute;
  const runner = new AppServerRunner((message, exit) => new AppServer(message, exit, false, launch), undefined, false, 'pace-memory');
  const invoke = async (label: string, expected: string) => {
    const result = await runner.run('Return the rule markers.', project, route, undefined, event => {
      if (event.kind === 'approval') event.respond('decline');
      if (event.kind === 'question') event.respond({});
    }, AbortSignal.timeout(60_000), 'main', [], 'limited', undefined, { disabled: true });
    report.cases.push({ case: label, completed: result.completed, model: route.model, threadId: result.threadId, usage: result.knownUsage ?? result.usage ?? null });
    assert(result.completed);
    assert.equal(result.result.trim(), expected);
  };
  await invoke('global instructions plus project override', `${global} ${first}`);
  const file = (await loadRules(project, home)).find(file => file.path === join(project, 'AGENTS.override.md'))!;
  await saveRule(file, `PROJECT_RULE_MARKER = ${second}\n`);
  await invoke('saved edit loaded by a fresh thread', `${global} ${second}`);
  report.status = 'passed';
} catch (error) {
  report.status = 'failed'; report.reason = redactTrace(String(error)).slice(0, 1200); process.exitCode = 1;
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
console.log(JSON.stringify(report, null, 2));
