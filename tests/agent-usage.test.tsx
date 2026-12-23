import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { renderToString } from 'ink';
import {
  createCachedUsageReader,
  filterModelsByUsage,
  flattenUsageBars,
  parseAgyAcpUsage,
  parseAgyUsage,
  parseCodexStatus,
  parseJsonPayload,
  parseResetTimestamp,
  readInstalledUsage,
  selectUsageBars,
  sessionUsageRoute,
  usageBarKey,
} from '../src/integrations/usage.js';
import { DEFAULT_CONFIG, parseConfig } from '../src/shared/config.js';
import { resolveUsageLayout, UsageBar } from '../src/components/UsageBar.js';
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
  expect(limits?.primary).toMatchObject({ usedPercent: 30, windowDurationMins: 300, resetText: '12:00' });
  expect(limits?.secondary).toMatchObject({ usedPercent: 51, windowDurationMins: 10080 });
  expect(limits?.secondary?.resetText).toBeUndefined();
  expect(JSON.stringify(limits)).not.toContain('PRIVATE');
  expect(parseCodexStatus('**Limits:** data not available yet')).toBeUndefined();
});

it('extracts JSON safely from noisy AGY stdout and validates usageDisplay config', () => {
  const payload = parseJsonPayload('Warning: experimental flag\n{"command":{"data":{"groups":[{"name":"Gemini","buckets":[{"window":"5h","remaining_fraction":0.8}]}]}}}\n');
  expect(parseAgyUsage(payload)?.windows).toHaveLength(1);
  expect(parseJsonPayload('not json at all')).toBeUndefined();

  const parsed = parseConfig({ ...DEFAULT_CONFIG, usageDisplay: { mode: 'pinned', pinned: ['codex:default:300', 'codex:default:300'], maxBars: 4 } });
  expect(parsed.usageDisplay).toEqual({ mode: 'pinned', pinned: ['codex:default:300'], maxBars: 4 });
  expect(() => parseConfig({ ...DEFAULT_CONFIG, usageDisplay: { mode: 'bogus' } })).toThrow(/usageDisplay\.mode/);
  expect(() => parseConfig({ ...DEFAULT_CONFIG, usageDisplay: { mode: 'smart', maxBars: 0 } })).toThrow(/usageDisplay\.maxBars/);
});

