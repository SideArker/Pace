import { invalidateAgentSessions } from "../agent-context.js";
import { loadMemory, type MemoryConfig } from './config.js';
import { loadGlobalMemory, type GlobalMemory } from './global.js';
import type { Session } from '../../shared/types.js';
export type ResolvedMemory = { project?: MemoryConfig; global?: GlobalMemory; revision?: string; messages: string[] };
/** Resolve once per workflow; every invocation receives this same immutable configuration. */
export async function resolveMemory(project: string, base: string): Promise<ResolvedMemory> {
  const [local, global] = await Promise.all([loadMemory(project, base), loadGlobalMemory(base)]);
  return { project: local.config, global: global.config,
    revision: (local.state === 'unavailable' && !local.config) || global.error ? undefined : `${local.config?.revision ?? 'unconfigured'}:${global.config?.revision ?? 'unconfigured'}`,
    messages: [...(local.state === 'unavailable' ? [`Project memory degraded: ${local.error}. Continuing without memory.`] : []), ...(global.error ? [`${global.error}. Continuing without global preferences.`] : [])],
  };
}
export function initializeMemory(session: Session, resolved: ResolvedMemory): string | undefined {
  if (!resolved.revision || session.memoryRevision === resolved.revision) return;
  const known = session.memoryRevision !== undefined;
  const hasThread = !!(session.threadId || session.verifierThreadId || session.verifier?.threadId || session.activeTask?.workflow?.mainThreadId);
  const reset = hasThread && (known || resolved.project?.enabled || resolved.global?.enabled);
  session.memoryRevision = resolved.revision;
  if (!reset) return;
  invalidateAgentSessions(session);
  session.threadId = undefined; session.threadTurnCount = undefined;
  session.verifierThreadId = undefined; session.checkpoint = undefined; session.autoLaunchThreadId = undefined;
  if (session.verifier) { session.verifier.threadId = undefined; session.verifier.threadTurnCount = undefined; session.verifier.context = undefined; }
  if (session.activeTask?.workflow) session.activeTask.workflow.mainThreadId = undefined;
  return `${known ? 'Memory settings changed' : 'Memory context initialized'}. Starting a fresh agent thread with retained conversation history.`;
}
