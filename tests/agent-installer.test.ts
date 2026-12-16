import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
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
  AgentInstallRollbackError,
  AgentInstallStorageError,
  agentInstallDir,
  agentsRootDir,
  installTxPath,
  readInstallTxJournal,
  readManagedAgentsManifest,
  recoverPendingInstallTxLocked,
  writeInstallTxJournal,
  writeManagedAgentsManifest,
} from "../src/integrations/install/manifest.js";
import {
  assertTrustedNpmEntry,
  buildIsolatedNpmInvocation,
  defaultNpmInstallRunner,
  executeAgentPlan,
  inspectCatalogAgents,
  planAgentActions,
  verifyAgentHandshake,
} from "../src/integrations/install/installer.js";
import { executePaceAgentsCommand, runPaceAgentsCli } from "../src/integrations/install/cli.js";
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

it("recovers crash-consistent WAL transactions across prepared, swapped install, and swapped remove phases", async () => {
  const paceHome = await makeTempDir("pace-wal-home-");
  const targetDir = agentInstallDir("codex", paceHome);
  const rootDir = agentsRootDir(paceHome);
  await mkdir(rootDir, { recursive: true });

  // 1. Crash in 'prepared' phase after backup moved aside -> recovery restores backup & cleans staging
  const backupPrepared = join(rootDir, ".backup-codex-prepared");
  const stagePrepared = join(rootDir, ".staging-codex-prepared");
  const restoredEntry = await writeFakeAcpCodexPackage(backupPrepared, "2.13.0");
  await writeFakeAcpCodexPackage(stagePrepared, "2.13.0");
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-prepared",
    agent: "codex",
    action: "repair",
    phase: "prepared",
    targetDir,
    stageDir: stagePrepared,
    backupDir: backupPrepared,
    updatedAt: new Date().toISOString(),
  }, paceHome);

  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(targetDir)).toBe(true);
  expect(existsSync(backupPrepared)).toBe(false);
  expect(existsSync(stagePrepared)).toBe(false);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();
  expect(restoredEntry).toBeTruthy();

  // 2. Crash in 'target_swapped' phase for install/repair -> recovery completes forward commit to manifest.json
  const backupSwapped = join(rootDir, ".backup-codex-swapped");
  await mkdir(backupSwapped, { recursive: true });
  const nextRecord = {
    agent: "codex" as const,
    packageName: "@agentclientprotocol/codex-acp",
    version: "2.13.0",
    ownership: "pace-managed" as const,
    installDir: targetDir,
    entrypoint: join(targetDir, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
    installedAt: "2026-12-16T00:00:00.000Z",
    updatedAt: "2026-12-16T00:00:00.000Z",
    source: "@agentclientprotocol/codex-acp@2.13.0",
  };
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-swapped",
    agent: "codex",
    action: "install",
    phase: "target_swapped",
    targetDir,
    backupDir: backupSwapped,
    nextRecord,
    updatedAt: new Date().toISOString(),
  }, paceHome);

  await recoverPendingInstallTxLocked(paceHome);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toEqual(nextRecord);
  expect(existsSync(backupSwapped)).toBe(false);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // 3. Crash in 'target_swapped' phase for remove -> recovery deletes manifest entry & backup
  const backupRemove = join(rootDir, ".backup-codex-remove");
  await rename(targetDir, backupRemove);
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-remove",
    agent: "codex",
    action: "remove",
    phase: "target_swapped",
    targetDir,
    backupDir: backupRemove,
    previousRecord: nextRecord,
    updatedAt: new Date().toISOString(),
  }, paceHome);

  await recoverPendingInstallTxLocked(paceHome);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toBeUndefined();
  expect(existsSync(backupRemove)).toBe(false);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // 4. Fail-closed if journal unlink fails
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-unlink-fail",
    agent: "codex",
    action: "install",
    phase: "manifest_committed",
    targetDir,
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await expect(
    recoverPendingInstallTxLocked(paceHome, {
      unlink: async () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    }),
  ).rejects.toThrow(AgentInstallStorageError);
  expect(existsSync(installTxPath(paceHome))).toBe(true);
});

