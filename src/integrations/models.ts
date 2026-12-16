import { checkAcpInitCompatibility, reserveAcpWorker, spawnAcp, stopAcp, type AcpProcessFactory } from "./acp-process.js";
import { configValues } from "./acp-runner.js";
import type { AgentCapabilities } from "../core/agent.js";
import { AcpRunner } from "./acp-runner.js";
import { classifyAcpError } from "../core/acp-resilience.js";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type AuthAccount, type AuthMethod, type AvailableCommand, type InitializeResponse, type NewSessionResponse, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { AgentAuthMethod, AgentAuthSnapshot, AgentAuthState, AgentReadyState } from "../shared/acp-contracts.js";
import { getCatalogAgent, validateCatalogEntry, type AgentInstallOwnership } from "../shared/agent-catalog.js";
import { isRecord } from "../shared/config.js";
import type { ModelOption } from "../shared/types.js";
import type { McpAgentCapabilities } from "../core/mcp/index.js";
import { resolveAgentLaunchDescriptorSync } from "./install/descriptors.js";

export type AvailableModel = ModelOption;

export const modelKey = (model: Pick<ModelOption, "agent" | "backend" | "model">) =>
  JSON.stringify([model.agent, model.backend, model.model]);

export function modelFromKey(key: string): import("../shared/types.js").Route | undefined {
  try {
    const [agent, backend, model] = JSON.parse(key) as unknown[];
    return typeof agent === "string" && typeof backend === "string" && typeof model === "string"
      ? { agent, backend, model } : undefined;
  } catch { return undefined; }
}

export { modelLabel } from "../shared/agents.js";

/** Keep integration categories contiguous without changing model identity. */
export function groupModels<T extends Pick<ModelOption, "agent">>(models: T[]): T[] {
  const rank = (agent: string) => agent === "codex" ? 0 : agent === "agy" ? 1 : 2;
  return [...models].sort((a, b) => rank(a.agent) - rank(b.agent) || a.agent.localeCompare(b.agent));
}

export type AcpCatalogProcessFactory = AcpProcessFactory;
export type AgentSetup = {
  agent: "codex" | "agy";
  status: AgentReadyState;
  detail: string;
  login: string;
  version?: string;
  installed?: boolean;
  ownership?: AgentInstallOwnership;
  compatiblePlatform?: boolean;
  compatibleProtocol?: boolean;
  compatibleVersion?: boolean;
  models: AvailableModel[];
  modes: { id: string; name: string; description?: string }[];
  capabilities: AgentCapabilities;
  mcpCapabilities?: McpAgentCapabilities;
  auth?: AgentAuthSnapshot;
  configOptions?: SessionConfigOption[];
  commands?: AvailableCommand[];
};

/** Returns true iff an agent catalog entry and probed setup satisfy platform, protocol, and version compatibility. */
export function isAgentSetupSelectable(
  agent: string,
  setup?: Pick<AgentSetup, "status" | "installed" | "compatiblePlatform" | "compatibleProtocol" | "compatibleVersion">,
): boolean {
  if (!validateCatalogEntry(agent).ok) return false;
  if (!setup || setup.status === "unavailable") return false;
  return (
    setup.installed !== false &&
    setup.compatiblePlatform !== false &&
    setup.compatibleProtocol !== false &&
    setup.compatibleVersion !== false
  );
}

