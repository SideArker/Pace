import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable';
import { checkAcpInitCompatibility, reserveAcpWorker, spawnAcp, stopAcp, type AcpAgent, type AcpProcessFactory } from './acp-process.js';
import { resolveAgentLaunchDescriptorSync } from './install/descriptors.js';

const DEFAULT_COMMAND_DISCOVERY_WAIT_MS = 2_000;

/**
 * Run a local, zero-inference ACP slash command (Codex `/status`, AGY `/usage`)
 * inside an ephemeral ACP session after verifying the adapter advertises that command
 * via `available_commands_update`. Never dispatches `session/prompt` if the command
 * is not advertised, preventing accidental model inference.
 */
async function readAcpLocalCommand(
  agent: AcpAgent,
  command: string,
  label: string,
  project = process.cwd(),
  factory: AcpProcessFactory = spawnAcp,
  signal?: AbortSignal,
  commandWaitMs = DEFAULT_COMMAND_DISCOVERY_WAIT_MS,
): Promise<string> {
  if (signal?.aborted) throw new Error(`${label} aborted`);
  const expectedName = command.replace(/^\//, '').toLowerCase();
  const release = reserveAcpWorker();
  let child: ReturnType<AcpProcessFactory>;
  try { child = factory(agent, project); } catch (error) { release(); throw error; }
  child.stderr?.resume();
  let text = '';
  let advertisedCommands: Set<string> | undefined;
  let resolveCommands!: () => void;
  const commandsReady = new Promise<void>(resolve => { resolveCommands = resolve; });

  const app = client({ name: 'pace-account-status' }).onNotification(methods.client.session.update, ({ params }) => {
    if (params.update.sessionUpdate === 'available_commands_update') {
      advertisedCommands = new Set(
        params.update.availableCommands.map(cmd => cmd.name.replace(/^\//, '').toLowerCase()),
      );
      resolveCommands();
      return;
    }
    if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
      text += params.update.content.text;
    }
  });
  const connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>));
  let timer: NodeJS.Timeout | undefined;
  let commandTimer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), 15_000); });
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(`${label} aborted`));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : undefined;
  const exited = new Promise<never>((_, reject) => { child.once('error', reject); child.once('exit', () => reject(new Error(`${label} process exited`))); });
  void exited.catch(() => {});
  void aborted?.catch(() => {});
  try {
    const read = async () => {
      const init = await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      const fallbackVersion = factory === spawnAcp
        ? resolveAgentLaunchDescriptorSync(agent).packageVersion
        : undefined;
      const compat = checkAcpInitCompatibility(agent, init.protocolVersion, init.agentInfo?.version || undefined, { fallbackVersion });
      if (!compat.ok) {
        throw new Error(`${label} unavailable: ${compat.error ?? `${agent} ACP compatibility check failed`}`);
      }
      const session = await connection.agent.request(methods.agent.session.new, { cwd: project, mcpServers: [] });
      if (!advertisedCommands) {
        await Promise.race([
          commandsReady,
          new Promise<void>(resolve => { commandTimer = setTimeout(resolve, commandWaitMs); }),
        ]);
      }
      if (!advertisedCommands || !advertisedCommands.has(expectedName)) {
        if (init.agentCapabilities?.sessionCapabilities?.close) {
          await connection.agent.request(methods.agent.session.close, { sessionId: session.sessionId }).catch(() => {});
        }
        throw new Error(`${label} unavailable: ACP agent did not advertise ${command} (skipped prompt to prevent model inference)`);
      }
      await connection.agent.request(methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: 'text', text: command }] });
      if (init.agentCapabilities?.sessionCapabilities?.close) {
        await connection.agent.request(methods.agent.session.close, { sessionId: session.sessionId }).catch(() => {});
      }
      return text;
    };
    return await Promise.race(aborted ? [read(), timeout, exited, aborted] : [read(), timeout, exited]);
  } finally {
    if (timer) clearTimeout(timer);
    if (commandTimer) clearTimeout(commandTimer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    connection.close();
    try { await stopAcp(child, Boolean(signal?.aborted)); } finally { release(); }
  }
}

/** `/status` is advertised in Codex ACP `available_commands_update` and handled locally without model inference. */
export function readCodexStatus(project = process.cwd(), factory: AcpProcessFactory = spawnAcp, signal?: AbortSignal, commandWaitMs?: number): Promise<string> {
  return readAcpLocalCommand('codex', '/status', 'Codex status', project, factory, signal, commandWaitMs);
}

/** `/usage` is advertised in AGY ACP `available_commands_update` and handled locally without model inference. */
export function readAgyUsage(project = process.cwd(), factory: AcpProcessFactory = spawnAcp, signal?: AbortSignal, commandWaitMs?: number): Promise<string> {
  return readAcpLocalCommand('agy', '/usage', 'AGY usage', project, factory, signal, commandWaitMs);
}
