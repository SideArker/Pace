import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { servePaceMemory } from '../src/integrations/pace-memory-mcp.js';
import type { MemoryAccess } from '../src/core/memory/access.js';
it('authenticates the attempt-scoped MCP endpoint and preserves MemoryAccess errors', async () => {
  const tool = vi.fn(async (args: unknown) => {
    if ((args as { operation?: string }).operation === 'remember') throw new Error('Only the main agent may capture');
    return 'scoped response';
  });
  const host = await servePaceMemory({ tool } as unknown as MemoryAccess);
  const client = new Client({ name: 'test', version: '1' });
  try {
    expect((await fetch(host.config.url, { method: 'POST' })).status).toBe(403);
    await client.connect(new StreamableHTTPClientTransport(new URL(host.config.url), { requestInit: { headers: { Authorization: host.config.headers[0]!.value } } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['pace_memory']);
    expect(await client.callTool({ name: 'pace_memory', arguments: { operation: 'search', query: 'x' } })).toMatchObject({ content: [{ text: 'scoped response' }] });
    expect(await client.callTool({ name: 'pace_memory', arguments: { operation: 'remember' } })).toMatchObject({ isError: true, content: [{ text: 'Error: Only the main agent may capture' }] });
    expect(tool).toHaveBeenCalledTimes(2);
  } finally { await client.close(); await host.close(); }
  await expect(fetch(host.config.url)).rejects.toThrow();
});
