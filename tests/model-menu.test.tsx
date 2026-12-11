import React from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { ModelMenu } from "../src/components/ModelMenu.js";
import { groupModels, modelKey, modelLabel } from "../src/integrations/models.js";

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
  expect(modelLabel(input[0]!)).toBe("agy/same-name");
});

it("repeats the integration heading when the visible window starts inside a category", () => {
  const keys = Array.from({ length: 10 }, (_, index) => modelKey({ agent: "agy", backend: "acp", model: `model-${index}` }));
  const output = renderToString(<ModelMenu mode="models" models={keys} selectedModel={keys[8]!} selectedIndex={8} />);
  expect(output).toContain("Agy");
  expect(output).toMatch(/▶\s+○\s+model-8/);
  expect(output).not.toContain("model-0");
});
