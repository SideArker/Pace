import type { Session } from "../shared/types.js";

/** Records are kept in last-used order. Busy conversations may exceed the limit. */
export function unloadInactiveConversations(
  records: Map<string, Session>, loadedIds: Set<string>, protectedIds: ReadonlySet<string>, limit = 10,
): Session[] {
  const unloaded: Session[] = [];
  for (const [id, session] of records) {
    if (records.size <= limit) break;
    if (protectedIds.has(id) || session.deferredTurn || session.queuedPrompts?.length) continue;
    records.delete(id);
    loadedIds.delete(id);
    unloaded.push(session);
  }
  return unloaded;
}