export function normalizeAuthMethods(raw: readonly AuthMethod[] | undefined): AgentAuthMethod[] {
  return (raw ?? []).map(method => {
    const terminal = "type" in method && method.type === "terminal";
    return {
      id: method.id,
      name: method.name,
      ...(method.description ? { description: method.description } : {}),
      type: terminal ? "terminal" : "agent",
      ...(terminal && Array.isArray(method.args) ? { args: [...method.args] } : {}),
      ...(terminal && isRecord(method.env) ? { env: Object.fromEntries(Object.entries(method.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")) } : {}),
    };
  });
}

export function normalizeAuthState(value: unknown): AgentAuthState {
  return value === "authenticated" || value === "unauthenticated" || value === "not_required" ? value : "unknown";
}

export function projectCapabilitiesFromInit(
  agentName: "codex" | "agy",
  init: InitializeResponse,
  authMethods: readonly AgentAuthMethod[],
): AgentCapabilities {
  const base = structuredClone(new AcpRunner(agentName).capabilities!);
  const caps = init.agentCapabilities;
  base.resume = { status: caps?.loadSession ? "available" : "unavailable" };
  base.images = { status: caps?.promptCapabilities?.image ? "available" : "unavailable" };
  base.audio = { status: caps?.promptCapabilities?.audio ? "available" : "unavailable" };
  base.embeddedContext = { status: caps?.promptCapabilities?.embeddedContext ? "available" : "unavailable" };
  base.mcpHttp = { status: caps?.mcpCapabilities?.http ? "available" : "unavailable" };
  base.mcpSse = { status: caps?.mcpCapabilities?.sse ? "available" : "unavailable" };
  base.mcpAcp = { status: caps?.mcpCapabilities?.acp ? "available" : "unavailable" };
  base.authStatus = { status: caps?.auth?.status ? "available" : "unavailable" };
  base.logout = { status: caps?.auth?.logout ? "available" : "unavailable" };
  base.terminalAuth = { status: authMethods.some(m => m.type === "terminal") ? "available" : "unavailable" };
  if (isRecord(caps?._meta) && isRecord(caps._meta.steering)) {
    base.steering = caps._meta.steering.supported === true
      ? { status: "available", detail: "Advertised ACP _session/steering extension" }
      : { status: "unavailable", detail: "Steering extension disabled by adapter" };
  }
  return base;
}

function loginHint(agentName: "codex" | "agy", authMethods: readonly AgentAuthMethod[]): string {
  const terminal = authMethods.find(method => method.type === "terminal");
  if (terminal) {
    const args = terminal.args?.length ? ` ${terminal.args.join(" ")}` : "";
    return agentName === "agy" ? `agy acp${args}` : `ACP terminal auth${args}`;
  }
  if (authMethods.length) {
    return `ACP authenticate (${authMethods.map(m => m.id).join(", ")})`;
  }
  return agentName === "codex" ? "ACP authenticate" : "agy acp --login";
}

export async function inspectAcp(
  agentName: "codex" | "agy",
  cwd = process.cwd(),
  processFactory: AcpProcessFactory = spawnAcp,
  signal?: AbortSignal,
): Promise<AgentSetup> {
  if (signal?.aborted) throw new Error(`${agentName} ACP discovery aborted`);
  const release = reserveAcpWorker();
  let child: ReturnType<AcpProcessFactory>;
  try { child = processFactory(agentName, cwd); } catch (error) { release(); throw error; }
  child.stderr?.resume();
  const observed = { authState: "unknown" as AgentAuthState, accounts: [] as AuthAccount[], commands: [] as AvailableCommand[] };
  const connection = client({ name: "pace-agent-discovery" })
    .onNotification(methods.client.auth.statusUpdate, ({ params }) => {
      observed.authState = normalizeAuthState(params.state);
      if (Array.isArray(params.accounts)) observed.accounts = params.accounts;
    })
    .onNotification(methods.client.session.update, ({ params }) => {
      if (params.update.sessionUpdate === "available_commands_update") {
        observed.commands = params.update.availableCommands;
      }
    })
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    ));
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timeoutHandle = setTimeout(() => reject(new Error(`${agentName} ACP discovery timed out`)), 15_000); });
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error(`${agentName} ACP discovery aborted`));
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", reject); child.once("exit", () => reject(new Error(`${agentName} ACP discovery process exited`)));
  });
  void exited.catch(() => {});
  void aborted?.catch(() => {});
  const request = <T>(promise: Promise<T>) => Promise.race(aborted ? [promise, timeout, exited, aborted] : [promise, timeout, exited]);
  try {
    const init = await request(connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: true },
        elicitation: { form: {}, url: {} },
        plan: {},
        subagents: {},
        session: { compaction: {}, notices: {}, cursors: {} },
      },
    }));
    const fallbackVersion = processFactory === spawnAcp
      ? resolveAgentLaunchDescriptorSync(agentName).packageVersion
      : undefined;
    const compat = checkAcpInitCompatibility(agentName, init.protocolVersion, init.agentInfo?.version || undefined, { fallbackVersion });
    const version = compat.version;
    const authMethods = normalizeAuthMethods(init.authMethods);
    const capabilities = projectCapabilitiesFromInit(agentName, init, authMethods);
    const mcpCapabilities: McpAgentCapabilities = {
      http: Boolean(init.agentCapabilities?.mcpCapabilities?.http),
      sse: Boolean(init.agentCapabilities?.mcpCapabilities?.sse),
      acp: Boolean(init.agentCapabilities?.mcpCapabilities?.acp),
    };
    if (!compat.ok) {
      const catalog = getCatalogAgent(agentName);
      return {
        agent: agentName,
        status: "unavailable",
        detail: compat.error ?? `${catalog?.name ?? agentName} ACP compatibility check failed.`,
        login: catalog?.authGuidance ?? (agentName === "codex" ? "ACP authenticate" : "agy acp --login"),
        ...(version ? { version } : {}),
        installed: true,
        compatiblePlatform: compat.compatiblePlatform,
        compatibleProtocol: compat.compatibleProtocol,
        compatibleVersion: compat.compatibleVersion,
        models: [],
        modes: [],
        capabilities,
        mcpCapabilities,
        auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      };
    }
    const canCheckStatus = Boolean(init.agentCapabilities?.auth?.status);
    const canLogout = Boolean(init.agentCapabilities?.auth?.logout);
    const readAuthStatus = async () => {
      if (!canCheckStatus) return;
      try {
        const res = await request(connection.agent.request(methods.agent.auth.status, {}));
        observed.authState = normalizeAuthState(res.state);
        if (Array.isArray(res.accounts)) observed.accounts = res.accounts;
      } catch { /* Keep last observed auth state. */ }
    };

    let session: NewSessionResponse;
    try {
      session = await request(connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }));
    } catch (error) {
      await readAuthStatus();
      if (classifyAcpError(error) === "auth_required" || observed.authState === "unauthenticated") {
        observed.authState = "unauthenticated";
        return {
          agent: agentName,
          status: "auth_required",
          detail: "Authentication required via ACP before session catalog can be read",
          login: loginHint(agentName, authMethods),
          ...(version ? { version } : {}),
          installed: true,
          compatiblePlatform: true,
          compatibleProtocol: true,
          compatibleVersion: true,
          models: [],
          modes: [],
          capabilities,
          mcpCapabilities,
          auth: { state: "unauthenticated", accounts: observed.accounts, methods: authMethods, canCheckStatus, canLogout },
        };
      }
      throw error;
    }

    await readAuthStatus();
    const options = session.configOptions ?? [];
    const model = options.find(option => option.id === "model" && option.type === "select");
    if (!model) throw new Error(`${agentName} ACP did not expose a model catalog`);
    const models: AvailableModel[] = [];
    for (const value of configValues(model)) {
      const state = await request(connection.agent.request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: "model", value: value.value }));
      const effort = state.configOptions.find(option => option.id === "reasoning_effort" || option.id === "thought_level");
      models.push({ agent: agentName, backend: "acp", model: value.value,
        efforts: effort ? configValues(effort).map(item => item.value) : [],
        ...(effort?.type === "select" ? { defaultEffort: effort.currentValue } : {}),
        settings: Object.fromEntries(state.configOptions.filter(item => item.id !== "model").map(item => [item.id, {
          id: item.id, values: configValues(item).map(option => option.value), default: String(item.currentValue),
        }])),
      });
    }
    for (const item of models) item.capabilities = structuredClone(capabilities);
    return {
      agent: agentName,
      status: "ready",
      detail: "ACP session and catalog available; model access is verified on use",
      login: loginHint(agentName, authMethods),
      ...(version ? { version } : {}),
      installed: true,
      compatiblePlatform: true,
      compatibleProtocol: true,
      compatibleVersion: true,
      models,
      modes: session.modes?.availableModes.map(item => ({ id: item.id, name: item.name, ...(item.description ? { description: item.description } : {}) })) ?? [],
      capabilities,
      mcpCapabilities,
      auth: { state: observed.authState, accounts: observed.accounts, methods: authMethods, canCheckStatus, canLogout },
      configOptions: options,
      ...(observed.commands.length ? { commands: observed.commands } : {}),
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    connection.close();
    try { await stopAcp(child, Boolean(signal?.aborted)); } finally { release(); }
  }
}

