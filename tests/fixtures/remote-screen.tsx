import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render } from "ink";
import qrcode from 'qrcode-terminal';
import { pairingLink } from '../../src/remote/pairing-link.js';
import { afterEach, expect, it, vi } from "vitest";
import App from "../../src/components/App.js";
import { PaceStore } from "../../src/core/sessions.js";
import { VexRouter } from "../../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../../src/shared/config.js";
import * as pricing from "../../src/core/routing/pricing.js";
import * as models from "../../src/integrations/models.js";
import * as usage from "../../src/integrations/usage.js";
import * as npmVersion from "../../src/core/npm-version.js";
import * as skills from "../../src/core/system/skills.js";
import { Orchestrator } from "../../src/core/orchestrator.js";
import * as transport from '../../src/remote/server.js';
import * as security from '../../src/remote/security.js';
import { RemoteManager, wrapRemoteLogs } from '../../src/components/RemoteManager.js';
import * as memoryConfig from '../../src/core/memory/config.js';
import * as globalMemory from '../../src/core/memory/global.js';
import { memorySetupService } from '../../src/core/memory/setup.js';

vi.mock("../../src/benchmark/preferences.js",()=>({loadPreferences:async()=>undefined,savePreferences:async()=>{},baselineChoices:async()=>[]}));

export class Terminal extends Writable {
  isTTY = true;
  columns = 120;
  rows = 50;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

export const instances: ReturnType<typeof render>[] = [];
afterEach(async () => {
  const mounted = instances.splice(0);
  for (const instance of mounted) instance.unmount();
  await Promise.all(mounted.map(instance => instance.waitUntilExit()));
  vi.restoreAllMocks();
});

export async function mount() {
  vi.spyOn(memoryConfig, 'loadMemory').mockResolvedValue({ state: 'unconfigured' });
  vi.spyOn(globalMemory, 'loadGlobalMemory').mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), skillFolder: null });
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  const save = vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  const saveFeedback = vi.spyOn(PaceStore.prototype, "saveFeedback").mockResolvedValue("/tmp/pace/feedback/inbox/feedback.json");
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({ agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {} }));
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([{ agent: "codex", limits: {} }]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);
  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const onClear = vi.fn();
  const instance = render(<App onClear={onClear} />, {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false,
    alternateScreen: false, maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Ask Pace or type /"));
  await instance.waitUntilRenderFlush();
  return {
    stdout, stdin, instance, onClear, save, saveFeedback,
    async submit(text: string) {
      stdin.write(text);
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await instance.waitUntilRenderFlush();
    },
  };
}

export function remoteHost() {
  vi.spyOn(security, 'lanAddresses').mockReturnValue(['192.168.1.2']);
  let options: Parameters<typeof transport.startRemoteHost>[0];
  const pairing = { v: 2 as const, address: 'https://192.168.1.2:8443', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), expiresAt: Date.now() + 120000 };
  const close = vi.fn(async () => { await options.domain.close(); options.onLog?.({ kind: 'host', message: 'Remote host stopped.' }); options.onClose?.(); });
  const newPairing = vi.fn(() => ({ ...pairing, token: 'c'.repeat(64), expiresAt: Date.now() + 120000 }));
  const host = { address: pairing.address, pairing, close, newPairing };
  const start = vi.spyOn(transport, 'startRemoteHost').mockImplementation(async value => { options = value; return host; });
  return { host, start, log: (event: transport.RemoteLog) => options.onLog?.(event) };
}


export { React, render, PassThrough, qrcode, pairingLink, security, RemoteManager, wrapRemoteLogs };
