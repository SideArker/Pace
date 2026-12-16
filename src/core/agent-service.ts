import type { AvailableCommand, SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type {
  AcpConnectionState,
  AcpSessionState,
  AgentAuthMethod,
  AgentAuthSnapshot,
  AgentAuthState,
  AgentCapabilities,
  AgentCommandCollision,
  AgentModeOption,
  AgentReadyState,
} from "../shared/acp-contracts.js";
import type { ModelOption, Route, Session } from "../shared/types.js";

export type AgentSetupProjection = {
  agent: "codex" | "agy";
  status: AgentReadyState;
  detail: string;
  login: string;
  version?: string;
  models: ModelOption[];
  modes: AgentModeOption[];
  capabilities: AgentCapabilities;
  auth?: AgentAuthSnapshot;
  configOptions?: SessionConfigOption[];
  commands?: AvailableCommand[];
};

export type SessionAgentProjection = {
  agent: string;
  backend: string;
  readyState: AgentReadyState;
  version?: string;
  route: Route;
  auth: {
    state: AgentAuthState;
    accounts: AgentAuthSnapshot["accounts"];
    methods: AgentAuthMethod[];
    canCheckStatus: boolean;
    canLogout: boolean;
    source: "live" | "inspection" | "unknown";
  };
  configOptions: {
    options: SessionConfigOption[];
    source: "session" | "catalog" | "unavailable";
  };
  modes: {
    currentModeId?: string;
    availableModes: AgentModeOption[];
    source: "session" | "catalog" | "unavailable";
  };
  commands: {
    discovered: AvailableCommand[];
    usable: AvailableCommand[];
    collisions: AgentCommandCollision[];
  };
  capabilities: AgentCapabilities;
  connection: {
    state: AcpConnectionState;
    detail?: string;
  };
};

export function resolveAgentCommands(
  discovered: readonly AvailableCommand[],
  paceCommands: readonly string[],
  skillCommands: readonly string[],
): { usable: AvailableCommand[]; collisions: AgentCommandCollision[] } {
  const paceSet = new Set(paceCommands);
  const skillSet = new Set(skillCommands);
  const seen = new Set<string>();
  const usable: AvailableCommand[] = [];
  const collisions: AgentCommandCollision[] = [];

  for (const item of discovered) {
    const slash = item.name.startsWith("/") ? item.name : `/${item.name}`;
    if (seen.has(slash)) continue;
    seen.add(slash);
    if (paceSet.has(slash)) {
      collisions.push({ command: slash, source: "pace", agentCommand: item });
      continue;
    }
    if (skillSet.has(slash)) {
      collisions.push({ command: slash, source: "skill", agentCommand: item });
      continue;
    }
    usable.push(item);
  }
  return { usable, collisions };
}

function mergeRouteFromAcpState(route: Route, acpState?: AcpSessionState): Route {
  if (!acpState) return route;
  const options = acpState.configOptions ?? [];
  const model = options.find(opt => opt.category === "model") ?? options.find(opt => opt.id === "model");
  const effort = options.find(opt => opt.category === "thought_level")
    ?? options.find(opt => opt.id === "reasoning_effort" || opt.id === "thought_level");
  const extra = options.length
    ? Object.fromEntries(
        options
          .filter(opt => opt.id !== model?.id && opt.id !== effort?.id)
          .map(opt => [opt.id, opt.currentValue]),
      )
    : route.settings?.options;

  return {
    ...route,
    model: model?.type === "select" ? model.currentValue : route.model,
    effort: effort?.type === "select" ? effort.currentValue : route.effort,
    settings: {
      ...route.settings,
      ...(acpState.currentModeId ? { modeId: acpState.currentModeId } : {}),
      ...(extra ? { options: extra } : {}),
    },
  };
}

/**
 * Canonical capability-driven projection combining negotiated agent setup, live ACP session state,
 * command collision resolution, and connection state. Never claims capability support without evidence.
 */
export function projectSessionAgentState(params: {
  session?: Pick<Session, "route" | "threadId" | "acpSessions">;
  setup?: AgentSetupProjection;
  liveAuth?: { state: AgentAuthState; accounts: AgentAuthSnapshot["accounts"] };
  connection?: { state: AcpConnectionState; detail?: string };
  paceCommands?: readonly string[];
  skillCommands?: readonly string[];
}): SessionAgentProjection {
  const { session, setup, liveAuth, connection, paceCommands = [], skillCommands = [] } = params;
  const baseRoute: Route = session?.route ?? { agent: setup?.agent ?? "unknown", backend: "acp" };
  const acpState = session?.threadId ? session.acpSessions?.[session.threadId] : undefined;
  const route = mergeRouteFromAcpState(baseRoute, acpState);

  const sessionOptions = acpState?.configOptions;
  const catalogOptions = setup?.configOptions;
  const configOptions: SessionAgentProjection["configOptions"] = sessionOptions?.length
    ? { options: sessionOptions, source: "session" }
    : catalogOptions?.length
      ? { options: catalogOptions, source: "catalog" }
      : { options: [], source: "unavailable" };

  const availableModes = setup?.modes ?? [];
  const currentModeId = acpState?.currentModeId ?? route.settings?.modeId;
  const modes: SessionAgentProjection["modes"] = currentModeId && acpState?.currentModeId
    ? { currentModeId, availableModes, source: "session" }
    : availableModes.length
      ? { currentModeId, availableModes, source: "catalog" }
      : { currentModeId, availableModes: [], source: "unavailable" };

  const discovered = acpState?.commands ?? setup?.commands ?? [];
  const { usable, collisions } = resolveAgentCommands(discovered, paceCommands, skillCommands);

  const auth: SessionAgentProjection["auth"] = liveAuth
    ? {
        state: liveAuth.state,
        accounts: liveAuth.accounts,
        methods: setup?.auth?.methods ?? [],
        canCheckStatus: setup?.auth?.canCheckStatus ?? false,
        canLogout: setup?.auth?.canLogout ?? false,
        source: "live",
      }
    : setup?.auth
      ? {
          state: setup.auth.state,
          accounts: setup.auth.accounts,
          methods: setup.auth.methods,
          canCheckStatus: setup.auth.canCheckStatus,
          canLogout: setup.auth.canLogout,
          source: "inspection",
        }
      : {
          state: "unknown",
          accounts: [],
          methods: [],
          canCheckStatus: false,
          canLogout: false,
          source: "unknown",
        };

  let readyState: AgentReadyState = setup?.status ?? "unknown";
  if (auth.state === "unauthenticated") readyState = "auth_required";

  const capabilities: AgentCapabilities = setup?.capabilities
    ? structuredClone(setup.capabilities)
    : {
        resume: { status: "unknown" },
        images: { status: "unknown" },
        audio: { status: "unknown" },
        steering: { status: "unknown" },
        compaction: { status: "unknown" },
        authStatus: { status: "unknown" },
        logout: { status: "unknown" },
        terminalAuth: { status: "unknown" },
      };

  return {
    agent: route.agent,
    backend: route.backend,
    readyState,
    version: setup?.version,
    route,
    auth,
    configOptions,
    modes,
    commands: { discovered, usable, collisions },
    capabilities,
    connection: connection ?? (setup?.status === "unavailable" ? { state: "disconnected", detail: setup.detail } : { state: "connected" }),
  };
}
