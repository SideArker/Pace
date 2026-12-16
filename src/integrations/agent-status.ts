import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable';
import { reserveAcpWorker, spawnAcp, stopAcp, type AcpProcessFactory } from './acp-process.js';

/** /status is handled locally by the pinned Codex adapter, without model inference. */
export async function readCodexStatus(project = process.cwd(), factory: AcpProcessFactory = spawnAcp, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new Error('Codex status aborted');
  const release = reserveAcpWorker();
  let child: ReturnType<AcpProcessFactory>;
  try { child = factory('codex', project); } catch (error) { release(); throw error; }
  child.stderr?.resume();
  let text = '';
  const app = client({ name: 'pace-account-status' }).onNotification(methods.client.session.update, ({ params }) => {
    if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') text += params.update.content.text;
  });
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>));
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Codex status timed out')), 15_000); });
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('Codex status aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : undefined;
  const exited = new Promise<never>((_, reject) => { child.once('error', reject); child.once('exit', () => reject(new Error('Codex status process exited'))); });
  void exited.catch(() => {});
  void aborted?.catch(() => {});
  try {
    const read = async () => {
      await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      const session = await connection.agent.request(methods.agent.session.new, { cwd: project, mcpServers: [] });
      await connection.agent.request(methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: 'text', text: '/status' }] });
      return text;
    };
    return await Promise.race(aborted ? [read(), timeout, exited, aborted] : [read(), timeout, exited]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    connection.close();
    try { await stopAcp(child, Boolean(signal?.aborted)); } finally { release(); }
  }
}
