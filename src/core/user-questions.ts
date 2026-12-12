import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { UserQuestion } from './agent.js';

const validator = new AjvJsonSchemaValidator();
/** ACP uses null for absent constraints; JSON Schema requires those keywords to be omitted. */
export function questionSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(questionSchema);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => item != null && key !== '_meta').map(([key, item]) => [key, questionSchema(item)]));
  return value;
}

export function questionAnswer(question: UserQuestion, answers: string[]): { value?: string | number | boolean | string[]; error?: string } {
  if (!answers.length) {
    if (question.required === false) return {};
    if (!question.multiple) return { error: 'Answer required' };
  }
  let value: string | number | boolean | string[] = question.multiple ? answers : answers[0]!;
  const type = question.schema?.type;
  if (type === 'boolean') {
    if (value !== 'true' && value !== 'false') return { error: 'Choose true or false' };
    value = value === 'true';
  } else if (type === 'number' || type === 'integer') {
    if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Number(value))) return { error: 'Enter a number' };
    value = Number(value);
  }
  if (!question.multiple && answers.length > 1) return { error: 'Choose one answer' };
  if (question.schema) {
    try {
      const result = validator.getValidator(question.schema)(value);
      if (!result.valid) return { error: result.errorMessage };
    } catch { return { error: 'Unsupported question schema' }; }
  } else if (!question.isOther && question.options.length && answers.some(value => !question.options.some(option => (option.value ?? option.label) === value))) {
    return { error: 'Choose an available answer' };
  }
  return { value };
}