it('Smart mode exposes available bars for layout selection, prioritizes the active route, and supports pinned/off modes', () => {
  const providers = [
    {
      agent: 'codex' as const,
      limits: {
        windows: [
          { usedPercent: 71, windowDurationMins: 300 },
          { usedPercent: 73, windowDurationMins: 10080 },
        ],
      },
    },
    {
      agent: 'agy' as const,
      limits: {
        windows: [
          { usedPercent: 3, windowDurationMins: 300 },
          { usedPercent: 43, windowDurationMins: 10080 },
          { group: 'Claude', usedPercent: 0, windowDurationMins: 300 },
          { group: 'Claude', usedPercent: 0, windowDurationMins: 10080 },
        ],
      },
    },
  ];

  // Layout selection can choose from every available window, with the active route first.
  const codexSelection = selectUsageBars(providers, { activeRoute: { agent: 'codex', model: 'gpt-6.2-sol' } });
  expect(codexSelection.bars.map(bar => bar.key)).toEqual([
    'codex:default:300',
    'codex:default:10080',
    'agy:default:300',
    'agy:default:10080',
    'agy:Claude:300',
    'agy:Claude:10080',
  ]);
  expect(codexSelection.hiddenCount).toBe(0);

  // Conversation on AGY Claude -> Agy Claude 5h/7d prioritized first
  const claudeSelection = selectUsageBars(providers, { activeRoute: { agent: 'agy', model: 'claude-sonnet-4' } });
  expect(claudeSelection.bars.slice(0, 2).map(bar => bar.key)).toEqual([
    'agy:Claude:300',
    'agy:Claude:10080',
  ]);
  expect(claudeSelection.bars).toHaveLength(6);

  // Low quota (<25% left) on AGY Claude gets promoted even during a Codex conversation
  const lowClaudeProviders = [
    providers[0]!,
    {
      agent: 'agy' as const,
      limits: {
        windows: [
          { usedPercent: 3, windowDurationMins: 300 },
          { usedPercent: 43, windowDurationMins: 10080 },
          { group: 'Claude', usedPercent: 85, windowDurationMins: 300 },
          { group: 'Claude', usedPercent: 10, windowDurationMins: 10080 },
        ],
      },
    },
  ];
  const lowSelection = selectUsageBars(lowClaudeProviders, { activeRoute: { agent: 'codex', model: 'gpt-6.2-sol' } });
  expect(lowSelection.bars.map(bar => bar.key)).toContain('agy:Claude:300');

  // Pinned mode keeps exact selected bars
  const pinnedKey = usageBarKey('agy', { group: 'Claude', usedPercent: 0, windowDurationMins: 300 });
  const pinnedSelection = selectUsageBars(providers, {
    display: { mode: 'pinned', pinned: ['codex:default:300', pinnedKey] },
  });
  expect(pinnedSelection.bars.map(bar => bar.key)).toEqual(['codex:default:300', pinnedKey]);
  expect(pinnedSelection.hiddenCount).toBe(4);

  // Off mode hides all dock bars
  const offSelection = selectUsageBars(providers, { display: { mode: 'off' } });
  expect(offSelection.bars).toEqual([]);
  expect(offSelection.hiddenCount).toBe(6);

  // sessionUsageRoute follows latest turn route in auto mode and explicit session.route in manual mode
  expect(sessionUsageRoute({
    routingMode: 'auto',
    route: { agent: 'codex', backend: 'acp', model: 'gpt-6.2-sol' },
    turns: [{ prompt: 'hi', result: 'ok', at: 'now', route: { agent: 'agy', backend: 'acp', model: 'claude-4' } }],
  })?.model).toBe('claude-4');
  expect(sessionUsageRoute({
    routingMode: 'manual',
    route: { agent: 'codex', backend: 'acp', model: 'gpt-6.2-sol' },
    turns: [{ prompt: 'hi', result: 'ok', at: 'now', route: { agent: 'agy', backend: 'acp', model: 'claude-4' } }],
  })?.model).toBe('gpt-6.2-sol');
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
it('opens the interactive Agents Manager through /agents', async () => {
  const lines: string[] = [];
  const setAgentsOpen = vi.fn();
  await showCommandInfo('/agents', [], { session: newSession('/tmp', 'manual'), store: new PaceStore('/tmp'), installedVersion: '1', setMcpOpen: () => {}, setAgentsOpen, refreshModelCatalog: () => {}, setKnownModels: () => {}, add: (_, text) => { lines.push(text); } });
  expect(setAgentsOpen).toHaveBeenCalledWith(true);
  expect(lines).toEqual([]);
});

it('uses only advertised /status in a disposable ACP session and closes the worker', async () => {
  const file = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  const children: ReturnType<typeof spawn>[] = [];
  const result = await status.readCodexStatus('/tmp', () => {
    const child = spawn(process.execPath, [file, 'echo-quota-commands'], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child); return child;
  });
  expect(JSON.parse(result).prompt).toEqual([{ type: 'text', text: '/status' }]);
  expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
});

it.each([30, 80])('standardizes native quota names and shows all Smart bars when height is not constrained at %i columns', width => {
  const codex = parseCodexStatus('**codex 5h limit:** 74% left (resets 12:00)\n**codex Weekly limit:** 34% left');
  const agy = parseAgyUsage({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.58 }, { window: '5h', remaining_fraction: 0.99 }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1 }, { window: '5h', remaining_fraction: 1 }] },
    { name: 'Future models', buckets: [{ window: 'weekly', remaining_fraction: 0.5 }] },
  ] } } });
  const providers = [{ agent: 'codex' as const, limits: codex }, { agent: 'agy' as const, limits: agy }];

  // Smart mode uses available height rather than a fixed four-bar limit.
  const compactText = renderToString(<UsageBar width={width} providers={providers} />, { columns: width });
  expect(compactText.match(/\[(?:5h|7d)\]/g)).toHaveLength(7);
  expect(compactText).not.toContain('Reset time unavailable');
  expect(compactText).not.toContain('Account limits');
  expect(compactText).not.toContain('Weekly');
  expect(compactText).not.toContain('Gemini Models');
  // Every rendered progress bar should share the exact same block width (no jagged stair-stepping)
  const barWidths = [...compactText.matchAll(/[█░]+/g)].map(match => match[0].length);
  expect(new Set(barWidths).size).toBe(1);

  // With maxBars raised, all standardized groups render cleanly
  const fullText = renderToString(<UsageBar width={width} providers={providers} display={{ mode: 'smart', maxBars: 8 }} />, { columns: width });
  expect(fullText.match(/\[5h\]/g)).toHaveLength(3);
  expect(fullText.match(/\[7d\]/g)).toHaveLength(4);
  expect(fullText).toContain('Agy Claude Usage');
  expect(fullText).toContain('Agy Future models Usage');
  expect(fullText).toContain('58% left');
  expect(fullText).toContain('99% left');

  // Switching activeRoute keeps Agy Claude Usage prominent without hiding other available windows.
  const claudeText = renderToString(
    <UsageBar width={width} providers={providers} activeRoute={{ agent: 'agy', model: 'claude-sonnet-4' }} />,
    { columns: width },
  );
  expect(claudeText).toContain('Agy Claude Usage');
  expect(claudeText.match(/\[(?:5h|7d)\]/g)).toHaveLength(7);
});

