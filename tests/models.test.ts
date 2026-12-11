import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { modelFromKey, modelKey, parseModelPage, readAcpModels, readAvailableModels } from "../src/integrations/models.js";
import { PACE_VERSION } from "../src/shared/version.js";
import type { AppServerConnection } from "../src/integrations/app-server-process.js";

const entry = (model: string, efforts = ["low", "high"], hidden = false) => ({
  model,
  hidden,
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: "" })),
  defaultReasoningEffort: "high",
});

it("uses Codex model IDs, supported efforts, and pagination without duplicate entries", async () => {
  const request = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    if (method === "initialize") return {};
    if (method === "model/list" && (params as { cursor: string | null }).cursor === null)
      return { data: [entry("gpt-6.2-sol"), entry("hidden-model", ["low"], true)], nextCursor: "page-2" };
    return { data: [entry("gpt-6.2-sol"), entry("gpt-6.1-terra", ["medium", "ultra"]), entry("gpt-5.6-sol")], nextCursor: null };
  });
  const server = { request, notify: vi.fn(), kill: vi.fn(), setRequestHandler: vi.fn(), respond: vi.fn() } satisfies AppServerConnection;
  const models = await readAvailableModels(() => server);
  expect(request).toHaveBeenCalledWith("initialize", { clientInfo: { name: "pace", title: "Pace", version: PACE_VERSION }, capabilities: null });
  expect(models.map(model => model.model)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.6-sol"]);
  expect(models[1]).toEqual({ agent: "codex", backend: "app-server", model: "gpt-6.1-terra", efforts: ["medium", "ultra", "high"], defaultEffort: "high" });
  expect(request).toHaveBeenCalledWith("model/list", { cursor: "page-2", includeHidden: false });
  expect(server.kill).toHaveBeenCalledOnce();
});

it("reads native ACP model and effort settings and keeps provider identity in model keys", async () => {
  const server = `
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      buffer += chunk;
      for (let index; (index = buffer.indexOf("\\n")) >= 0;) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        const request = JSON.parse(line); if (request.id === undefined) continue;
        const result = request.method === "initialize" ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          : request.method === "session/new" ? { sessionId: "catalog", configOptions: [
            { id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
            { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ] } : { configOptions: [
            { id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
            { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      }
    });`;
  const models = await readAcpModels("agy", process.cwd(), () => spawn(process.execPath, ["-e", server], { stdio: ["pipe", "pipe", "ignore"] }));
  expect(models).toEqual([{
    agent: "agy", backend: "acp", model: "gemini-4-neon", efforts: ["low", "high"], defaultEffort: "high",
    settings: { thought_level: { id: "thought_level", values: ["low", "high"], default: "high" } },
  }]);
  expect(modelFromKey(modelKey({ agent: "agy", backend: "acp", model: "same-name" }))).toEqual({ agent: "agy", backend: "acp", model: "same-name" });
  expect(modelKey({ agent: "agy", backend: "acp", model: "same-name" })).not.toBe(modelKey({ agent: "codex", backend: "acp", model: "same-name" }));
});

it("rejects malformed catalog pages", () => {
  expect(() => parseModelPage({ data: [], nextCursor: 7 })).toThrow("Invalid Codex model catalog response");
  expect(() => parseModelPage({ data: [{ model: "bad model", hidden: false, supportedReasoningEfforts: [] }], nextCursor: null })).toThrow("Invalid Codex model catalog entry");
});
