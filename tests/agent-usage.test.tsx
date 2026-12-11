import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderToString } from 'ink';
import { parseAgyUsage, parseCodexStatus, readInstalledUsage } from '../src/integrations/usage.js';
import { UsageBar } from '../src/components/UsageBar.js';
import * as login from '../src/integrations/agent-login.js';
import * as status from '../src/integrations/agent-status.js';
import { showCommandInfo } from '../src/components/app/info-commands.js';
import { newSession, PaceStore } from '../src/core/sessions.js';

afterEach(() => vi.restoreAllMocks());
it('reads all native AGY quota groups, including reset times, without guessing missing values', () => {
  const limits = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini', buckets: [{ window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-12-15T00:00:00Z' }, { window: '5h', remaining_fraction: 1 }] },
    { name: 'Claude', buckets: [{ window: '5h', remaining_fraction: 0.25 }, { remaining_fraction: -1 }, { remaining_fraction: '1' }] },
  ] } } });
  expect(limits?.windows).toHaveLength(3);
  expect(limits?.primary).toMatchObject({ group: undefined, usedPercent: 40, windowDurationMins: 10080, resetsAt: Date.parse('2026-12-15T00:00:00Z') / 1000 });
  expect(parseAgyUsage(null)).toBeUndefined();
});
it('parses only quota lines from local Codex ACP status, excluding account identity and context usage', () => {
  const limits = parseCodexStatus('**Account:** PRIVATE\n**Context window:** 25% used\n**5h limit:** 70% left (resets 12:00)\n**Weekly limit:** 49% left\n**Other:** 101% left');
  expect(limits?.windows).toHaveLength(2);
  expect(limits?.primary).toMatchObject({ usedPercent: 30, windowDurationMins: 300 });
  expect(limits?.secondary).toMatchObject({ usedPercent: 51, windowDurationMins: 10080 });
  expect(JSON.stringify(limits)).not.toContain('PRIVATE');
  expect(parseCodexStatus('**Limits:** data not available yet')).toBeUndefined();
});
it('checks each integration, skips missing agents and reports native quota failure independently', async () => {
  const check = vi.spyOn(login, 'inspectAgentInstallation').mockImplementation(async agent => ({ agent, installed: agent === 'codex', loginStatus: 'unknown' }));
  vi.spyOn(status, 'readCodexStatus').mockRejectedValue(new Error('offline'));
  expect(await readInstalledUsage('/tmp')).toEqual([{ agent: 'codex', error: 'Account limits unavailable; check /agents' }]);
  expect(check.mock.calls.map(args => args[0])).toEqual(['codex', 'agy']);
});
it.each([30, 80])('renders separate native quota and unavailable states at %i columns', width => {
  const text = renderToString(<UsageBar width={width} providers={[
    { agent: 'codex', limits: { primary: { usedPercent: 20, windowDurationMins: 300 } } },
    { agent: 'agy', error: 'Account limits unavailable' },
  ]} />, { columns: width });
  expect(text).toContain('Codex Usage'); expect(text).toContain('Agy Usage');
  expect(text).toContain('80% left'); expect(text).toContain('Account limits unavailable');
});
it('exposes installation, native version and login status through /agents', async () => {
  vi.spyOn(login, 'inspectAgentInstallation').mockImplementation(async agent => ({ agent, installed: agent === 'codex', version: 'codex-cli 1.0', loginStatus: 'unknown' }));
  const lines: string[] = [];
  await showCommandInfo('/agents', [], { session: newSession('/tmp', 'manual'), store: new PaceStore('/tmp'), installedVersion: '1', setMcpOpen: () => {}, setKnownModels: () => {}, add: (_, text) => { lines.push(text); } });
  expect(lines.join('\n')).toContain('codex: installed (codex-cli 1.0)');
  expect(lines.join('\n')).toContain('agy: Unavailable');
  expect(lines.join('\n')).toContain('Login unconfirmed');
});

it('uses only native /status in a disposable ACP session and closes the worker', async () => {
  const file = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  const children: ReturnType<typeof spawn>[] = [];
  const result = await status.readCodexStatus('/tmp', () => {
    const child = spawn(process.execPath, [file, 'echo'], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child); return child;
  });
  expect(JSON.parse(result).prompt).toEqual([{ type: 'text', text: '/status' }]);
  expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
});

it.each([30, 80])('standardizes native quota names and nests the shared Claude pool at %i columns', width => {
  const codex = parseCodexStatus('**codex 5h limit:** 74% left\n**codex Weekly limit:** 34% left');
  const agy = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.58 }, { window: '5h', remaining_fraction: 0.99 }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1 }, { window: '5h', remaining_fraction: 1 }] },
    { name: 'Future models', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] },
  ] } } });
  const text = renderToString(<UsageBar width={width} providers={[{ agent: 'codex', limits: codex }, { agent: 'agy', limits: agy }]} />, { columns: width });
  expect(text.match(/\[5h limit\]/g)).toHaveLength(3);
  expect(text.match(/\[7d limit\]/g)).toHaveLength(4);
  expect(text).toContain('Agy Claude Usage');
  expect(text).toContain('Agy Future models Usage');
  expect(text.indexOf('Agy Usage')).toBeLessThan(text.indexOf('Agy Claude Usage'));
  expect(text.indexOf('[5h limit]')).toBeLessThan(text.indexOf('[7d limit]'));
  expect(text).not.toContain('Weekly');
  expect(text).not.toContain('Gemini Models');
  expect(text).toContain('58% left');
  expect(text).toContain('99% left');
});