it('derives Smart and pinned bar counts from available height and ignores legacy maxBars', () => {
  const readings = [{ agent: 'codex' as const, limits: { windows: Array.from({ length: 9 }, (_, index) => ({ usedPercent: index * 10, windowDurationMins: 60 * (index + 1) })) } }];
  expect(selectUsageBars(readings).bars).toHaveLength(9);
  const roomy = resolveUsageLayout(readings, { width: 60, height: 16 });
  expect(roomy.selected.bars).toHaveLength(9);
  expect(roomy.estimatedRows).toBe(12);
  const constrained = resolveUsageLayout(readings, { width: 60, height: 10 });
  expect(constrained.selected.bars).toHaveLength(6);
  expect(constrained.estimatedRows).toBe(10);
  const constrainedFrame = stripVTControlCharacters(renderToString(<UsageBar width={60} height={10} providers={readings} />, { columns: 60 }));
  expect(constrainedFrame.match(/\[(?:\d+h|\d+d|unknown)\]/g)).toHaveLength(6);
  expect(constrainedFrame).toContain("6/9 shown");
  expect(constrainedFrame.trimEnd().split("\n")).toHaveLength(10);
  const smartWithLegacyCap = resolveUsageLayout(readings, { width: 60, height: 12, display: { mode: 'smart', maxBars: 3 } });
  expect(smartWithLegacyCap.selected.bars).toHaveLength(9);
  const sixPins = readings[0]!.limits.windows.slice(0, 6).map(window => `codex:default:${window.windowDurationMins}`);
  const pinnedSelection = selectUsageBars(readings, { display: { mode: 'pinned', pinned: sixPins, maxBars: 4 } });
  expect(pinnedSelection.bars).toHaveLength(6);
  const pinnedRoomy = resolveUsageLayout(readings, { width: 60, height: 12, display: { mode: 'pinned', pinned: sixPins, maxBars: 4 } });
  expect(pinnedRoomy.selected.bars).toHaveLength(6);
  const pinnedConstrained = resolveUsageLayout(readings, { width: 60, height: 8, display: { mode: 'pinned', pinned: sixPins, maxBars: 4 } });
  expect(pinnedConstrained.selected.bars).toHaveLength(4);
  expect(pinnedConstrained.estimatedRows).toBe(8);
});

it('parses AGY ACP /usage quota sections strictly without inferring limits from session token totals or calling native CLI', async () => {
  const sample = [
    '### Session',
    '- Context: 250000 / 1048576 tokens (24%)',
    '- Total tokens: 250000',
    '',
    '### Quota',
    '- **Gemini Models**',
    '  - Weekly Limit Remaining: 71% (resets 2026-12-22 22:51 CET)',
    '  - Five Hour Limit Remaining: 50% (resets 2026-12-16 19:08 CET)',
    '- **Claude and GPT models**',
    '  - Weekly Limit Remaining: 38% (resets 2026-12-20 19:50 CET)',
    '  - Five Hour Limit Remaining: 100%',
  ].join('\n');
  const parsed = parseAgyAcpUsage(sample);
  expect(parsed?.windows).toHaveLength(4);
  expect(parsed?.windows?.[0]).toMatchObject({ usedPercent: 29, windowDurationMins: 10080 });
  expect(parsed?.windows?.[0]?.group).toBeUndefined();
  expect(parsed?.windows?.[0]?.resetsAt).toBeGreaterThan(0);
  expect(parsed?.windows?.[1]).toMatchObject({ usedPercent: 50, windowDurationMins: 300 });
  expect(parsed?.windows?.[1]?.group).toBeUndefined();
  expect(parsed?.windows?.[2]).toMatchObject({ group: 'Claude', usedPercent: 62, windowDurationMins: 10080 });
  expect(parsed?.windows?.[3]).toMatchObject({ group: 'Claude', usedPercent: 0, windowDurationMins: 300 });

  // Session token totals alone must NEVER be treated as account quota.
  expect(parseAgyAcpUsage('### Session\n- Context: 500000 / 1048576 tokens (48%)\n- Total tokens: 500000')).toBeUndefined();
  expect(parseAgyAcpUsage('### Quota\n- **Gemini Models**\n  - Unexpected format')).toBeUndefined();

  // Verify readAgyUsage runs `/usage` over ACP when advertised and closes the disposable worker.
  const file = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  const children: ReturnType<typeof spawn>[] = [];
  const raw = await status.readAgyUsage('/tmp', () => {
    const child = spawn(process.execPath, [file, 'echo-quota-commands'], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child); return child;
  });
  expect(JSON.parse(raw).prompt).toEqual([{ type: 'text', text: '/usage' }]);
  expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);

  // Static A06/A07 guard: usage.ts must NOT spawn native `agy usage --json` CLI.
  const usageSource = readFileSync(fileURLToPath(new URL('../src/integrations/usage.ts', import.meta.url)), 'utf8');
  expect(usageSource).not.toMatch(/child_process|execFile|\['usage',\s*'--json'\]/);
});