it("preserves backup directory and journal when rollback restore fails on repair or remove", async () => {
  const paceHome = await makeTempDir("pace-rollback-preserve-");
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };
  await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
  });

  // Fail manifest write AND fail rollback rename during repair -> backup must remain on disk!
  const repairPlan = planAgentActions([{ agent: "codex", action: "repair" }], noAmbient);
  let renameCount = 0;
  const repairRes = await executeAgentPlan(repairPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
    fileOps: {
      writeManifest: async () => {
        throw new Error("simulated disk full during manifest commit");
      },
      rename: async (from, to) => {
        renameCount++;
        if (renameCount === 3) throw new Error("EIO during rollback rename");
        await rename(from, to);
      },
    },
  });
  expect(repairRes.ok).toBe(false);
  const repairOutcome = repairRes.outcomes[0]!;
  expect(repairOutcome.preservedBackupDir).toBeTruthy();
  expect(existsSync(repairOutcome.preservedBackupDir!)).toBe(true);
  expect(existsSync(installTxPath(paceHome))).toBe(true);
  // Clean recovery restores the preserved backup automatically!
  await recoverPendingInstallTxLocked(paceHome);
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient)).toMatchObject({
    installed: true,
    ownership: "pace-managed",
    packageVersion: "2.13.0",
  });

  // Fail manifest write AND fail rollback rename during remove -> backup must remain on disk!
  const removePlan = planAgentActions([{ agent: "codex", action: "remove" }], noAmbient);
  let removeRenames = 0;
  const removeRes = await executeAgentPlan(removePlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    fileOps: {
      writeManifest: async () => {
        throw new Error("simulated manifest error on remove");
      },
      rename: async (from, to) => {
        removeRenames++;
        if (removeRenames === 2) throw new Error("EIO restoring removed backup");
        await rename(from, to);
      },
    },
  });
  expect(removeRes.ok).toBe(false);
  const removeOutcome = removeRes.outcomes[0]!;
  expect(removeOutcome.preservedBackupDir).toBeTruthy();
  expect(existsSync(removeOutcome.preservedBackupDir!)).toBe(true);
  expect(existsSync(installTxPath(paceHome))).toBe(true);
});

it("revalidates ownership under the installation lock before install, repair, or remove", async () => {
  const paceHome = await makeTempDir("pace-lock-reval-");
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // Plan install while codex is missing
  const installPlan = planAgentActions([{ agent: "codex", action: "install" }], noAmbient);
  expect(installPlan.steps[0]?.action).toBe("install");

  // User independently installs codex before execution acquires the lock
  const userCodexRoot = await makeTempDir("pace-concurrent-user-codex-");
  await writeFakeAcpCodexPackage(userCodexRoot, "2.13.0");
  const userAddedOptions = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: (spec: string) => {
      if (spec === "@agentclientprotocol/codex-acp/package.json") {
        return join(userCodexRoot, "node_modules", "@agentclientprotocol", "codex-acp", "package.json");
      }
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  const runNpm = vi.fn(async () => {});
  const installRes = await executeAgentPlan(installPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: userAddedOptions,
    runNpm,
  });
  expect(installRes.ok).toBe(false);
  expect(installRes.outcomes[0]).toMatchObject({
    agent: "codex",
    status: "blocked",
    ownership: "user-managed",
  });
  expect(installRes.outcomes[0]?.message).toContain("Ownership changed under lock");
  expect(runNpm).not.toHaveBeenCalled();

  // Plan remove while Pace-managed, then user-managed appears under lock (with Pace-managed absent)
  await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
  });
  const removePlan = planAgentActions([{ agent: "codex", action: "remove" }], noAmbient);
  await rm(agentInstallDir("codex", paceHome), { recursive: true, force: true });
  await writeManagedAgentsManifest({ version: 1, managed: {} }, paceHome);

  const removeRes = await executeAgentPlan(removePlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: userAddedOptions,
  });
  expect(removeRes.ok).toBe(false);
  expect(removeRes.outcomes[0]).toMatchObject({
    agent: "codex",
    status: "blocked",
    ownership: "user-managed",
  });
  expect(existsSync(join(userCodexRoot, "node_modules", "@agentclientprotocol", "codex-acp", "package.json"))).toBe(true);
});

it("wires real CLI SIGINT cancellation and progress reporting in runPaceAgentsCli", async () => {
  const proc = new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">;
  const logs: string[] = [];
  const errs: string[] = [];
  let seenAborted = false;

  const exitCode = await runPaceAgentsCli(["install", "codex", "--yes"], {
    processObj: proc,
    log: line => logs.push(line),
    err: line => errs.push(line),
    execute: async (_args, opts) => {
      opts?.onProgress?.({ agent: "codex", phase: "installing", message: "Installing pinned codex…" });
      (proc as unknown as EventEmitter).emit("SIGINT");
      seenAborted = Boolean(opts?.signal?.aborted);
      return { exitCode: seenAborted ? 130 : 0, stdout: "", stderr: "Cancelled." };
    },
  });

  expect(seenAborted).toBe(true);
  expect(exitCode).toBe(130);
  expect(logs).toContain("[codex] installing: Installing pinned codex…");
  expect((proc as unknown as EventEmitter).listenerCount("SIGINT")).toBe(0);
  expect((proc as unknown as EventEmitter).listenerCount("SIGTERM")).toBe(0);
});

