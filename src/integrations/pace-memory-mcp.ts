import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { memoryTool, type MemoryAccess } from "../core/memory/access.js";

/** The credential only grants access to this attempt's MemoryAccess, never a backend credential. */
export async function servePaceMemory(access: MemoryAccess) {
  const token = randomBytes(32).toString("hex");
  const resources = new Set<{ server: Server; transport: StreamableHTTPServerTransport }>();
  const http = createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.headers.authorization !== `Bearer ${token}` || req.headers.origin) {
      res.writeHead(403).end(); return;
    }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const server = new Server({ name: "pace-memory", version: "1" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const resource = { server, transport }; resources.add(resource);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: memoryTool.name, description: memoryTool.description, inputSchema: memoryTool.inputSchema as { type: "object" } }] }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
      if (request.params.name !== memoryTool.name) throw new Error("Unknown Pace memory tool");
      try { return { content: [{ type: "text" as const, text: await access.tool(request.params.arguments) }] }; }
      catch (error) { return { isError: true, content: [{ type: "text" as const, text: String(error) }] }; }
    });
    res.on("close", () => { resources.delete(resource); void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res); }
    catch { if (!res.headersSent) res.writeHead(500).end(); else res.end(); }
  });
  http.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => { http.once("error", reject); http.listen(0, "127.0.0.1", resolve); });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Pace memory MCP failed to bind");
  return {
    config: { type: "http" as const, name: "pace_memory", url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${token}` }] },
    async close() {
      await Promise.all([...resources].map(async ({ server, transport }) => { await transport.close(); await server.close(); }));
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
    },
  };
}
