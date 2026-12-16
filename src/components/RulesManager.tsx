import { useEffect, useRef, useState } from 'react';
import { Text } from 'ink';
import { matchesKeybinding, useFocusScope, useScopedInput } from '../ui/input/index.js';
import { basename } from 'node:path';
import { useTheme } from '../shared/colors.js';
import { rulesService, type RuleFile } from '../core/rules.js';
import { Composer } from './Composer.js';
import { PanelFrame } from './PanelFrame.js';
import { terminalLayout } from './layout.js';

export function RulesManager({ project, width, height, onClose, onMemory, onNewConversation, service = rulesService }: {
  project: string; width: number; height: number; onClose: () => void; onMemory: () => void;
  onNewConversation: () => Promise<void>; service?: typeof rulesService;
}) {
  const theme = useTheme();
  const [files, setFiles] = useState<RuleFile[]>([]), [index, setIndex] = useState(0);
  const [editing, setEditing] = useState<RuleFile>(), [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(true), [error, setError] = useState(''), [message, setMessage] = useState('');
  const mounted = useRef(false), saving = useRef(false);
  useEffect(() => {
    mounted.current = true;
    void service.load(project).then(value => { if (mounted.current) { setFiles(value); setIndex(Math.max(0, value.findIndex(file => file.scope === 'Project' && basename(file.path) === 'AGENTS.md'))); } })
      .catch(failure => { if (mounted.current) setError(String(failure)); })
      .finally(() => { if (mounted.current) setBusy(false); });
    return () => { mounted.current = false; };
  }, [project, service]);
  const choices = [...files.map(file => `${file.scope} · ${basename(file.path)} · ${file.error ? 'unavailable' : file.shadowedBy ? 'overridden' : file.content === null ? 'create' : file.content.trim() ? 'present' : 'empty'}`), 'Open Memory', 'New conversation', 'Close'];
  const selected = editing ?? files[index];
  const save = async () => {
    if (!editing || saving.current) return;
    saving.current = true; setBusy(true); setError('');
    try {
      await service.save(editing, draft);
      if (mounted.current) {
        setFiles(value => value.map(file => file.path === editing.path ? { ...file, content: draft } : file));
        setEditing(undefined);
        setMessage('Saved. Start a new conversation to load the updated rules. Running agents keep their existing context.');
      }
      const updated = await service.load(project);
      if (mounted.current) setFiles(updated);
    } catch (failure) { if (mounted.current) setError(String(failure)); }
    finally { saving.current = false; if (mounted.current) setBusy(false); }
  };
  useFocusScope('manager');
  useScopedInput((input, key) => {
    if (busy) return false;
    if (key.escape) { if (editing) { setEditing(undefined); setError(''); } else onClose(); return true; }
    if (editing) {
      if (matchesKeybinding('manager.save', input, key)) { void save(); return true; }
      return false;
    }
    if (matchesKeybinding('manager.close', input, key)) { onClose(); return true; }
    if (key.upArrow || key.downArrow || key.tab) { setIndex(value => (value + (key.upArrow || key.shift ? -1 : 1) + choices.length) % choices.length); setError(''); return true; }
    if (!key.return) return false;
    if (selected) {
      if (selected.error) setError(selected.error);
      else { setEditing(selected); setDraft(selected.content ?? ''); setMessage(''); }
    } else if (index === files.length) onMemory();
    else if (index === files.length + 1) {
      setBusy(true);
      void onNewConversation().catch(failure => { if (mounted.current) setError(String(failure)); }).finally(() => { if (mounted.current) setBusy(false); });
    } else onClose();
    return true;
  }, { scope: editing ? 'composer' : 'manager', priority: 60 });
  const layout = terminalLayout(width, height), rows = Math.max(1, Math.min(5, layout.listRows));
  const compact = height < 16;
  const start = Math.max(0, index - rows + 1);
  return <PanelFrame width={width} height={height}
    actions={<>
      {editing ? <Composer key={editing.path} value={draft} onChange={setDraft} onSubmit={() => {}} history={[]} disabled={busy}
        shellMode={false} multiline placeholder="Write instructions…" onComplete={() => {}} width={layout.contentWidth} maxRows={Math.max(1, height - 7)} />
        : busy ? <Text>Loading rules…</Text> : choices.slice(start, start + rows).map((choice, offset) => <Text key={start + offset} color={start + offset === index ? theme.secondary : undefined} wrap="truncate">{start + offset === index ? '❯' : ' '} {choice}</Text>)}
      {error ? <Text color={theme.error} wrap="truncate">{error}</Text> : null}
    </>}
    footer={editing ? 'Enter ↵ · Ctrl+S save · Esc discard' : '↑/↓ choose · Enter open · Esc close'}>
    <Text bold color={theme.accent}>Rules · AGENTS.md</Text>
    {selected ? <Text wrap={compact ? 'truncate' : 'wrap'}>{selected.path}</Text> : null}
    {selected?.shadowedBy ? <Text color={theme.warning} wrap={compact ? 'truncate' : 'wrap'}>Overridden by {selected.shadowedBy}. Edit the override to change the selected guidance.</Text> : null}
    {!editing ? <>
      {!compact ? <><Text>Global rules apply across Codex projects. Project rules apply along the path from the Git root to this working directory.</Text>
      <Text>A non-empty AGENTS.override.md takes precedence over AGENTS.md in the same directory. Codex loads the files; custom fallback names and configured size limits still apply.</Text>
      <Text>Memory stores preferences and recalled findings. Open Memory below to switch panels; no content is moved.</Text></> : null}
      {message ? <Text color={theme.secondary} wrap={compact ? 'truncate' : 'wrap'}>{message}</Text> : selected?.content && !compact ? <Text dimColor>{selected.content.split('\n').slice(0, Math.max(1, height - rows - 10)).join('\n')}</Text> : null}
    </> : null}
  </PanelFrame>;
}
