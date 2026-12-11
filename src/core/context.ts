import type { ContextMeasurement, Session, AgentIdentity } from "../shared/types.js";

export function contextKey(identity: AgentIdentity, id: string): string {
  return JSON.stringify([identity.agent, identity.backend, id]);
}

export function measuredContext(session: Session): ContextMeasurement | undefined {
  const reading = session.threadId && session.contextByThread?.[contextKey(session.route, session.threadId)];
  return reading && reading.model === session.route.model ? reading : undefined;
}

export function contextPercent(reading: ContextMeasurement | undefined): number | undefined {
  return reading ? Math.min(100, Math.round(reading.tokens / reading.windowTokens * 100)) : undefined;
}
