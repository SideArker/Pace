import type { AgentAuthMethod, AgentAuthState } from "../shared/acp-contracts.js";
import type { AcpAgent } from "./acp-process.js";
import { authenticateAcpAgent, inspectAcpAuth, logoutAcpAgent } from "./acp-auth.js";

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
  const inspection = await inspectAcpAuth(agent, project, { checkAuth: checkLogin, signal });
  return {
    agent,
    installed: inspection.installed,
    ...(inspection.version ? { version: inspection.version } : {}),
    loginStatus: checkLogin ? toLoginStatus(inspection.auth.state) : "unknown",
    authState: inspection.auth.state,
    authMethods: inspection.auth.methods,
    canCheckStatus: inspection.auth.canCheckStatus,
    canLogout: inspection.auth.canLogout,
  };
}