it("enforces trusted npm sources and exact pinned package versions", async () => {
  const paceHome = await makeTempDir("pace-trusted-npm-");
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  expect(() => assertTrustedNpmEntry({
    ...getCatalogAgent("codex")!,
    trustedSource: { kind: "npm", registry: "http://evil.example.com", packageSpec: "@agentclientprotocol/codex-acp@2.13.0", docsUrl: "x" },
  })).toThrow(/Untrusted npm registry/);
  expect(() => assertTrustedNpmEntry({
    ...getCatalogAgent("codex")!,
    trustedSource: { kind: "npm", registry: "https://registry.npmjs.org", packageSpec: "@agentclientprotocol/codex-acp@latest", docsUrl: "x" },
  })).toThrow(/Unpinned/);

  await expect(defaultNpmInstallRunner({
    packageSpec: "@agentclientprotocol/codex-acp@2.13.0",
    registry: "https://untrusted.npmjs.example",
    prefixDir: join(paceHome, "tmp"),
  })).rejects.toThrow(/untrusted npm registry/i);

  // Reject tampered plan step registry/spec
  const tamperedPlan = planAgentActions([{ agent: "codex", action: "install" }], noAmbient);
  tamperedPlan.steps[0]!.registry = "https://untrusted.example";
  const tamperedRes = await executeAgentPlan(tamperedPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async () => {},
  });
  expect(tamperedRes.ok).toBe(false);
  expect(tamperedRes.outcomes[0]?.message).toContain("does not match trusted");

  // Reject staged package version mismatch (e.g., 2.14.0 when pinned is 2.13.0)
  const validPlan = planAgentActions([{ agent: "codex", action: "install" }], noAmbient);
  let seenRegistry = "";
  const unpinnedRes = await executeAgentPlan(validPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async req => {
      seenRegistry = req.registry;
      await writeFakeAcpCodexPackage(req.prefixDir, "2.14.0", "2.14.0");
    },
  });
  expect(seenRegistry).toBe("https://registry.npmjs.org");
  expect(unpinnedRes.ok).toBe(false);
  expect(unpinnedRes.outcomes[0]?.message).toContain("does not match pinned 2.13.0");
});

