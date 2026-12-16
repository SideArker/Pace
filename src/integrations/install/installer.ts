import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, type AuthMethod } from "@agentclientprotocol/sdk/unstable";
import { acquireProcessLock } from "../../core/process-lock.js";
import type { AgentAuthMethod } from "../../shared/acp-contracts.js";
import {
  AGENT_CATALOG,
  getCatalogAgent,
  isPlatformCompatible,
  isSelectableAgentId,
  isVersionCompatible,
  type AgentCatalogEntry,
  type AgentInstallOwnership,
  type CatalogAgentId,
  type SelectableAgentId,
} from "../../shared/agent-catalog.js";
import { isRecord } from "../../shared/config.js";
import { reserveAcpWorker, spawnAcpFromDescriptor, stopAcp, type AcpProcessFactory } from "../acp-process.js";
import {
  resolveAgentLaunchDescriptorSync,
  resolveBinaryOnPath,
  resolvePackageDescriptorInDir,
  type AgentLaunchDescriptor,
  type DescriptorResolveOptions,
} from "./descriptors.js";
import {
  agentInstallDir,
  agentsRootDir,
  readManagedAgentsManifest,
  writeManagedAgentsManifest,
} from "./manifest.js";

export type AgentPlanAction = "install" | "update" | "repair" | "remove";

export type AgentInstallPlanStepAction =
  | "install"
  | "update"
  | "repair"
  | "remove"
  | "reuse-user-managed"
  | "manual-external"
  | "unsupported"
  | "noop";

export type AgentInstallPlanStep = {
  agent: string;
  catalogEntry?: AgentCatalogEntry;
  requestedAction: AgentPlanAction;
  action: AgentInstallPlanStepAction;
  ownership: AgentInstallOwnership;
  targetDir?: string;
  packageSpec?: string;
  fromVersion?: string;
  toVersion?: string;
  operations: string[];
  blockedReason?: string;
  guidance?: string;
};

export type AgentInstallPlan = {
  steps: AgentInstallPlanStep[];
  requiresConfirmation: boolean;
  hasBlockedSteps: boolean;
  hasExecutableSteps: boolean;
  preservesUserData: true;
};

export type AgentInstallProgress = {
  agent: string;
  phase: "inspecting" | "installing" | "verifying" | "promoting" | "removing" | "completed" | "failed" | "cancelled";
  message: string;
};

export type HandshakeVerificationResult = {
  ok: boolean;
  agent: SelectableAgentId;
  ownership: AgentInstallOwnership;
  version?: string;
  compatibleVersion: boolean;
  authMethods: AgentAuthMethod[];
  error?: string;
};

export type CatalogAgentStatus = {
  entry: AgentCatalogEntry;
  installed: boolean;
  ownership: AgentInstallOwnership;
  compatiblePlatform: boolean;
  compatibleVersion: boolean;
  version?: string;
  descriptor?: AgentLaunchDescriptor;
  handshake?: HandshakeVerificationResult;
  detail: string;
};

export type NpmInstallRequest = {
  packageSpec: string;
  prefixDir: string;
  signal?: AbortSignal;
  onOutput?: (line: string) => void;
};

export type NpmInstallRunner = (request: NpmInstallRequest) => Promise<void>;
export type HandshakeVerifier = (
  agent: SelectableAgentId,
  options: { cwd?: string; baseDir?: string; descriptor?: AgentLaunchDescriptor; signal?: AbortSignal },
) => Promise<HandshakeVerificationResult>;

export type AgentStepOutcome = {
  agent: string;
  action: AgentInstallPlanStepAction;
  status: "completed" | "skipped" | "blocked" | "failed" | "cancelled";
  ownership: AgentInstallOwnership;
  version?: string;
  message: string;
};

export type AgentPlanExecutionResult = {
  ok: boolean;
  cancelled: boolean;
  outcomes: AgentStepOutcome[];
};

