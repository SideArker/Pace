import { ManualRouteMenu } from "../src/components/ConversationMenus.js";
import React from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { ModelMenu } from "../src/components/ModelMenu.js";
import { groupModels, modelKey, modelLabel } from "../src/integrations/models.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";

it("groups mixed catalogs by integration, keeping same-name models distinct and new agents visible", () => {
  const input = ["agy", "claude", "codex", "agy", "custom"].map((agent, index) => ({ agent, backend: "acp", model: index < 3 ? "same-name" : `model-${index}` }));
  const grouped = groupModels(input);
  expect(grouped.map(item => item.agent)).toEqual(["codex", "agy", "agy", "claude", "custom"]);
  expect(input[0]!.agent).toBe("agy");
  const keys = grouped.map(modelKey);
  const output = renderToString(<ModelMenu mode="models" models={keys} selectedModel={keys[3]!} selectedIndex={3} />);
  expect(output).toContain("Codex");
  expect(output).toContain("Agy");
  expect(output).toContain("Claude");
  expect(output).toContain("Custom");
  expect(output.indexOf("Codex")).toBeLessThan(output.indexOf("Agy"));
  expect(output.indexOf("Agy")).toBeLessThan(output.indexOf("Claude"));
  expect(output.match(/same-name/g)).toHaveLength(3);
  expect(output).not.toContain("ACP");
  expect(modelLabel(input[0]!)).toBe("Agy/same-name");
});

it("repeats the integration heading when the visible window starts inside a category", () => {
  const keys = Array.from({ length: 10 }, (_, index) => modelKey({ agent: "agy", backend: "acp", model: `model-${index}` }));
  const output = renderToString(<ModelMenu mode="models" models={keys} selectedModel={keys[8]!} selectedIndex={8} />);
  expect(output).toContain("Agy");
  expect(output).toMatch(/▶\s+○\s+Agy\/model-8/);
  expect(output).not.toContain("model-0");
});

it("renders readable provider/model names in the catalog and settings heading", () => {
  const key = modelKey({ agent: "codex", backend: "acp", model: "gpt-6.2-sol" });
  for (const mode of ["models", "efforts"] as const) {
    const output = renderToString(<ModelMenu mode={mode} models={[key]} efforts={["ultra"]} selectedModel={key} selectedIndex={0} />);
    expect(output).toContain("Codex/Sol 6.2");
    expect(output).not.toContain("/acp/");
  }
});

it("distinguishes per-agent stale, loading, unavailable and intentionally disabled model state", () => {
  const key = modelKey({ agent: "codex", backend: "acp", model: "gpt-6.2-sol" });
  const config = { ...structuredClone(DEFAULT_CONFIG), models: [{ agent: "codex" as const, backend: "acp" as const, model: "gpt-6.2-sol", efforts: ["medium"], enabled: false }] };
  const output = renderToString(<ModelMenu
    mode="models"
    models={[key, modelKey({ agent: "agy", backend: "acp", model: "gemini-4-neon" })]}
    selectedModel={key}
    selectedIndex={0}
    config={config}
    agentCatalogStatus={{ codex: "stale", agy: "unavailable" }}
  />);
  expect(output).toContain("stale results");
  expect(output).toContain("unavailable");
  expect(output).toContain("intentionally disabled");
  expect(output).toContain("not enabled");
});

it("renders the requested model and effort format in manual routes", () => {
  const route = { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "ultra" };
  const output = renderToString(<ManualRouteMenu routes={[route]} currentRoute={route} selectedIndex={0} />);
  expect(output).toContain("Codex/Sol 6.2 Ultra (current)");
  expect(output).not.toContain("/acp/");
});
