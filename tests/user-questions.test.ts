import { expect, it } from 'vitest';
import { formatQuestionTranscriptAnswer, groupRelatedQuestionFields, questionAnswer, questionSchema } from '../src/core/user-questions.js';
import type { UserQuestion } from '../src/core/agent.js';
const question: UserQuestion = { id: 'field', header: 'Field', question: 'Field?', options: [], isOther: true, isSecret: false };
it.each([
  [{ type: 'boolean' }, ['maybe']],
  [{ type: 'integer' }, ['1.5']],
  [{ type: 'number', minimum: 2 }, ['1']],
  [{ type: 'string', enum: ['small'] }, ['Small change']],
  [{ type: 'string', minLength: 3 }, ['no']],
  [{ type: 'string', pattern: '^yes$' }, ['no']],
])('rejects invalid values for %j', (schema, answers) => {
  expect(questionAnswer({ ...question, schema }, answers).error).toBeTruthy();
});
it('preserves false, zero, optional omissions and null constraints', () => {
  expect(questionAnswer({ ...question, schema: { type: 'boolean' } }, ['false'])).toEqual({ value: false });
  expect(questionAnswer({ ...question, schema: { type: 'number' } }, ['0'])).toEqual({ value: 0 });
  expect(questionAnswer({ ...question, required: false }, [])).toEqual({});
  expect(questionSchema({ type: 'string', minLength: null, _meta: { private: true } })).toEqual({ type: 'string' });
});
it('groups AGY optional free-form companion fields without merging unrelated optional questions', () => {
  const layout: UserQuestion = {
    id: 'layout', header: 'Layout', question: 'Which layout should be the default?',
    required: true, options: [{ label: 'Adaptive', value: 'adaptive', description: '' }],
    isOther: false, isSecret: false,
  };
  const other: UserQuestion = {
    id: 'other', header: 'Other', question: 'Other',
    description: 'Optional free-form answer to: Which layout should be the default?',
    required: false, schema: { type: 'string' }, options: [], isOther: true, isSecret: false,
  };
  const unrelated: UserQuestion = {
    id: 'extra', header: 'Extra', question: 'Additional context',
    description: 'Only if useful', required: false, schema: { type: 'string' }, options: [], isOther: true, isSecret: false,
  };
  const truncatedParent: UserQuestion = {
    id: 'license', header: 'License',
    question: 'The dependency emotion-va uses CC BY-NC-SA 4.0 which is non-commercial. How should we proceed?',
    required: true, options: [{ label: 'Replace', value: 'replace', description: '' }],
    isOther: false, isSecret: false,
  };
  const truncatedNote: UserQuestion = {
    id: 'license_other', header: 'Other', question: 'Other',
    description: 'Optional free-form answer to: The dependency emotion-va uses CC BY-NC-SA 4.0...',
    required: false, schema: { type: 'string' }, options: [], isOther: true, isSecret: false,
  };
  const grouped = groupRelatedQuestionFields([layout, other, unrelated, truncatedParent, truncatedNote]);
  expect(grouped).toHaveLength(3);
  expect(grouped[0]?.noteField?.id).toBe('other');
  expect(grouped[1]?.id).toBe('extra');
  expect(grouped[1]?.noteField).toBeUndefined();
  expect(grouped[2]?.noteField?.id).toBe('license_other');

  expect(formatQuestionTranscriptAnswer(grouped[0]!, {
    layout: { answers: ['adaptive'] },
    other: { answers: ['Keep it compact'] },
  })).toBe('Adaptive\nKeep it compact');
  expect(formatQuestionTranscriptAnswer({ ...grouped[0]!, options: [{ label: '(Recommended) Adaptive', value: 'adaptive', description: '' }] }, {
    layout: { answers: ['adaptive'] },
    other: { answers: ['Keep it compact'] },
  })).toBe('Adaptive\nKeep it compact');
  expect(formatQuestionTranscriptAnswer({ ...grouped[0]!, isSecret: true }, {
    layout: { answers: ['adaptive'] },
    other: { answers: ['secret note'] },
  })).toBe('[hidden]');
  expect(formatQuestionTranscriptAnswer({ ...grouped[0]!, noteField: { ...other, isSecret: true } }, {
    layout: { answers: ['adaptive'] },
    other: { answers: ['secret note'] },
  })).toBe('Adaptive\n[hidden]');
});