function normalizeHandshakeAuthMethods(raw: readonly AuthMethod[] | undefined): AgentAuthMethod[] {
  return (raw ?? []).map(method => {
    const terminal = "type" in method && method.type === "terminal";
    return {
      id: method.id,
      name: method.name,
      ...(method.description ? { description: method.description } : {}),
      type: terminal ? "terminal" : "agent",
      ...(terminal && Array.isArray(method.args) ? { args: [...method.args] } : {}),
      ...(terminal && isRecord(method.env)
        ? { env: Object.fromEntries(Object.entries(method.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")) }
        : {}),
    };
  });
}

function resolveNpmExecutable(pathEnv: string = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform): string {
  const sibling = join(dirname(process.execPath), platform === "win32" ? "npm.cmd" : "npm");
  if (existsSync(sibling)) return sibling;
  const onPath = resolveBinaryOnPath("npm", pathEnv, platform);
  if (onPath) return onPath;
  throw new Error("npm executable was not found on PATH; cannot install optional agent package.");
}

export async function defaultNpmInstallRunner(request: NpmInstallRequest): Promise<void> {
  if (request.signal?.aborted) throw new Error("Agent installation cancelled");
  await mkdir(request.prefixDir, { recursive: true, mode: 0o700 });
  const npmExe = resolveNpmExecutable();
  const child = spawn(
    npmExe,
    ["install", "--prefix", request.prefixDir, "--no-save", "--no-audit", "--no-fund", "--loglevel=error", request.packageSpec],
    {
      cwd: request.prefixDir,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
    },
  );
  let stderr = "";
  let stdout = "";
  child.stdout?.on("data", chunk => {
    const text = chunk.toString();
    stdout += text;
    for (const line of text.split(/\r?\n/)) if (line.trim()) request.onOutput?.(line.trim());
  });
  child.stderr?.on("data", chunk => {
    const text = chunk.toString();
    stderr += text;
    for (const line of text.split(/\r?\n/)) if (line.trim()) request.onOutput?.(line.trim());
  });

  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (child.pid && process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
        }
      }, 800).unref();
    } else if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, sig) => {
        if (aborted || request.signal?.aborted) reject(new Error("Agent installation cancelled"));
        else if (code === 0) resolve();
        else reject(new Error(`npm install failed (${code ?? sig ?? "unknown"}): ${(stderr || stdout).trim().slice(0, 600)}`));
      });
    });
  } finally {
    request.signal?.removeEventListener("abort", onAbort);
  }
}

