import { questionDraft, clearQuestionDraft } from "../question-draft.js";
import { formatQuestionAnswerLabels } from "../../core/user-questions.js";
import { operation } from "../../core/operations.js";
import { steerQueuedPrompt } from "../queue-steering.js";
import { formatAttentionNotification, sendOsNotification, shouldSendOsNotification } from "../../integrations/os-notify.js";
import type { ApprovalDecision, Progress } from "../../core/agent.js";
import type { UserAnswers } from "../../core/agent.js";
import type { PendingApproval, PendingQuestion } from "../turn-runner.js";
import type { MutableRefObject } from "react";
import type { PromptQueue } from "../../core/prompt-queue.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { AppState } from "./useAppState.js";

type InteractionActionsOptions = {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  promptQueue?: MutableRefObject<PromptQueue>;
};

export function createInteractionActions({ state, transcript, promptQueue }: InteractionActionsOptions) {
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
      respond: (answers: UserAnswers, notes?: Record<string, string>) => {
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
          if (values.length) {
            const label = formatQuestionAnswerLabels(item, values);
            addFor(sessionId, "question", `${item.isSecret ? "[hidden question]" : item.question}\nYou: ${label}`);
          }
        }
        // Optional per-question notes are NOT part of ACP elicitation responses; deliver transparently via steering/queue.
        if (notes && promptQueue && Object.keys(answers).length) {
          const followUps = request.questions
            .filter(item => !item.isSecret && notes[item.id]?.trim())
            .map(item => `Follow-up note for "${item.header && item.header !== item.question ? item.header : item.question}": ${notes[item.id]!.trim()}`);
          if (followUps.length) {
            const noteText = followUps.join("\n\n");
            const targetSession = state.jobs.current.get(sessionId)?.session ?? state.sessionRecords.current.get(sessionId);
            const noteOp = operation(noteText, sessionId, targetSession?.activeTask?.id);
            promptQueue.current.add(sessionId, noteOp);
            state.setQueueVersion(v => v + 1);
            if (state.jobs.current.get(sessionId)?.steer) {
              void steerQueuedPrompt(sessionId, noteOp.id, state.jobs.current, promptQueue.current).then(steered => {
                addFor(sessionId, "you", `Follow-up note (sent separately · not in elicitation schema): ${steered}`);
                state.setQueueVersion(v => v + 1);
              }).catch(() => {
                state.notify("info", "Follow-up note queued for next turn (elicitation schema has no note field).", sessionId);
              });
            } else {
              state.notify("info", "Follow-up note queued for next turn (elicitation schema has no note field).", sessionId);
            }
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
