import type { UserQuestion } from "../core/agent.js";
export type QuestionDraft = {
  index: number; submitted: boolean; notice?: string;
  items: Record<string, { text: string; selected: number; confirmed: boolean; chosen?: number[]; offset: number }>;
};
export function questionDraft(questions: UserQuestion[]): QuestionDraft {
  return { index: 0, submitted: false, items: Object.fromEntries(questions.map(q => {
    const value = q.schema?.default;
    const defaults = Array.isArray(value) ? value.map(String) : value == null ? [] : [String(value)];
    const selected = q.options.findIndex(option => (option.value ?? option.label) === defaults[0]);
    return [q.id, { text: q.options.length ? '' : defaults[0] ?? '', selected: selected >= 0 ? selected : q.options.length && q.required !== false ? 0 : -1,
      chosen: q.multiple ? q.options.flatMap((option, i) => defaults.includes(option.value ?? option.label) ? [i] : []) : undefined, confirmed: false, offset: 0 }];
  })) };
}
export function clearQuestionDraft(draft?: QuestionDraft) {
  if (draft) { draft.items = {}; draft.submitted = true; draft.notice = undefined; }
}
