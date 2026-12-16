import { reserveAcpWorker, spawnAcp, stopAcp, type AcpProcessFactory } from "./acp-process.js";
import { configValues } from "./acp-runner.js";
import type { AgentCapabilities } from "../core/agent.js";
import { AcpRunner } from "./acp-runner.js";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import type { ModelOption } from "../shared/types.js";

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
  agent: "codex" | "agy"; status: "ready" | "unavailable"; detail: string; login: string;
  models: AvailableModel[]; modes: { id: string; name: string; description?: string }[];
  capabilities: AgentCapabilities;
};

export async function inspectAcp(agentName: "codex" | "agy", cwd = process.cwd(), processFactory: AcpProcessFactory = spawnAcp, signal?: AbortSignal): Promise<AgentSetup> {
  if (signal?.aborted) throw new Error(`${agentName} ACP discovery aborted`);
  const release = reserveAcpWorker();
  let child: ReturnType<AcpProcessFactory>;
  try { child = processFactory(agentName, cwd); } catch (error) { release(); throw error; }
  child.stderr?.resume();
  const connection = client({ name: "pace-agent-discovery" }).connect(ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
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
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }));
    const session = await request(connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }));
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
    const capabilities = structuredClone(new AcpRunner(agentName).capabilities!);
    if (!init.agentCapabilities?.loadSession) capabilities.resume = { status: "unavailable" };
    if (!init.agentCapabilities?.promptCapabilities?.image) capabilities.images = { status: "unavailable" };
    for (const model of models) model.capabilities = structuredClone(capabilities);
    return { agent: agentName, status: "ready", detail: "Native session and catalog available; model access is verified on use", login: agentName === "codex" ? "codex login" : "agy login", models,
      modes: session.modes?.availableModes.map(item => ({ id: item.id, name: item.name, ...(item.description ? { description: item.description } : {}) })) ?? [], capabilities };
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
    try { return await inspectAcp(agent, cwd, spawnAcp, signal); }
    catch (error) { return { agent, status: "unavailable" as const, detail: String(error), login: `${agent} login`, models: [], modes: [], capabilities: new AcpRunner(agent).capabilities! }; }
  }));
}

/** Codex discovery uses the same ACP catalog as execution. */
export async function readAvailableModels(): Promise<AvailableModel[]> {
  return readAcpModels("codex");
}
