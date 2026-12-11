import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentManifestSource, currentVersionManifest, modelRates, newerPaceVersion, parseVersionManifest, refreshVersionManifest } from '../src/core/routing/pricing.js';

it('validates the published catalog and compares installed versions numerically', () => {
  const manifest = currentVersionManifest();
  expect(manifest.models?.['gpt-6.1-sol']?.defaultEffort).toBe('medium');
  expect(manifest.pricing.rates['gpt-6.1-sol']).toEqual({ input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10 });
  expect(manifest.pricing.rates['gpt-6.2-astra']).toEqual({ input: 8, cachedInput: 0.4, cacheWriteInput: 10, output: 40 });
  expect(manifest.pricing.rates['gpt-6.2-sol']).toEqual({ input: 2, cachedInput: 0.1, cacheWriteInput: 2.5, output: 10 });
  expect(manifest.pricing.rates['gpt-6.1-terra']).toEqual({ input: 1, cachedInput: 0.05, cacheWriteInput: 1.25, output: 5 });
  expect(Object.keys(manifest.pricing.rates).every(model => /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/.test(model))).toBe(true);
  expect(newerPaceVersion('0.9.9', '0.10.0')).toBe(true);
  expect(newerPaceVersion('1.0.0', '0.99.0')).toBe(false);
  expect(parseVersionManifest({ ...manifest, pricing: { ...manifest.pricing, rates: { bad: { input: -1 } } } }).pricing.rates).toEqual({});
  expect(parseVersionManifest({ ...manifest, pricing: null }).models).toEqual(manifest.models);
  expect(() => parseVersionManifest({ ...manifest, models: { 'gpt-6.1-sol': { efforts: ['max'], defaultEffort: 'max' } } })).toThrow();
});

it('refreshes prices from GitHub and uses cached data when offline', async () => {
  const base = currentVersionManifest();
  const dir = await mkdtemp(join(tmpdir(), 'pace-manifest-'));
  const cache = join(dir, 'versions-cache.json');
  const updated = { ...base, pricing: {
    ...base.pricing, rates: { ...base.pricing.rates, 'gpt-6.1-sol': { input: 3, cachedInput: 0.15, cacheWriteInput: 3.75, output: 15 } },
  } };
  const success = async () => new Response(JSON.stringify(updated), { status: 200 });
  const offline = async (): Promise<Response> => { throw new Error('offline'); };
  try {
    expect((await refreshVersionManifest(success as typeof fetch, cache, true)).pace.latest).toBe(base.pace.latest);
    expect(currentManifestSource()).toBe('github');
    expect(modelRates('gpt-6.1-sol')?.input).toBe(3);
    const older = { ...base, pace: { ...base.pace, latest: '0.0.0' } };
    await refreshVersionManifest((async () => new Response(JSON.stringify(older))) as typeof fetch, cache, true);
    expect(currentVersionManifest().pace.latest).toBe(base.pace.latest);
    expect(modelRates('gpt-6.1-sol')?.input).toBe(3);
    expect((await refreshVersionManifest(offline as typeof fetch, cache, true)).pricing.rates['gpt-6.1-sol']?.input).toBe(3);
    expect(currentManifestSource()).toBe('cache');
  } finally {
    await refreshVersionManifest((async () => new Response(JSON.stringify(base))) as typeof fetch, cache, true);
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps Dev updates separate from Stable and orders prerelease identifiers', () => {
  expect(newerPaceVersion('1.1.0', '2.0.0-dev.1')).toBe(false);
  expect(newerPaceVersion('2.0.0-dev.1', '2.0.0-dev.2')).toBe(true);
  expect(newerPaceVersion('2.0.0-dev.9', '2.0.0-dev.10')).toBe(true);
  expect(newerPaceVersion('2.0.0-dev.2', '2.0.0')).toBe(true);
  expect(newerPaceVersion('2.0.0-dev.2', '1.1.0')).toBe(false);
  expect(newerPaceVersion('2.0.0+build.1', '2.0.0+build.2')).toBe(false);
});

it('validates independent release channels without promoting Dev into latest', () => {
  const base = currentVersionManifest();
  const manifest = parseVersionManifest({ ...base, pace: { ...base.pace, channels: { stable: base.pace.latest, legacy: '1.1.0', dev: '2.0.0-dev.1' } } });
  expect(manifest.pace.channels?.dev).toBe('2.0.0-dev.1');
  expect(() => parseVersionManifest({ ...base, pace: { ...base.pace, latest: '2.0.0-dev.1' } })).toThrow();
  expect(() => parseVersionManifest({ ...base, pace: { ...base.pace, channels: { stable: '2.0.0-dev.1' } } })).toThrow('release channels');
});
