import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AGENT_CATALOG,
  compareSemver,
  getCatalogAgent,
  isPlatformCompatible,
  isVersionCompatible,
  listSelectableCatalogAgents,
} from "../src/shared/agent-catalog.js";
import {
  AgentNotInstalledError,
  resolveAgentLaunchDescriptorSync,
} from "../src/integrations/install/descriptors.js";
import {
  executeAgentPlan,
  inspectCatalogAgents,
  planAgentActions,
  verifyAgentHandshake,
} from "../src/integrations/install/installer.js";
import { executePaceAgentsCommand } from "../src/integrations/install/cli.js";
import { acpLaunchSpec } from "../src/integrations/acp-process.js";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeAcpCodexPackage(
  prefixDir: string,
  version: string,
  handshakeVersion = version,
  entryName = "dist/index.js",
): Promise<string> {
  const pkgDir = join(prefixDir, "node_modules", "@agentclientprotocol", "codex-acp");
  const entryPath = join(pkgDir, entryName);
  await mkdir(join(entryPath, ".."), { recursive: true });
  await writeFile(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@agentclientprotocol/codex-acp",
      version,
      bin: { "codex-acp": entryName },
      main: entryName,
    }),
    "utf8",
  );
  const script = `#!/usr/bin/env node
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  for (let i; (i = buf.indexOf("\\n")) >= 0;) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    if (req.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "Codex", version: ${JSON.stringify(handshakeVersion)} },
          agentCapabilities: { loadSession: true, auth: { status: true, logout: true } },
          authMethods: [{ id: "chat-gpt", name: "ChatGPT" }]
        }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
    }
  }
});
`;
  await writeFile(entryPath, script, { encoding: "utf8", mode: 0o755 });
  return entryPath;
}

it("validates declarative catalog entries, semver comparisons, and platform support", () => {
  expect(listSelectableCatalogAgents().map(a => a.id)).toEqual(["codex", "agy"]);
  const claude = getCatalogAgent("claude-code");
  expect(claude).toMatchObject({ verified: false, selectable: false, installMethod: "unverified" });
  expect(AGENT_CATALOG.some(a => a.id === "codex" && a.pinnedVersion === "2.13.0")).toBe(true);
  expect(compareSemver("2.13.0", "2.13.0")).toBe(0);
  expect(compareSemver("2.12.9", "2.13.0")).toBe(-1);
  expect(compareSemver("2.13.1-rc.1", "2.13.1")).toBe(-1);
  expect(isVersionCompatible("2.13.0", "2.13.0")).toBe(true);
  expect(isVersionCompatible("2.12.9", "2.13.0")).toBe(false);
  expect(isVersionCompatible(undefined, "2.13.0")).toBe(false);
  expect(isPlatformCompatible(getCatalogAgent("codex")!, "linux", "x64")).toBe(true);
  expect(isPlatformCompatible(getCatalogAgent("codex")!, "freebsd", "x64")).toBe(false);
  expect(isPlatformCompatible(getCatalogAgent("codex")!, "linux", "ia32")).toBe(false);
});

