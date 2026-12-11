import { isRecord } from "../shared/config.js";
import { PACE_VERSION } from "../shared/version.js";
import type { Effort } from "../shared/types.js";
import { AppServer, type AppServerConnection } from "./app-server-process.js";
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

export const modelLabel = (model: Pick<ModelOption, "agent" | "backend" | "model">) =>
  `${model.agent}/${model.model}${model.backend === "app-server" ? " · native" : " · ACP"}`;

export function parseModelPage(value: unknown): { models: AvailableModel[]; nextCursor: string | null } {
  if (!isRecord(value) || !Array.isArray(value.data) ||
      !(value.nextCursor === null || typeof value.nextCursor === "string"))
    throw new Error("Invalid Codex model catalog response");
  const models: AvailableModel[] = [];
  for (const entry of value.data) {
    if (!isRecord(entry) || typeof entry.model !== "string" ||
        !/^[a-zA-Z0-9._-]+$/.test(entry.model) ||
        typeof entry.hidden !== "boolean" ||
        !Array.isArray(entry.supportedReasoningEfforts))
      throw new Error("Invalid Codex model catalog entry");
    if (entry.hidden) continue;
    const efforts = [...new Set(entry.supportedReasoningEfforts.flatMap((option: unknown) => {
      if (!isRecord(option) || typeof option.reasoningEffort !== "string" || !option.reasoningEffort) return [];
      return [option.reasoningEffort as Effort];
    }))];
    const defaultEffort = typeof entry.defaultReasoningEffort === "string" && entry.defaultReasoningEffort
      ? entry.defaultReasoningEffort as Effort : efforts[0];
    if (defaultEffort && !efforts.includes(defaultEffort)) efforts.push(defaultEffort);
    models.push({ agent: "codex", backend: "app-server", model: entry.model, efforts, defaultEffort });
  }
  return { models, nextCursor: value.nextCursor };
}

export type AcpCatalogProcessFactory = AcpProcessFactory;
export type AgentSetup = {
  agent: "codex" | "agy"; status: "ready" | "unavailable"; detail: string; login: string;
  models: AvailableModel[]; modes: { id: string; name: string; description?: string }[];
  capabilities: AgentCapabilities;
};

export async function inspectAcp(agentName: "codex" | "agy", cwd = process.cwd(), processFactory: AcpProcessFactory = spawnAcp): Promise<AgentSetup> {
  const release = reserveAcpWorker();
  let child: ReturnType<AcpProcessFactory>;
  try { child = processFactory(agentName, cwd); } catch (error) { release(); throw error; }
  child.stderr?.resume();
  const connection = client({ name: "pace-agent-discovery" }).connect(ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
  ));
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timeoutHandle = setTimeout(() => reject(new Error(`${agentName} ACP discovery timed out`)), 15_000); });
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", reject); child.once("exit", () => reject(new Error(`${agentName} ACP discovery process exited`)));
  });
  void exited.catch(() => {});
  const request = <T>(promise: Promise<T>) => Promise.race([promise, timeout, exited]);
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
          id: item.id, values: configValues(item).map(option => option.value), ...(item.type === "select" ? { default: item.currentValue } : {}),
        }])),
      });
    }
    const capabilities = structuredClone(new AcpRunner(agentName).capabilities!);
    if (!init.agentCapabilities?.loadSession) capabilities.resume = { status: "unavailable" };
    if (!init.agentCapabilities?.promptCapabilities?.image) capabilities.images = { status: "unavailable" };
    return { agent: agentName, status: "ready", detail: "Native session and catalog available; model access is verified on use", login: agentName === "codex" ? "codex login" : "agy login", models,
      modes: session.modes?.availableModes.map(item => ({ id: item.id, name: item.name, ...(item.description ? { description: item.description } : {}) })) ?? [], capabilities };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    connection.close();
    try { await stopAcp(child); } finally { release(); }
  }
}

export async function readAcpModels(agent: "codex" | "agy", cwd = process.cwd(), factory: AcpProcessFactory = spawnAcp): Promise<AvailableModel[]> {
  return (await inspectAcp(agent, cwd, factory)).models;
}

export async function readAgentSetup(cwd = process.cwd()): Promise<AgentSetup[]> {
  return Promise.all((["codex", "agy"] as const).map(async agent => {
    try { return await inspectAcp(agent, cwd); }
    catch (error) { return { agent, status: "unavailable" as const, detail: String(error), login: `${agent} login`, models: [], modes: [], capabilities: new AcpRunner(agent).capabilities! }; }
  }));
}

export async function readAvailableModels(
  createServer: () => AppServerConnection = () => new AppServer(() => {}, () => {}),
): Promise<AvailableModel[]> {
  const server = createServer();
  const timeout = setTimeout(() => server.kill(), 10_000);
  try {
    await server.request("initialize", {
      clientInfo: { name: "pace", title: "Pace", version: PACE_VERSION },
      capabilities: null,
    });
    server.notify("initialized", {});
    const models = new Map<string, AvailableModel>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = parseModelPage(await server.request("model/list", { cursor, includeHidden: false }));
      for (const model of page.models) models.set(model.model, model);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("Codex model catalog repeated a page cursor");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return [...models.values()];
  } finally {
    clearTimeout(timeout);
    server.kill();
  }
}
