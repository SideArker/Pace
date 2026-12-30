import { useTheme } from '../shared/colors.js';
import { useRef, useState } from 'react';
import { Text, usePaste } from 'ink';
import { useFocusScope, useIsModalTrapped, useScopedInput } from '../ui/input/index.js';
import { Dialog } from '../ui/primitives/Dialog.js';
import type { UserAnswers, UserQuestion } from "../core/agent.js";
import { isNewlineKey } from './composer-editing.js';
import { questionAnswer } from '../core/user-questions.js';
import { questionDraft, type QuestionDraft } from './question-draft.js';
import { wrapDisplayText } from './display-wrap.js';

function isGenericQuestionMessage(message?: string): boolean {
  return !message || /^the agent has a question\.?$/i.test(message.trim());
}

function layoutQuestionPanel(
  questions: readonly UserQuestion[],
  message: string | undefined,
  width: number,
  state: QuestionDraft,
  maxHeight: number,
) {
  const question = questions[state.index];
  const current = question ? state.items[question.id] : undefined;
  const allowsText = !!question && (!question.options.length || question.isOther) && !question.multiple;
  const hasNativeNote = !!question && !!question.noteField;
  const focusArea = current?.focusArea ?? (question?.options.length ? 'options' : 'other');
  const bodyWidth = Math.max(2, width - 4);
  const showNoteRow = hasNativeNote && maxHeight >= 7;
  const noteSpacerRows = showNoteRow && maxHeight >= 11 ? 1 : 0;
  const hasNextQuestion = state.index < questions.length - 1;
  const hints = focusArea === 'note'
    ? (hasNextQuestion ? 'Enter Continue · Esc Back' : 'Enter Submit · Esc Back')
    : ((hasNativeNote || hasNextQuestion) ? 'Enter Continue · Esc Cancel' : 'Enter Submit · Esc Cancel');
  const hintRows = wrapDisplayText(hints, bodyWidth, { allowOverflow: true }).length;
  const showDivider = maxHeight >= 9;
  const extraInputRows = (allowsText ? 1 : 0) + (showNoteRow ? 2 + noteSpacerRows : 0);
  const noticeRows = state.notice ? 1 : 0;
  const chromeRows = 3 + (showDivider ? 1 : 0) + hintRows + extraInputRows + noticeRows;
  const viewportRows = Math.max(1, maxHeight - chromeRows);

  const optionRows: number[] = [];
  const body: { text: string; selected?: boolean; dim?: boolean; heading?: boolean }[] = [];
  const addBody = (text: string, extra: { selected?: boolean; dim?: boolean; heading?: boolean; prefix?: string; indent?: string } = {}) => {
    const prefix = extra.prefix ?? '';
    const indent = extra.indent ?? prefix;
    const room = Math.max(1, bodyWidth - Math.max(prefix.length, indent.length));
    const wrapped = wrapDisplayText(text, room, { allowOverflow: true });
    for (let i = 0; i < wrapped.length; i++) {
      body.push({ text: `${i === 0 ? prefix : indent}${wrapped[i]!}`, selected: extra.selected, dim: extra.dim, heading: extra.heading });
    }
  };
  if (question && current) {
    if (!isGenericQuestionMessage(message) && message !== question.question) addBody(message!, { dim: true });
    addBody(question.question, { heading: true });
    if (question.description && question.description !== question.question) addBody(question.description, { dim: true });
    question.options.forEach((option, at) => {
      optionRows.push(body.length);
      const isSelected = focusArea === 'options' && current.selected === at;
      const num = `${at + 1}. `;
      const marker = isSelected ? '❯ ' : '  ';
      const box = question.multiple ? (current.chosen?.includes(at) ? '[x] ' : '[ ] ') : '';
      const prefix = `${marker}${num}${box}`;
      addBody(option.label, { selected: isSelected, prefix, indent: ' '.repeat(prefix.length) });
      if (option.description) addBody(option.description, { dim: true, selected: isSelected, prefix: ' '.repeat(prefix.length), indent: ' '.repeat(prefix.length) });
    });
    if (question.required === false && !allowsText) {
      optionRows.push(body.length);
      const isSkipSelected = focusArea === 'options' && current.selected === -1;
      addBody('Skip (optional)', { selected: isSkipSelected, prefix: isSkipSelected ? '❯ ' : '  ', indent: '  ' });
    }
  }
  const naturalHeight = Math.min(maxHeight, chromeRows + Math.max(1, body.length));
  return { question, current, allowsText, hasNativeNote, focusArea, bodyWidth, showNoteRow, noteSpacerRows, hints, showDivider, viewportRows, optionRows, body, naturalHeight };
}

/** Measure content-sized height for the bottom-anchored question panel, bounded by maxHeight. */
export function measureQuestionPanelHeight(
  questions: readonly UserQuestion[],
  message: string | undefined,
  width: number,
  draftState: QuestionDraft | undefined,
  maxHeight: number,
): number {
  const state = draftState ?? questionDraft([...questions]);
  return Math.max(5, layoutQuestionPanel(questions, message, width, state, maxHeight).naturalHeight);
}

