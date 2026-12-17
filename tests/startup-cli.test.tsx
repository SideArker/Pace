import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PACE_VERSION } from "../src/shared/version.js";

const { setup, firstLaunch, renderApp, keyPrompt, execTurn } = vi.hoisted(() => ({
  setup: vi.fn(async () => true),
  firstLaunch: vi.fn(async (_baseDir: string) => false),
  renderApp: vi.fn(() => ({ waitUntilExit: async () => {} })),
  keyPrompt: vi.fn(async () => true),
  execTurn: vi.fn(async (_prompt: string) => 0),
}));
vi.mock("../src/entrypoints/startup-setup.js", () => ({ runStartupSetup: setup, needsStartupSetup: firstLaunch }));
vi.mock("ink", async original => ({ ...await original<typeof import("ink")>(), render: renderApp }));
vi.mock("../src/core/system/keys.js", async original => ({ ...await original<typeof import("../src/core/system/keys.js")>(), promptForKey: keyPrompt }));
vi.mock("../src/core/exec.js", () => ({ execTurn }));

const originalArgs = process.argv;
const originalExitCode = process.exitCode;
const originalInputTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const originalOutputTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  firstLaunch.mockReset().mockResolvedValue(false);
  setup.mockReset().mockResolvedValue(true);
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  configuredUiMode = undefined;
  process.exitCode = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = originalArgs; process.exitCode = originalExitCode; vi.restoreAllMocks();
  if (originalInputTTY) Object.defineProperty(process.stdin, "isTTY", originalInputTTY);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  if (originalOutputTTY) Object.defineProperty(process.stdout, "isTTY", originalOutputTTY);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
});

async function run(...args: string[]) {
  vi.resetModules();
  if (configuredUiMode !== undefined) {
    const { PaceStore: FreshStore } = await import("../src/core/sessions.js");
    const { DEFAULT_CONFIG: FreshDefault } = await import("../src/shared/config.js");
    vi.spyOn(FreshStore.prototype, "loadConfig").mockResolvedValue({ ...FreshDefault, uiMode: configuredUiMode });
  }
  process.argv = ["node", "pace", ...args];
  await import("../src/entrypoints/cli-app.js");
}
let configuredUiMode: "fullscreen" | "inline" | undefined;

it("opens Pace normally for a returning user", async () => {
  await run();
  expect(firstLaunch).toHaveBeenCalledOnce();
  expect(setup).not.toHaveBeenCalled();
  expect(keyPrompt).not.toHaveBeenCalled();
  expect(renderApp).toHaveBeenCalledOnce();
});

it("automatically runs setup before opening Pace for a first-time user", async () => {
  firstLaunch.mockResolvedValueOnce(true);
  let finish!: (completed: boolean) => void;
  setup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const running = run();
  await vi.waitFor(() => expect(setup).toHaveBeenCalledOnce());
  expect(renderApp).not.toHaveBeenCalled();
  finish(true);
  await running;
  expect(renderApp).toHaveBeenCalledOnce();
  expect(keyPrompt).not.toHaveBeenCalled();
});

it.each(["stdin", "stdout"] as const)("skips automatic setup when %s is not a terminal", async stream => {
  Object.defineProperty(process[stream], "isTTY", { configurable: true, value: false });
  await run();
  expect(firstLaunch).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
  expect(renderApp).toHaveBeenCalledOnce();
});

it("waits for the hidden startup wizard before opening Pace", async () => {
  let finish!: (completed: boolean) => void;
  setup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const running = run("--setup");
  await vi.waitFor(() => expect(setup).toHaveBeenCalledOnce());
  expect(renderApp).not.toHaveBeenCalled();
  finish(true);
  await running;
  expect(renderApp).toHaveBeenCalledOnce();
  expect(keyPrompt).not.toHaveBeenCalled();
  expect(firstLaunch).not.toHaveBeenCalled();
});

it.each([[], ["--setup"]])("does not open Pace after cancelling setup with args %j", async (...args) => {
  firstLaunch.mockResolvedValueOnce(true);
  setup.mockResolvedValueOnce(false);
  await run(...args);
  expect(renderApp).not.toHaveBeenCalled();
});

it("reports first-launch detection errors without launching setup or Pace", async () => {
  firstLaunch.mockRejectedValueOnce(new Error("storage inaccessible"));
  await run();
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("storage inaccessible"));
  expect(setup).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
});

