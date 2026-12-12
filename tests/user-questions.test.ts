import { expect, it } from 'vitest';
import { questionAnswer, questionSchema } from '../src/core/user-questions.js';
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
