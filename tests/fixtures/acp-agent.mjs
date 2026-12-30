import { createInterface } from 'node:readline';
const scenario = process.argv[2];
let promptId;
let sessionId = process.argv[3] || 'native-session';
let mcpServers = [];
let selectedMode;
const configRequests = [];
const modes = { currentModeId: 'native', availableModes: ['native', 'read-only', 'workspace-write', 'agent-full-access', 'permission-profile:user-profile', 'permission-profile:benchmark-profile'].map(id => ({ id, name: id })) };
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const reply = (id, result) => send({ id, result });
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const options = [
  { id: 'model', name: 'Model', type: 'select', currentValue: 'same-model', options: [{ value: 'same-model', name: 'Same' }] },
  { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
];
if (scenario === 'p12-boolean') options.push({ id: 'flag', name: 'Flag', type: 'boolean', currentValue: false });
const usage = { inputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 3, outputTokens: 8, thoughtTokens: 5, totalTokens: 41 };
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === 'url' && scenario === 'p12-setup-url') { send({ method: 'elicitation/complete', params: { elicitationId: 'url-test' } }); reply(promptId, { protocolVersion: 1, agentInfo: { name: 'pace-test-acp', version: '2.13.0' }, agentCapabilities: { loadSession: true } }); return; }
  if (request.id === 'url') { send({ method: 'elicitation/complete', params: { elicitationId: 'url-test' } }); reply(promptId, { stopReason: 'end_turn', usage }); return; }
  if (request.id === 'permission') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(request.result) } });
    reply(promptId, { stopReason: 'end_turn', usage }); return;
  }
  if (request.id === 'question') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(request.result) } });
    reply(promptId, { stopReason: 'end_turn' }); return;
  }
  if (request.method === 'initialize') {
    if (scenario === 'p12-setup-url') { promptId = request.id; send({ id: 'url', method: 'elicitation/create', params: { mode: 'url', requestId: request.id, elicitationId: 'url-test', url: 'https://example.com/auth', message: 'Sign in' } }); return; }
    if (scenario === 'timeout') return;
    if (scenario === 'exit') { process.exit(9); }
    if (scenario === 'malformed') { process.stdout.write('not json\n'); return; }
    reply(request.id, {
      protocolVersion: 1,
      agentInfo: { name: 'pace-test-acp', version: '2.13.0' },
      agentCapabilities: {
        loadSession: true,
        ...(scenario.startsWith('p1-auth') ? { auth: { status: {} } } : {}),
        promptCapabilities: { image: scenario !== 'no-images', audio: scenario === 'echo-audio' },
        ...(scenario === 'mcp' ? { mcpCapabilities: { http: true } } : {}),
      },
    });
  } else if (request.method === 'auth/status') { reply(request.id, { state: scenario === 'p1-auth-required' ? 'unauthenticated' : 'authenticated' });
  } else if (request.method === 'session/new') {
    mcpServers = request.params.mcpServers ?? [];
    if (scenario === 'p1-initial') {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Initial thought' } });
      update({ sessionUpdate: 'session_info_update', title: 'Initial title', _meta: { custom: 1 } });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review changes', input: { hint: '<path>' } }] });
      update({ sessionUpdate: 'plan', entries: [{ content: 'Initial plan', status: 'pending', priority: 'high' }] });
    }
    if (scenario === 'echo-quota-commands') {
      update({ sessionUpdate: 'available_commands_update', availableCommands: [
        { name: 'status', description: 'Show local status' },
        { name: 'usage', description: 'Show local usage and quota' },
      ] });
    }
    if (scenario === 'no-quota-commands') {
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review changes' }] });
    }
    reply(request.id, { sessionId, configOptions: options, modes });
  }
  else if (request.method === 'session/load') {
    sessionId = request.params.sessionId;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD REPLAY' } });
    update({ sessionUpdate: 'plan', entries: [{ content: 'Old task', status: 'completed', priority: 'medium' }] });
    update({ sessionUpdate: 'usage_update', used: 999, size: 1000 });
    if (scenario === 'p0-replay') {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'OLD THOUGHT' } });
      update({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'restored', entries: [{ content: 'Restored task', status: 'pending', priority: 'high' }] } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'restored-tool', title: 'Restored edit', kind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: '/test.txt', oldText: 'old\n', newText: 'new\n' }] });
    }
    if (scenario === 'p0-replay-clear') {
      update({ sessionUpdate: 'plan', entries: [] });
      update({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'removed', entries: [] } });
      update({ sessionUpdate: 'plan_removed', planId: 'removed' });
    }
    if (scenario === 'load-cancel') return;
    reply(request.id, { configOptions: options, modes });
  } else if (request.method === 'session/set_config_option') { configRequests.push(request.params); if (scenario === 'p12-boolean') options.find(o => o.id === request.params.configId).currentValue = request.params.value; reply(request.id, { configOptions: options }); }
  else if (request.method === 'session/set_mode') { selectedMode = request.params.modeId; reply(request.id, {}); }
  else if (request.method === '_session/steering') reply(request.id, { outcome: request.params._meta?.steering?.idleBehavior === 'promptRequired' ? 'promptRequired' : 'startedNewTurn' });
  else if (request.method === 'session/cancel') reply(promptId, { stopReason: 'cancelled' });
  else if (request.method === 'session/prompt') {
    if (scenario.startsWith('p12-stop-')) { reply(request.id, { stopReason: scenario.slice('p12-stop-'.length), usage }); return; }
    if (scenario === 'p12-url') { promptId = request.id; send({ id: 'url', method: 'elicitation/create', params: { mode: 'url', sessionId, elicitationId: 'url-test', url: 'https://example.com/auth', message: 'Sign in' } }); return; }
    if (scenario === 'p12-boolean') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(configRequests) } }); reply(request.id, { stopReason: 'end_turn', usage }); return; }
    if (scenario === 'p12-events') {
      update({ sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } });
      for (const owner of [sessionId, 'child']) {
        send({ method: 'session/update', params: { sessionId: owner, update: { sessionUpdate: 'tool_call', toolCallId: 'same', title: 'Run', name: 'shell', kind: 'execute', content: [{ type: 'content', content: { type: 'text', text: 'Before' } }] } } });
        send({ method: 'session/update', params: { sessionId: owner, update: { sessionUpdate: 'tool_call_update', toolCallId: 'same', name: null, title: null, kind: null, content: null, rawOutput: null, status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId: owner, update: { sessionUpdate: 'tool_call_update', toolCallId: 'same', content: [] } } });
      }
      for (const state of [{ state: 'idle', stopReason: 'end_turn' }, { state: 'running' }, { state: 'requires_action' }, null]) update({ sessionUpdate: 'subagent_update', sessionId: 'child', state });
      for (const [messageId, text] of [['one', 'Hello '], ['one', 'world'], ['two', 'Other'], ['one', '!']]) update({ sessionUpdate: 'session_message_chunk', messageId, content: { type: 'text', text } });
      update({ sessionUpdate: 'session_message', messageId: 'one', senderSessionId: sessionId, recipientSessionId: 'child' });
      for (const [messageId, text] of [[null, 'A'], ['named', 'B'], [null, 'C']]) send({ method: 'session/update', params: { sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } });
      update({ sessionUpdate: 'config_option_update', configOptions: [{ ...options[0], currentValue: 'changed-model' }] });
      update({ sessionUpdate: 'usage_update', used: 40, size: 1000, cost: { amount: 1.25, currency: 'USD' } });
      update({ sessionUpdate: 'notice', severity: 'warning', title: 'Notice' });
      send({ method: 'auth/status_update', params: { state: 'authenticated', accounts: [{ label: 'Provider', active: true, email: 'PRIVATE_ACCOUNT' }] } });
      for (const [messageId, text] of [['u1', 'First '], ['u1', 'user'], ['u2', 'Second user']]) update({ sessionUpdate: 'user_message_chunk', messageId, content: { type: 'text', text } });
      update({ sessionUpdate: 'plan', entries: [{ content: 'Work', priority: 'high', status: 'in_progress' }] });
      update({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p', entries: [{ content: 'Next', priority: 'low', status: 'pending' }] } });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'p1-events') {
      update({ sessionUpdate: 'config_option_update', configOptions: [{ ...options[0], currentValue: 'new-model' }] });
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'read-only' });
      update({ sessionUpdate: 'session_info_update', title: 'Changed title', updatedAt: '2026-12-16T00:00:00Z' });
      update({ sessionUpdate: 'session_info_update', title: null });
      update({ sessionUpdate: 'available_commands_update', availableCommands: [] });
      update({ sessionUpdate: 'compaction_update', compactionId: 'c', status: 'in_progress', summary: [{ type: 'text', text: 'First' }] });
      update({ sessionUpdate: 'compaction_summary_chunk', compactionId: 'c', content: { type: 'text', text: ' second' } });
      update({ sessionUpdate: 'compaction_update', compactionId: 'c', status: 'completed' });
      update({ sessionUpdate: 'compaction_update', compactionId: 'failed', status: 'failed', error: 'Compaction failed' });
      update({ sessionUpdate: 'compaction_update', compactionId: 'cancelled', status: 'cancelled', summary: null });
      update({ sessionUpdate: 'cursor_update', cursorId: 'cursor', anchor: { type: 'agent_message', messageId: 'answer', position: 'after' }, capabilities: { fork: true } });
      update({ sessionUpdate: 'subagent_update', sessionId: 'child', title: 'Researcher', description: 'Find evidence' });
      send({ method: 'session/update', params: { sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Child answer' } } } });
      send({ method: 'session/update', params: { sessionId: 'child', update: { sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'Child tool', rawInput: { command: 'pwd' } } } });
      update({ sessionUpdate: 'session_message_chunk', messageId: 'communication', content: { type: 'text', text: 'Please inspect' } });
      update({ sessionUpdate: 'session_message', messageId: 'communication', senderSessionId: sessionId, recipientSessionId: 'child' });
      update({ sessionUpdate: 'session_message_chunk', messageId: 'communication', content: { type: 'text', text: ' this' } });
      update({ sessionUpdate: 'subagent_update', sessionId: 'child', description: null });
      update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'Full tool', name: 'shell', rawInput: { command: 'pwd' }, locations: [{ path: '/test.txt', line: 3 }], content: [{ type: 'terminal', terminalId: 'terminal' }, { type: 'session', sessionId: 'child' }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', rawOutput: { exitCode: 0 }, status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'audio', data: 'aGVsbG8=', mimeType: 'audio/wav' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'resource_link', name: 'Evidence', uri: 'file:///test.txt' } });
      send({ method: 'auth/status_update', params: { state: '_future' } });
      send({ method: 'elicitation/complete', params: { elicitationId: 'url-auth' } });
      for (const text of ['User ', 'message']) update({ sessionUpdate: 'user_message_chunk', messageId: 'user', content: { type: 'text', text } });
      update({ sessionUpdate: '_future_event', secret: 'DO_NOT_LOG' });
      send({ method: '_custom/notification', params: { secret: 'DO_NOT_LOG' } });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'p0-replay') {
      update({ sessionUpdate: 'tool_call_update' , toolCallId: 'restored-tool', status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Live answer' } });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario.startsWith('p0-thought')) {
      promptId = request.id;
      for (const text of ['Checking ', 'the repository']) update({ sessionUpdate: 'agent_thought_chunk', messageId: 'thought', content: { type: 'text', text } });
      if (scenario === 'p0-thought-exit') { setTimeout(() => process.exit(9), 20); return; }
      if (scenario === 'p0-thought-cancel') return;
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'p0-plans') {
      const entries = [{ content: 'First task', status: 'pending', priority: 'high' }];
      update({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'first', entries } });
      update({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'second', entries: [{ ...entries[0], content: 'Second task', status: 'completed' }] } });
      update({ sessionUpdate: 'plan_removed', planId: 'unknown' });
      update({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'first', content: '# Plan\nFull plan' } });
      update({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'first', content: '# Plan\nRevised plan', path: '/plan.md' } });
      update({ sessionUpdate: 'plan_removed', planId: 'first' });
      update({ sessionUpdate: 'plan_removed', planId: 'second' });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'p0-diffs') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', title: 'Edit file', status: 'in_progress', content: [{ type: 'diff', path: '/test.txt', oldText: 'old\n', newText: 'new\n' }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', content: [{ type: 'content', content: { type: 'text', text: 'Updated file' } }, { type: 'diff', path: '/test.txt', oldText: 'old\n', newText: 'updated\n' }, { type: 'diff', path: '/new.txt', newText: 'created\n' }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario.startsWith('echo')) {
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: JSON.stringify({ prompt: request.params.prompt, mode: selectedMode, mcp: mcpServers.map(server => server.name) }) } });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'anonymous-messages') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working commentary' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'Run check', kind: 'execute', status: 'completed' });
      for (const text of ['Final ', 'answer']) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'tool-kinds') {
      for (const kind of ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']) {
        update({ sessionUpdate: 'tool_call', toolCallId: kind, title: 'File', kind, status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: kind, status: 'completed' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: kind, kind: null, status: null, title: null });
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 'late-kind', title: 'File' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'late-kind', kind: 'read', status: 'completed' });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'tool-status') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'cmd', title: 'Run check', kind: 'execute', status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd', title: 'Check complete' });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'progress' || scenario === 'progress-exit') {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_REASONING' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'first', content: { type: 'text', text: 'First ' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'first', content: { type: 'text', text: 'answer' } });
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'second', content: { type: 'text', text: 'Second answer' } });
      update({ sessionUpdate: 'plan', entries: [{ content: 'Inspect fixture', status: 'completed', priority: 'medium' }] });
      update({ sessionUpdate: 'plan', entries: [] });
      update({ sessionUpdate: 'tool_call', toolCallId: 'command', title: 'Run check', kind: 'execute', status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'check failed' } }] });
      update({ sessionUpdate: 'usage_update', used: 33, size: 1000 });
      if (scenario === 'progress-exit') { setTimeout(() => process.exit(9), 20); return; }
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario === 'agy-steer') {
      if (promptId === undefined) { promptId = request.id; update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } }); return; }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' steered' } });
      reply(promptId, { stopReason: 'end_turn', usage }); reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    promptId = request.id;
    if (scenario === 'cancel' || scenario === 'steer') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } }); return; }
    if (scenario === 'p1-child-permission') update({ sessionUpdate: 'subagent_update', sessionId: 'child', cwd: '/child-workspace' });
    if (scenario === 'permission' || scenario === 'p1-child-permission') {
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId: scenario === 'p1-child-permission' ? 'child' : sessionId, toolCall: { toolCallId: 'cmd', title: 'Run command', rawInput: { command: 'pwd' }, status: 'pending' }, options: [{ optionId: 'once-native', name: 'This command', kind: 'allow_once' }, { optionId: 'always-native', name: 'Always', kind: 'allow_always' }, { optionId: 'no-native', name: 'Reject', kind: 'reject_once' }] } }); return;
    }
    if (scenario === 'question-agy-note' || scenario === 'question-agy-note-empty') {
      send({ id: 'question', method: 'elicitation/create', params: { sessionId, mode: 'form', message: 'The agent has a question.', requestedSchema: { type: 'object', properties: {
        layout: { type: 'string', title: 'Which layout?', oneOf: [{ const: 'adaptive', title: 'Adaptive' }, { const: 'sidebar', title: 'Sidebar' }] },
        other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which layout?' },
        extra: { type: 'string', title: 'Additional context', description: 'Only if useful' },
      }, required: ['layout'] } } }); return;
    }
    if (scenario === 'question-schema') {
      send({ id: 'question', method: 'elicitation/create', params: { sessionId, mode: 'form', message: 'Choose how to proceed', requestedSchema: { type: 'object', properties: {
        strategy: { type: 'string', title: 'Which strategy?', description: 'Consider review time', oneOf: [{ const: 'small', title: 'Small change', description: 'One package' }, { const: 'all', title: 'Everything' }] },
        note: { type: 'string', title: 'Additional context', description: 'Only if useful' },
        count: { type: 'integer', minimum: 1, maximum: 3 },
        enabled: { type: 'boolean' },
        files: { type: 'array', items: { anyOf: [{ const: 'src', title: 'Source' }, { const: 'tests', title: 'Tests' }] }, minItems: 1 },
      }, required: ['strategy', 'count', 'enabled', 'files'] } } }); return;
    }
    if (scenario === 'question-codex') {
      send({ id: 'question', method: 'elicitation/create', params: { sessionId, mode: 'form', message: 'Codex needs your input to continue.', requestedSchema: { type: 'object', properties: {
        scope: { type: 'string', title: 'Which files should I update?', description: 'Scope', oneOf: [{ const: 'all', title: 'All files' }], _meta: { codex: { isOther: false, isSecret: true } } },
        mode: { type: 'string', title: 'Pick mode', enum: ['fast', 'full'] },
      }, required: ['scope', 'mode'] } } }); return;
    }
    if (scenario === 'question' || scenario === 'question-optional') { send({ id: 'question', method: 'elicitation/create', params: { sessionId, mode: 'form', message: 'Choose', requestedSchema: { type: 'object', properties: { color: { type: 'string', title: 'Color' } }, required: scenario === 'question-optional' ? [] : ['color'] } } }); return; }
    if (scenario === 'slow') {
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: `Slow ${sessionId}` } });
      setTimeout(() => reply(request.id, { stopReason: 'end_turn', usage }), 180);
      return;
    }
    if (scenario === 'mcp') {
      const server = mcpServers[0];
      const header = Object.fromEntries((server?.headers ?? []).map(item => [item.name, item.value]));
      fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...header },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }).then(res => res.json()).then(body => {
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: JSON.stringify({ serverName: server.name, tools: body.result?.tools?.map(t => t.name) }) } });
        reply(request.id, { stopReason: 'end_turn', usage });
      });
      return;
    }
    if (scenario.startsWith('p1-compact-') && request.params.prompt[0]?.text === '/compact') {
      update({ sessionUpdate: 'compaction_update', compactionId: 'compact-1', status: scenario.slice('p1-compact-'.length), error: 'Native lifecycle outcome' });
      reply(request.id, { stopReason: 'end_turn', usage }); return;
    }
    if (scenario !== 'no-compact' && request.params.prompt[0]?.text === '/compact') update({ sessionUpdate: 'compaction_update', compactionId: 'compact-1', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: 'Fresh ' } });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: scenario === 'images' ? JSON.stringify(request.params.prompt.map(item => item.type)) : 'answer' } });
    update({ sessionUpdate: 'usage_update', used: 33, size: 1000 });
    reply(request.id, { stopReason: 'end_turn', usage });
    setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } }), 30);
  }
});
