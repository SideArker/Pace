import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { StartupSetup } from "../src/components/StartupSetup.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { needsStartupSetup } from "../src/entrypoints/startup-setup.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import type { Config } from "../src/shared/types.js";

class Output extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) { this.writes.push(chunk.toString()); done(); }
}
const instances: ReturnType<typeof render>[] = [];
let root: string | undefined;
afterEach(async () => {
  for (const instance of instances.splice(0)) instance.unmount();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  vi.restoreAllMocks();
});

async function mount(config = structuredClone(DEFAULT_CONFIG), save = vi.fn(async (_config: Config, _apiKey?: string) => {}), hasRoutingKey = false, width = 80, height = 23) {
  const stdout = new Output();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const finish = vi.fn(), cancel = vi.fn();
  const instance = render(<StartupSetup config={config} width={width} height={height} hasRoutingKey={hasRoutingKey}
    onSave={save} onFinish={finish} onCancel={cancel} />, {
    stdin, stdout, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, exitOnCtrlC: false, maxFps: 1000, interactive: true,
  });
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  stdin.write("\r"); await instance.waitUntilRenderFlush(); // Continue past agent setup.
  return { save, finish, cancel,
    output: () => stripVTControlCharacters(stdout.writes.join("")),
    async key(value: string) { stdout.writes.length = 0; stdin.write(value); await instance.waitUntilRenderFlush(); },
  };
}

it("detects first use even when unrelated Pace cache files already exist", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-first-launch-"));
  const baseDir = join(root, ".pace");
  expect(await needsStartupSetup(baseDir)).toBe(true);
  await mkdir(baseDir);
  await writeFile(join(baseDir, "versions-cache.json"), "{}");
  expect(await needsStartupSetup(baseDir)).toBe(true);
});

it("does not repeat automatic setup after preferences are saved", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-setup-complete-"));
  const store = new PaceStore(root);
  const ui = await mount(await store.loadConfig(), vi.fn(config => store.saveConfig(config)));
  await ui.key("\r"); await ui.key("\r"); await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(await needsStartupSetup(root)).toBe(false);
});

it("offers automatic setup again after first-use cancellation", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-first-cancel-"));
  const ui = await mount();
  await ui.key("\x03");
  expect(ui.cancel).toHaveBeenCalledOnce();
  expect(ui.save).not.toHaveBeenCalled();
  expect(await needsStartupSetup(root)).toBe(true);
});

it("recognizes existing conversation storage without a saved config", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-returning-user-"));
  const store = new PaceStore(root);
  await store.saveChanges(newSession(root, "manual"), false);
  expect(await needsStartupSetup(root)).toBe(false);
});

it("preserves an existing invalid config for normal startup to report", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-invalid-existing-config-"));
  await mkdir(new PaceStore(root).dataDir, { recursive: true });
  await writeFile(new PaceStore(root).configPath, "invalid config");
  expect(await needsStartupSetup(root)).toBe(false);
  expect(await readFile(new PaceStore(root).configPath, "utf8")).toBe("invalid config");
});

it("does not treat unexpected storage errors as first use", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-first-launch-error-"));
  const file = join(root, "blocked");
  await writeFile(file, "");
  await expect(needsStartupSetup(file)).rejects.toMatchObject({ code: "ENOTDIR" });
});

it("saves the reviewed preferences once, preserves other settings, and finishes only after saving", async () => {
  root = await mkdtemp(join(tmpdir(), "pace-startup-"));
  const store = new PaceStore(root);
  const initial = { ...structuredClone(DEFAULT_CONFIG), colorScheme: "default" as const, trustedFolders: ["/existing/project"], disabledSkills: ["prototype"] };
  await store.saveConfig(initial);
  let release!: () => void;
  const save = vi.fn(async (config: Config) => { await new Promise<void>(resolve => { release = resolve; }); await store.saveConfig(config); });
  const ui = await mount(await store.loadConfig(), save);
  await ui.key("\x1b[B"); // ocean
  await ui.key("\r");
  await ui.key("\x1b[B"); // limited
  await ui.key("\r");
  expect(ui.output()).toContain("Jev key");
  await ui.key("\r"); // skip key
  expect(ui.output()).toContain("Routing");
  expect(ui.output()).toContain("Optional Vex routing needs a key");
  expect(ui.output()).toContain("❯ manual");
  await ui.key("\r");
  expect(ui.output()).toContain("Theme: ocean");
  expect(ui.output()).toContain("Approval: limited");
  expect(ui.output()).toContain("Routing: manual");
  expect(save).not.toHaveBeenCalled();
  await ui.key("\r");
  await ui.key("\r");
  expect(save).toHaveBeenCalledOnce();
  expect(ui.finish).not.toHaveBeenCalled();
  const { trustedFolders: _retired, ...active } = initial;
  expect(await store.loadConfig()).toEqual(active);
  release();
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(await store.loadConfig()).toEqual({ ...active, colorScheme: "ocean", approvalMode: "limited", routingMode: "manual" });
});