it('verifies /status and /usage via available_commands_update and NEVER sends session/prompt when unavailable', async () => {
  let promptDispatched = false;
  const noCommandScript = `
    let buf = "";
    const send = o => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => {
      buf += c;
      for (let i; (i = buf.indexOf("\\n")) >= 0;) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        if (req.method === "initialize") send({ id: req.id, result: { protocolVersion: 1, agentInfo: { version: "2.13.0" }, agentCapabilities: { sessionCapabilities: { close: {} } } } });
        else if (req.method === "session/new") {
          if (process.argv[1] === "omit") {
            send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review" }] } } });
          }
          send({ id: req.id, result: { sessionId: "s1" } });
        }
        else if (req.method === "session/close") send({ id: req.id, result: {} });
        else if (req.method === "session/prompt") {
          process.stderr.write("PROMPT_DISPATCHED\\n");
          send({ id: req.id, result: { stopReason: "end_turn" } });
        }
      }
    });
  `;
  const makeFactory = (mode: 'omit' | 'silent') => () => {
    const child = spawn(process.execPath, ['-e', noCommandScript, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { if (chunk.includes('PROMPT_DISPATCHED')) promptDispatched = true; });
    return child;
  };

  await expect(status.readAgyUsage('/tmp', makeFactory('omit'), undefined, 200)).rejects.toThrow(/did not advertise \/usage/i);
  await expect(status.readCodexStatus('/tmp', makeFactory('omit'), undefined, 200)).rejects.toThrow(/did not advertise \/status/i);
  await expect(status.readAgyUsage('/tmp', makeFactory('silent'), undefined, 80)).rejects.toThrow(/did not advertise \/usage/i);
  expect(promptDispatched).toBe(false);
});

it('parses reset timestamps strictly by timezone and NEVER reinterprets unrecognized or ambiguous zones as local time', () => {
  // Known unambiguous zones & explicit offsets produce exact UTC epoch seconds independent of host TZ.
  expect(parseResetTimestamp('resets 2026-12-22 22:51 CET')).toEqual({ resetsAt: Date.UTC(2026, 11, 22, 21, 51) / 1000 });
  expect(parseResetTimestamp('resets 2026-12-22 22:51 CEST')).toEqual({ resetsAt: Date.UTC(2026, 11, 22, 20, 51) / 1000 });
  expect(parseResetTimestamp('resets 2026-12-22 22:51 UTC+2')).toEqual({ resetsAt: Date.UTC(2026, 11, 22, 20, 51) / 1000 });
  expect(parseResetTimestamp('2026-12-22T22:51:00Z')).toEqual({ resetsAt: Date.UTC(2026, 11, 22, 22, 51) / 1000 });
  expect(parseResetTimestamp('2026-12-22 22:51 JST')).toEqual({ resetsAt: Date.UTC(2026, 11, 22, 13, 51) / 1000 });

  // Unrecognized or ambiguous explicit timezones MUST keep resetText only (resetsAt === undefined).
  expect(parseResetTimestamp('resets 2026-12-22 22:51 XYZ')).toEqual({ resetText: '2026-12-22 22:51 XYZ' });
  expect(parseResetTimestamp('resets 2026-12-22 22:51 CST')).toEqual({ resetText: '2026-12-22 22:51 CST' });
  expect(parseResetTimestamp('resets 2026-12-22 22:51 IST')).toEqual({ resetText: '2026-12-22 22:51 IST' });

  // Partial/malformed AGY response keeps valid windows and drops malformed/out-of-range lines.
  const partial = parseAgyAcpUsage([
    '### Quota',
    '- **Gemini Models**',
    '  - Weekly Limit Remaining: 150% (resets 2026-12-22 22:51 CET)',
    '  - Five Hour Limit Remaining: 40% (resets 2026-12-22 22:51 XYZ)',
    '  - Garbage line without percentage',
  ].join('\n'));
  expect(partial?.windows).toHaveLength(1);
  expect(partial?.windows?.[0]).toMatchObject({ usedPercent: 60, windowDurationMins: 300, resetText: '2026-12-22 22:51 XYZ' });
  expect(partial?.windows?.[0]?.resetsAt).toBeUndefined();
});

it('preserves stale last-known quota on refresh failure and routes conservatively with expired/unknown windows in Vex', async () => {
  // Stale retention in createCachedUsageReader
  let call = 0;
  const cachedReader = createCachedUsageReader(1, 2000, async () => {
    call++;
    if (call === 1) return [{ agent: 'agy', limits: { primary: { usedPercent: 40, windowDurationMins: 300 } } }];
    if (call === 2) return [{ agent: 'agy', error: 'Account limits unavailable' }];
    throw new Error('network down');
  });
  const fresh = await cachedReader('/tmp');
  expect(flattenUsageBars(fresh)[0]).toMatchObject({ remainingPercent: 60, stale: false });
  await new Promise(r => setTimeout(r, 10));
  const staleFromError = await cachedReader('/tmp');
  expect(staleFromError[0]).toMatchObject({ agent: 'agy', error: 'Account limits unavailable' });
  expect(flattenUsageBars(staleFromError)[0]).toMatchObject({ remainingPercent: 60, stale: true });
  await new Promise(r => setTimeout(r, 10));
  const staleFromThrow = await cachedReader('/tmp');
  expect(flattenUsageBars(staleFromThrow)[0]).toMatchObject({ remainingPercent: 60, stale: true });

  // Vex model filtering: active exhausted pool excluded, expired reset window restored, unknown quota kept conservatively.
  const models = [
    { agent: 'codex' as const, model: 'gpt-6.1-sol' },
    { agent: 'agy' as const, model: 'gemini-4-neon' },
    { agent: 'agy' as const, model: 'claude-sonnet-4' },
  ];
  const nowMs = Date.UTC(2026, 11, 16, 16, 0, 0);
  const futureResetSec = (nowMs + 3600_000) / 1000;
  const pastResetSec = (nowMs - 60_000) / 1000;

  // Codex exhausted (future reset), AGY default exhausted BUT reset window expired, AGY Claude unknown -> Codex excluded, both AGY pools kept!
  const filtered = filterModelsByUsage(models, [
    { agent: 'codex', limits: { windows: [{ usedPercent: 100, windowDurationMins: 300, resetsAt: futureResetSec }] } },
    { agent: 'agy', limits: { windows: [{ usedPercent: 100, windowDurationMins: 300, resetsAt: pastResetSec }] } },
  ], nowMs);
  expect(filtered.models.map(m => m.model)).toEqual(['gemini-4-neon', 'claude-sonnet-4']);
  expect(filtered.excludedExhaustedPools).toEqual(['codex:default']);

  // Unknown quota error on all providers -> keeps all models conservatively.
  const unknownFiltered = filterModelsByUsage(models, [
    { agent: 'codex', error: 'Account limits unavailable' },
    { agent: 'agy', error: 'Account limits unavailable' },
  ], nowMs);
  expect(unknownFiltered.models).toHaveLength(3);
  expect(unknownFiltered.excludedExhaustedPools).toEqual([]);

  // Exhausted window with unknown resetsAt (e.g., unrecognized TZ) stays conservatively excluded while another pool is available.
  const unknownResetFiltered = filterModelsByUsage(models, [
    { agent: 'codex', limits: { windows: [{ usedPercent: 100, windowDurationMins: 300, resetText: '2026-12-22 22:51 XYZ' }] } },
    { agent: 'agy', limits: { windows: [{ usedPercent: 20, windowDurationMins: 300 }] } },
  ], nowMs);
  expect(unknownResetFiltered.excludedExhaustedPools).toEqual(['codex:default']);
  expect(unknownResetFiltered.models.map(m => m.model)).toEqual(['gemini-4-neon', 'claude-sonnet-4']);
});
