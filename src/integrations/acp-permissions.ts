import type { ApprovalMode, AcpApprovalPolicy, Route } from "../shared/types.js";
import type { AcpConnectionState } from "../shared/acp-contracts.js";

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
  if (!modeId) return "Native mode unknown";
  const mode = modes.find(item => item.id === modeId);
  if (modeId.toLowerCase() === "default" || mode?.name.trim().toLowerCase() === "default") return `Native mode '${modeId}'`;
  return mode?.name ?? modeId;
}

export function confirmedAcpModeId(
  modeId: string | undefined,
  source: "session" | "catalog" | "unavailable" | undefined,
  connectionState: AcpConnectionState | undefined,
): string | undefined {
  return source === "session" && (connectionState === "connected" || connectionState === "waiting_for_user") ? modeId : undefined;
}

export function permissionStatusLabel(
  route: Route,
  globalMode: ApprovalMode,
  policy: AcpApprovalPolicy | undefined,
  modes: readonly NativePermissionMode[],
  observedModeId?: string,
): string {
  const policyLabel = globalMode === "full-access" ? "Full Access" : globalMode === "limited" ? "Limited" : "Request Approval";
  let requested: EffectiveAcpPermission;
  try { requested = effectiveAcpPermission(route, globalMode, policy, modes); }
  catch {
    return observedModeId
      ? `Active: ${nativePermissionLabel(observedModeId, modes)} · requested unavailable`
      : `Requested: ${policyLabel} · native unavailable`;
  }
  const requestedLabel = requested.supported && requested.modeId
    ? nativePermissionLabel(requested.modeId, modes)
    : policyLabel;
  if (!observedModeId) {
    return requested.supported
      ? `Requested: ${requestedLabel} · effective unknown`
      : globalMode === "request-approval" ? `${policyLabel} · native unknown` : `Requested: ${policyLabel} · native unknown`;
  }
  const activeLabel = nativePermissionLabel(observedModeId, modes);
  return requested.supported && requested.modeId === observedModeId
    ? `Active: ${activeLabel}`
    : `Active: ${activeLabel} · requested: ${requestedLabel}`;
}
