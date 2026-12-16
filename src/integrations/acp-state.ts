import type { UsageUpdate, ContentChunk, Plan, PlanUpdateContent, AvailableCommand, CompactionUpdate, ContentBlock, CursorUpdate, SessionConfigOption, SessionInfoUpdate, SessionMessage, SessionUpdate, SubagentUpdate } from '@agentclientprotocol/sdk/unstable';
import { acpContentText } from './acp-content.js';

export type AcpSessionState = {
  configOptions?: SessionConfigOption[]; currentModeId?: string;
  usage?: UsageUpdate;
  userMessages?: Record<string, Omit<ContentChunk, "content"> & { content: ContentBlock[] }>;
  plan?: Plan; plans?: Record<string, PlanUpdateContent>;
  commands?: AvailableCommand[]; info?: SessionInfoUpdate;
  compactions: Record<string, CompactionUpdate>;
  subagents: Record<string, SubagentUpdate>;
  messages: Record<string, SessionMessage>;
  cursors: Record<string, CursorUpdate>;
};
export const newAcpState = (): AcpSessionState => ({ compactions: Object.create(null), subagents: Object.create(null), messages: Object.create(null), cursors: Object.create(null) });

/** Undefined keeps a field; null is retained as an explicit clear. */
export function patchAcp<T extends object>(prior: T | undefined, patch: Partial<T>): T {
  return { ...prior, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) } as T;
}
export function applyAcpState(state: AcpSessionState, update: SessionUpdate): boolean {
  switch (update.sessionUpdate) {
    case 'usage_update': state.usage = patchAcp(state.usage, update); break;
    case 'plan': state.plan = update; break;
    case 'plan_update': (state.plans ??= Object.create(null))[update.plan.planId] = update.plan; break;
    case 'plan_removed': if (state.plans) delete state.plans[update.planId]; break;
    case 'config_option_update': state.configOptions = update.configOptions; break;
    case 'current_mode_update': state.currentModeId = update.currentModeId; break;
    case 'available_commands_update': state.commands = update.availableCommands; break;
    case 'session_info_update': state.info = patchAcp(state.info, update); break;
    case 'compaction_update': state.compactions[update.compactionId] = patchAcp(state.compactions[update.compactionId], update); break;
    case 'compaction_summary_chunk': {
      const prior = state.compactions[update.compactionId];
      state.compactions[update.compactionId] = { ...prior, compactionId: update.compactionId, status: prior?.status ?? 'unknown', summary: [...prior?.summary ?? [], update.content] };
      break;
    }
    case 'subagent_update': state.subagents[update.sessionId] = patchAcp(state.subagents[update.sessionId], update); break;
    case 'session_message': state.messages[update.messageId] = patchAcp(state.messages[update.messageId], update); break;
    case 'session_message_chunk': {
      const prior = state.messages[update.messageId];
      state.messages[update.messageId] = { ...prior, messageId: update.messageId, content: [...prior?.content ?? [], update.content] }; break;
    }
    case 'cursor_update': {
      const prior = state.cursors[update.cursorId];
      state.cursors[update.cursorId] = { ...patchAcp(prior, update), anchor: prior?.anchor ?? update.anchor }; break;
    }
    default: return false;
  }
  return true;
}
export const acpSummary = (content?: ContentBlock[] | null) => (content ?? []).map((block, index, blocks) => `${index && (block.type !== 'text' || blocks[index - 1]?.type !== 'text') ? '\n' : ''}${acpContentText(block)}`).join('');