it("reports setup failure and does not open Pace", async () => {
  setup.mockRejectedValueOnce(new Error("Pace startup setup requires an interactive terminal."));
  await run("--setup");
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("requires an interactive terminal"));
  expect(renderApp).not.toHaveBeenCalled();
});

it.each(["--help", "--version"])("keeps %s free of setup prompts and hides the flag from help", async arg => {
  await run(arg);
  expect(setup).not.toHaveBeenCalled();
  expect(firstLaunch).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalled();
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("--setup");
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(PACE_VERSION);
});

it("keeps set-key for routing keys", async () => {
  await run("set-key");
  expect(keyPrompt).toHaveBeenCalledOnce();
  expect(setup).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
});

it("uses interactive startup setup for pace setup", async () => {
  await run("setup");
  expect(setup).toHaveBeenCalledOnce();
  expect(keyPrompt).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
});

it("does not run onboarding for exec", async () => {
  await run("exec", "check this");
  expect(execTurn).toHaveBeenCalledWith("check this", expect.any(String), expect.anything());
  expect(firstLaunch).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
});

it("rejects extra startup arguments", async () => {
  await run("--setup", "unexpected");
  expect(process.exitCode).toBe(2);
  expect(setup).not.toHaveBeenCalled();
  expect(renderApp).not.toHaveBeenCalled();
});

it("defaults interactive TTY launches to alternate-screen fullscreen mode and respects --no-alt-screen / --alt-screen / config.uiMode", async () => {
  configuredUiMode = "fullscreen";
  await run();
  expect(renderApp).toHaveBeenCalledTimes(1);
  const [elementDefault, optionsDefault] = vi.mocked(renderApp).mock.calls[0] as unknown as [{ props: { mode?: string } }, { alternateScreen?: boolean }];
  expect(elementDefault.props.mode).toBe("fullscreen");
  expect(optionsDefault.alternateScreen).toBe(true);

  vi.mocked(renderApp).mockClear();
  await run("--no-alt-screen");
  const [elementNoAlt, optionsNoAlt] = vi.mocked(renderApp).mock.calls[0] as unknown as [{ props: { mode?: string } }, { alternateScreen?: boolean }];
  expect(elementNoAlt.props.mode).toBe("inline");
  expect(optionsNoAlt.alternateScreen).toBe(false);

  configuredUiMode = "inline";
  vi.mocked(renderApp).mockClear();
  await run();
  const [elementCfgInline, optionsCfgInline] = vi.mocked(renderApp).mock.calls[0] as unknown as [{ props: { mode?: string } }, { alternateScreen?: boolean }];
  expect(elementCfgInline.props.mode).toBe("inline");
  expect(optionsCfgInline.alternateScreen).toBe(false);

  vi.mocked(renderApp).mockClear();
  await run("--alt-screen");
  const [elementForcedAlt, optionsForcedAlt] = vi.mocked(renderApp).mock.calls[0] as unknown as [{ props: { mode?: string } }, { alternateScreen?: boolean }];
  expect(elementForcedAlt.props.mode).toBe("fullscreen");
  expect(optionsForcedAlt.alternateScreen).toBe(true);
});

it("falls back to inline non-alternate-screen when not a TTY and rejects conflicting flags", async () => {
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
  configuredUiMode = "fullscreen";
  await run("--alt-screen");
  expect(renderApp).toHaveBeenCalledTimes(1);
  const [element, options] = vi.mocked(renderApp).mock.calls[0] as unknown as [{ props: { mode?: string } }, { alternateScreen?: boolean }];
  expect(element.props.mode).toBe("inline");
  expect(options.alternateScreen).toBe(false);

  vi.mocked(renderApp).mockClear();
  await run("--alt-screen", "--no-alt-screen");
  expect(process.exitCode).toBe(2);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Cannot combine"));
  expect(renderApp).not.toHaveBeenCalled();
});

it("restores alternate screen and cursor when Ink exits with an error", async () => {
  const writes: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);
  renderApp.mockImplementationOnce(() => ({ waitUntilExit: async () => { throw new Error("boom"); } }));
  try {
    await expect(run("--alt-screen")).rejects.toThrow("boom");
    expect(writes.join("")).toContain("\x1b[?1049l\x1b[?25h");
  } finally {
    writeSpy.mockRestore();
  }
});