it.each(["\x1b", "\x03"])("cancels with %j without changing an existing config", async key => {
  root = await mkdtemp(join(tmpdir(), "pace-startup-cancel-"));
  const store = new PaceStore(root);
  await store.saveConfig(structuredClone(DEFAULT_CONFIG));
  const before = await readFile(new PaceStore(root).configPath, "utf8");
  const save = vi.fn((config: Config) => store.saveConfig(config));
  const ui = await mount(await store.loadConfig(), save);
  await ui.key("\t"); await ui.key("\r"); await ui.key(key);
  await vi.waitFor(() => expect(ui.cancel).toHaveBeenCalledOnce());
  expect(save).not.toHaveBeenCalled();
  expect(ui.finish).not.toHaveBeenCalled();
  expect(await readFile(new PaceStore(root).configPath, "utf8")).toBe(before);
});

it("starts with saved choices, supports back navigation, and retries a failed save", async () => {
  const config: Config = { ...structuredClone(DEFAULT_CONFIG), colorScheme: "mono", approvalMode: "full-access", routingMode: "manual" };
  const save = vi.fn(async (_config: Config) => {}).mockRejectedValueOnce(new Error("disk full"));
  const ui = await mount(config, save, true);
  expect(ui.output()).toContain("❯ mono");
  await ui.key("\r");
  expect(ui.output()).toContain("❯ full-access");
  await ui.key("\x1b[D");
  expect(ui.output()).toContain("❯ mono");
  await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  expect(ui.output()).toContain("❯ manual");
  expect(ui.output()).toContain("A routing key is configured");
  await ui.key("\r"); await ui.key("\r");
  await vi.waitFor(() => expect(ui.output()).toContain("Could not save setup: Error: disk full"));
  expect(ui.finish).not.toHaveBeenCalled();
  await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(save).toHaveBeenLastCalledWith(config, undefined);
});

it.each([[40, 18], [80, 24], [120, 40]])("keeps choices and navigation visible at %ix%i", (width, height) => {
  const output = stripVTControlCharacters(renderToString(<StartupSetup config={structuredClone(DEFAULT_CONFIG)}
    width={width!} height={height! - 1} hasRoutingKey={false} onSave={async () => {}} onFinish={() => {}} onCancel={() => {}} />,
  { columns: width! }));
  expect(output).toContain("Pace setup");
  expect(output).toContain("❯ Continue setup");
  expect(output).toContain("Esc cancel");
  expect(output.split("\n")).toHaveLength(height! - 1);
  for (const line of output.split("\n")) expect(stringWidth(line)).toBeLessThanOrEqual(width!);
});

it.each(["ts-test-jev-secret", "ts_test_jev_secret", "sk-or-v1-test-secret"])("stages a masked %s key and saves it only after review", async secret => {
  const ui = await mount({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "christmas" });
  expect(ui.output()).toContain("❯ Continue setup");
  await ui.key("\r"); await ui.key("\r");
  expect(ui.output()).toContain("Jev key");
  await ui.key(secret);
  expect(ui.output()).toContain("*".repeat(secret.length));
  expect(ui.output()).not.toContain(secret);
  expect(ui.save).not.toHaveBeenCalled();
  await ui.key("\r");
  expect(ui.output()).toContain("❯ auto");
  await ui.key("\r");
  expect(ui.output()).toContain("Jev key: Ready to save (hidden)");
  expect(ui.output()).not.toContain(secret);
  expect(ui.save).not.toHaveBeenCalled();
  await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(ui.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ colorScheme: "christmas", routingMode: "auto" }), secret);
  expect(JSON.stringify(ui.save.mock.calls[0]![0])).not.toContain(secret);
});

