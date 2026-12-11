import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { modelFromKey, modelKey, readAcpModels } from "../src/integrations/models.js";
import { PACE_VERSION } from "../src/shared/version.js";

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
    capabilities: expect.objectContaining({ steering: { status: "partial", detail: expect.any(String) }, images: { status: "unavailable" } }),
    settings: { thought_level: { id: "thought_level", values: ["low", "high"], default: "high" } },
  }]);
  expect(modelFromKey(modelKey({ agent: "agy", backend: "acp", model: "same-name" }))).toEqual({ agent: "agy", backend: "acp", model: "same-name" });
  expect(modelKey({ agent: "agy", backend: "acp", model: "same-name" })).not.toBe(modelKey({ agent: "codex", backend: "acp", model: "same-name" }));
});
