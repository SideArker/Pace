import { AcpRunner } from '../integrations/acp-runner.js';
import { spawnAcp, type AcpProcessFactory } from '../integrations/acp-process.js';
import { combinedSignal, modelCall } from './control.js';
export type { AgentRunner, Progress } from "../core/agent.js";
/** Benchmark accounting wraps the same ACP harness used by ordinary turns. */
export class CodexBenchmarkRunner extends AcpRunner {
  constructor(factory: AcpProcessFactory = (agent, project) => {
    const config = process.env.CODEX_CONFIG ? JSON.parse(process.env.CODEX_CONFIG) : {};
    return spawnAcp(agent, project, { ...process.env, CODEX_CONFIG: JSON.stringify({ ...config, mcp_servers: {} }) });
  }, private readonly profile?: string, private readonly cleanup?: () => Promise<void>) { super('codex', factory); }
  override async run(...args: Parameters<AcpRunner['run']>) {
    args[5] = combinedSignal(args[5]);
    const modeId = this.profile ? `permission-profile:${this.profile}` : args[6] === 'side' || args[8] === 'limited' ? 'read-only' : 'workspace-write';
    args[2] = { ...args[2], settings: { ...args[2].settings, modeId } };
    try { return await modelCall('codex', args[2], () => super.run(...args)); }
    finally { await this.cleanup?.(); }
  }
}
