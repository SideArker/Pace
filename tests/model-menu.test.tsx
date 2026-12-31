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
  const body = output.slice(output.indexOf("Custom") + "Custom".length);
  expect(body.indexOf("Codex")).toBeLessThan(body.indexOf("Agy"));
  expect(body.indexOf("Agy")).toBeLessThan(body.indexOf("Claude"));
  expect(output.match(/same-name/g)).toHaveLength(3);
  expect(output).not.toContain("ACP");
  expect(modelLabel(input[0]!)).toBe("Agy/same-name");
});

it("repeats the integration heading when the visible window starts inside a category", () => {
  const keys = Array.from({ length: 16 }, (_, index) => modelKey({ agent: "agy", backend: "acp", model: `model-${index}` }));
  const output = renderToString(<ModelMenu mode="models" models={keys} selectedModel={keys[12]!} selectedIndex={12} />);
  expect(output).toContain("Agy");
  expect(output).toMatch(/▶\s+○\s+Agy\/model-12/);
  expect(output).not.toContain("model-0\n");
  expect(output).not.toContain("Agy/model-0");
});

it("shows up to 12 models by default, adapts to terminal height, and strips redundant agent prefixes when filtered", () => {
  const codexKeys = Array.from({ length: 14 }, (_, index) => modelKey({ agent: "codex", backend: "acp", model: `gpt-6.${index}-sol` }));
  const agyKeys = [modelKey({ agent: "agy", backend: "acp", model: "gemini-4-neon" })];
  const all = [...codexKeys, ...agyKeys];
  // Default preferred limit is 12 models (not 5).
  const full = renderToString(<ModelMenu mode="models" models={all} selectedModel={all[0]!} selectedIndex={0} />);
  expect(full).toContain("All");
  expect(full).toContain("Codex");
  expect(full).toContain("AGY");
  expect(full).toContain("1–12 of 15");
  expect(full).not.toContain("Functions");

  // Constrained height shrinks the visible window cleanly.
  const tight = renderToString(<ModelMenu mode="models" models={all} selectedModel={all[0]!} selectedIndex={0} maxHeight={9} />);
  expect(tight).toMatch(/1–\d+ of 15/);
  expect(tight.split("\n").length).toBeLessThanOrEqual(9);

  // Active ACP filter strips redundant `Codex/` prefix while keeping model names and effort status.
  const config = { ...structuredClone(DEFAULT_CONFIG), models: [{ agent: "codex" as const, backend: "acp" as const, model: "gpt-6.0-sol", efforts: ["medium"] }] };
  const filtered = renderToString(<ModelMenu
    mode="models"
    models={codexKeys}
    tabs={["all", "codex", "agy"]}
    activeFilter="codex"
    selectedModel={codexKeys[0]!}
    selectedIndex={0}
    config={config}
  />);
  expect(filtered).toContain("Sol 6.0");
  expect(filtered).not.toContain("Codex/Sol 6.0");
  expect(filtered).toContain("(medium)");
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
