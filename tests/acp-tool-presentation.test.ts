import { expect, it } from 'vitest';
import React from 'react';
import { renderToString } from 'ink';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
import { newSession, PaceStore } from '../src/core/sessions.js';
import { recordPublicProgress } from '../src/core/public-transcript.js';
import { createTranscriptActions } from '../src/components/app/transcript-actions.js';
import { linesFromSession } from '../src/components/session-transcript.js';
import { Transcript, type Line } from '../src/components/Transcript.js';
import { projectTranscript } from '../src/ui/features/transcript-projection.js';
import type { StageAttempt } from '../src/shared/types.js';

it('renders ACP kinds consistently in live, saved public, and saved legacy activity history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-tool-kinds-'));
  try {
    const store = new PaceStore(root);
    const session = newSession('/example/project', 'auto');
    const attempt: StageAttempt = { id: 'attempt', taskId: 'task', generation: 1, stage: 'final', role: 'main', status: 'completed', route: acpRoute, startedAt: new Date().toISOString(), observations: [] };
    let lines: Line[] = [];
    const transcript = createTranscriptActions({
      store, nextId: { current: 1 }, activeSessionId: { current: session.id },
      sessionLines: { current: new Map() }, preSessionLines: { current: [] }, lastReasoningTokens: { current: new Map() },
      setLines: value => { lines = typeof value === 'function' ? value(lines) : value; }, setProcesses: () => {},
    });
    await fixtureRunner('tool-kinds').run('Inspect', process.cwd(), acpRoute, undefined, event => {
      if (event.kind !== 'activity') return;
      recordPublicProgress(session, attempt, event);
      transcript.activityFor(session.id, event);
    });
    const render = (rows: Line[], expanded: boolean, expandGroups = expanded) => {
      const groupKeys = expandGroups
        ? new Set(projectTranscript(rows).filter(block => block.kind === 'activity-group').map(block => block.key))
        : undefined;
      return renderToString(React.createElement(Transcript, {
        lines: rows,
        outputsExpanded: expanded,
        detailsExpanded: expanded,
        expandedGroupKeys: groupKeys,
        width: 100,
      }), { columns: 100 });
    };
    const assertLabels = (rows: Line[]) => {
      const collapsed = render(rows, false, false);
      expect(collapsed).toContain('+6 Actions · Expand');
      const outputOnly = render(rows, true, false);
      expect(outputOnly).toContain('+6 Actions · Expand');
      const output = render(rows, true, true);
      for (const label of ['Read', 'Edit', 'Delete', 'Move', 'Search', 'Ran', 'Think', 'Fetch', 'Switch mode', 'Tool']) expect(output).toContain(`${label}(File)`);
      expect(rows.filter(row => row.activity?.toolKind === 'read')).toHaveLength(2);
    };
    assertLabels(lines);
    session.turns.push({ prompt: 'Inspect', result: '', at: new Date().toISOString(), publicTranscript: attempt.publicTranscript });
    await store.save(session);
    const saved = (await store.load(session.projectPath, session.id))!;
    assertLabels(linesFromSession(saved, 1, value => value).lines);
    saved.turns[0]!.activities = lines.map(line => ({ category: line.activity!.category, toolKind: line.activity!.toolKind, text: line.text }));
    delete saved.turns[0]!.publicTranscript;
    await store.save(saved);
    assertLabels(linesFromSession((await store.load(session.projectPath, session.id))!, 1, value => value).lines);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['future-kind', 'constructor', '__proto__'])('uses a generic label for unknown kind %s and never infers kind from an ACP title', toolKind => {
  const output = renderToString(React.createElement(Transcript, { lines: [{ id: 1, role: 'activity', text: 'Read(secret)', spaceBefore: false, activity: { category: 'tool', toolKind, completed: true } }], outputsExpanded: false, detailsExpanded: false }), { columns: 100 });
  expect(output).toContain('Tool(Read(secret))');
});

it('renders ACP diffs from the live turn and the saved public transcript', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pace-acp-diffs-'));
  try {
    const store = new PaceStore(root);
    const session = newSession('/example/project', 'auto');
    const attempt: StageAttempt = { id: 'attempt', taskId: 'task', generation: 1, stage: 'final', role: 'main', status: 'completed', route: acpRoute, startedAt: new Date().toISOString(), observations: [] };
    let lines: Line[] = [];
    const transcript = createTranscriptActions({
      store, nextId: { current: 1 }, activeSessionId: { current: session.id },
      sessionLines: { current: new Map() }, preSessionLines: { current: [] }, lastReasoningTokens: { current: new Map() },
      setLines: value => { lines = typeof value === 'function' ? value(lines) : value; }, setProcesses: () => {},
    });
    await fixtureRunner('p0-diffs').run('Edit', process.cwd(), acpRoute, undefined, event => {
      if (event.kind !== 'activity') return;
      recordPublicProgress(session, attempt, event);
      transcript.activityFor(session.id, event);
    });
    session.turns.push({ prompt: 'Edit', result: '', at: new Date().toISOString(), publicTranscript: attempt.publicTranscript });
    await store.save(session);
    const restored = linesFromSession((await store.load(session.projectPath, session.id))!, 1, value => value).lines;
    for (const rows of [lines, restored]) {
      const output = renderToString(React.createElement(Transcript, { lines: rows, outputsExpanded: true, detailsExpanded: true, width: 100 }), { columns: 100 });
      for (const text of ['-old', '+updated', '+created', '/test.txt', '/new.txt']) expect(output).toContain(text);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