export function QuestionPanel({
  questions,
  message,
  onSubmit,
  isActive = true,
  draftState,
  acceptInput,
  width = 76,
  height = 14,
}: {
  questions: UserQuestion[];
  message?: string;
  onSubmit: (answers: UserAnswers) => void;
  isActive?: boolean;
  draftState?: QuestionDraft;
  width?: number;
  height?: number;
  acceptInput?: () => boolean;
}) {
  const theme = useTheme();
  const local = useRef({ questions, state: questionDraft(questions) });
  if (local.current.questions !== questions) local.current = { questions, state: questionDraft(questions) };
  const state = draftState ?? local.current.state;
  const [, render] = useState(0);
  const redraw = () => render(value => value + 1);
  const { question, current, allowsText, hasNativeNote, focusArea, bodyWidth, showNoteRow, noteSpacerRows, hints, showDivider, viewportRows, optionRows, body } =
    layoutQuestionPanel(questions, message, width, state, height);
  if (current) {
    current.offset = Math.max(0, Math.min(current.offset, Math.max(0, body.length - viewportRows)));
  }

  const editText = (text: string) => {
    if (!current || !allowsText) return;
    current.text = text;
    current.selected = -1;
    current.focusArea = 'other';
    current.confirmed = false;
    state.notice = undefined;
    redraw();
  };
  const editNote = (text: string) => {
    if (!current || !hasNativeNote) return;
    current.note = text;
    current.focusArea = 'note';
    state.notice = undefined;
    redraw();
  };
  const scrollToOption = (optionIndex: number) => {
    if (!current) return;
    const start = optionRows[optionIndex] ?? Math.max(0, body.length - 1);
    current.offset = Math.max(0, Math.min(start, Math.max(0, body.length - viewportRows)));
  };
  const finishOrAdvance = () => {
    if (state.index < questions.length - 1) {
      state.index++;
      return;
    }
    const missing = questions.findIndex(q => q.required !== false && !state.items[q.id]?.confirmed);
    if (missing >= 0) {
      state.index = missing;
      state.notice = 'Confirm every required answer with Enter';
      return;
    }
    const valuesFor = (q: UserQuestion) => {
      const item = state.items[q.id]!;
      if (q.multiple && item.selected === -1 && q.required === false) return [];
      if (q.multiple) return (item.chosen ?? []).map(at => q.options[at]!.value ?? q.options[at]!.label);
      if (item.selected >= 0) return [q.options[item.selected]!.value ?? q.options[item.selected]!.label];
      return item.text.trim() ? [item.text.trim()] : [];
    };
    const answers: UserAnswers = {};
    for (const q of questions) {
      answers[q.id] = { answers: valuesFor(q) };
      if (q.noteField) {
        const trimmed = state.items[q.id]?.note?.trim() ?? '';
        answers[q.noteField.id] = { answers: trimmed ? [trimmed] : [] };
      }
    }
    state.submitted = true;
    onSubmit(answers);
  };
  const submit = () => {
    if (!question || !current || state.submitted) return;
    if (focusArea === 'note' && question.noteField) {
      const trimmed = current.note.trim();
      const noteResult = questionAnswer(question.noteField, trimmed ? [trimmed] : []);
      if (noteResult.error) { state.notice = noteResult.error; redraw(); return; }
      state.notice = undefined;
      current.confirmed = true;
      finishOrAdvance();
      redraw();
      return;
    }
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
    if (showNoteRow) {
      current.focusArea = 'note';
      redraw();
      return;
    }
    finishOrAdvance();
    redraw();
  };

  const modalTrapped = useIsModalTrapped();
  useFocusScope('review', isActive);
  usePaste(text => {
    if (acceptInput?.() === false || !current || state.submitted) return;
    const cleaned = text.replace(/\r\n?/g, '\n');
    if (focusArea === 'note' && hasNativeNote) editNote(current.note + cleaned);
    else if (allowsText) editText(current.text + cleaned);
  }, { isActive: isActive && !modalTrapped });

  useScopedInput((input, key) => {
    if (acceptInput?.() === false) return false;
    if (!question || !current || state.submitted || (key.ctrl && input === 'c') || (key.shift && key.tab)) return false;

    // Inside native optional Note input: Esc returns to options keeping the draft; Enter submits/continues.
    if (focusArea === 'note') {
      if (key.escape) {
        current.focusArea = question.options.length ? 'options' : 'other';
        state.notice = undefined;
        redraw();
        return true;
      }
      if (key.return) { submit(); return true; }
      if (isNewlineKey(input, key)) { editNote(current.note + '\n'); return true; }
      if (key.backspace || key.delete) { editNote(current.note.slice(0, -1)); return true; }
      if (!key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input && !/[\x00-\x1f\x7f]/.test(input) && !/^\[(?:\d|[A-Z])/.test(input)) {
        editNote(current.note + input);
        return true;
      }
      return true;
    }

    if (key.escape) return false;
    if (key.ctrl && (key.leftArrow || key.rightArrow)) {
      state.index = (state.index + (key.leftArrow ? -1 : 1) + questions.length) % questions.length;
      state.notice = undefined;
      redraw();
      return true;
    }
    if (key.pageUp || key.pageDown) {
      current.offset = Math.max(0, Math.min(Math.max(0, body.length - viewportRows), current.offset + (key.pageUp ? -viewportRows : viewportRows)));
      redraw();
      return true;
    }
    if (isNewlineKey(input, key)) {
      if (allowsText) { editText(current.text + '\n'); return true; }
      return false;
    }
    // Numeric quick selection 1..9 when options list is focused
    if (focusArea === 'options' && !key.ctrl && !key.meta && /^[1-9]$/.test(input)) {
      const targetIdx = Number(input) - 1;
      if (targetIdx < question.options.length) {
        current.selected = targetIdx;
        if (question.multiple) {
          const chosen = current.chosen ??= [];
          current.chosen = chosen.includes(targetIdx) ? chosen.filter(at => at !== targetIdx) : [...chosen, targetIdx];
        }
        current.confirmed = false;
        state.notice = undefined;
        scrollToOption(targetIdx);
        redraw();
        return true;
      }
      return true;
    }
    if (question.multiple && input === ' ' && focusArea === 'options') {
      if (current.selected >= 0) {
        const chosen = current.chosen ??= [];
        current.chosen = chosen.includes(current.selected) ? chosen.filter(at => at !== current.selected) : [...chosen, current.selected];
        current.confirmed = false;
        state.notice = undefined;
        redraw();
      }
      return true;
    }
    if (key.return) { submit(); return true; }
    if (key.upArrow || key.downArrow || key.tab) {
      const count = question.options.length + (allowsText || question.required === false ? 1 : 0);
      if (count) {
        const at = current.selected < 0 ? count - 1 : current.selected;
        const next = (at + (key.upArrow ? -1 : 1) + count) % count;
        current.selected = next === question.options.length ? -1 : next;
        current.focusArea = current.selected === -1 && allowsText ? 'other' : 'options';
        current.confirmed = false;
        scrollToOption(Math.min(next, optionRows.length - 1));
      }
      redraw();
      return true;
    }
    if (key.backspace || key.delete) {
      if (!allowsText) return false;
      editText(current.text.slice(0, -1));
      return true;
    }
    if (!key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input && !/[\x00-\x1f\x7f]/.test(input) && !/^\[(?:\d|[A-Z])/.test(input)) {
      if (!allowsText) return false;
      editText(current.text + input);
      return true;
    }
    return false;
  }, { isActive, scope: 'review' });

  if (!question || !current) return null;
  const answerPrefix = focusArea === 'other' && current.selected === -1 ? '❯ ' : '  ';
  const answerLabel = `${question.options.length ? 'Other: ' : 'Answer: '}${question.isSecret ? '•'.repeat(current.text.length) : current.text}${focusArea === 'other' ? '▌' : ''}`;
  const answerRows = allowsText ? wrapDisplayText(answerLabel, Math.max(1, bodyWidth - answerPrefix.length), { allowOverflow: true }) : [];

  const notePrefix = '  ';
  const noteSecret = question.isSecret || !!question.noteField?.isSecret;
  const noteText = noteSecret ? '•'.repeat(current.note.length) : current.note.replace(/\n/g, ' ↵ ');
  const noteLabel = `${noteText}${focusArea === 'note' ? '▌' : ''}`;
  const noteRows = showNoteRow ? wrapDisplayText(noteLabel, Math.max(1, bodyWidth - notePrefix.length), { allowOverflow: true }) : [];

  const headerLabel = question.header && question.header !== question.question ? ` · ${question.header}` : '';
  const title = `Agent question ${state.index + 1}/${questions.length}${headerLabel}${question.required === false ? ' · optional' : ''}`;
  return (
    <Dialog
      title={title}
      tone="focus"
      width={width}
      maxHeight={height}
      showClose
      divider={showDivider}
      footer={<Text dimColor>{hints}</Text>}
    >
      {body.slice(current.offset, current.offset + viewportRows).map((row, at) => (
        <Text
          key={at}
          bold={row.heading}
          color={row.selected ? theme.primary : row.heading ? theme.foreground : undefined}
          dimColor={row.dim}
        >
          {row.text || ' '}
        </Text>
      ))}
      {allowsText ? (
        <Text color={focusArea === 'other' && current.selected === -1 ? theme.primary : undefined}>
          {`${answerPrefix}${answerRows.at(-1) || ''}`}
        </Text>
      ) : null}
      {showNoteRow ? (
        <>
          {noteSpacerRows ? <Text> </Text> : null}
          <Text color={focusArea === 'note' ? theme.foreground : theme.muted}>  Optional comment:</Text>
          <Text color={focusArea === 'note' ? theme.primary : theme.muted}>
            {`${notePrefix}${noteRows.at(-1) || ''}`}
          </Text>
        </>
      ) : null}
      {state.notice ? <Text color={theme.warning}>{state.notice}</Text> : null}
    </Dialog>
  );
}
