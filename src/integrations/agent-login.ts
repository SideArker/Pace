import type { AgentAuthMethod, AgentAuthState } from "../shared/acp-contracts.js";
import { getCatalogAgent, isVersionCompatible, type AgentInstallOwnership } from "../shared/agent-catalog.js";
import type { AcpAgent } from "./acp-process.js";
import { authenticateAcpAgent, inspectAcpAuth, logoutAcpAgent } from "./acp-auth.js";
import { resolveAgentLaunchDescriptorSync } from "./install/descriptors.js";

export type AgentLoginStatus = "logged-in" | "auth-required" | "unknown";

function toLoginStatus(state: AgentAuthState): AgentLoginStatus {
  if (state === "authenticated" || state === "not_required") return "logged-in";
  if (state === "unauthenticated") return "auth-required";
  return "unknown";
}

export async function agentLoginStatus(agent: AcpAgent, project: string, signal?: AbortSignal): Promise<AgentLoginStatus> {
  const inspection = await inspectAcpAuth(agent, project, { checkAuth: true, signal });
  return toLoginStatus(inspection.auth.state);
}

/** Authenticates strictly through ACP (`authenticate` or negotiated ACP terminal auth). */
export async function runAgentLogin(agent: AcpAgent, project: string, methodId?: string, signal?: AbortSignal): Promise<number> {
  const result = await authenticateAcpAgent(agent, { cwd: project, methodId, signal });
  if (!result.ok && result.message && result.outcome !== "cancelled") {
    console.error(`ACP login failed (${agent}): ${result.message}`);
  }
  return result.ok ? 0 : (result.exitCode ?? 1);
}

export async function runAgentLogout(agent: AcpAgent, project: string, signal?: AbortSignal) {
  return logoutAcpAgent(agent, project, { signal });
}

export type AgentInstallation = {
  agent: AcpAgent;
  installed: boolean;
  version?: string;
  ownership?: AgentInstallOwnership;
  compatiblePlatform?: boolean;
  compatibleVersion?: boolean;
  installGuidance?: string;
  loginStatus: AgentLoginStatus;
  authState?: AgentAuthState;
  authMethods?: AgentAuthMethod[];
  canCheckStatus?: boolean;
  canLogout?: boolean;
};

export async function inspectAgentInstallation(
  agent: AcpAgent,
  project = process.cwd(),
  checkLogin = true,
  signal?: AbortSignal,
): Promise<AgentInstallation> {
  const catalog = getCatalogAgent(agent);
  const descriptor = resolveAgentLaunchDescriptorSync(agent);
  if (!descriptor.compatiblePlatform || !descriptor.installed) {
    return {
      agent,
      installed: false,
      ownership: descriptor.ownership,
      compatiblePlatform: descriptor.compatiblePlatform,
      compatibleVersion: false,
      installGuidance: descriptor.reason ?? catalog?.installGuidance,
      loginStatus: "unknown",
      authState: "unknown",
      authMethods: [],
      canCheckStatus: false,
      canLogout: false,
    };
  }
  const inspection = await inspectAcpAuth(agent, project, { checkAuth: checkLogin, signal });
  if (!inspection.installed) {
    return {
      agent,
      installed: false,
      ownership: descriptor.ownership,
      compatiblePlatform: descriptor.compatiblePlatform,
      compatibleVersion: false,
      installGuidance: inspection.detail ?? descriptor.reason ?? catalog?.installGuidance,
      loginStatus: "unknown",
      authState: "unknown",
      authMethods: [],
      canCheckStatus: false,
      canLogout: false,
    };
  }
  const version = inspection.version ?? descriptor.packageVersion;
  const compatibleProtocol = inspection.compatibleProtocol ?? true;
  const compatibleVersion =
    compatibleProtocol &&
    (inspection.compatibleVersion ?? true) &&
    isVersionCompatible(version, catalog?.minVersion) &&
    descriptor.compatibleVersion;
  return {
    agent,
    installed: true,
    ownership: descriptor.ownership,
    compatiblePlatform: descriptor.compatiblePlatform,
    compatibleVersion,
    ...(version ? { version } : {}),
    ...(!compatibleVersion ? { installGuidance: inspection.detail ?? catalog?.installGuidance ?? `${agent} version ${version ?? "unknown"} is below minimum ${catalog?.minVersion}.` } : {}),
    loginStatus: compatibleVersion && checkLogin ? toLoginStatus(inspection.auth.state) : "unknown",
    authState: inspection.auth.state,
    authMethods: inspection.auth.methods,
    canCheckStatus: inspection.auth.canCheckStatus,
    canLogout: inspection.auth.canLogout,
  };
}
