import { createInterface } from 'node:readline';
const scenario = process.argv[2];
let promptId;
let sessionId = 'native-session';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const reply = (id, result) => send({ id, result });
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const options = [
  { id: 'model', name: 'Model', type: 'select', currentValue: 'same-model', options: [{ value: 'same-model', name: 'Same' }] },
  { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
];
const usage = { inputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 3, outputTokens: 8, thoughtTokens: 5, totalTokens: 41 };
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === 'permission') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(request.result) } });
    reply(promptId, { stopReason: 'end_turn', usage }); return;
  }
  if (request.id === 'question') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(request.result) } });
    reply(promptId, { stopReason: 'end_turn' }); return;
  }
  if (request.method === 'initialize') {
    if (scenario === 'timeout') return;
    if (scenario === 'exit') { process.exit(9); }
    if (scenario === 'malformed') { process.stdout.write('not json\n'); return; }
    reply(request.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
  } else if (request.method === 'session/new') reply(request.id, { sessionId, configOptions: options, modes: { currentModeId: 'native', availableModes: [{ id: 'native', name: 'Native', description: 'Native mode' }] } });
  else if (request.method === 'session/load') {
    sessionId = request.params.sessionId;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD REPLAY' } });
    update({ sessionUpdate: 'plan', entries: [{ content: 'Old task', status: 'completed', priority: 'medium' }] });
    update({ sessionUpdate: 'usage_update', used: 999, size: 1000 });
    if (scenario === 'load-cancel') return;
    reply(request.id, { configOptions: options });
  } else if (request.method === 'session/set_config_option') reply(request.id, { configOptions: options });
  else if (request.method === 'session/set_mode') reply(request.id, {});
  else if (request.method === '_session/steering') reply(request.id, { outcome: request.params._meta?.steering?.idleBehavior === 'promptRequired' ? 'promptRequired' : 'startedNewTurn' });
  else if (request.method === 'session/cancel') reply(promptId, { stopReason: 'cancelled' });
  else if (request.method === 'session/prompt') {
    promptId = request.id;
    if (scenario === 'cancel' || scenario === 'steer') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } }); return; }
    if (scenario === 'permission') {
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'cmd', title: 'Run command', status: 'pending' }, options: [{ optionId: 'once-native', name: 'This command', kind: 'allow_once' }, { optionId: 'always-native', name: 'Always', kind: 'allow_always' }, { optionId: 'no-native', name: 'Reject', kind: 'reject_once' }] } }); return;
    }
    if (scenario === 'question') { send({ id: 'question', method: 'elicitation/create', params: { sessionId, mode: 'form', message: 'Choose', requestedSchema: { type: 'object', properties: { color: { type: 'string', title: 'Color' } }, required: ['color'] } } }); return; }
    if (request.params.prompt[0]?.text === '/compact') update({ sessionUpdate: 'compaction_update', compactionId: 'compact-1', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Fresh ' } });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: scenario === 'images' ? JSON.stringify(request.params.prompt.map(item => item.type)) : 'answer' } });
    update({ sessionUpdate: 'usage_update', used: 33, size: 1000 });
    reply(request.id, { stopReason: 'end_turn', usage });
    setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } }), 30);
  }
});
