import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';

// Exercise the real ACP notification handler without a spawned CLI.
export function messageHistoryAgent(boundary: 'tool' | 'message' = 'tool') {
  const child = new ChildProcess();
  const stdin = new PassThrough(); const stdout = new PassThrough();
  Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill: () => { child.exitCode = 0; child.emit('exit', 0); return true; } });
  const send = (value: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const update = (update: object) => send({ method: 'session/update', params: { sessionId: 'session', update } });
  stdin.on('data', data => {
    for (const line of data.toString().trim().split('\n')) {
      const request = JSON.parse(line);
      if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentInfo: { version: '2.13.0' }, agentCapabilities: {} } });
      else if (request.method === 'session/new') send({ id: request.id, result: { sessionId: 'session', configOptions: [{ id: 'model', type: 'select', currentValue: 'test', options: [{ value: 'test', name: 'Test' }] }] } });
      else if (request.method === 'session/prompt') {
        const messageId = boundary === 'message' ? 'comment' : undefined;
        update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: 'Checking ' } });
        update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: 'files.' } });
        if (boundary === 'tool') {
          update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Run check', status: 'pending' });
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
        }
        update({ sessionUpdate: 'agent_message_chunk', messageId: boundary === 'message' ? 'final' : undefined, content: { type: 'text', text: 'Final answer.' } });
        send({ id: request.id, result: { stopReason: 'end_turn' } });
      } else send({ id: request.id, result: { configOptions: [] } });
    }
  });
  return child;
}

