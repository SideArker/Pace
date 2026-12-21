export function conversationState(
  running: boolean, pendingApproval: boolean, pendingQuestion = false,
  lastTurn?: { failed?: boolean; cancelled?: boolean },
): "running" | "approval" | "question" | "failed" | "interrupted" | "ready" | "done" {
  if (pendingApproval) return "approval";
  if (pendingQuestion) return "question";
  if (running) return "running";
  if (lastTurn?.failed) return "failed";
  if (lastTurn?.cancelled) return "interrupted";
  return lastTurn ? "done" : "ready";
}
