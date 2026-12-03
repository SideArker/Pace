import type { UserQuestion } from '../integrations/codex-types.js';
export type QuestionDraft = {
  index: number; submitted: boolean; notice?: string;
  items: Record<string, { text: string; selected: number; confirmed: boolean; offset: number }>;
};
export function questionDraft(questions: UserQuestion[]): QuestionDraft {
  return { index: 0, submitted: false, items: Object.fromEntries(questions.map(q => [q.id, { text: '', selected: q.options.length ? 0 : -1, confirmed: false, offset: 0 }])) };
}
export function clearQuestionDraft(draft?: QuestionDraft) {
  if (draft) { draft.items = {}; draft.submitted = true; draft.notice = undefined; }
}
