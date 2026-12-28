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

export type PermissionStatusSummary = {
  label: string;
  tone: "muted" | "warning";
  details: string[];
};

export function resolvePermissionStatus(
  route: Route,
  globalMode: ApprovalMode,
  policy: AcpApprovalPolicy | undefined,
  modes: readonly NativePermissionMode[],
  options?: {
    observedModeId?: string;
    turnActive?: boolean;
    routingMode?: "auto" | "manual";
  },
): PermissionStatusSummary {
  const policyLabel = globalMode === "full-access" ? "Full Access" : globalMode === "limited" ? "Limited" : "Request Approval";
  const observedModeId = options?.observedModeId;
  const turnActive = options?.turnActive ?? false;
  let requested: EffectiveAcpPermission;
  try {
    requested = effectiveAcpPermission(route, globalMode, policy, modes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const activeLabel = observedModeId ? nativePermissionLabel(observedModeId, modes) : undefined;
    return {
      label: activeLabel ? `${activeLabel} (override unavailable)` : `${policyLabel} (override unavailable)`,
      tone: "warning",
      details: [
        `Requested policy: ${policyLabel}`,
        `Override error: ${message}`,
        activeLabel ? `Verified active ACP mode: ${activeLabel}` : "Effective ACP mode: not verified yet",
      ],
    };
  }
  const requestedLabel = requested.supported && requested.modeId
    ? nativePermissionLabel(requested.modeId, modes)
    : policyLabel;
  const sourceLabel = requested.source === "model" ? "model override" : requested.source === "acp" ? "ACP override" : "global default";
  if (!observedModeId) {
    if (turnActive) {
      return {
        label: `${requestedLabel} (unverified)`,
        tone: "warning",
        details: [
          `Requested: ${requestedLabel} (${sourceLabel})`,
          requested.supported
            ? "Effective ACP mode: unverified on the active session"
            : `Native equivalent for ${policyLabel}: not advertised by ${route.agent}`,
        ],
      };
    }
    return {
      label: `${requestedLabel} (requested)`,
      tone: "muted",
      details: [
        `Requested: ${requestedLabel} (${sourceLabel})`,
        requested.supported
          ? "Effective ACP mode: verified once a session starts"
          : `Native equivalent for ${policyLabel}: not advertised by ${route.agent}`,
        ...(options?.routingMode === "auto" ? ["Note: Auto routing may select a different model or adapter per turn."] : []),
      ],
    };
  }
  const activeLabel = nativePermissionLabel(observedModeId, modes);
  if (requested.supported && requested.modeId === observedModeId) {
    return {
      label: activeLabel,
      tone: /full access/i.test(activeLabel) ? "warning" : "muted",
      details: [
        `Verified active ACP mode: ${activeLabel}`,
        `Matches requested: ${requestedLabel} (${sourceLabel})`,
      ],
    };
  }
  return {
    label: requested.supported
      ? `${activeLabel} (requested ${requestedLabel})`
      : `${activeLabel} (${policyLabel} unsupported)`,
    tone: "warning",
    details: [
      `Verified active ACP mode: ${activeLabel}`,
      requested.supported
        ? `Requested: ${requestedLabel} (${sourceLabel})`
        : `Requested policy ${policyLabel} has no supported native mode for ${route.agent}`,
    ],
  };
}

export function permissionStatusLabel(
  route: Route,
  globalMode: ApprovalMode,
  policy: AcpApprovalPolicy | undefined,
  modes: readonly NativePermissionMode[],
  observedModeId?: string,
  options?: { turnActive?: boolean; routingMode?: "auto" | "manual" },
): string {
  return resolvePermissionStatus(route, globalMode, policy, modes, {
    observedModeId,
    turnActive: options?.turnActive,
    routingMode: options?.routingMode,
  }).label;
}