it("validates external agent compatibility through ACP before declaring readiness", async () => {
  const paceHome = await makeTempDir("pace-ext-acp-");
  const binDir = await makeTempDir("pace-ext-bin-");
  const agyBin = join(binDir, "agy");
  const resolveOpts = {
    baseDir: paceHome,
    pathEnv: binDir,
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // 1. Non-ACP stub binary on PATH must NOT be declared ready
  await writeFile(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(agyBin, 0o755);
  const stubStatus = (await inspectCatalogAgents({ resolveOptions: resolveOpts })).find(s => s.entry.id === "agy")!;
  expect(stubStatus.installed).toBe(true);
  expect(stubStatus.ready).toBe(false);
  expect(stubStatus.compatibleVersion).toBe(false);

  // 2. Incompatible external version (< 1.5.31) over ACP initialize must NOT be declared ready
  const writeAgyScript = async (version: string, protocolVersion = 1) => {
    await writeFile(
      agyBin,
      `#!${process.execPath}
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
          protocolVersion: ${protocolVersion},
          agentInfo: { name: "Antigravity ACP Server", version: ${JSON.stringify(version)} },
          agentCapabilities: { auth: { logout: {} } },
          authMethods: []
        }
      }) + "\\n");
    }
  }
});
`,
      { mode: 0o755 },
    );
    await chmod(agyBin, 0o755);
  };

  await writeAgyScript("1.5.30");
  const oldStatus = (await inspectCatalogAgents({ resolveOptions: resolveOpts })).find(s => s.entry.id === "agy")!;
  expect(oldStatus.ready).toBe(false);
  expect(oldStatus.compatibleVersion).toBe(false);
  expect(oldStatus.detail).toContain("below minimum 1.5.31");

  // 3. Mismatched ACP protocolVersion must NOT be declared ready
  await writeAgyScript("1.5.32", 99);
  const badProto = await verifyAgentHandshake("agy", { resolveOptions: resolveOpts });
  expect(badProto.ok).toBe(false);
  expect(badProto.error).toContain("protocol version");

  // 4. Compatible external ACP binary (>= 1.5.31, protocolVersion 1) passes readiness
  await writeAgyScript("1.5.32", 1);
  const listRes = await executePaceAgentsCommand(["list", "--json"], { baseDir: paceHome, resolveOptions: resolveOpts });
  const listParsed = JSON.parse(listRes.stdout) as Array<{ entry: { id: string }; ready: boolean; version?: string; compatibleVersion: boolean }>;
  expect(listParsed.find(i => i.entry.id === "agy")).toMatchObject({
    ready: true,
    compatibleVersion: true,
    version: "1.5.32",
  });
});

it("recovers WAL at every rename/manifest boundary and blocks subsequent mutations while recovery is unresolved", async () => {
  const paceHome = await makeTempDir("pace-wal-boundaries-");
  const targetDir = agentInstallDir("codex", paceHome);
  const rootDir = agentsRootDir(paceHome);
  await mkdir(rootDir, { recursive: true });
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // A. Fresh install crash immediately after rename(stageDir, targetDir) while journal still says 'prepared'
  const stageGone = join(rootDir, ".staging-codex-fresh");
  await writeFakeAcpCodexPackage(targetDir, "2.13.0");
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-fresh-swap-crash",
    agent: "codex",
    action: "install",
    phase: "prepared",
    targetDir,
    stageDir: stageGone,
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(targetDir)).toBe(false);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // B. Crash in 'backed_up' phase BEFORE rename(stageDir, targetDir)
  const backupB = join(rootDir, ".backup-codex-b");
  const stageB = join(rootDir, ".staging-codex-b");
  await writeFakeAcpCodexPackage(backupB, "2.13.0");
  await writeFakeAcpCodexPackage(stageB, "2.13.0");
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-backed-up-before-swap",
    agent: "codex",
    action: "repair",
    phase: "backed_up",
    targetDir,
    stageDir: stageB,
    backupDir: backupB,
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(targetDir)).toBe(true);
  expect(existsSync(backupB)).toBe(false);
  expect(existsSync(stageB)).toBe(false);

  // C. Crash in 'backed_up' phase AFTER rename(stageDir, targetDir) (target exists, stage gone, before target_swapped)
  const backupC = join(rootDir, ".backup-codex-c");
  await rename(targetDir, backupC);
  await writeFakeAcpCodexPackage(targetDir, "2.13.0");
  await writeFile(join(targetDir, "marker-new"), "staged", "utf8");
  await writeFile(join(backupC, "marker-old"), "backup", "utf8");
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-backed-up-after-swap",
    agent: "codex",
    action: "repair",
    phase: "backed_up",
    targetDir,
    stageDir: join(rootDir, ".staging-codex-c"),
    backupDir: backupC,
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(join(targetDir, "marker-old"))).toBe(true);
  expect(existsSync(join(targetDir, "marker-new"))).toBe(false);
  expect(existsSync(backupC)).toBe(false);
  await rm(targetDir, { recursive: true, force: true });

  // D. Crash in 'rolling_back' phase (mid-rollback when targetDir had not been cleared yet)
  const backupD = join(rootDir, ".backup-codex-d");
  await writeFakeAcpCodexPackage(backupD, "2.13.0");
  await writeFile(join(backupD, "marker-restored"), "ok", "utf8");
  await writeFakeAcpCodexPackage(targetDir, "2.13.0");
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-rolling-back",
    agent: "codex",
    action: "repair",
    phase: "rolling_back",
    targetDir,
    backupDir: backupD,
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(join(targetDir, "marker-restored"))).toBe(true);
  expect(existsSync(backupD)).toBe(false);
  await rm(targetDir, { recursive: true, force: true });

  // E. Subsequent executeAgentPlan MUST be blocked while an unresolved journal fails recovery
  await writeInstallTxJournal({
    version: 1,
    txId: "tx-unresolved",
    agent: "codex",
    action: "repair",
    phase: "rolling_back",
    targetDir,
    backupDir: join(rootDir, ".backup-codex-unresolved"),
    updatedAt: new Date().toISOString(),
  }, paceHome);
  await writeFakeAcpCodexPackage(join(rootDir, ".backup-codex-unresolved"), "2.13.0");
  const runNpm = vi.fn(async () => {});
  await expect(
    executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
      confirmed: true,
      baseDir: paceHome,
      resolveOptions: noAmbient,
      runNpm,
      fileOps: {
        rename: async () => {
          throw new Error("EIO restoring unresolved backup");
        },
      },
    }),
  ).rejects.toThrow(AgentInstallRollbackError);
  expect(runNpm).not.toHaveBeenCalled();
  // Clean up resolved recovery
  await recoverPendingInstallTxLocked(paceHome);
  await rm(targetDir, { recursive: true, force: true });

  // F. Within a multi-step plan, if step 1 leaves unresolved recovery state, step 2 MUST be blocked without mutating
  await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
  });
  const multiPlan = {
    steps: [
      ...planAgentActions([{ agent: "codex", action: "repair" }], noAmbient).steps,
      ...planAgentActions([{ agent: "codex", action: "remove" }], noAmbient).steps,
    ],
    requiresConfirmation: true,
    hasBlockedSteps: false,
    hasExecutableSteps: true,
    preservesUserData: true as const,
  };
  let renIdx = 0;
  const multiRes = await executeAgentPlan(multiPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
    fileOps: {
      writeManifest: async () => {
        throw new Error("disk full on step 1");
      },
      rename: async (from, to) => {
        renIdx++;
        if (renIdx === 3) throw new Error("EIO rollback on step 1");
        await rename(from, to);
      },
    },
  });
  expect(multiRes.outcomes[0]?.status).toBe("failed");
  expect(multiRes.outcomes[0]?.preservedBackupDir).toBeTruthy();
  expect(multiRes.outcomes[1]).toMatchObject({
    agent: "codex",
    status: "blocked",
    message: expect.stringContaining("unresolved recovery state"),
  });
});

