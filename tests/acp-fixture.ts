import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AcpRunner } from '../src/integrations/acp-runner.js';
export const acpRoute = { agent: 'codex', backend: 'acp', model: 'same-model' };
export function fixtureRunner(scenario = 'normal', timeout = 3000) {
  const file = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  return new AcpRunner('codex', () => spawn(process.execPath, [file, scenario], { stdio: ['pipe', 'pipe', 'pipe'] }), timeout, timeout);
}