export async function readAcpModels(agent: "codex" | "agy", cwd = process.cwd(), factory: AcpProcessFactory = spawnAcp, signal?: AbortSignal): Promise<AvailableModel[]> {
  return (await inspectAcp(agent, cwd, factory, signal)).models;
}

export async function readAgentSetup(cwd = process.cwd(), signal?: AbortSignal): Promise<AgentSetup[]> {
  return Promise.all((["codex", "agy"] as const).map(async agent => {
    const catalog = getCatalogAgent(agent);
    const descriptor = resolveAgentLaunchDescriptorSync(agent);
    if (!descriptor.compatiblePlatform || !descriptor.installed || !descriptor.compatibleVersion) {
      return {
        agent,
        status: "unavailable" as const,
        detail: descriptor.reason ?? `${catalog?.name ?? agent} is unavailable or incompatible.`,
        login: catalog?.authGuidance ?? (agent === "codex" ? "ACP authenticate" : "agy acp --login"),
        installed: descriptor.installed,
        ownership: descriptor.ownership,
        compatiblePlatform: descriptor.compatiblePlatform,
        compatibleProtocol: false,
        compatibleVersion: false,
        ...(descriptor.packageVersion ? { version: descriptor.packageVersion } : {}),
        models: [],
        modes: [],
        capabilities: {
          resume: { status: "unknown" },
          images: { status: "unknown" },
          steering: { status: "unknown" },
          compaction: { status: "unknown" },
          authStatus: { status: "unknown" },
          logout: { status: "unknown" },
          terminalAuth: { status: "unknown" },
        },
        auth: { state: "unknown" as const, accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      };
    }
    try {
      const setup = await inspectAcp(agent, cwd, spawnAcp, signal);
      const version = setup.version ?? descriptor.packageVersion;
      const compatibleProtocol = setup.compatibleProtocol ?? true;
      const compatibleVersion = (setup.compatibleVersion ?? true) && descriptor.compatibleVersion;
      const compatible = compatibleProtocol && compatibleVersion && descriptor.compatiblePlatform;
      return {
        ...setup,
        ...(version ? { version } : {}),
        installed: true,
        ownership: descriptor.ownership,
        compatiblePlatform: descriptor.compatiblePlatform,
        compatibleProtocol,
        compatibleVersion,
        ...(!compatible ? {
          status: "unavailable" as const,
          detail: setup.detail || descriptor.reason || `${catalog?.name ?? agent} is incompatible.`,
          models: [],
        } : {}),
      };
    } catch (error) {
      return {
        agent,
        status: "unavailable" as const,
        detail: !descriptor.installed ? (descriptor.reason ?? String(error)) : String(error),
        login: catalog?.authGuidance ?? (agent === "codex" ? "ACP authenticate" : "agy acp --login"),
        installed: descriptor.installed,
        ownership: descriptor.ownership,
        compatiblePlatform: descriptor.compatiblePlatform,
        compatibleProtocol: false,
        compatibleVersion: false,
        ...(descriptor.packageVersion ? { version: descriptor.packageVersion } : {}),
        models: [],
        modes: [],
        capabilities: {
          resume: { status: "unknown" },
          images: { status: "unknown" },
          steering: { status: "unknown" },
          compaction: { status: "unknown" },
          authStatus: { status: "unknown" },
          logout: { status: "unknown" },
          terminalAuth: { status: "unknown" },
        },
        auth: { state: "unknown" as const, accounts: [], methods: [], canCheckStatus: false, canLogout: false },
      };
    }
  }));
}

/** Codex discovery uses the same ACP catalog as execution. */
export async function readAvailableModels(): Promise<AvailableModel[]> {
  return readAcpModels("codex");
}
