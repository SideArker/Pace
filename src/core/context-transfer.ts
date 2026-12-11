import type { AgentRole, ModelOption, Route, Session } from '../shared/types.js';
/** Provider scope is independent of backend migration and native security modes. */
export function contextModels(session: Session, models: ModelOption[]): ModelOption[] {
  return models.filter(model => session.allowCrossProviderContext === true || model.agent === session.route.agent);
}
export function assertContextTransfer(session: Session, route: Route, role: AgentRole = 'main'): void {
  if (session.allowCrossProviderContext) return;
  const state = session.agentSessions?.[role]?.find(item => item.ref.agent === route.agent && item.ref.backend === route.backend);
  const known = new Set(state?.syncedAttempts ?? []);
  const through = state?.syncedThrough ? session.turns.findIndex(turn => turn.at === state.syncedThrough) : -1;
  const turns = session.turns.slice(through + 1).filter(turn => !(turn.attemptIds?.length && turn.attemptIds.every(id => known.has(id))));
  const attempts = (session.attempts ?? []).filter(attempt => !attempt.publicInactive && !known.has(attempt.id));
  const authors = [...turns.map(turn => turn.route?.agent ?? session.agentSession?.agent ?? session.route.agent), ...attempts.map(attempt => attempt.route.agent)];
  if (authors.some(agent => agent !== route.agent)) throw new Error('Cross-provider context transfer is disabled. Review accounts and data scope, then use /sharing on in this conversation.');
}
