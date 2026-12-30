import { promptChange } from "./prompt-trace.js";
import type { OperationIntent, Session } from "../shared/types.js";
import type { TaskRelation } from "./active-task.js";
import type { RoutingPrompts } from "./routing/routing-prompts.js";
import { retryableTurn } from "./session-model.js";
import { checkpointHandoff } from "./checkpoint.js";
import { retainedConversationPrompt } from "./orchestrator-helpers.js";
import { autoLaunchPrompt, skillPrompt, type Skill } from "./system/skills.js";
import { samePromptRequest, stripImageTokensForPrompt, type ImageAttachment } from "../shared/attachments.js";

export function prepareTurnPrompt({
  prompt, session, intent, taskRelation, priorTask, prompts, skills, handoff, attachments,
}: {
  prompt: string;
  session: Session;
  intent?: OperationIntent;
  taskRelation: TaskRelation;
  priorTask: Session["activeTask"];
  prompts: RoutingPrompts;
  skills: Skill[];
  handoff?: string;
  attachments?: readonly ImageAttachment[];
}) {
  const basePrompt = prompt;
  const deferredAttachments = session.deferredTurn?.attachments ?? session.deferredTurn?.operation?.attachments;
  const resumingDeferred = !!session.deferredTurn && samePromptRequest(
    { prompt: session.deferredTurn.prompt, intent: session.deferredTurn.intent, attachments: deferredAttachments },
    { prompt, intent, attachments },
  );
  const resumedAfterLimit = resumingDeferred && (!session.deferredTurn?.reason || session.deferredTurn.reason === "usage");
  const retryTarget = retryableTurn(session);
  const retryingFailure = !!retryTarget && samePromptRequest(retryTarget, { prompt, attachments });
  const resolvedPrompt = taskRelation === "continue" && priorTask && !session.threadId
    ? `${basePrompt}\n\nPace's saved task brief (verify against conversation): ${priorTask.originalRequest}\nLater instructions: ${JSON.stringify(priorTask.instructions)}\nLast outcome: ${priorTask.latestOutcome ?? "Unknown"}\n${prompts.execution.savedTaskInstruction}`
    : taskRelation === "continue" && session.threadId && intent !== "verify_plan" && intent !== "revise_plan"
      ? `${basePrompt}\n\n${prompts.execution.existingThreadInstruction}`
      : basePrompt;
  const safePrompt = resumedAfterLimit
    ? `${resolvedPrompt}\n\n${prompts.execution.usageRetryInstruction}`
    : retryingFailure
      ? `${resolvedPrompt}\n\nThis request was interrupted by an error. Inspect current files and prior conversation before editing. Continue only unfinished work. Report completed work, remaining work, and checks.`
      : resolvedPrompt;
  const baseExecutionPrompt = skillPrompt(
    `${safePrompt}\n\n${prompts.execution.coverageInstruction}\nWhen a consequential user decision is needed during this running turn, use your structured user input tool when available so Pace can show its question dialog. If your harness has no such tool, ask concisely in chat. A question that can wait until after the turn may be part of the final response.`,
    skills,
    session.activeSkills,
    session.skillOptions,
  );
  const promptWithHandoff = handoff
    ? `${baseExecutionPrompt}\n\n${prompts.handoff.reportInstruction}\n${handoff}`
    : baseExecutionPrompt;
  return { promptWithHandoff, resumingDeferred, sections: [
    ...promptChange("Pace saved task / continuation / retry", basePrompt, safePrompt),
    ...promptChange("Pace coverage and available/active skills", safePrompt, baseExecutionPrompt),
    ...promptChange("Validated scout handoff (intentional transfer)", baseExecutionPrompt, promptWithHandoff),
  ] };
}

export function prepareRunnerPrompt({
  executionPrompt, session, intent, verifierTurn, planningTurn, skills,
}: {
  executionPrompt: string;
  session: Session;
  intent?: OperationIntent;
  verifierTurn: boolean;
  planningTurn: boolean;
  skills: Skill[];
}) {
  const checkpoint = !verifierTurn && intent !== "revise_plan" && session.checkpoint?.threadId === session.threadId &&
    session.turns.some(turn => turn.at === session.checkpoint?.sourceTurnAt)
    ? session.checkpoint : undefined;
  const runThreadId = intent === "continue_verify" ? session.verifier?.threadId ?? session.verifierThreadId : checkpoint || intent === "verify_plan" ? undefined : session.threadId;
  const checkpointTurn = checkpoint ? session.turns.findIndex(turn => turn.at === checkpoint.sourceTurnAt) : -1;
  const promptWithHistory = checkpoint
    ? retainedConversationPrompt(checkpointHandoff(checkpoint.note, session.turns.slice(checkpointTurn + 1).filter(turn => !turn.failed).slice(-3).map(turn => ({ user: stripImageTokensForPrompt(turn.prompt, turn.attachments ?? []).slice(0, 1000), assistant: turn.result.slice(0, 1000) })), executionPrompt), { ...session, threadId: undefined, turns: [] })
    : retainedConversationPrompt(executionPrompt, intent === "verify_plan" || intent === "revise_plan" ? { ...session, threadId: undefined, turns: [] } : { ...session, threadId: runThreadId }, verifierTurn ? "verifier" : "main");
  const selectedAutoSkills = !runThreadId && !verifierTurn && intent !== "revise_plan" && !planningTurn
    ? skills.filter(skill => session.autoLaunchSkills?.includes(skill.name)) : [];
  const runnerPrompt = autoLaunchPrompt(promptWithHistory, selectedAutoSkills);
  return { runnerPrompt, runThreadId, checkpoint, sections: [
    ...promptChange("Pace retained history / checkpoint", executionPrompt, promptWithHistory),
    ...promptChange("Pace on-launch skills", promptWithHistory, runnerPrompt),
  ] };
}