it("keeps invalid input masked and lets the user correct it before proceeding", async () => {
  const ui = await mount();
  await ui.key("\r"); await ui.key("\r");
  await ui.key("bad-key"); await ui.key("\r");
  expect(ui.output()).toContain("Use a TypeSafe/Jev key");
  expect(ui.output()).not.toContain("bad-key");
  expect(ui.save).not.toHaveBeenCalled();
  for (const _ of "bad-key") await ui.key("\x7f");
  await ui.key("ts-corrected-key"); await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(ui.save).toHaveBeenCalledWith(expect.anything(), "ts-corrected-key");
});

it("defaults to manual without a key and prevents selecting automatic routing until a key is added", async () => {
  const ui = await mount();
  await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  expect(ui.output()).toContain("❯ manual");
  await ui.key("\x1b[B"); await ui.key("\r");
  expect(ui.output()).toContain("Add a Jev key in the previous step");
  expect(ui.save).not.toHaveBeenCalled();
  await ui.key("\x1b[D");
  expect(ui.output()).toContain("Jev key");
  await ui.key("ts-added-key"); await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
});

it("keeps an existing key and saved routing choice when the key field is left empty", async () => {
  const config: Config = { ...structuredClone(DEFAULT_CONFIG), routingMode: "auto" };
  const ui = await mount(config, undefined, true);
  await ui.key("\r"); await ui.key("\r");
  expect(ui.output()).toContain("leave blank to keep it");
  await ui.key("\r");
  expect(ui.output()).toContain("❯ auto");
  await ui.key("\r");
  expect(ui.output()).toContain("Jev key: Already configured");
  await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(ui.save).toHaveBeenCalledWith(config, undefined);
});

it.each(["\x1b", "\x03"])("cancels a staged key with %j without saving it", async key => {
  const ui = await mount();
  await ui.key("\r"); await ui.key("\r");
  await ui.key("ts-never-save"); await ui.key("\r");
  await ui.key(key);
  await vi.waitFor(() => expect(ui.cancel).toHaveBeenCalledOnce());
  expect(ui.save).not.toHaveBeenCalled();
});

it("supports back navigation from the key field and retains a staged key on revisit", async () => {
  const ui = await mount();
  await ui.key("\r"); await ui.key("\r");
  await ui.key("\x02"); // Ctrl+B leaves arrows available for editing the key
  expect(ui.output()).toContain("Pace Bash / native Codex");
  await ui.key("\r"); await ui.key("ts-staged-key"); await ui.key("\r");
  await ui.key("\x1b[D");
  expect(ui.output()).toContain("Enter to keep staged key");
  expect(ui.output()).not.toContain("ts-staged-key");
  await ui.key("\r"); await ui.key("\r"); await ui.key("\r");
  await vi.waitFor(() => expect(ui.finish).toHaveBeenCalledOnce());
  expect(ui.save).toHaveBeenCalledWith(expect.anything(), "ts-staged-key");
});

it.each([[40, 10], [80, 24], [120, 40]])("keeps a long masked key and review navigation within %ix%i", async (width, height) => {
  const ui = await mount(undefined, undefined, false, width!, height! - 1);
  await ui.key("\r"); await ui.key("\r");
  await ui.key("ts-" + "x".repeat(150));
  expect(ui.output()).not.toContain("ts-" + "x".repeat(150));
  expect(ui.output()).toContain("Enter continue/skip");
  expect(ui.output()).toContain("Esc cancel");
  for (const line of ui.output().split("\n")) expect(stringWidth(line)).toBeLessThanOrEqual(width!);
  await ui.key("\r"); await ui.key("\r");
  expect(ui.output()).toContain("Save and start Pace");
  expect(ui.output()).toContain("Esc cancel");
});

it('shows both agents, native login commands, and honest capability states on the setup screen', () => {
  const output = renderToString(<StartupSetup config={DEFAULT_CONFIG} width={110} height={32} hasRoutingKey={false}
    agents={(['codex', 'agy'] as const).map(agent => ({ agent, login: `${agent} login`, loginStatus: 'logged-in', status: 'ready', detail: 'Local session available', models: [], modes: [], capabilities: { compaction: { status: agent === 'agy' ? 'unknown' : 'available' } } }))}
    onSave={async () => {}} onFinish={() => {}} onCancel={() => {}} />);
  expect(output).toContain('codex · Logged in'); expect(output).toContain('agy · Logged in');
  expect(output).toContain('codex login'); expect(output).toContain('agy login'); expect(output).toContain('compaction: unknown');
});
