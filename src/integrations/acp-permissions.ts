import type { ApprovalMode, AcpApprovalPolicy, Route } from "../shared/types.js";

export type NativePermissionMode = { id: string; name: string; description?: string };
export type EffectiveAcpPermission = { modeId?: string; source: "model" | "acp" | "global"; supported: boolean };

const GLOBAL_MODE_IDS: Partial<Record<Route["agent"], Partial<Record<ApprovalMode, string>>>> = {
  codex: { "request-approval": "read-only", "full-access": "agent-full-access" },
};

export function acpModelKey(route: Pick<Route, "agent" | "backend" | "model">): string {
  return JSON.stringify([route.agent, route.backend, route.model]);
}

export function effectiveAcpPermission(
  route: Route,
  globalMode: ApprovalMode,
  policy: AcpApprovalPolicy | undefined,
  supportedModes: readonly NativePermissionMode[],
): EffectiveAcpPermission {
  const modelMode = policy?.byModel?.[acpModelKey(route)] ?? route.settings?.modeId;
  const acpMode = policy?.byAgent?.[route.agent];
  const selected = modelMode ?? acpMode ?? GLOBAL_MODE_IDS[route.agent]?.[globalMode];
  const source = modelMode !== undefined ? "model" : acpMode !== undefined ? "acp" : "global";
  if (!selected) return { source, supported: false };
  if (!supportedModes.some(mode => mode.id === selected)) {
    if (source === "global") return { source, supported: false };
    throw new Error(`ACP mode is unavailable: ${selected}`);
  }
  return { modeId: selected, source, supported: true };
}

export function nativePermissionLabel(modeId: string | undefined, modes: readonly NativePermissionMode[]): string {
  if (!modeId) return "ACP default";
  return modes.find(mode => mode.id === modeId)?.name ?? modeId;
}
