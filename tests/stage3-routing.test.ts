import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, DEFAULT_CONFIG } from '../src/shared/config.js';
import { newSession, PaceStore } from '../src/core/sessions.js';
import { parseSession } from '../src/core/session-record.js';
import { durableRunner } from '../src/core/task-execution.js';
import { saveContextSharing, saveRoutingSelection } from '../src/core/operations.js';
import { contextModels } from '../src/core/context-transfer.js';
import { chosenRoute, routeChoices } from '../src/core/routing/router.js';
import { stageRequest } from '../src/core/vex/requests.js';
import { projectVexRequest } from '../src/core/vex/context.js';
import { AgentRuntime } from '../src/integrations/agent-runtime.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const codex = { agent: 'codex', backend: 'acp', model: 'same-model' };
const agy = { agent: 'agy', backend: 'acp', model: 'same-model' };
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'pace-stage3-')); roots.push(root); const store = new PaceStore(root); const session = newSession(root, 'manual'); session.route = codex; await store.save(session); return { root, store, session }; }
it('migrates only executable v2 routes, preserving history, native IDs and explicit ACP preferences', () => {
  const old = { ...codex, backend: 'app-server', settings: { profileId: 'native-profile' } };
  const config = parseConfig({ ...DEFAULT_CONFIG, models: [{ ...old, settings: undefined, efforts: ['high'], enabled: true }, { ...codex, efforts: [], enabled: false }], defaultRoute: old });
  expect(config.models).toEqual([{ ...codex, efforts: [], enabled: false, defaultEffort: undefined, settings: undefined }]);
  expect(config.defaultRoute).toEqual({ ...old, backend: 'acp' });
  const source = newSession('/tmp/project', 'manual'); source.route = old; source.threadId = 'native-id'; source.agentSession = { ...old, id: 'native-id' };
  source.turns = [{ prompt: 'Earlier', result: 'Evidence', at: 'earlier', route: old }];
  const bytes = JSON.stringify(source), migrated = parseSession(source, source.projectPath)!;
  expect(migrated.route.backend).toBe('acp'); expect(migrated.agentSession).toMatchObject({ backend: 'acp', id: 'native-id' });
  expect(migrated.turns[0]!.route?.backend).toBe('app-server'); expect(JSON.stringify(source)).toBe(bytes);
  expect(parseSession(migrated, source.projectPath)).toEqual(migrated);
});
it('maps 64 unpriced native-default routes with colliding model names and preserves every candidate within the payload budget', () => {
  const models = Array.from({ length: 64 }, (_, index) => ({ agent: index % 2 ? 'agy' : 'codex', backend: 'acp', model: `model-${index >> 1}`, efforts: [], capabilities: { images: { status: 'unavailable' as const } } }));
  const request = stageRequest('Inspect this synthetic fixture', [], models, 'Inspect');
  const projected = projectVexRequest(request).request;
  expect(projected.options).toHaveLength(64);
  for (const [index, option] of projected.options.entries()) {
    expect(option.description).toContain(`${models[index]!.agent}/acp/`);
    expect(chosenRoute(option.id, models)).toMatchObject({ agent: models[index]!.agent, backend: 'acp', model: models[index]!.model });
  }
  expect(request.context.availableModels).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'agy', runtimeCapabilities: { images: { status: 'unavailable' } } })]));
  expect(() => routeChoices([...models, { ...models[0]!, model: 'overflow' }])).toThrow('at most 64');
});
it('keeps auto within the current provider until conversation opt-in, persists revocation and rejects invalid flags', async () => {
  const { root, store, session } = await fixture();
  const models = [{ ...codex, efforts: [] }, { ...agy, efforts: [] }];
  expect(contextModels(session, models)).toEqual([models[0]]);
  const allowed = await saveContextSharing(store, session, true);
  expect(contextModels(allowed, models)).toEqual(models);
  const restarted = (await new PaceStore(root).load(root, session.id))!;
  expect(restarted.allowCrossProviderContext).toBe(true);
  await saveContextSharing(store, restarted, false);
  expect((await store.load(root, session.id))!.allowCrossProviderContext).toBe(false);
  expect(parseSession({ ...session, allowCrossProviderContext: 'yes' }, root)).toBeUndefined();
});
it('checks latest consent before inference and never exposes the raw Pace JSON path', async () => {
  const { root, store, session } = await fixture();
  session.turns = [{ prompt: 'Synthetic source', result: 'PUBLIC_MARKER', at: 'earlier', route: codex }]; await store.saveChanges(session);
  const allowed = await saveContextSharing(store, session, true);
  const stale = structuredClone(allowed);
  await saveContextSharing(store, allowed, false);
  const run = vi.fn(async () => ({ result: 'done', completed: true }));
  await expect(durableRunner({ run }, store, stale, 'main', 'final', false).run('Continue', root, agy, undefined, () => {})).rejects.toThrow('Cross-provider context transfer is disabled');
  expect(run).not.toHaveBeenCalled();
  const current = (await store.load(root, session.id))!;
  await expect(saveRoutingSelection(store, current, agy)).rejects.toThrow('Cross-provider context transfer is disabled');
  const granted = await saveContextSharing(store, current, true);
  const calls: string[] = [];
  await durableRunner({ run: async prompt => { calls.push(prompt); return { result: 'done', completed: true, threadId: 'agy-native' }; } }, store, granted, 'main', 'final', false).run('Continue', root, agy, undefined, () => {});
  expect(calls[0]).not.toContain(`${session.id}.json`);
  expect(await readFile(join(store.sessionDir(root), `${session.id}.json`), 'utf8')).toContain('PUBLIC_MARKER');
});
it('rejects the removed executable backend without starting an ACP agent', async () => {
  await expect(new AgentRuntime().run('No launch', process.cwd(), { ...codex, backend: 'app-server' }, undefined, () => {})).rejects.toThrow('No agent runtime for codex/app-server');
});