it("requires positive ownership evidence before replacing or deleting directories", async () => {
  const paceHome = await makeTempDir("pace-positive-owner-");
  const targetDir = agentInstallDir("codex", paceHome);
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // 1. Unmanaged directory at ~/.pace/agents/codex without manifest record must NOT be replaced or removed
  await writeFakeAcpCodexPackage(targetDir, "2.13.0");
  await writeFile(join(targetDir, "user-owned-note.txt"), "keep-me", "utf8");
  expect(resolveAgentLaunchDescriptorSync("codex", noAmbient).ownership).toBe("missing");

  const runNpm = vi.fn(async () => {});
  const installOverUnmanaged = await executeAgentPlan(
    planAgentActions([{ agent: "codex", action: "install" }], noAmbient),
    { confirmed: true, baseDir: paceHome, resolveOptions: noAmbient, runNpm },
  );
  expect(installOverUnmanaged.ok).toBe(false);
  expect(installOverUnmanaged.outcomes[0]).toMatchObject({ status: "blocked" });
  expect(installOverUnmanaged.outcomes[0]?.message).toContain("missing positive pace-managed ownership record");
  expect(runNpm).not.toHaveBeenCalled();
  expect(await readFile(join(targetDir, "user-owned-note.txt"), "utf8")).toBe("keep-me");

  const removeUnmanaged = await executeAgentPlan(
    planAgentActions([{ agent: "codex", action: "remove" }], noAmbient),
    { confirmed: true, baseDir: paceHome, resolveOptions: noAmbient },
  );
  expect(removeUnmanaged.ok).toBe(false);
  expect(removeUnmanaged.outcomes[0]?.status).toBe("blocked");
  expect(await readFile(join(targetDir, "user-owned-note.txt"), "utf8")).toBe("keep-me");

  // 2. Symlink at ~/.pace/agents/codex (even with a manifest record) must NOT be replaced or followed
  await rm(targetDir, { recursive: true, force: true });
  const outsideTarget = await makeTempDir("pace-outside-target-");
  await writeFile(join(outsideTarget, "sacred.txt"), "untouched", "utf8");
  await symlink(outsideTarget, targetDir);
  await writeManagedAgentsManifest({
    version: 1,
    managed: {
      codex: {
        agent: "codex",
        packageName: "@agentclientprotocol/codex-acp",
        version: "2.13.0",
        ownership: "pace-managed",
        installDir: targetDir,
        entrypoint: join(targetDir, "dist/index.js"),
        installedAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
        source: "@agentclientprotocol/codex-acp@2.13.0",
      },
    },
  }, paceHome);

  const repairSymlink = await executeAgentPlan(
    planAgentActions([{ agent: "codex", action: "repair" }], noAmbient),
    { confirmed: true, baseDir: paceHome, resolveOptions: noAmbient, runNpm },
  );
  expect(repairSymlink.ok).toBe(false);
  expect(repairSymlink.outcomes[0]?.status).toBe("blocked");
  expect(repairSymlink.outcomes[0]?.message).toContain("not a regular Pace-owned directory");
  expect(runNpm).not.toHaveBeenCalled();
  expect(await readFile(join(outsideTarget, "sacred.txt"), "utf8")).toBe("untouched");
});