export async function verifyAgentHandshake(
  agent: SelectableAgentId,
  options: {
    cwd?: string;
    baseDir?: string;
    descriptor?: AgentLaunchDescriptor;
    resolveOptions?: DescriptorResolveOptions;
    processFactory?: AcpProcessFactory;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<HandshakeVerificationResult> {
  const cwd = options.cwd ?? process.cwd();
  const entry = getCatalogAgent(agent);
  const descriptor = options.descriptor ?? resolveAgentLaunchDescriptorSync(agent, { baseDir: options.baseDir, ...options.resolveOptions });
  if (!descriptor.compatiblePlatform) {
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      compatibleVersion: false,
      authMethods: [],
      error: descriptor.reason ?? `${agent} is unsupported on this platform.`,
    };
  }
  if (!descriptor.installed && !options.processFactory) {
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      compatibleVersion: false,
      authMethods: [],
      error: descriptor.reason ?? `${agent} ACP adapter is not installed.`,
    };
  }
  if (options.signal?.aborted) {
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      compatibleVersion: descriptor.compatibleVersion,
      authMethods: [],
      error: "ACP handshake verification cancelled",
    };
  }

  const release = reserveAcpWorker();
  let child;
  try {
    child = options.processFactory
      ? options.processFactory(agent, cwd)
      : spawnAcpFromDescriptor(descriptor, cwd, process.env, descriptor.sessionArgs ?? []);
  } catch (error) {
    release();
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      compatibleVersion: false,
      authMethods: [],
      error: String(error),
    };
  }

  child.stderr?.resume();
  const connection = client({ name: "pace-agent-verifier" }).connect(ndJsonStream(
    Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
  ));

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${agent} ACP handshake timed out`)), options.timeoutMs ?? 15_000);
  });
  let onAbort: (() => void) | undefined;
  const aborted = options.signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error(`${agent} ACP handshake cancelled`));
        options.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, sig) => reject(new Error(`${agent} ACP process exited (${code ?? sig ?? "unknown"})`)));
  });
  void exited.catch(() => {});
  void aborted?.catch(() => {});

  try {
    const init = await Promise.race(
      aborted
        ? [connection.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              auth: { terminal: true },
              elicitation: { form: {}, url: {} },
            },
          }), timeout, exited, aborted]
        : [connection.agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              auth: { terminal: true },
              elicitation: { form: {}, url: {} },
            },
          }), timeout, exited],
    );
    const version = init.agentInfo?.version || descriptor.packageVersion;
    const compatibleVersion = isVersionCompatible(version, entry?.minVersion) && descriptor.compatibleVersion;
    const authMethods = normalizeHandshakeAuthMethods(init.authMethods);
    return {
      ok: compatibleVersion,
      agent,
      ownership: descriptor.ownership,
      ...(version ? { version } : {}),
      compatibleVersion,
      authMethods,
      ...(!compatibleVersion ? { error: `${entry?.name ?? agent} version ${version ?? "unknown"} is below minimum ${entry?.minVersion}.` } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      ...(descriptor.packageVersion ? { version: descriptor.packageVersion } : {}),
      compatibleVersion: false,
      authMethods: [],
      error: String(error),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
    connection.close();
    try { await stopAcp(child, true); } finally { release(); }
  }
}

export function planAgentActions(
  requests: readonly { agent: string; action: AgentPlanAction }[],
  options: DescriptorResolveOptions = {},
): AgentInstallPlan {
  const steps: AgentInstallPlanStep[] = [];
  for (const req of requests) {
    const entry = getCatalogAgent(req.agent);
    if (!entry || !entry.verified || !entry.selectable || !isSelectableAgentId(req.agent)) {
      steps.push({
        agent: req.agent,
        ...(entry ? { catalogEntry: entry } : {}),
        requestedAction: req.action,
        action: "unsupported",
        ownership: "missing",
        operations: [`Skip ${req.agent}: not verified for installation`],
        blockedReason: entry?.trustedSource.kind === "unverified"
          ? entry.trustedSource.note
          : `Agent '${req.agent}' is not in the verified Pace catalog.`,
        ...(entry ? { guidance: entry.installGuidance } : {}),
      });
      continue;
    }

    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    if (!isPlatformCompatible(entry, platform, arch)) {
      steps.push({
        agent: req.agent,
        catalogEntry: entry,
        requestedAction: req.action,
        action: "unsupported",
        ownership: "missing",
        operations: [`Platform check failed on ${platform}/${arch}`],
        blockedReason: `${entry.name} is not supported on ${platform}/${arch}.`,
      });
      continue;
    }

    const descriptor = resolveAgentLaunchDescriptorSync(req.agent, options);
    const managedDir = agentInstallDir(req.agent, options.baseDir);

    if (entry.installMethod === "external") {
      if (req.action === "install" && descriptor.installed) {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "reuse-user-managed",
          ownership: "user-managed",
          operations: [
            `Inspect user-managed ${entry.name} at ${descriptor.executable}`,
            "Verify ACP initialize handshake (no ownership takeover)",
          ],
          guidance: entry.authGuidance,
        });
      } else if (req.action === "install") {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "manual-external",
          ownership: "missing",
          operations: [`Report manual installation instructions for ${entry.name}`],
          blockedReason: `${entry.name} is an external user-managed CLI and cannot be auto-installed by Pace.`,
          guidance: entry.installGuidance,
        });
      } else {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "unsupported",
          ownership: descriptor.ownership,
          operations: [`Refuse ${req.action} on external ${entry.name}`],
          blockedReason: `${entry.name} is user-managed externally; Pace does not update, repair, or remove it.`,
          guidance: entry.installGuidance,
        });
      }
      continue;
    }

    // Pace-manageable npm agent (`codex`)
    const packageSpec = entry.trustedSource.kind === "npm" ? entry.trustedSource.packageSpec : undefined;
    if (descriptor.ownership === "user-managed") {
      if (req.action === "install") {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "reuse-user-managed",
          ownership: "user-managed",
          ...(descriptor.packageVersion ? { fromVersion: descriptor.packageVersion } : {}),
          operations: [
            `Reuse existing user-managed ${entry.name} (${descriptor.packageVersion ?? "external"}) without taking ownership`,
            "Verify ACP initialize handshake",
          ],
        });
      } else {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "unsupported",
          ownership: "user-managed",
          ...(descriptor.packageVersion ? { fromVersion: descriptor.packageVersion } : {}),
          operations: [`Refuse ${req.action} on user-managed ${entry.name}`],
          blockedReason: `${entry.name} is user-managed; Pace only updates, repairs, or removes Pace-managed installations.`,
        });
      }
      continue;
    }

    if (req.action === "remove") {
      if (descriptor.ownership === "missing" && !existsSync(managedDir)) {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "noop",
          ownership: "missing",
          operations: [`${entry.name} has no Pace-managed installation to remove`],
        });
      } else {
        steps.push({
          agent: req.agent,
          catalogEntry: entry,
          requestedAction: req.action,
          action: "remove",
          ownership: "pace-managed",
          targetDir: managedDir,
          ...(descriptor.packageVersion ? { fromVersion: descriptor.packageVersion } : {}),
          operations: [
            `Remove Pace-managed ${entry.name} from ${managedDir}`,
            "Preserve saved Pace sessions, config, and existing agent credentials",
          ],
        });
      }
      continue;
    }

    if (
      req.action === "install" &&
      descriptor.ownership === "pace-managed" &&
      descriptor.installed &&
      descriptor.compatibleVersion &&
      descriptor.packageVersion === entry.pinnedVersion
    ) {
      steps.push({
        agent: req.agent,
        catalogEntry: entry,
        requestedAction: req.action,
        action: "noop",
        ownership: "pace-managed",
        targetDir: managedDir,
        fromVersion: descriptor.packageVersion,
        toVersion: entry.pinnedVersion,
        operations: [
          `Pace-managed ${entry.name} (${descriptor.packageVersion}) is already installed`,
          "Verify ACP initialize handshake",
        ],
      });
      continue;
    }

    steps.push({
      agent: req.agent,
      catalogEntry: entry,
      requestedAction: req.action,
      action: req.action,
      ownership: descriptor.ownership,
      targetDir: managedDir,
      ...(packageSpec ? { packageSpec } : {}),
      ...(descriptor.packageVersion ? { fromVersion: descriptor.packageVersion } : {}),
      ...(entry.pinnedVersion ? { toVersion: entry.pinnedVersion } : {}),
      operations: [
        `Inspect existing installation (${descriptor.ownership})`,
        `${req.action === "install" ? "Install" : req.action === "update" ? "Update" : "Repair"} ${packageSpec ?? entry.name} in ${managedDir}`,
        "Verify ACP initialize handshake before activating",
      ],
    });
  }

  return {
    steps,
    requiresConfirmation: true,
    hasBlockedSteps: steps.some(s => Boolean(s.blockedReason)),
    hasExecutableSteps: steps.some(s => ["install", "update", "repair", "remove", "reuse-user-managed", "noop"].includes(s.action)),
    preservesUserData: true,
  };
}

export async function executeAgentPlan(
  plan: AgentInstallPlan,
  options: {
    confirmed: boolean;
    baseDir?: string;
    cwd?: string;
    signal?: AbortSignal;
    onProgress?: (event: AgentInstallProgress) => void;
    runNpm?: NpmInstallRunner;
    verifyHandshake?: HandshakeVerifier;
    resolveOptions?: DescriptorResolveOptions;
  },
): Promise<AgentPlanExecutionResult> {
  if (!options.confirmed) {
    throw new Error("Installation plan must be confirmed before execution.");
  }
  const root = agentsRootDir(options.baseDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = await acquireProcessLock(join(root, ".install.lock"), true);
  const runNpm = options.runNpm ?? defaultNpmInstallRunner;
  const verify = options.verifyHandshake ?? ((agent, opts) => verifyAgentHandshake(agent, { ...opts, resolveOptions: options.resolveOptions }));
  const outcomes: AgentStepOutcome[] = [];
  let cancelled = Boolean(options.signal?.aborted);

  try {
    for (const step of plan.steps) {
      if (options.signal?.aborted) {
        cancelled = true;
        outcomes.push({
          agent: step.agent,
          action: step.action,
          status: "cancelled",
          ownership: step.ownership,
          message: "Cancelled before starting step.",
        });
        continue;
      }

      if (step.action === "unsupported" || step.action === "manual-external") {
        outcomes.push({
          agent: step.agent,
          action: step.action,
          status: "blocked",
          ownership: step.ownership,
          message: step.blockedReason ?? "Blocked",
        });
        continue;
      }

      if (!isSelectableAgentId(step.agent)) {
        outcomes.push({
          agent: step.agent,
          action: step.action,
          status: "blocked",
          ownership: "missing",
          message: `Unverified agent ${step.agent}`,
        });
        continue;
      }
      const agent = step.agent;

      if (step.action === "reuse-user-managed" || step.action === "noop") {
        options.onProgress?.({ agent, phase: "verifying", message: `Verifying ${agent} ACP handshake…` });
        const check = await verify(agent, { cwd: options.cwd, baseDir: options.baseDir, signal: options.signal });
        if (options.signal?.aborted) {
          cancelled = true;
          outcomes.push({ agent, action: step.action, status: "cancelled", ownership: step.ownership, message: "Verification cancelled." });
        } else if (!check.ok) {
          options.onProgress?.({ agent, phase: "failed", message: check.error ?? "ACP handshake failed" });
          outcomes.push({
            agent,
            action: step.action,
            status: "failed",
            ownership: step.ownership,
            ...(check.version ? { version: check.version } : {}),
            message: check.error ?? "ACP handshake verification failed.",
          });
        } else {
          options.onProgress?.({ agent, phase: "completed", message: `Verified ${agent} (${check.version ?? "ACP ready"})` });
          outcomes.push({
            agent,
            action: step.action,
            status: "completed",
            ownership: step.ownership,
            ...(check.version ? { version: check.version } : {}),
            message: `${step.ownership === "user-managed" ? "Reused user-managed" : "Verified"} ${agent}${check.version ? ` (${check.version})` : ""}.`,
          });
        }
        continue;
      }

      if (step.action === "remove") {
        const targetDir = step.targetDir ?? agentInstallDir(agent, options.baseDir);
        const manifest = await readManagedAgentsManifest(options.baseDir);
        const existingDescriptor = resolveAgentLaunchDescriptorSync(agent, { baseDir: options.baseDir, ...options.resolveOptions });
        if (existingDescriptor.ownership === "user-managed") {
          outcomes.push({
            agent,
            action: "unsupported",
            status: "blocked",
            ownership: "user-managed",
            message: `${agent} is user-managed; refusing to remove.`,
          });
          continue;
        }
        options.onProgress?.({ agent, phase: "removing", message: `Removing Pace-managed ${agent}…` });
        await rm(targetDir, { recursive: true, force: true });
        delete manifest.managed[agent];
        await writeManagedAgentsManifest(manifest, options.baseDir);
        options.onProgress?.({ agent, phase: "completed", message: `Removed Pace-managed ${agent}; sessions and credentials preserved.` });
        outcomes.push({
          agent,
          action: "remove",
          status: "completed",
          ownership: "missing",
          message: `Removed Pace-managed ${agent} (sessions, config, and credentials preserved).`,
        });
        continue;
      }

      // install / update / repair into isolated staging dir, verify ACP handshake, then promote atomically
      const entry = step.catalogEntry ?? getCatalogAgent(agent)!;
      const targetDir = step.targetDir ?? agentInstallDir(agent, options.baseDir);
      const packageSpec = step.packageSpec ?? (entry.trustedSource.kind === "npm" ? entry.trustedSource.packageSpec : undefined);
      if (!packageSpec || !entry.packageName) {
        outcomes.push({ agent, action: step.action, status: "failed", ownership: step.ownership, message: "Missing npm package specification." });
        continue;
      }

      const stageDir = join(root, `.staging-${agent}-${randomUUID()}`);
      const backupDir = join(root, `.backup-${agent}-${randomUUID()}`);
      let backedUp = false;

      try {
        options.onProgress?.({ agent, phase: "installing", message: `Installing ${packageSpec}…` });
        await runNpm({
          packageSpec,
          prefixDir: stageDir,
          signal: options.signal,
          onOutput: line => options.onProgress?.({ agent, phase: "installing", message: line }),
        });
        if (options.signal?.aborted) throw new Error("Agent installation cancelled");

        const stagedDescriptor = resolvePackageDescriptorInDir(agent, stageDir, "pace-managed", {
          platform: options.resolveOptions?.platform,
          arch: options.resolveOptions?.arch,
          execPath: options.resolveOptions?.execPath,
        });
        if (!stagedDescriptor.installed || !stagedDescriptor.compatibleVersion) {
          throw new Error(stagedDescriptor.reason ?? `Staged ${packageSpec} failed package validation.`);
        }

        options.onProgress?.({ agent, phase: "verifying", message: `Verifying ${agent} ACP handshake…` });
        const check = await verify(agent, {
          cwd: options.cwd,
          baseDir: options.baseDir,
          descriptor: stagedDescriptor,
          signal: options.signal,
        });
        if (!check.ok) {
          throw new Error(check.error ?? `${agent} ACP handshake verification failed.`);
        }

        options.onProgress?.({ agent, phase: "promoting", message: `Activating Pace-managed ${agent}…` });
        if (existsSync(targetDir)) {
          await rename(targetDir, backupDir);
          backedUp = true;
        }
        await rename(stageDir, targetDir);

        const promotedDescriptor = resolvePackageDescriptorInDir(agent, targetDir, "pace-managed", {
          platform: options.resolveOptions?.platform,
          arch: options.resolveOptions?.arch,
          execPath: options.resolveOptions?.execPath,
        });
        const now = new Date().toISOString();
        const manifest = await readManagedAgentsManifest(options.baseDir);
        const prior = manifest.managed[agent];
        manifest.managed[agent] = {
          agent,
          packageName: entry.packageName,
          version: promotedDescriptor.packageVersion ?? check.version ?? entry.pinnedVersion ?? "unknown",
          ownership: "pace-managed",
          installDir: targetDir,
          entrypoint: promotedDescriptor.entrypoint!,
          installedAt: prior?.installedAt ?? now,
          updatedAt: now,
          verifiedHandshakeAt: now,
          source: packageSpec,
        };
        await writeManagedAgentsManifest(manifest, options.baseDir);
        if (backedUp) {
          await rm(backupDir, { recursive: true, force: true }).catch(() => {});
          backedUp = false;
        }
        options.onProgress?.({ agent, phase: "completed", message: `Installed ${agent} (${manifest.managed[agent]!.version}).` });
        outcomes.push({
          agent,
          action: step.action,
          status: "completed",
          ownership: "pace-managed",
          version: manifest.managed[agent]!.version,
          message: `Installed ${agent} (${manifest.managed[agent]!.version}) via verified ACP handshake.`,
        });
      } catch (error) {
        if (backedUp && !existsSync(targetDir) && existsSync(backupDir)) {
          await rename(backupDir, targetDir).catch(() => {});
        }
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        const wasCancelled = Boolean(options.signal?.aborted) || /cancelled/i.test(String(error));
        if (wasCancelled) cancelled = true;
        options.onProgress?.({
          agent,
          phase: wasCancelled ? "cancelled" : "failed",
          message: String(error),
        });
        outcomes.push({
          agent,
          action: step.action,
          status: wasCancelled ? "cancelled" : "failed",
          ownership: step.ownership,
          message: String(error),
        });
      }
    }
  } finally {
    await lock.release();
  }

  return {
    ok: !cancelled && outcomes.every(o => o.status === "completed" || o.status === "skipped"),
    cancelled,
    outcomes,
  };
}

export async function inspectCatalogAgents(
  options: {
    cwd?: string;
    baseDir?: string;
    checkHandshake?: boolean;
    signal?: AbortSignal;
    resolveOptions?: DescriptorResolveOptions;
    verifyHandshake?: HandshakeVerifier;
  } = {},
): Promise<CatalogAgentStatus[]> {
  const verify = options.verifyHandshake ?? ((agent, opts) => verifyAgentHandshake(agent, { ...opts, resolveOptions: options.resolveOptions }));
  const results: CatalogAgentStatus[] = [];
  for (const entry of AGENT_CATALOG) {
    if (!entry.verified || !entry.selectable || !isSelectableAgentId(entry.id)) {
      results.push({
        entry,
        installed: false,
        ownership: "missing",
        compatiblePlatform: isPlatformCompatible(entry, options.resolveOptions?.platform, options.resolveOptions?.arch),
        compatibleVersion: false,
        detail: entry.installGuidance,
      });
      continue;
    }

    const descriptor = resolveAgentLaunchDescriptorSync(entry.id, {
      baseDir: options.baseDir,
      ...options.resolveOptions,
    });
    let handshake: HandshakeVerificationResult | undefined;
    if (options.checkHandshake && descriptor.installed && descriptor.compatiblePlatform) {
      handshake = await verify(entry.id, {
        cwd: options.cwd,
        baseDir: options.baseDir,
        descriptor,
        signal: options.signal,
      });
    }
    const version = handshake?.version ?? descriptor.packageVersion;
    const compatibleVersion = handshake ? handshake.compatibleVersion : descriptor.compatibleVersion;
    const detail = !descriptor.compatiblePlatform
      ? (descriptor.reason ?? "Unsupported platform")
      : !descriptor.installed
        ? (descriptor.reason ?? entry.installGuidance)
        : handshake && !handshake.ok
          ? (handshake.error ?? "ACP handshake failed")
          : !compatibleVersion
            ? (descriptor.reason ?? `Version ${version ?? "unknown"} below minimum ${entry.minVersion}`)
            : `${descriptor.ownership === "pace-managed" ? "Pace-managed" : "User-managed"}${version ? ` (${version})` : ""}`;

    results.push({
      entry,
      installed: descriptor.installed,
      ownership: descriptor.ownership,
      compatiblePlatform: descriptor.compatiblePlatform,
      compatibleVersion,
      ...(version ? { version } : {}),
      descriptor,
      ...(handshake ? { handshake } : {}),
      detail,
    });
  }
  return results;
}
