import { expect, it, vi } from "vitest";
import { parseModelPage, readAvailableModels } from "../src/integrations/models.js";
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
  expect(models.map(model => model.model)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
  expect(models[1]).toEqual({ agent: "codex", backend: "app-server", model: "gpt-6.1-terra", efforts: ["medium", "ultra", "high"], defaultEffort: "high" });
  expect(request).toHaveBeenCalledWith("model/list", { cursor: "page-2", includeHidden: false });
  expect(server.kill).toHaveBeenCalledOnce();
});

it("rejects malformed catalog pages", () => {
  expect(() => parseModelPage({ data: [], nextCursor: 7 })).toThrow("Invalid Codex model catalog response");
  expect(() => parseModelPage({ data: [{ model: "bad model", hidden: false, supportedReasoningEfforts: [] }], nextCursor: null })).toThrow("Invalid Codex model catalog entry");
});