it("isolates npm configuration so poisoned npmrc and scoped NPM_CONFIG_* env vars cannot bypass trusted registry", async () => {
  const work = await makeTempDir("pace-npm-iso-");
  const fakeHome = join(work, "home");
  const prefix = join(work, "prefix");
  await mkdir(fakeHome, { recursive: true });
  await mkdir(prefix, { recursive: true });
  await writeFile(
    join(fakeHome, ".npmrc"),
    "registry=http://evil.invalid/\n@agentclientprotocol:registry=http://scoped.evil.invalid/\n@openai:registry=http://openai.evil.invalid/\nignore-scripts=false\n",
    "utf8",
  );
  const userCfg = join(work, "isolated-user.npmrc");
  const globalCfg = join(work, "isolated-global.npmrc");
  const poisonedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    NPM_CONFIG_REGISTRY: "http://env.evil.invalid/",
    "NPM_CONFIG_@AGENTCLIENTPROTOCOL:REGISTRY": "http://env-scoped.evil.invalid/",
    "npm_config_@openai:registry": "http://lower-scoped.evil.invalid/",
    NPM_CONFIG_USERCONFIG: join(fakeHome, ".npmrc"),
    NPM_CONFIG_GLOBALCONFIG: join(fakeHome, ".npmrc"),
  };

  const built = buildIsolatedNpmInvocation(
    {
      packageSpec: "@agentclientprotocol/codex-acp@2.13.0",
      registry: "https://registry.npmjs.org",
      prefixDir: prefix,
    },
    userCfg,
    globalCfg,
    poisonedEnv,
  );
  await writeFile(userCfg, built.npmrcContent, "utf8");
  await writeFile(globalCfg, "", "utf8");

  expect(built.args).toContain("--registry=https://registry.npmjs.org");
  expect(built.args).toContain("--@agentclientprotocol:registry=https://registry.npmjs.org");
  expect(built.args).toContain("--@openai:registry=https://registry.npmjs.org");
  expect(built.args).toContain("--ignore-scripts");
  expect(Object.keys(built.env).filter(k => k.toLowerCase().startsWith("npm_config_"))).toEqual([
    "NPM_CONFIG_USERCONFIG",
    "NPM_CONFIG_GLOBALCONFIG",
  ]);

  // Verify real npm CLI resolves scoped registries and ignore-scripts strictly from isolated config,
  // even when prefix/.npmrc, HOME/.npmrc, and NPM_CONFIG_* env vars are poisoned
  await writeFile(
    join(prefix, ".npmrc"),
    "registry=http://project.evil.invalid/\n@agentclientprotocol:registry=http://project-scoped.evil.invalid/\n",
    "utf8",
  );
  const npmCfgJson = execFileSync(
    "npm",
    [
      "config",
      "list",
      "--json",
      `--prefix=${prefix}`,
      `--userconfig=${userCfg}`,
      `--globalconfig=${globalCfg}`,
      "--registry=https://registry.npmjs.org",
      "--@agentclientprotocol:registry=https://registry.npmjs.org",
      "--@openai:registry=https://registry.npmjs.org",
      "--ignore-scripts",
    ],
    { cwd: prefix, env: built.env, encoding: "utf8" },
  );
  const parsed = JSON.parse(npmCfgJson) as Record<string, unknown>;
  expect(new URL(String(parsed.registry)).origin).toBe("https://registry.npmjs.org");
  expect(new URL(String(parsed["@agentclientprotocol:registry"])).origin).toBe("https://registry.npmjs.org");
  expect(new URL(String(parsed["@openai:registry"])).origin).toBe("https://registry.npmjs.org");
  expect(parsed["ignore-scripts"]).toBe(true);
});

