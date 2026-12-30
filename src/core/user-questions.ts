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

/** Format user-facing transcript labels from typed ACP answer values without altering protocol payloads. */
export function formatQuestionAnswerLabels(question: UserQuestion, values: readonly string[]): string {
  if (question.isSecret) return '[hidden]';
  if (!values.length) return '[skipped]';
  return values.map(value => {
    const option = question.options.find(item => (item.value ?? item.label) === value);
    return option ? option.label : value;
  }).join(', ');
}

function stripRecommendationBadge(label: string): string {
  if (label === '[hidden]' || label === '[skipped]') return label;
  return label.replace(/\s*\(recommended\)\s*/gi, ' ').replace(/\s{2,}/g, ' ').trim();
}

/** Format a logical question's selected option labels plus its optional native note field for transcripts. */
export function formatQuestionTranscriptAnswer(
  question: UserQuestion,
  answers: Record<string, { answers: string[] }>,
): string {
  if (question.isSecret) return '[hidden]';
  const values = answers[question.id]?.answers ?? [];
  const noteValues = question.noteField ? (answers[question.noteField.id]?.answers ?? []) : [];
  const answerLabel = values.length
    ? stripRecommendationBadge(formatQuestionAnswerLabels(question, values))
    : (noteValues.length ? '' : '[skipped]');
  if (!noteValues.length) return answerLabel;
  const noteLabel = question.noteField?.isSecret ? '[hidden]' : noteValues.join('\n');
  return answerLabel ? `${answerLabel}\n${noteLabel}` : `\n${noteLabel}`;
}

function normalizeAssociationText(text: string): string {
  return text.trim().replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').replace(/[.…]+$/, '').toLowerCase();
}

function isOptionalFreeFormNoteCandidate(field: UserQuestion): boolean {
  if (field.required !== false || field.options.length > 0 || field.multiple) return false;
  const type = field.schema?.type;
  return type === undefined || type === 'string';
}

/**
 * Group AGY-style optional free-form companion fields (`Optional free-form answer to: <question>`)
 * into their matching choice question without merging unrelated optional questions.
 * Original field ids, schemas, and required flags stay untouched for single-response validation.
 */
export function groupRelatedQuestionFields(rawQuestions: readonly UserQuestion[]): UserQuestion[] {
  const attached = new Map<number, UserQuestion>();
  const consumed = new Set<number>();

  for (let i = 0; i < rawQuestions.length; i++) {
    const candidate = rawQuestions[i]!;
    if (!isOptionalFreeFormNoteCandidate(candidate)) continue;
    const assocSource = candidate.description ?? candidate.question;
    const match = /^Optional free-form answer to:\s*(.+)$/i.exec(assocSource.trim());
    if (!match) continue;
    const rawTarget = match[1]!.trim();
    const truncated = /[.…]$/.test(rawTarget);
    const normalizedTarget = normalizeAssociationText(rawTarget);
    if (!normalizedTarget) continue;

    const exactMatches: number[] = [];
    for (let j = 0; j < rawQuestions.length; j++) {
      if (j === i || consumed.has(j) || attached.has(j)) continue;
      const primary = rawQuestions[j]!;
      if (!primary.options.length) continue;
      const matchesExact =
        normalizeAssociationText(primary.question) === normalizedTarget ||
        normalizeAssociationText(primary.header) === normalizedTarget ||
        primary.id.trim().toLowerCase() === rawTarget.toLowerCase();
      if (matchesExact) exactMatches.push(j);
    }

    let targetIndex = -1;
    if (exactMatches.length === 1) {
      targetIndex = exactMatches[0]!;
    } else if (exactMatches.length > 1) {
      const preceding = exactMatches.filter(j => j < i);
      if (preceding.length) targetIndex = preceding.at(-1)!;
    } else if (truncated && normalizedTarget.length >= 12) {
      const prefixMatches: number[] = [];
      for (let j = 0; j < rawQuestions.length; j++) {
        if (j === i || consumed.has(j) || attached.has(j)) continue;
        const primary = rawQuestions[j]!;
        if (!primary.options.length) continue;
        if (
          normalizeAssociationText(primary.question).startsWith(normalizedTarget) ||
          normalizeAssociationText(primary.header).startsWith(normalizedTarget)
        ) {
          prefixMatches.push(j);
        }
      }
      if (prefixMatches.length === 1) targetIndex = prefixMatches[0]!;
    }

    if (targetIndex >= 0) {
      attached.set(targetIndex, candidate);
      consumed.add(i);
    }
  }

  return rawQuestions.flatMap((question, index) => {
    if (consumed.has(index)) return [];
    const noteField = attached.get(index);
    return [noteField ? { ...question, noteField } : question];
  });
}
