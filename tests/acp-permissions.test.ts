import { expect, it } from "vitest";
import { confirmedAcpModeId, effectiveAcpPermission, permissionStatusLabel } from "../src/integrations/acp-permissions.js";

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

it("labels requested policy separately from a native mode acknowledged by the current ACP session", () => {
  expect(permissionStatusLabel(route, "full-access", undefined, codexModes)).toBe("Requested: Full access · effective unknown");
  expect(permissionStatusLabel(route, "full-access", undefined, codexModes, "agent-full-access")).toBe("Active: Full access");
  expect(permissionStatusLabel(route, "full-access", undefined, codexModes, "read-only")).toBe("Active: Read-only · requested: Full access");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "full-access", undefined, [{ id: "default", name: "Default" }]))
    .toBe("Requested: Full Access · native unknown");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "request-approval", undefined, [{ id: "default", name: "Default" }]))
    .toBe("Request Approval · native unknown");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "request-approval", undefined, [{ id: "default", name: "Default" }], "default"))
    .toBe("Active: Native mode 'default' · requested: Request Approval");
  expect(permissionStatusLabel(route, "request-approval", { byAgent: { codex: "gone" } }, codexModes, "read-only"))
    .toBe("Active: Read-only · requested unavailable");
});

it("does not present a persisted mode as effective when the ACP session is not connected", () => {
  expect(confirmedAcpModeId("read-only", "session", "connected")).toBe("read-only");
  expect(confirmedAcpModeId("read-only", "session", "waiting_for_user")).toBe("read-only");
  expect(confirmedAcpModeId("read-only", "session", "disconnected")).toBeUndefined();
  expect(confirmedAcpModeId("read-only", "catalog", "connected")).toBeUndefined();
});
