import React from "react";
import { stripVTControlCharacters } from "node:util";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { ApprovalModeMenu, measureApprovalModeMenuRows } from "../src/components/ConversationMenus.js";
import { confirmedAcpModeId, effectiveAcpPermission, permissionStatusLabel, resolvePermissionStatus } from "../src/integrations/acp-permissions.js";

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

it("renders compact truthful idle, unverified, verified, and mismatch approval labels and tones", () => {
  const idleFull = resolvePermissionStatus(route, "full-access", undefined, codexModes);
  expect(idleFull.label).toBe("Full access (requested)");
  expect(idleFull.tone).toBe("muted");
  expect(idleFull.details.length).toBeGreaterThan(0);

  const activeUnverified = resolvePermissionStatus(route, "full-access", undefined, codexModes, { turnActive: true });
  expect(activeUnverified.label).toBe("Full access (unverified)");
  expect(activeUnverified.tone).toBe("warning");

  const activeVerified = resolvePermissionStatus(route, "full-access", undefined, codexModes, { observedModeId: "agent-full-access" });
  expect(activeVerified.label).toBe("Full access");
  expect(activeVerified.tone).toBe("warning");

  expect(permissionStatusLabel(route, "full-access", undefined, codexModes, "read-only")).toBe("Read-only (requested Full access)");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "full-access", undefined, [{ id: "default", name: "Default" }]))
    .toBe("Full Access (requested)");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "request-approval", undefined, [{ id: "default", name: "Default" }]))
    .toBe("Request Approval (requested)");
  expect(permissionStatusLabel({ agent: "agy", backend: "acp", model: "gemini-4-neon" }, "request-approval", undefined, [{ id: "default", name: "Default" }], "default"))
    .toBe("Native mode 'default' (Request Approval unsupported)");
  expect(permissionStatusLabel(route, "request-approval", { byAgent: { codex: "gone" } }, codexModes, "read-only"))
    .toBe("Read-only (override unavailable)");
});

it("does not present a persisted mode as effective when the ACP session is not connected", () => {
  expect(confirmedAcpModeId("read-only", "session", "connected")).toBe("read-only");
  expect(confirmedAcpModeId("read-only", "session", "waiting_for_user")).toBe("read-only");
  expect(confirmedAcpModeId("read-only", "session", "disconnected")).toBeUndefined();
  expect(confirmedAcpModeId("read-only", "catalog", "connected")).toBeUndefined();
});

it("measures and renders ApprovalModeMenu summaryLines without clipping", () => {
  const items = [
    { key: "global", label: "Global default", detail: "Current default: request-approval" },
    { key: "acp-list", label: "Per ACP" },
    { key: "model-list", label: "Per model" },
  ];
  const summaryLines = ["Requested: Read-only (global default)", "Effective ACP mode: verified once a session starts"];
  const expectedRows = measureApprovalModeMenuRows(items.length, summaryLines.length, 10);
  const rendered = stripVTControlCharacters(renderToString(
    React.createElement(ApprovalModeMenu, { selectedIndex: 0, items, title: "Approval · Scope", summaryLines, width: 72, maxHeight: 10 }),
    { columns: 72 },
  ));
  expect(rendered.trimEnd().split("\n")).toHaveLength(expectedRows);
  expect(rendered).toContain("Requested: Read-only");
});
