import { useTheme } from '../shared/colors.js';
import { useRef, useState } from 'react';
import { Box, Text, useInput, usePaste } from 'ink';
import type { UserAnswers, UserQuestion } from '../integrations/codex-types.js';
import { isNewlineKey } from './composer-editing.js';
import { questionDraft, type QuestionDraft } from './question-draft.js';
import { wrapDisplayText } from './display-wrap.js';

export function QuestionPanel({ questions, onSubmit, isActive = true, draftState, acceptInput, width = 76, height = 20 }: {
  questions: UserQuestion[]; onSubmit: (answers: UserAnswers) => void; isActive?: boolean;
  draftState?: QuestionDraft; width?: number; height?: number; acceptInput?: () => boolean;
}) {
  const theme = useTheme();
  const local = useRef({ questions, state: questionDraft(questions) });
  if (local.current.questions !== questions) local.current = { questions, state: questionDraft(questions) };
  const state = draftState ?? local.current.state;
  const [, render] = useState(0);
  const redraw = () => render(value => value + 1);
  const question = questions[state.index];
  const current = question && state.items[question.id];
  const allowsText = !!question && (!question.options.length || question.isOther);
  const bodyWidth = Math.max(2, width - 4);
  const hints = width < 50 ? 'Ctrl+←/→ question · PgUp/Dn scroll\nCtrl+J newline · Enter send\nEsc twice cancel · Shift+Tab pick' : 'Ctrl+←/→ questions · ↑/↓/Tab select · PgUp/PgDn scroll\nCtrl+J newline · Enter send · Esc twice cancel · Shift+Tab conversations';
  const hintRows = hints.split('\n').flatMap(line => wrapDisplayText(line, bodyWidth)).length;
  const viewportRows = Math.max(1, height - 4 - hintRows - (allowsText ? 1 : 0));
  const body: { text: string; selected?: boolean; dim?: boolean }[] = [];
  const addBody = (text: string, extra = {}) => body.push(...wrapDisplayText(text, bodyWidth).map(text => ({ text, ...extra })));
  if (question && current) {
    addBody(question.question);
    question.options.forEach((option, at) => {
      addBody(`${current.selected === at ? '❯ ' : '  '}${option.label}`, { selected: current.selected === at });
      if (option.description) addBody(`  ${option.description}`, { dim: true, selected: current.selected === at });
    });
    current.offset = Math.max(0, Math.min(current.offset, body.length - viewportRows));
  }
  const edit = (text: string) => {
    if (!current || !allowsText) return;
    current.text = text; current.selected = -1; current.confirmed = false; state.notice = undefined; redraw();
  };
  const submit = () => {
    if (!question || !current || state.submitted) return;
    const value = current.selected >= 0 ? question.options[current.selected]?.label : current.text.trim();
    if (!value) { state.notice = 'Answer required'; redraw(); return; }
    current.confirmed = true;
    if (state.index < questions.length - 1) state.index++;
    else {
      const missing = questions.findIndex(q => !state.items[q.id]?.confirmed);
      if (missing >= 0) { state.index = missing; state.notice = 'Confirm every answer with Enter'; }
      else {
        const answers: UserAnswers = Object.fromEntries(questions.map(q => {
          const item = state.items[q.id]!;
          return [q.id, { answers: [item.selected >= 0 ? q.options[item.selected]!.label : item.text.trim()] }];
        }));
        state.submitted = true; onSubmit(answers);
      }
    }
    redraw();
  };
  usePaste(text => { if (acceptInput?.() === false) return; if (current && !state.submitted) edit(current.text + text.replace(/\r\n?/g, '\n')); }, { isActive });
  useInput((input, key) => {
    if (acceptInput?.() === false) return;
    if (!question || !current || state.submitted || key.escape || (key.ctrl && input === 'c') || (key.shift && key.tab)) return;
    if (key.ctrl && (key.leftArrow || key.rightArrow)) {
      state.index = (state.index + (key.leftArrow ? -1 : 1) + questions.length) % questions.length; state.notice = undefined; redraw(); return;
    }
    if (key.pageUp || key.pageDown) { current.offset = Math.max(0, Math.min(Math.max(0, body.length - viewportRows), current.offset + (key.pageUp ? -viewportRows : viewportRows))); redraw(); return; }
    if (isNewlineKey(input, key)) { edit(current.text + '\n'); return; }
    if (key.return) { submit(); return; }
    if (key.upArrow || key.downArrow || key.tab) {
      const count = question.options.length + (allowsText ? 1 : 0);
      if (count) {
        const at = current.selected < 0 ? count - 1 : current.selected;
        const next = (at + (key.upArrow ? -1 : 1) + count) % count;
        current.selected = next === question.options.length ? -1 : next; current.confirmed = false;
        const selectedRow = body.findIndex(row => row.text.startsWith('❯ '));
        const start = question.options.slice(0, next).reduce((sum, option) => sum + wrapDisplayText(`  ${option.label}`, bodyWidth).length + (option.description ? wrapDisplayText(`  ${option.description}`, bodyWidth).length : 0), wrapDisplayText(question.question, bodyWidth).length);
        if (selectedRow >= 0 || next < question.options.length) current.offset = Math.max(0, Math.min(start, Math.max(current.offset, start - viewportRows + 1)));
      }
      redraw(); return;
    }
    if (key.backspace || key.delete) { edit(current.text.slice(0, -1)); return; }
    if (!key.ctrl && !key.meta && input && !/[\x00-\x1f\x7f]/.test(input) && !/^\[(?:\d|[A-Z])/.test(input)) edit(current.text + input);
  }, { isActive });
  if (!question || !current) return null;
  const answer = `${current.selected === -1 ? '❯ ' : '  '}${question.options.length ? 'Other: ' : 'Answer: '}${question.isSecret ? '•'.repeat(current.text.length) : current.text}▌`;
  // The editable answer keeps its tail visible independently of the question's scroll offset.
  const answerRows = allowsText ? wrapDisplayText(answer, bodyWidth) : [];
  return <Box flexDirection="column" width={width} flexShrink={0} borderStyle="round" borderColor={theme.accent} paddingX={1}>
    <Text color={theme.accent} bold wrap="truncate">Agent question {state.index + 1}/{questions.length} · {question.header}</Text>
    {body.slice(current.offset, current.offset + viewportRows).map((row, at) => <Text key={at} color={row.selected ? theme.secondary : undefined} dimColor={row.dim}>{row.text || ' '}</Text>)}
    {allowsText ? <Text color={current.selected === -1 ? theme.secondary : undefined}>{answerRows.at(-1) || ' '}</Text> : null}
    {state.notice ? <Text color={theme.warning}>{state.notice}</Text> : null}
    <Text dimColor>{hints}</Text>
  </Box>;
}
