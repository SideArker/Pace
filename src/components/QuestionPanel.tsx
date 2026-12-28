import { useTheme } from '../shared/colors.js';
import { useRef, useState } from 'react';
import { Box, Text, usePaste } from 'ink';
import { useFocusScope, useIsModalTrapped, useScopedInput } from '../ui/input/index.js';
import { Dialog } from '../ui/primitives/Dialog.js';
import type { UserAnswers, UserQuestion } from "../core/agent.js";
import { isNewlineKey } from './composer-editing.js';
import { questionAnswer } from '../core/user-questions.js';
import { questionDraft, type QuestionDraft } from './question-draft.js';
import { wrapDisplayText } from './display-wrap.js';

export function QuestionPanel({ questions, message, onSubmit, isActive = true, draftState, acceptInput, width = 76, height = 20 }: {
  questions: UserQuestion[]; message?: string; onSubmit: (answers: UserAnswers) => void; isActive?: boolean;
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
  const allowsText = !!question && (!question.options.length || question.isOther) && !question.multiple;
  const bodyWidth = Math.max(2, width - 4);
  const hints = width < 50 ? 'Ctrl+←/→ question · PgUp/Dn scroll\nCtrl+J newline · Enter send\nEsc twice cancel · Shift+Tab pick' : 'Ctrl+←/→ questions · ↑/↓/Tab select · PgUp/PgDn scroll\nCtrl+J newline · Enter send · Esc twice cancel · Shift+Tab conversations';
  const hintRows = hints.split('\n').flatMap(line => wrapDisplayText(line, bodyWidth)).length;
  const showDivider = height >= 9;
  const viewportRows = Math.max(1, height - 4 - (showDivider ? 1 : 0) - hintRows - (allowsText ? 1 : 0));
  const optionRows: number[] = [];
  const body: { text: string; selected?: boolean; dim?: boolean }[] = [];
  const addBody = (text: string, extra: { selected?: boolean; dim?: boolean; prefix?: string; indent?: string } = {}) => {
    const prefix = extra.prefix ?? '';
    const indent = extra.indent ?? prefix;
    const room = Math.max(1, bodyWidth - Math.max(prefix.length, indent.length));
    const wrapped = wrapDisplayText(text, room, { allowOverflow: true });
    for (let i = 0; i < wrapped.length; i++) {
      body.push({ text: `${i === 0 ? prefix : indent}${wrapped[i]!}`, selected: extra.selected, dim: extra.dim });
    }
  };
  if (question && current) {
    if (message && message !== question.question) addBody(message, { dim: true });
    addBody(question.question);
    if (question.description && question.description !== question.question) addBody(question.description, { dim: true });
    question.options.forEach((option, at) => {
      optionRows.push(body.length);
      const marker = current.selected === at ? '❯ ' : '  ';
      const box = question.multiple ? (current.chosen?.includes(at) ? '[x] ' : '[ ] ') : '';
      addBody(option.label, { selected: current.selected === at, prefix: `${marker}${box}`, indent: question.multiple ? '      ' : '  ' });
      if (option.description) addBody(option.description, { dim: true, selected: current.selected === at, prefix: '  ', indent: '  ' });
    });
    if (question.required === false && !allowsText) addBody('Skip (optional)', { selected: current.selected === -1, prefix: current.selected === -1 ? '❯ ' : '  ', indent: '  ' });
    current.offset = Math.max(0, Math.min(current.offset, body.length - viewportRows));
  }
  const edit = (text: string) => {
    if (!current || !allowsText) return;
    current.text = text; current.selected = -1; current.confirmed = false; state.notice = undefined; redraw();
  };
  const submit = () => {
    if (!question || !current || state.submitted) return;
    const valuesFor = (q: UserQuestion) => {
      const item = state.items[q.id]!;
      if (q.multiple && item.selected === -1 && q.required === false) return [];
      if (q.multiple) return (item.chosen ?? []).map(at => q.options[at]!.value ?? q.options[at]!.label);
      if (item.selected >= 0) return [q.options[item.selected]!.value ?? q.options[item.selected]!.label];
      return item.text.trim() ? [item.text.trim()] : [];
    };
    const result = questionAnswer(question, valuesFor(question));
    if (result.error) { state.notice = result.error; redraw(); return; }
    state.notice = undefined;
    current.confirmed = true;
    if (state.index < questions.length - 1) state.index++;
    else {
      const missing = questions.findIndex(q => q.required !== false && !state.items[q.id]?.confirmed);
      if (missing >= 0) { state.index = missing; state.notice = 'Confirm every required answer with Enter'; }
      else {
        const answers: UserAnswers = Object.fromEntries(questions.map(q => {
          return [q.id, { answers: valuesFor(q) }];
        }));
        state.submitted = true; onSubmit(answers);
      }
    }
    redraw();
  };
  const modalTrapped = useIsModalTrapped();
  useFocusScope('review', isActive);
  usePaste(text => { if (acceptInput?.() === false) return; if (current && !state.submitted) edit(current.text + text.replace(/\r\n?/g, '\n')); }, { isActive: isActive && !modalTrapped });
  useScopedInput((input, key) => {
    if (acceptInput?.() === false) return false;
    if (!question || !current || state.submitted || key.escape || (key.ctrl && input === 'c') || (key.shift && key.tab)) return false;
    if (key.ctrl && (key.leftArrow || key.rightArrow)) {
      state.index = (state.index + (key.leftArrow ? -1 : 1) + questions.length) % questions.length; state.notice = undefined; redraw(); return true;
    }
    if (key.pageUp || key.pageDown) { current.offset = Math.max(0, Math.min(Math.max(0, body.length - viewportRows), current.offset + (key.pageUp ? -viewportRows : viewportRows))); redraw(); return true; }
    if (isNewlineKey(input, key)) { edit(current.text + '\n'); return true; }
    if (question.multiple && input === ' ') {
      if (current.selected >= 0) {
        const chosen = current.chosen ??= [];
        current.chosen = chosen.includes(current.selected) ? chosen.filter(at => at !== current.selected) : [...chosen, current.selected];
        current.confirmed = false; state.notice = undefined; redraw();
      }
      return true;
    }
    if (key.return) { submit(); return true; }
    if (key.upArrow || key.downArrow || key.tab) {
      const count = question.options.length + (allowsText || question.required === false ? 1 : 0);
      if (count) {
        const at = current.selected < 0 ? count - 1 : current.selected;
        const next = (at + (key.upArrow ? -1 : 1) + count) % count;
        current.selected = next === question.options.length ? -1 : next; current.confirmed = false;
        const selectedRow = body.findIndex(row => row.text.startsWith('❯ '));
        const start = optionRows[next] ?? body.length - 1;
        if (selectedRow >= 0 || next < question.options.length) current.offset = Math.max(0, Math.min(start, Math.max(current.offset, start - viewportRows + 1)));
      }
      redraw(); return true;
    }
    if (key.backspace || key.delete) { edit(current.text.slice(0, -1)); return true; }
    if (!key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input && !/[\x00-\x1f\x7f]/.test(input) && !/^\[(?:\d|[A-Z])/.test(input)) { edit(current.text + input); return true; }
    return false;
  }, { isActive, scope: 'review' });
  if (!question || !current) return null;
  const answerPrefix = current.selected === -1 ? '❯ ' : '  ';
  const answerLabel = `${question.options.length ? 'Other: ' : 'Answer: '}${question.isSecret ? '•'.repeat(current.text.length) : current.text}▌`;
  // The editable answer keeps its tail visible independently of the question's scroll offset.
  const answerRows = allowsText ? wrapDisplayText(answerLabel, Math.max(1, bodyWidth - answerPrefix.length), { allowOverflow: true }) : [];
  const headerLabel = question.header && question.header !== question.question ? ` · ${question.header}` : '';
  const title = `Agent question ${state.index + 1}/${questions.length}${headerLabel}${question.required === false ? ' · optional' : ''}${question.multiple ? ' · Space selects' : ''}`;
  return (
    <Dialog
      title={title}
      tone="focus"
      width={width}
      showClose
      divider={showDivider}
      footer={<Text dimColor>{hints}</Text>}
    >
      {body.slice(current.offset, current.offset + viewportRows).map((row, at) => (
        <Text key={at} color={row.selected ? theme.secondary : undefined} dimColor={row.dim}>{row.text || ' '}</Text>
      ))}
      {allowsText ? <Text color={current.selected === -1 ? theme.secondary : undefined}>{`${answerPrefix}${answerRows.at(-1) || ''}`}</Text> : null}
      {state.notice ? <Text color={theme.warning}>{state.notice}</Text> : null}
    </Dialog>
  );
}
