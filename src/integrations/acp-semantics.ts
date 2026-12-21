import type { SessionConfigOption, ToolCallUpdate, StopReason } from '@agentclientprotocol/sdk/unstable';
import type { Route } from '../shared/types.js';

/** ACP nullable tool fields mean no change; raw JSON null remains a valid payload. */
export function mergeTool(prior: ToolCallUpdate | undefined, update: ToolCallUpdate): ToolCallUpdate {
  return { ...prior, ...Object.fromEntries(Object.entries(update).filter(([key, value]) => value !== undefined &&
    (value !== null || ['rawInput', 'rawOutput', '_meta'].includes(key)))) } as ToolCallUpdate;
}
export function configValue(option: SessionConfigOption, value: string | boolean): string | boolean {
  if (option.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value !== 'true' && value !== 'false') throw new Error(`ACP boolean setting requires true or false: ${option.id}`);
    return value === 'true';
  }
  if (!option.options.flatMap(item => 'options' in item ? item.options : [item]).some(item => item.value === value)) throw new Error(`ACP setting is unavailable: ${option.id}=${value}`);
  return String(value);
}
export function effectiveRoute(route: Route, options: SessionConfigOption[] = []): Route {
  const model = options.find(option => option.category === 'model') ?? options.find(option => option.id === 'model');
  const effort = options.find(option => option.category === 'thought_level') ?? options.find(option => ['reasoning_effort', 'thought_level'].includes(option.id));
  // Current native mode is observed ACP session state, not a user route selection.
  return { ...route, model: model?.type === 'select' ? model.currentValue : route.model,
    effort: effort?.type === 'select' ? effort.currentValue : route.effort,
    settings: { ...route.settings, options: Object.fromEntries(options.filter(option => option.id !== model?.id && option.id !== effort?.id).map(option => [option.id, option.currentValue])) } };
}
export const stopMessage: Record<StopReason, string> = {
  end_turn: 'Agent turn completed', cancelled: 'Agent turn cancelled', max_tokens: 'ACP prompt stopped: max_tokens (token limit reached)',
  max_turn_requests: 'ACP prompt stopped: max_turn_requests (request limit reached)',
  refusal: 'ACP prompt stopped: refusal. The refused prompt and subsequent content will not be included in the next native prompt.',
};
