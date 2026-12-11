import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VexRouter, vexServerPath } from '../src/core/vex/client.js';

// This connects to the installed MCP process and validates its tool interface;
// it does not request a routing decision or contact a model provider.
it('connects to the installed Vex MCP server', async () => {
  const path = vexServerPath();
  expect(path, 'Install @sidearker/vex-mcp or set VEX_SERVER_PATH').toBeTruthy();
  const router = new VexRouter(path);
  try {
    await router.verify();
    expect(router.connected).toBe(true);
  } finally {
    await router.close();
  }
}, 20_000);

it.each([2, 13, 24, 64])('routes %i choices through the selected Vex MCP process using a local provider stub', async count => {
  const root = await mkdtemp(join(tmpdir(), 'pace-vex-contract-'));
  const requests: unknown[] = [];
  const options = Array.from({ length: count }, (_, i) => ({ id: i === 0 ? 'first' : i === 1 ? 'second' : `extra-${i}`, description: `Fixture route ${i}` }));
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push(JSON.parse(body));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ answers: { decision: {
        type: 'choice', choice: 'first', confidence: 0.6,
        probabilities: { ...Object.fromEntries(options.map(option => [option.id, 0])), first: 0.49, second: 0.5, __jev_abstain__: 0.01 },
      } } }));
    });
  });
  const router = new VexRouter(vexServerPath(), () => new StdioClientTransport({
    command: process.execPath, args: [vexServerPath()!, 'mcp', 'serve'], stderr: 'ignore',
    env: { ...getDefaultEnvironment(), JEV_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or-local-test',
      OPENROUTER_BASE_URL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
      VEX_STATS_PATH: join(root, 'stats.jsonl'), JEV_STATS_PATH: join(root, 'stats.jsonl') },
  }));
  try {
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    const result = await router.choose({ question: 'Choose a route', context: { task: 'local integration check' },
      options,
      constraints: 'Choose the highest probability.', decisionType: 'routing' });
    expect(result).toMatchObject({ contractVersion: '1', choice: 'second', abstained: false,
      probabilities: { first: 0.49, second: 0.5 } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ questions: { decision: { type: 'choice', criteria: {
      ...Object.fromEntries(options.map(option => [option.id, option.description])),
    } } } });
  } finally {
    await router.close();
    await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
