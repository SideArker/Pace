import { expect, it } from "vitest";
import { effectiveAcpPermission } from "../src/integrations/acp-permissions.js";

const codexModes = [
  { id: "read-only", name: "Read-only" },
  { id: "workspace-write", name: "Workspace access" },
  { id: "agent-full-access", name: "Full access" },
];
const route = { agent: "codex", backend: "acp", model: "gpt-6.2-sol" } as const;

it("resolves model, ACP, then global permission mode and validates native IDs", () => {
  expect(effectiveAcpPermission(route, "request-approval", undefined, codexModes)).toEqual({ modeId: "read-only", source: "global", supported: true });
  expect(effectiveAcpPermission(route, "request-approval", { byAgent: { codex: "workspace-write" } }, codexModes)).toEqual({ modeId: "workspace-write", source: "acp", supported: true });
  expect(effectiveAcpPermission(route, "request-approval", { byAgent: { codex: "workspace-write" }, byModel: { '["codex","acp","gpt-6.2-sol"]': "agent-full-access" } }, codexModes)).toEqual({ modeId: "agent-full-access", source: "model", supported: true });
  expect(() => effectiveAcpPermission(route, "request-approval", { byAgent: { codex: "missing" } }, codexModes)).toThrow("ACP mode is unavailable: missing");
});

it("does not claim a native full-access or limited mode where discovery found no verified equivalent", () => {
  const agy = { agent: "agy", backend: "acp", model: "gemini-4-neon" } as const;
  const agyModes = [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }];
  expect(effectiveAcpPermission(agy, "request-approval", undefined, agyModes)).toEqual({ source: "global", supported: false });
  expect(effectiveAcpPermission(agy, "full-access", undefined, agyModes)).toEqual({ source: "global", supported: false });
  expect(effectiveAcpPermission(agy, "request-approval", undefined, [{ id: "native", name: "Native" }])).toEqual({ source: "global", supported: false });
  expect(effectiveAcpPermission(route, "limited", undefined, codexModes)).toEqual({ source: "global", supported: false });
});
