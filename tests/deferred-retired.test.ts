import { afterEach, expect, it, vi } from 'vitest';
import { newSession } from '../src/core/sessions.js';
import { operation } from '../src/core/operations.js';
import { PromptQueue } from '../src/core/prompt-queue.js';
import { DEFAULT_CONFIG } from '../src/shared/config.js';
let cleanup: (() => void) | undefined;
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useEffect: (effect: () => (() => void)) => { cleanup = effect(); } }));
import { useDeferredTurns } from '../src/components/app/useDeferredTurns.js';
import { store } from '../src/components/app/runtime.js';
afterEach(() => { cleanup?.(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('blocks retired queue/deferred work before scheduler admission over repeated ticks without errors or persistence churn', async () => {
  vi.useFakeTimers();
  const queued = newSession('/fixture', 'manual'), deferred = newSession('/fixture', 'manual');
  const item = { ...operation('legacy text without command', queued.id), intent: 'adopt_side' as const, sourceSideId: 'side' };
  queued.queuedPrompts = [item]; deferred.deferredTurn = { prompt: '/adopt old-source', retryAt: new Date(0).toISOString(), attempt: 1 };
  const queue = new PromptQueue(); queue.restore(queued.id, [item]);
  const runTurn = vi.fn(), addFor = vi.fn(); const load = vi.spyOn(store, 'load');
  useDeferredTurns({ state: { config: DEFAULT_CONFIG, openSessions: [queued, deferred], jobs: { current: new Map() }, latestConfig: { current: DEFAULT_CONFIG }, activeSessionId: { current: queued.id }, sessionLines: { current: new Map() }, setSession: vi.fn(), vexState: 'connected' },
    transcript: { addFor, renderSessionTurns: vi.fn() }, queue: { promptQueue: { current: queue } }, rememberSession: vi.fn(), runTurn } as never);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(runTurn).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled(); expect(addFor).not.toHaveBeenCalled();
  expect(queue.peekOperation(queued.id)).toEqual(item); expect(deferred.deferredTurn).toBeDefined();
});