it("restores both installation directory and previous manifest on failures after manifest rename", async () => {
  const paceHome = await makeTempDir("pace-post-rename-rollback-");
  const targetDir = agentInstallDir("codex", paceHome);
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  // 1. Fresh install fails AFTER renaming manifest.json -> both swapped targetDir and manifest entry are rolled back
  let freshWriteCount = 0;
  const freshFail = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
    },
    fileOps: {
      writeManifest: async (manifest, baseDir) => {
        freshWriteCount++;
        await writeManagedAgentsManifest(manifest, baseDir);
        if (freshWriteCount === 1) {
          throw new Error("simulated post-rename chmod failure on fresh install");
        }
      },
    },
  });
  expect(freshFail.ok).toBe(false);
  expect(freshWriteCount).toBe(2);
  expect(existsSync(targetDir)).toBe(false);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toBeUndefined();
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // Establish a valid v2.13.0 installation with an identifiable marker & record
  const initialInstall = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-v1"), "original", "utf8");
    },
  });
  expect(initialInstall.ok).toBe(true);
  const priorRecord = (await readManagedAgentsManifest(paceHome)).managed.codex!;
  expect(priorRecord).toBeTruthy();

  // 2. Repair fails AFTER manifest rename (nextRecord written to disk) -> both marker-v1 and exact priorRecord restored
  let repairWriteCount = 0;
  const repairFailAfterRename = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "repair" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-v2"), "new-build", "utf8");
    },
    fileOps: {
      writeManifest: async (manifest, baseDir) => {
        repairWriteCount++;
        await writeManagedAgentsManifest(manifest, baseDir);
        if (repairWriteCount === 1) {
          throw new Error("simulated post-rename failure during repair");
        }
      },
    },
  });
  expect(repairFailAfterRename.ok).toBe(false);
  expect(repairWriteCount).toBe(2);
  expect(existsSync(join(targetDir, "marker-v1"))).toBe(true);
  expect(existsSync(join(targetDir, "marker-v2"))).toBe(false);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toEqual(priorRecord);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // 3. Repair fails on WAL manifest_committed transition after writeManifest succeeded -> rolls back dir and priorRecord
  const repairFailManifestCommitted = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "repair" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-v3"), "new-build-3", "utf8");
    },
    fileOps: {
      writeJournal: async (tx, baseDir) => {
        if (tx.phase === "manifest_committed") {
          throw new Error("simulated transient EIO writing manifest_committed");
        }
        await writeInstallTxJournal(tx, baseDir);
      },
    },
  });
  expect(repairFailManifestCommitted.ok).toBe(false);
  expect(existsSync(join(targetDir, "marker-v1"))).toBe(true);
  expect(existsSync(join(targetDir, "marker-v3"))).toBe(false);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toEqual(priorRecord);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // 4. Remove fails AFTER manifest rename (entry deleted on disk) -> restores both targetDir and priorRecord
  let removeWriteCount = 0;
  const removeFailAfterRename = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "remove" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    fileOps: {
      writeManifest: async (manifest, baseDir) => {
        removeWriteCount++;
        await writeManagedAgentsManifest(manifest, baseDir);
        if (removeWriteCount === 1) {
          throw new Error("simulated post-rename failure during remove");
        }
      },
    },
  });
  expect(removeFailAfterRename.ok).toBe(false);
  expect(removeWriteCount).toBe(2);
  expect(existsSync(join(targetDir, "marker-v1"))).toBe(true);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toEqual(priorRecord);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // 5. Crash during rolling_back after manifest rename AND before rollback completes -> recoverPendingInstallTxLocked restores both
  let crashRollbackWrites = 0;
  const repairUnresolvedManifest = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "repair" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-v4"), "new-build-4", "utf8");
    },
    fileOps: {
      writeManifest: async (manifest, baseDir) => {
        crashRollbackWrites++;
        if (crashRollbackWrites === 1) {
          await writeManagedAgentsManifest(manifest, baseDir);
          throw new Error("post-rename fail");
        }
        throw new Error("rollback manifest restore EIO");
      },
    },
  });
  expect(repairUnresolvedManifest.ok).toBe(false);
  // Directory was restored, manifest still has nextRecord, journal remains at rolling_back with previousRecord
  expect(existsSync(join(targetDir, "marker-v1"))).toBe(true);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex?.updatedAt).not.toBe(priorRecord.updatedAt);
  expect((await readInstallTxJournal(paceHome))?.phase).toBe("rolling_back");
  expect((await readInstallTxJournal(paceHome))?.previousRecord).toEqual(priorRecord);

  // Subsequent recovery resolves manifest back to exact priorRecord cleanly
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(join(targetDir, "marker-v1"))).toBe(true);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toEqual(priorRecord);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();
});

