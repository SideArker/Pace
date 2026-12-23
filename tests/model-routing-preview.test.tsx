import React, { useState } from "react";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { useModelRouting } from "../src/components/app/useModelRouting.js";
import { newSession } from "../src/core/sessions.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Config, Session } from "../src/shared/types.js";
import type { PaceStore } from "../src/core/sessions.js";
import * as operations from "../src/core/operations.js";
import * as models from "../src/integrations/models.js";
import * as pricing from "../src/core/routing/pricing.js";

const instances: Array<ReturnType<typeof render>> = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mountRouting(saveConfig: (config: Config) => Promise<void>) {
  const first = newSession("/tmp/pace-route-a", "manual");
  const second = newSession("/tmp/pace-route-b", "manual");
  first.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "low" };
  second.route = { agent: "agy", backend: "acp", model: "gemini-4-neon" };
  const initialConfig = { ...structuredClone(DEFAULT_CONFIG), routingMode: "manual" as const, models: [
    { agent: "codex" as const, backend: "acp" as const, model: "gpt-6-sol", efforts: ["low"], enabled: true },
  ] };
  const activeSessionId = { current: first.id as string | undefined };
  let current!: { routing: ReturnType<typeof useModelRouting>; session: Session; config: Config; setSession: (session: Session) => void };
  function Probe() {
    const [session, setSession] = useState(first);
    const [config, setConfig] = useState(initialConfig);
    const routing = useModelRouting({
      config, setConfig, session, setSession, jobs: { current: new Map() }, activeSessionId,
      store: { saveConfig } as unknown as PaceStore,
      rememberSession: () => {}, add: () => {},
    });
    current = { routing, session, config, setSession };
    return null;
  }
  const stdout = Object.assign(new Writable({ write(_chunk, _encoding, done) { done(); } }), { isTTY: true, columns: 80, rows: 24 });
  const instance = render(<Probe />, { stdin: new PassThrough(), stdout, stderr: new PassThrough(), interactive: true, patchConsole: false });
  instances.push(instance);
  return { first, second, activeSessionId, get current() { return current; } };
}

function mockDiscovery() {
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({
    agent, status: "ready", detail: "ready", login: "ACP authenticate", installed: true,
    compatiblePlatform: true, compatibleProtocol: true, compatibleVersion: true,
    models: [], modes: [], capabilities: {}, auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
  } as never));
}

it("publishes a ready agent's models without waiting for the other discovery probe", async () => {
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  const codex = deferred<models.AgentSetup>();
  const agy = deferred<models.AgentSetup>();
  vi.spyOn(models, "inspectAcp").mockImplementation(agent => agent === "codex" ? codex.promise : agy.promise);
  const harness = mountRouting(async () => {});
  const model = { agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["medium"], defaultEffort: "medium" } as const;
  codex.resolve({
    agent: "codex", status: "ready", detail: "ready", login: "ACP authenticate", installed: true,
    compatiblePlatform: true, compatibleProtocol: true, compatibleVersion: true,
    models: [model], modes: [], capabilities: {}, auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
  });
  await vi.waitFor(() => expect(harness.current.routing.availableModels).toContainEqual(model));
  expect(harness.current.routing.agentCatalogStatus).toMatchObject({ codex: "ready", agy: "loading" });
  agy.reject(new Error("adapter unavailable"));
  await vi.waitFor(() => expect(harness.current.routing.agentCatalogStatus.agy).toBe("unavailable"));
  expect(harness.current.routing.modelCatalogStatus).toBe("ready");
});

it("keeps cached models marked stale when a later provider refresh fails", async () => {
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  const retryCodex = deferred<models.AgentSetup>();
  const retryAgy = deferred<models.AgentSetup>();
  const calls = new Map<string, number>();
  vi.spyOn(models, "inspectAcp").mockImplementation(agent => {
    const count = (calls.get(agent) ?? 0) + 1; calls.set(agent, count);
    if (count === 2) return agent === "codex" ? retryCodex.promise : retryAgy.promise;
    return Promise.resolve({
      agent, status: "ready", detail: "ready", login: "ACP authenticate", installed: true,
      compatiblePlatform: true, compatibleProtocol: true, compatibleVersion: true,
      models: [{ agent, backend: "acp", model: agent === "codex" ? "gpt-6-sol" : "gemini-4-neon", efforts: ["medium"], defaultEffort: "medium" }],
      modes: [], capabilities: {}, auth: { state: "unknown", accounts: [], methods: [], canCheckStatus: false, canLogout: false },
    } as never);
  });
  const harness = mountRouting(async () => {});
  await vi.waitFor(() => expect(harness.current.routing.agentCatalogStatus).toEqual({ codex: "ready", agy: "ready" }));
  const savedModels = [...harness.current.routing.availableModels];
  harness.current.routing.refreshModelCatalog();
  await vi.waitFor(() => expect(harness.current.routing.agentCatalogStatus).toEqual({ codex: "stale", agy: "stale" }));
  retryCodex.reject(new Error("Codex probe timed out"));
  retryAgy.reject(new Error("AGY probe timed out"));
  await vi.waitFor(() => expect(harness.current.routing.agentCatalogStatus).toEqual({ codex: "stale", agy: "stale" }));
  expect(harness.current.routing.availableModels).toEqual(savedModels);
});

