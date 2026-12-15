import { expect, it } from 'vitest';
import { acpDiff } from '../src/integrations/acp-content.js';
import { parseDiffRows } from '../src/components/diff-rows.js';

it.each([
  { oldText: 'same\nold\nsuffix\n', newText: 'same\nnew\nsuffix\n', hunk: '@@ -2,1 +2,1 @@', removed: ['-old'], added: ['+new'] },
  { oldText: null, newText: 'created\n', hunk: '@@ -0,0 +1,1 @@', removed: [], added: ['+created'] },
  { oldText: 'deleted\n', newText: '', hunk: '@@ -1,1 +0,0 @@', removed: ['-deleted'], added: [] },
  { oldText: 'same\n', newText: 'same\nadded\n', hunk: '@@ -1,0 +2,1 @@', removed: [], added: ['+added'] },
  { oldText: 'a', newText: 'a\n', hunk: '@@ -1,1 +1,1 @@', removed: ['-a'], added: ['+a'] },
])('converts ACP contents into a displayable hunk: $hunk', ({ oldText, newText, hunk, removed, added }) => {
  const patch = acpDiff({ path: '/test.txt', oldText, newText });
  expect(patch).toContain(hunk);
  const rows = parseDiffRows(patch);
  expect(rows.filter(row => row.kind === 'deletion').map(row => row.text)).toEqual(removed);
  expect(rows.filter(row => row.kind === 'addition').map(row => row.text)).toEqual(added);
  if (oldText === 'a') expect(patch).toContain('\\ No newline at end of file');
});