it("resolves missing, user-managed, and pace-managed descriptors without taking ownership of user installs", async () => {
  const paceHome = await makeTempDir("pace-install-home-");
  const missingResolve = () => {
    throw new Error("MODULE_NOT_FOUND");
  };

  const missingCodex = resolveAgentLaunchDescriptorSync("codex", {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: missingResolve,
  });
  expect(missingCodex).toMatchObject({ agent: "codex", ownership: "missing", installed: false });
  expect(() => acpLaunchSpec("codex", [], { baseDir: paceHome, pathEnv: "", requireResolve: missingResolve })).toThrow(AgentNotInstalledError);

  const missingAgy = resolveAgentLaunchDescriptorSync("agy", { baseDir: paceHome, pathEnv: "" });
  expect(missingAgy).toMatchObject({ agent: "agy", ownership: "missing", installed: false });

  // User-managed PATH binary for agy and user-managed node_modules for codex
  const binDir = await makeTempDir("pace-user-bin-");
  const agyBin = join(binDir, "agy");
  await writeFile(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(agyBin, 0o755);

  const userCodexRoot = await makeTempDir("pace-user-codex-");
  await writeFakeAcpCodexPackage(userCodexRoot, "2.13.0");
  const userResolve = (spec: string) => {
    if (spec === "@agentclientprotocol/codex-acp/package.json") {
      return join(userCodexRoot, "node_modules", "@agentclientprotocol", "codex-acp", "package.json");
    }
    throw new Error("MODULE_NOT_FOUND");
  };

  const userCodex = resolveAgentLaunchDescriptorSync("codex", {
    baseDir: paceHome,
    pathEnv: binDir,
    requireResolve: userResolve,
  });
  expect(userCodex).toMatchObject({
    agent: "codex",
    ownership: "user-managed",
    installed: true,
    compatibleVersion: true,
    packageVersion: "2.13.0",
  });

  const userAgy = resolveAgentLaunchDescriptorSync("agy", { baseDir: paceHome, pathEnv: binDir });
  expect(userAgy).toMatchObject({
    agent: "agy",
    ownership: "user-managed",
    installed: true,
    executable: "agy",
    args: ["acp"],
    sessionArgs: ["--stdio", "--process-per-session"],
  });

  // Plan refuses modifying/removing user-managed installs and refuses unverified agents
  const userPlan = planAgentActions(
    [
      { agent: "codex", action: "install" },
      { agent: "codex", action: "remove" },
      { agent: "agy", action: "install" },
      { agent: "claude-code", action: "install" },
    ],
    { baseDir: paceHome, pathEnv: binDir, requireResolve: userResolve },
  );
  expect(userPlan.steps.map(s => [s.agent, s.action])).toEqual([
    ["codex", "reuse-user-managed"],
    ["codex", "unsupported"],
    ["agy", "reuse-user-managed"],
    ["claude-code", "unsupported"],
  ]);
});

it("installs, verifies ACP handshake, updates/repairs, cancels, rolls back failures, and safely removes Pace-managed agents", async () => {
  const paceHome = await makeTempDir("pace-lifecycle-home-");
  const sessionsDir = join(paceHome, "sessions");
  const configFile = join(paceHome, "config.json");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(configFile, JSON.stringify({ defaultRoute: { agent: "codex", backend: "acp" } }), "utf8");
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // Unselected agy must never be planned or touched when only codex is requested
  const plan = planAgentActions([{ agent: "codex", action: "install" }], noAmbient);
  expect(plan.steps).toHaveLength(1);
  expect(plan.steps[0]).toMatchObject({ agent: "codex", action: "install", ownership: "missing" });
  expect(plan.requiresConfirmation).toBe(true);

  await expect(executeAgentPlan(plan, { confirmed: false, baseDir: paceHome })).rejects.toThrow("confirmed");

  const progressEvents: string[] = [];
  const installed = await executeAgentPlan(plan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    onProgress: event => progressEvents.push(`${event.agent}:${event.phase}`),
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
  });
  expect(installed.ok).toBe(true);
  expect(installed.outcomes[0]).toMatchObject({ agent: "codex", status: "completed", ownership: "pace-managed", version: "2.13.0" });
  expect(progressEvents).toContain("codex:verifying");
  expect(progressEvents).toContain("codex:promoting");
  expect(progressEvents).toContain("codex:completed");

  const [exe, args] = acpLaunchSpec("codex", ["--flag"], noAmbient);
  expect(exe).toBe(process.execPath);
  expect(args[0]).toContain(join(paceHome, "agents", "codex"));
  expect(args[1]).toBe("--flag");

  const handshake = await verifyAgentHandshake("codex", { resolveOptions: noAmbient });
  expect(handshake).toMatchObject({ ok: true, ownership: "pace-managed", version: "2.13.0", compatibleVersion: true });

  // Repeated install is a no-op that verifies handshake cleanly
  const repeatPlan = planAgentActions([{ agent: "codex", action: "install" }], noAmbient);
  expect(repeatPlan.steps[0]?.action).toBe("noop");

  // Failed handshake during repair rolls back and preserves existing working Pace-managed install
  const repairPlan = planAgentActions([{ agent: "codex", action: "repair" }], noAmbient);
  expect(repairPlan.steps[0]?.action).toBe("repair");
  const failedRepair = await executeAgentPlan(repairPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.12.0", "2.12.0");
    },
  });
  expect(failedRepair.ok).toBe(false);
  expect(failedRepair.outcomes[0]?.status).toBe("failed");
  // Prior 2.13.0 installation must still be intact
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient)).toMatchObject({
    installed: true,
    ownership: "pace-managed",
    packageVersion: "2.13.0",
  });

  // Cancellation during install preserves existing install and cleans up
  const controller = new AbortController();
  const cancelledRepair = await executeAgentPlan(repairPlan, {
    confirmed: true,
    baseDir: paceHome,
    signal: controller.signal,
    resolveOptions: noAmbient,
    runNpm: async () => {
      controller.abort();
      throw new Error("Agent installation cancelled");
    },
  });
  expect(cancelledRepair.cancelled).toBe(true);
  expect(cancelledRepair.outcomes[0]?.status).toBe("cancelled");
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient).packageVersion).toBe("2.13.0");

  // Safe removal deletes Pace-managed adapter while preserving sessions & config
  const removePlan = planAgentActions([{ agent: "codex", action: "remove" }], noAmbient);
  const removed = await executeAgentPlan(removePlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
  });
  expect(removed.ok).toBe(true);
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient)).toMatchObject({ installed: false, ownership: "missing" });
  expect(await readFile(configFile, "utf8")).toContain("codex");
  expect((await inspectCatalogAgents({ resolveOptions: noAmbient })).find(s => s.entry.id === "codex")?.installed).toBe(false);
});