it("keeps route state committed only after persistence, clears previews on rejection, and ignores a save after switching sessions", async () => {
  mockDiscovery();
  const write = deferred<Session>();
  const save = vi.spyOn(operations, "saveRoutingSelection").mockReturnValue(write.promise);
  const harness = mountRouting(async () => {});
  const route = { agent: "agy", backend: "acp", model: "gemini-4-neon" };
  const inFlight = harness.current.routing.saveRouting(harness.first, route);
  await vi.waitFor(() => expect(harness.current.routing.pendingRoutePreview?.route).toEqual(route));

  harness.activeSessionId.current = harness.second.id;
  harness.current.setSession(harness.second);
  await vi.waitFor(() => expect(harness.current.routing.pendingRoutePreview).toBeUndefined());
  write.resolve({ ...harness.first, route, routingMode: "manual" });
  await inFlight;
  expect(harness.current.session.id).toBe(harness.second.id);
  expect(harness.current.session.route).toEqual(harness.second.route);

  harness.activeSessionId.current = harness.first.id;
  harness.current.setSession(harness.first);
  await vi.waitFor(() => expect(harness.current.session.id).toBe(harness.first.id));
  save.mockRejectedValueOnce(new Error("disk write rejected"));
  await expect(harness.current.routing.saveRouting(harness.first, { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" })).rejects.toThrow("disk write rejected");
  expect(harness.current.session.route).toEqual(harness.first.route);
  expect(harness.current.routing.pendingRoutePreview).toBeUndefined();
});

it("does not let an older route save replace the latest selection for the same session", async () => {
  mockDiscovery();
  const firstWrite = deferred<Session>();
  const latestWrite = deferred<Session>();
  const save = vi.spyOn(operations, "saveRoutingSelection").mockReturnValueOnce(firstWrite.promise).mockReturnValueOnce(latestWrite.promise);
  const harness = mountRouting(async () => {});
  const firstRoute = { agent: "agy", backend: "acp", model: "gemini-4-neon" };
  const latestRoute = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const olderSave = harness.current.routing.saveRouting(harness.first, firstRoute);
  const newerSave = harness.current.routing.saveRouting(harness.first, latestRoute);
  await vi.waitFor(() => expect(harness.current.routing.pendingRoutePreview?.route).toEqual(latestRoute));

  latestWrite.resolve({ ...harness.first, route: latestRoute, routingMode: "manual" });
  await newerSave;
  await vi.waitFor(() => expect(harness.current.session.route).toEqual(latestRoute));
  firstWrite.resolve({ ...harness.first, route: firstRoute, routingMode: "manual" });
  await olderSave;
  await vi.waitFor(() => expect(harness.current.routing.pendingRoutePreview).toBeUndefined());

  expect(save).toHaveBeenCalledTimes(2);
  expect(harness.current.session.route).toEqual(latestRoute);
  expect(harness.current.routing.pendingRoutePreview).toBeUndefined();
});

it("does not update configuration state when a model-selection write is rejected", async () => {
  mockDiscovery();
  const saveConfig = vi.fn(async () => { throw new Error("config write rejected"); });
  const harness = mountRouting(saveConfig);
  await vi.waitFor(() => expect(harness.current.routing.agentSetups.some(item => item.agent === "codex")).toBe(true));
  const before = structuredClone(harness.current.config);
  const key = JSON.stringify(["codex", "acp", "gpt-6-sol"]);
  harness.current.routing.setMenuModel(key);
  await vi.waitFor(() => expect(harness.current.routing.menuModel).toBe(key));
  await harness.current.routing.selectManualRoute("high");
  expect(saveConfig).toHaveBeenCalledOnce();
  expect(harness.current.config).toEqual(before);
});
