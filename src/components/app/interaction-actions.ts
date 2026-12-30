import { questionDraft, clearQuestionDraft } from "../question-draft.js";
import { formatQuestionTranscriptAnswer } from "../../core/user-questions.js";
import { formatAttentionNotification, sendOsNotification, shouldSendOsNotification } from "../../integrations/os-notify.js";
import type { ApprovalDecision, Progress, UserAnswers } from "../../core/agent.js";
import type { PendingApproval, PendingQuestion } from "../turn-runner.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { AppState } from "./useAppState.js";

type InteractionActionsOptions = {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
};

export function createInteractionActions({ state, transcript }: InteractionActionsOptions) {
  const {
    sessionStatuses,
    questionAnsweredAt,
    activeSessionId,
    pendingApprovals,
    pendingQuestions,
    setStatus,
    setPendingRevision,
    setApproval,
    setQuestion,
  } = state;
  const { addFor } = transcript;

  const setStatusFor = (sessionId: string, value: string) => {
    if (!value.startsWith("Answer submitted")) questionAnsweredAt.current.delete(sessionId);
    sessionStatuses.current.set(sessionId, value);
    if (activeSessionId.current === sessionId) setStatus(value);
  };
  const showApproval = (
    request: Extract<Progress, { kind: "approval" }>,
    sessionId = activeSessionId.current,
    owner?: AbortController,
  ) => {
    if (!sessionId || pendingApprovals.current.has(sessionId)) {
      request.respond("decline");
      return;
    }
    const pending: PendingApproval = {
      ...request,
      owner,
      respond: (decision: ApprovalDecision) => {
        if (pendingApprovals.current.get(sessionId)?.id !== request.id) return;
        pendingApprovals.current.delete(sessionId);
        setPendingRevision(value => value + 1);
        if (activeSessionId.current === sessionId) setApproval(undefined);
        request.respond(decision);
        const option = typeof decision === "object" && decision.outcome === "selected" ? request.options?.find(item => item.optionId === decision.optionId) : undefined;
        const allowed = decision === "accept" || !!option?.kind.startsWith("allow_");
        addFor(sessionId, "info", option ? option.name : allowed ? "Approved once." : "Declined.");
        setStatusFor(sessionId, allowed ? "Resuming" : "Stopped command");
      },
    };
    pendingApprovals.current.set(sessionId, pending);
    setPendingRevision(value => value + 1);
    if (activeSessionId.current === sessionId) setApproval(pending);
    else if (shouldSendOsNotification(state.latestConfig.current?.notifications, "attention", { background: true })) {
      void sendOsNotification(formatAttentionNotification("approval"));
    }
    setStatusFor(sessionId, "Waiting for approval");
  };
  const showQuestion = (
    request: Extract<Progress, { kind: "question" }>,
    sessionId = activeSessionId.current,
    owner?: AbortController,
  ) => {
    if (!sessionId || pendingQuestions.current.has(sessionId)) {
      request.respond({});
      return;
    }
    const pending: PendingQuestion = {
      ...request,
      draft: questionDraft(request.questions),
      owner,
      respond: (answers: UserAnswers) => {
        if (pendingQuestions.current.get(sessionId)?.id !== request.id) return;
        clearQuestionDraft(pending.draft);
        pendingQuestions.current.delete(sessionId);
        setPendingRevision(value => value + 1);
        if (activeSessionId.current === sessionId) setQuestion(undefined);
        if (Object.keys(answers).length) {
          questionAnsweredAt.current.set(sessionId, Date.now());
          setStatusFor(sessionId, "Answer submitted · waiting for agent");
        } else setStatusFor(sessionId, "Question skipped");
        request.respond(answers);
        for (const item of request.questions) {
          const values = answers[item.id]?.answers ?? [];
          const noteValues = item.noteField ? (answers[item.noteField.id]?.answers ?? []) : [];
          if (values.length || noteValues.length) {
            const label = formatQuestionTranscriptAnswer(item, answers);
            addFor(sessionId, "question", `${item.isSecret ? "[hidden question]" : item.question}\nYou: ${label}`);
          }
        }
      },
    };
    pendingQuestions.current.set(sessionId, pending);
    setPendingRevision(value => value + 1);
    if (activeSessionId.current === sessionId) {
      setQuestion(pending);
    } else if (shouldSendOsNotification(state.latestConfig.current?.notifications, "attention", { background: true })) {
      void sendOsNotification(formatAttentionNotification("question"));
    }
    setStatusFor(sessionId, "Waiting for answer");
  };
  const dismissQuestion = (id: string, sessionId: string) => {
    if (pendingQuestions.current.get(sessionId)?.id !== id) return;
    clearQuestionDraft(pendingQuestions.current.get(sessionId)?.draft);
    pendingQuestions.current.delete(sessionId);
    setPendingRevision(value => value + 1);
    if (activeSessionId.current === sessionId) setQuestion(undefined);
    setStatusFor(sessionId, "Question expired");
  };

  return { setStatusFor, showApproval, showQuestion, dismissQuestion };
}