it("supports pace agents CLI list, plan, confirmation gate, install, verify, and remove", async () => {
  const paceHome = await makeTempDir("pace-cli-home-");
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  const listRes = await executePaceAgentsCommand(["list", "--json"], { resolveOptions: noAmbient, baseDir: paceHome });
  expect(listRes.exitCode).toBe(0);
  const parsedList = JSON.parse(listRes.stdout) as Array<{ entry: { id: string }; installed: boolean }>;
  expect(parsedList.map(i => i.entry.id)).toEqual(["codex", "agy", "claude-code"]);
  expect(parsedList.find(i => i.entry.id === "codex")?.installed).toBe(false);

  const unconfirmed = await executePaceAgentsCommand(["install", "codex"], {
    baseDir: paceHome,
    resolveOptions: noAmbient,
    confirm: async () => false,
  });
  expect(unconfirmed.exitCode).toBe(1);
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient).installed).toBe(false);

  const installed = await executePaceAgentsCommand(["install", "codex", "--yes"], {
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
  });
  expect(installed.exitCode).toBe(0);

  const verified = await executePaceAgentsCommand(["verify", "codex"], {
    baseDir: paceHome,
    resolveOptions: noAmbient,
  });
  expect(verified.exitCode).toBe(0);
  expect(verified.stdout).toContain("verified (pace-managed, v2.13.0)");

  const removed = await executePaceAgentsCommand(["remove", "codex", "--yes"], {
    baseDir: paceHome,
    resolveOptions: noAmbient,
  });
  expect(removed.exitCode).toBe(0);
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient).installed).toBe(false);
});

it("enforces A06 static guard: installer and launcher modules contain no native CLI probes or shell=true", async () => {
  for (const rel of [
    "src/integrations/acp-process.ts",
    "src/integrations/install/descriptors.ts",
    "src/integrations/install/installer.ts",
    "src/integrations/install/cli.ts",
  ]) {
    const src = await readFile(resolve(rel), "utf8");
    expect(src, `${rel} must not probe --version or native login/usage`).not.toMatch(/--version|codex\s+login|agy\s+login|agy\s+usage|shell:\s*true/);
  }
});