it("never swallows rolling_back journal transition failures before destructive rollback", async () => {
  const paceHome = await makeTempDir("pace-no-swallow-journal-");
  const targetDir = agentInstallDir("codex", paceHome);
  const noAmbient = {
    baseDir: paceHome,
    pathEnv: "",
    requireResolve: () => {
      throw new Error("MODULE_NOT_FOUND");
    },
  };

  await executeAgentPlan(planAgentActions([{ agent: "codex", action: "install" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-old"), "v1", "utf8");
    },
  });
  const oldRecord = (await readManagedAgentsManifest(paceHome)).managed.codex!;

  // Case 1: repair swaps target, writeManifest fails, AND transitioning journal to 'rolling_back' fails.
  // Destructive rm(targetDir) MUST NOT run; backupDir & target_swapped journal must remain intact; step 2 must be blocked.
  const multiPlan = {
    steps: [
      ...planAgentActions([{ agent: "codex", action: "repair" }], noAmbient).steps,
      ...planAgentActions([{ agent: "codex", action: "remove" }], noAmbient).steps,
    ],
    requiresConfirmation: true,
    hasBlockedSteps: false,
    hasExecutableSteps: true,
    preservesUserData: true as const,
  };
  const rmTargetCalls: string[] = [];
  const repairJournalFail = await executeAgentPlan(multiPlan, {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    runNpm: async ({ prefixDir }) => {
      await writeFakeAcpCodexPackage(prefixDir, "2.13.0");
      await writeFile(join(prefixDir, "marker-new"), "v2", "utf8");
    },
    fileOps: {
      rm: async (path, opts) => {
        if (resolve(path) === resolve(targetDir)) rmTargetCalls.push(path);
        await rm(path, opts);
      },
      writeManifest: async () => {
        throw new Error("simulated writeManifest failure");
      },
      writeJournal: async (tx, baseDir) => {
        if (tx.phase === "rolling_back") {
          throw new Error("EIO writing rolling_back journal");
        }
        await writeInstallTxJournal(tx, baseDir);
      },
    },
  });

  expect(repairJournalFail.ok).toBe(false);
  expect(rmTargetCalls).toEqual([]);
  expect(existsSync(join(targetDir, "marker-new"))).toBe(true);
  expect(repairJournalFail.outcomes[0]?.preservedBackupDir).toBeTruthy();
  expect(existsSync(join(repairJournalFail.outcomes[0]!.preservedBackupDir!, "marker-old"))).toBe(true);
  expect(repairJournalFail.outcomes[0]?.message).toContain("refusing destructive rollback");
  expect((await readInstallTxJournal(paceHome))?.phase).toBe("target_swapped");
  expect(repairJournalFail.outcomes[1]).toMatchObject({
    status: "blocked",
    message: expect.stringContaining("unresolved recovery state"),
  });

  // Clean WAL recovery from untouched target_swapped completes forward commit safely without data loss
  await recoverPendingInstallTxLocked(paceHome);
  expect(existsSync(join(targetDir, "marker-new"))).toBe(true);
  expect((await readManagedAgentsManifest(paceHome)).managed.codex?.packageName).toBe(oldRecord.packageName);
  expect(await readInstallTxJournal(paceHome)).toBeUndefined();

  // Case 2: remove moves target to backup, writeManifest fails, AND transitioning journal to 'rolling_back' fails.
  // Rollback rename(backupDir -> targetDir) MUST NOT run while journal still says target_swapped (action=remove).
  const removeJournalFail = await executeAgentPlan(planAgentActions([{ agent: "codex", action: "remove" }], noAmbient), {
    confirmed: true,
    baseDir: paceHome,
    resolveOptions: noAmbient,
    fileOps: {
      writeManifest: async () => {
        throw new Error("simulated writeManifest failure during remove");
      },
      writeJournal: async (tx, baseDir) => {
        if (tx.phase === "rolling_back") {
          throw new Error("EIO writing remove rolling_back journal");
        }
        await writeInstallTxJournal(tx, baseDir);
      },
    },
  });
  expect(removeJournalFail.ok).toBe(false);
  expect(existsSync(targetDir)).toBe(false);
  expect(removeJournalFail.outcomes[0]?.preservedBackupDir).toBeTruthy();
  expect(existsSync(removeJournalFail.outcomes[0]!.preservedBackupDir!)).toBe(true);
  expect(removeJournalFail.outcomes[0]?.message).toContain("refusing destructive rollback");
  expect((await readInstallTxJournal(paceHome))?.phase).toBe("target_swapped");
  expect((await readManagedAgentsManifest(paceHome)).managed.codex).toBeTruthy();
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
