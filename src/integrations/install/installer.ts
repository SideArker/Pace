import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  type AgentCatalogEntry,
  type AgentInstallOwnership,
  type SelectableAgentId,
} from "../../shared/agent-catalog.js";
import { isRecord } from "../../shared/config.js";
import { reserveAcpWorker, spawnAcpFromDescriptor, stopAcp, checkAcpInitCompatibility, type AcpProcessFactory } from "../acp-process.js";
import {
  resolveAgentLaunchDescriptorSync,
  resolveBinaryOnPath,
  resolvePackageDescriptorInDir,
  type AgentLaunchDescriptor,
  type DescriptorResolveOptions,
} from "./descriptors.js";
import {
  AgentInstallRollbackError,
  AgentInstallStorageError,
  agentInstallDir,
  agentsRootDir,
  hasPositivePaceOwnership,
  installTxPath,
  readInstallTxJournal,
  readManagedAgentsManifest,
  recoverPendingInstallTxLocked,
  removeInstallTxJournal,
  restoreManifestRecordIfNeeded,
  writeInstallTxJournal,
  writeManagedAgentsManifest,
  type InstallFileOps,
  type ManagedAgentRecord,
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
  registry?: string;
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
  ready: boolean;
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
  registry: string;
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
  preservedBackupDir?: string;
  message: string;
};

export type AgentPlanExecutionResult = {
  ok: boolean;
  cancelled: boolean;
  outcomes: AgentStepOutcome[];
};

const TRUSTED_NPM_REGISTRY = "https://registry.npmjs.org";
const TRUSTED_NPM_SCOPES = ["@agentclientprotocol", "@openai"] as const;

export function assertTrustedNpmEntry(entry: AgentCatalogEntry): {
  packageName: string;
  pinnedVersion: string;
  packageSpec: string;
  registry: string;
} {
  if (entry.installMethod !== "npm" || entry.trustedSource.kind !== "npm" || !entry.packageName || !entry.pinnedVersion) {
    throw new Error(`Agent '${entry.id}' does not declare a trusted npm source.`);
  }
  const { registry, packageSpec } = entry.trustedSource;
  let parsed: URL;
  try {
    parsed = new URL(registry);
  } catch {
    throw new Error(`Invalid npm registry URL for '${entry.id}': ${registry}`);
  }
  if (parsed.protocol !== "https:" || parsed.origin !== TRUSTED_NPM_REGISTRY) {
    throw new Error(`Untrusted npm registry for '${entry.id}': ${registry}`);
  }
  const expectedSpec = `${entry.packageName}@${entry.pinnedVersion}`;
  if (packageSpec !== expectedSpec) {
    throw new Error(`Unpinned or mismatched package spec for '${entry.id}': ${packageSpec} (expected ${expectedSpec})`);
  }
  return { packageName: entry.packageName, pinnedVersion: entry.pinnedVersion, packageSpec, registry: TRUSTED_NPM_REGISTRY };
}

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

export function buildIsolatedNpmInvocation(
  request: Pick<NpmInstallRequest, "packageSpec" | "registry" | "prefixDir">,
  userConfigPath: string,
  globalConfigPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { args: string[]; env: NodeJS.ProcessEnv; npmrcContent: string } {
  let registryUrl: URL;
  try {
    registryUrl = new URL(request.registry);
  } catch {
    throw new Error(`Invalid npm registry URL: ${request.registry}`);
  }
  if (registryUrl.protocol !== "https:" || registryUrl.origin !== TRUSTED_NPM_REGISTRY) {
    throw new Error(`Refusing untrusted npm registry: ${request.registry}`);
  }

  // Strip all npm_config_* / NPM_CONFIG_* overrides (including scoped registries and userconfig/globalconfig)
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toLowerCase().startsWith("npm_config_")) continue;
    cleanEnv[key] = value;
  }
  cleanEnv.NPM_CONFIG_USERCONFIG = userConfigPath;
  cleanEnv.NPM_CONFIG_GLOBALCONFIG = globalConfigPath;

  const scopeLines = TRUSTED_NPM_SCOPES.map(scope => `${scope}:registry=${TRUSTED_NPM_REGISTRY}/`);
  const npmrcContent = [
    `registry=${TRUSTED_NPM_REGISTRY}/`,
    ...scopeLines,
    "ignore-scripts=true",
    "audit=false",
    "fund=false",
    "save=false",
  ].join("\n") + "\n";

  const scopeFlags = TRUSTED_NPM_SCOPES.map(scope => `--${scope}:registry=${TRUSTED_NPM_REGISTRY}`);
  const args = [
    "install",
    "--prefix",
    request.prefixDir,
    `--userconfig=${userConfigPath}`,
    `--globalconfig=${globalConfigPath}`,
    `--registry=${TRUSTED_NPM_REGISTRY}`,
    ...scopeFlags,
    "--ignore-scripts",
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    request.packageSpec,
  ];

  return { args, env: cleanEnv, npmrcContent };
}

export async function defaultNpmInstallRunner(request: NpmInstallRequest): Promise<void> {
  if (request.signal?.aborted) throw new Error("Agent installation cancelled");
  await mkdir(request.prefixDir, { recursive: true, mode: 0o700 });
  const npmExe = resolveNpmExecutable();
  const npmCfgDir = await mkdtemp(join(tmpdir(), "pace-npm-cfg-"));
  const userConfigPath = join(npmCfgDir, "user.npmrc");
  const globalConfigPath = join(npmCfgDir, "global.npmrc");

  const { args, env, npmrcContent } = buildIsolatedNpmInvocation(
    request,
    userConfigPath,
    globalConfigPath,
    process.env,
  );
  await writeFile(userConfigPath, npmrcContent, { encoding: "utf8", mode: 0o600 });
  await writeFile(globalConfigPath, "", { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(userConfigPath, 0o600);
    await chmod(globalConfigPath, 0o600);
  }

  const child = spawn(npmExe, args, {
    cwd: request.prefixDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    shell: false,
    windowsHide: true,
  });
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
    await rm(npmCfgDir, { recursive: true, force: true }).catch(() => {});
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

  let release: (() => void) | undefined;
  let child;
  try {
    release = reserveAcpWorker();
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(options.resolveOptions?.pathEnv !== undefined ? { PATH: options.resolveOptions.pathEnv } : {}),
      ...(options.baseDir ?? options.resolveOptions?.baseDir ? { PACE_HOME: options.baseDir ?? options.resolveOptions?.baseDir } : {}),
    };
    child = options.processFactory
      ? options.processFactory(agent, cwd, childEnv)
      : spawnAcpFromDescriptor(descriptor, cwd, childEnv, descriptor.sessionArgs ?? []);
  } catch (error) {
    release?.();
    return {
      ok: false,
      agent,
      ownership: descriptor.ownership,
      compatibleVersion: false,
      authMethods: [],
      error: String(error instanceof Error ? error.message : error),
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
    const initPromise = connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: true },
        elicitation: { form: {}, url: {} },
      },
    });
    const init = await Promise.race(
      aborted ? [initPromise, timeout, exited, aborted] : [initPromise, timeout, exited],
    );
    const compat = checkAcpInitCompatibility(agent, init.protocolVersion, init.agentInfo?.version || undefined, {
      descriptor,
      platform: options.resolveOptions?.platform,
      arch: options.resolveOptions?.arch,
    });
    const authMethods = compat.ok ? normalizeHandshakeAuthMethods(init.authMethods) : [];
    return {
      ok: compat.ok,
      agent,
      ownership: descriptor.ownership,
      ...(compat.version ? { version: compat.version } : {}),
      compatibleVersion: compat.compatibleVersion,
      authMethods,
      ...(compat.error ? { error: compat.error } : {}),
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
            `Inspect user-managed ${entry.name} at ${descriptor.entrypoint ?? descriptor.executable}`,
            "Verify ACP initialize handshake and compatibility (no ownership takeover)",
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
    const trusted = assertTrustedNpmEntry(entry);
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
      descriptor.packageVersion === trusted.pinnedVersion
    ) {
      steps.push({
        agent: req.agent,
        catalogEntry: entry,
        requestedAction: req.action,
        action: "noop",
        ownership: "pace-managed",
        targetDir: managedDir,
        fromVersion: descriptor.packageVersion,
        toVersion: trusted.pinnedVersion,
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
      packageSpec: trusted.packageSpec,
      registry: trusted.registry,
      ...(descriptor.packageVersion ? { fromVersion: descriptor.packageVersion } : {}),
      toVersion: trusted.pinnedVersion,
      operations: [
        `Inspect existing installation (${descriptor.ownership})`,
        `${req.action === "install" ? "Install" : req.action === "update" ? "Update" : "Repair"} ${trusted.packageSpec} from ${trusted.registry} into ${managedDir}`,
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
    fileOps?: Partial<InstallFileOps>;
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
  const ops: InstallFileOps = {
    rename,
    rm,
    unlink,
    writeManifest: writeManagedAgentsManifest,
    writeJournal: writeInstallTxJournal,
    ...options.fileOps,
  };
  const outcomes: AgentStepOutcome[] = [];
  let cancelled = Boolean(options.signal?.aborted);
  let unresolvedRecovery = false;

  try {
    // Recover any interrupted prior transaction under the exclusive install lock.
    await recoverPendingInstallTxLocked(options.baseDir, ops);
    // Fail closed if any journal remains unresolved after recovery attempt.
    const leftoverTx = await readInstallTxJournal(options.baseDir);
    if (leftoverTx) {
      throw new AgentInstallStorageError(
        `Refusing subsequent agent mutations while recovery journal (${leftoverTx.txId}, phase=${leftoverTx.phase}) remains unresolved.`,
      );
    }

    for (const step of plan.steps) {
      if (unresolvedRecovery || existsSync(installTxPath(options.baseDir))) {
        unresolvedRecovery = true;
        outcomes.push({
          agent: step.agent,
          action: step.action,
          status: "blocked",
          ownership: step.ownership,
          message: "Blocked: unresolved recovery state from a prior installation operation.",
        });
        continue;
      }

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
      const entry = step.catalogEntry ?? getCatalogAgent(agent)!;

      // Revalidate ownership and positive manifest evidence under the exclusive installation lock before mutating.
      options.onProgress?.({ agent, phase: "inspecting", message: `Revalidating ${agent} ownership under lock…` });
      const liveDescriptor = resolveAgentLaunchDescriptorSync(agent, {
        baseDir: options.baseDir,
        ...options.resolveOptions,
      });

      let effectiveAction: AgentInstallPlanStepAction = step.action;
      if (step.action === "reuse-user-managed" || step.action === "noop") {
        if (!liveDescriptor.installed) {
          outcomes.push({
            agent,
            action: step.action,
            status: "failed",
            ownership: liveDescriptor.ownership,
            message: liveDescriptor.reason ?? `${agent} installation disappeared before verification.`,
          });
          continue;
        }
      } else if (step.action === "remove") {
        if (liveDescriptor.ownership === "user-managed") {
          outcomes.push({
            agent,
            action: "unsupported",
            status: "blocked",
            ownership: "user-managed",
            message: `Ownership changed under lock: ${agent} is user-managed; refusing to remove.`,
          });
          continue;
        }
      } else {
        if (liveDescriptor.ownership === "user-managed") {
          outcomes.push({
            agent,
            action: "unsupported",
            status: "blocked",
            ownership: "user-managed",
            message: `Ownership changed under lock: ${agent} is user-managed; refusing to modify.`,
          });
          continue;
        }
        if (
          step.action === "install" &&
          liveDescriptor.ownership === "pace-managed" &&
          liveDescriptor.installed &&
          liveDescriptor.compatibleVersion &&
          liveDescriptor.packageVersion === entry.pinnedVersion
        ) {
          effectiveAction = "noop";
        }
      }

      if (effectiveAction === "reuse-user-managed" || effectiveAction === "noop") {
        options.onProgress?.({ agent, phase: "verifying", message: `Verifying ${agent} ACP handshake…` });
        const check = await verify(agent, {
          cwd: options.cwd,
          baseDir: options.baseDir,
          descriptor: liveDescriptor,
          signal: options.signal,
        });
        if (options.signal?.aborted) {
          cancelled = true;
          outcomes.push({ agent, action: effectiveAction, status: "cancelled", ownership: liveDescriptor.ownership, message: "Verification cancelled." });
        } else if (!check.ok) {
          options.onProgress?.({ agent, phase: "failed", message: check.error ?? "ACP handshake failed" });
          outcomes.push({
            agent,
            action: effectiveAction,
            status: "failed",
            ownership: liveDescriptor.ownership,
            ...(check.version ? { version: check.version } : {}),
            message: check.error ?? "ACP handshake verification failed.",
          });
        } else {
          options.onProgress?.({ agent, phase: "completed", message: `Verified ${agent} (${check.version ?? "ACP ready"})` });
          outcomes.push({
            agent,
            action: effectiveAction,
            status: "completed",
            ownership: liveDescriptor.ownership,
            ...(check.version ? { version: check.version } : {}),
            message: `${liveDescriptor.ownership === "user-managed" ? "Reused user-managed" : "Verified"} ${agent}${check.version ? ` (${check.version})` : ""}.`,
          });
        }
        continue;
      }

      if (effectiveAction === "remove") {
        const targetDir = step.targetDir ?? agentInstallDir(agent, options.baseDir);
        const manifest = await readManagedAgentsManifest(options.baseDir);
        const ownershipCheck = hasPositivePaceOwnership(agent, targetDir, manifest);
        if (!ownershipCheck.ok) {
          outcomes.push({
            agent,
            action: "unsupported",
            status: "blocked",
            ownership: liveDescriptor.ownership,
            message: ownershipCheck.reason,
          });
          continue;
        }
        const previousRecord = ownershipCheck.record;
        if (!existsSync(targetDir) && !previousRecord) {
          outcomes.push({
            agent,
            action: "noop",
            status: "skipped",
            ownership: "missing",
            message: `${agent} has no Pace-managed installation to remove.`,
          });
          continue;
        }
        const backupDir = join(root, `.backup-${agent}-${randomUUID()}`);
        const txId = randomUUID();
        let journalPrepared = false;
        let movedToBackup = false;
        let manifestCommitted = false;

        try {
          options.onProgress?.({ agent, phase: "removing", message: `Removing Pace-managed ${agent}…` });
          await ops.writeJournal({
            version: 1,
            txId,
            agent,
            action: "remove",
            phase: "prepared",
            targetDir,
            ...(existsSync(targetDir) ? { backupDir } : {}),
            ...(previousRecord ? { previousRecord } : {}),
            updatedAt: new Date().toISOString(),
          }, options.baseDir);
          journalPrepared = true;

          if (existsSync(targetDir)) {
            await ops.rename(targetDir, backupDir);
            movedToBackup = true;
            await ops.writeJournal({
              version: 1,
              txId,
              agent,
              action: "remove",
              phase: "target_swapped",
              targetDir,
              backupDir,
              ...(previousRecord ? { previousRecord } : {}),
              updatedAt: new Date().toISOString(),
            }, options.baseDir);
          }

          const nextManifest = {
            version: 1 as const,
            managed: { ...manifest.managed },
          };
          delete nextManifest.managed[agent];
          await ops.writeManifest(nextManifest, options.baseDir);

          await ops.writeJournal({
            version: 1,
            txId,
            agent,
            action: "remove",
            phase: "manifest_committed",
            targetDir,
            ...(movedToBackup ? { backupDir } : {}),
            ...(previousRecord ? { previousRecord } : {}),
            updatedAt: new Date().toISOString(),
          }, options.baseDir);
          manifestCommitted = true;

          if (movedToBackup && existsSync(backupDir)) {
            await ops.rm(backupDir, { recursive: true, force: true });
          }
          await removeInstallTxJournal(options.baseDir, ops.unlink);

          options.onProgress?.({ agent, phase: "completed", message: `Removed Pace-managed ${agent}; sessions and credentials preserved.` });
          outcomes.push({
            agent,
            action: "remove",
            status: "completed",
            ownership: "missing",
            message: `Removed Pace-managed ${agent} (sessions, config, and credentials preserved).`,
          });
        } catch (error) {
          const rollback = await rollbackFailedAgentStep({
            txId,
            agent,
            action: "remove",
            baseDir: options.baseDir,
            targetDir,
            backupDir,
            journalPrepared,
            swapped: false,
            backedUp: movedToBackup,
            previousRecord,
            manifestCommitted,
            originalError: error,
            ops,
          });
          if (rollback.unresolvedRecovery) unresolvedRecovery = true;
          options.onProgress?.({ agent, phase: "failed", message: rollback.message });
          outcomes.push({
            agent,
            action: "remove",
            status: "failed",
            ownership: liveDescriptor.ownership,
            ...(rollback.preservedBackupDir ? { preservedBackupDir: rollback.preservedBackupDir } : {}),
            message: rollback.message,
          });
        }
        continue;
      }

      // install / update / repair: require positive ownership before replacing any existing directory
      const targetDir = step.targetDir ?? agentInstallDir(agent, options.baseDir);
      const manifestPreCheck = await readManagedAgentsManifest(options.baseDir);
      const preOwnership = hasPositivePaceOwnership(agent, targetDir, manifestPreCheck);
      if (!preOwnership.ok) {
        outcomes.push({
          agent,
          action: "unsupported",
          status: "blocked",
          ownership: liveDescriptor.ownership,
          message: preOwnership.reason,
        });
        continue;
      }

      let trusted: ReturnType<typeof assertTrustedNpmEntry>;
      try {
        trusted = assertTrustedNpmEntry(entry);
        if (step.packageSpec && step.packageSpec !== trusted.packageSpec) {
          throw new Error(`Plan packageSpec '${step.packageSpec}' does not match pinned '${trusted.packageSpec}'.`);
        }
        if (step.registry && step.registry !== trusted.registry) {
          throw new Error(`Plan registry '${step.registry}' does not match trusted '${trusted.registry}'.`);
        }
      } catch (error) {
        options.onProgress?.({ agent, phase: "failed", message: String(error) });
        outcomes.push({
          agent,
          action: effectiveAction,
          status: "failed",
          ownership: liveDescriptor.ownership,
          message: String(error),
        });
        continue;
      }

      const stageDir = join(root, `.staging-${agent}-${randomUUID()}`);
      const backupDir = join(root, `.backup-${agent}-${randomUUID()}`);
      const txId = randomUUID();
      let journalPrepared = false;
      let backedUp = false;
      let swapped = false;
      let manifestCommitted = false;
      let prior: ManagedAgentRecord | undefined;

      try {
        options.onProgress?.({ agent, phase: "installing", message: `Installing ${trusted.packageSpec} from ${trusted.registry}…` });
        await runNpm({
          packageSpec: trusted.packageSpec,
          registry: trusted.registry,
          prefixDir: stageDir,
          signal: options.signal,
          onOutput: line => options.onProgress?.({ agent, phase: "installing", message: line }),
        });
        if (options.signal?.aborted) throw new Error("Agent installation cancelled");

        const stagedDescriptor = resolvePackageDescriptorInDir(agent, stageDir, "pace-managed", {
          platform: options.resolveOptions?.platform,
          arch: options.resolveOptions?.arch,
          execPath: options.resolveOptions?.execPath,
          requireExactPinned: true,
        });
        if (!stagedDescriptor.installed || !stagedDescriptor.compatibleVersion) {
          throw new Error(stagedDescriptor.reason ?? `Staged ${trusted.packageSpec} failed pinned package validation.`);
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

        // Re-verify positive ownership right before mutating targetDir
        const manifest = await readManagedAgentsManifest(options.baseDir);
        const mutationOwnership = hasPositivePaceOwnership(agent, targetDir, manifest);
        if (!mutationOwnership.ok) {
          throw new Error(mutationOwnership.reason);
        }
        prior = mutationOwnership.record;
        const relEntry = stagedDescriptor.entrypoint!.slice(stageDir.length);
        const now = new Date().toISOString();
        const nextRecord: ManagedAgentRecord = {
          agent,
          packageName: trusted.packageName,
          version: stagedDescriptor.packageVersion ?? trusted.pinnedVersion,
          ownership: "pace-managed",
          installDir: targetDir,
          entrypoint: `${targetDir}${relEntry}`,
          installedAt: prior?.installedAt ?? now,
          updatedAt: now,
          verifiedHandshakeAt: now,
          source: trusted.packageSpec,
        };

        options.onProgress?.({ agent, phase: "promoting", message: `Activating Pace-managed ${agent}…` });
        const hasExistingTarget = existsSync(targetDir);
        await ops.writeJournal({
          version: 1,
          txId,
          agent,
          action: effectiveAction as "install" | "update" | "repair",
          phase: "prepared",
          targetDir,
          stageDir,
          ...(hasExistingTarget ? { backupDir } : {}),
          ...(prior ? { previousRecord: prior } : {}),
          nextRecord,
          updatedAt: now,
        }, options.baseDir);
        journalPrepared = true;

        if (hasExistingTarget) {
          await ops.rename(targetDir, backupDir);
          backedUp = true;
          await ops.writeJournal({
            version: 1,
            txId,
            agent,
            action: effectiveAction as "install" | "update" | "repair",
            phase: "backed_up",
            targetDir,
            stageDir,
            backupDir,
            ...(prior ? { previousRecord: prior } : {}),
            nextRecord,
            updatedAt: new Date().toISOString(),
          }, options.baseDir);
        }

        await ops.rename(stageDir, targetDir);
        swapped = true;

        await ops.writeJournal({
          version: 1,
          txId,
          agent,
          action: effectiveAction as "install" | "update" | "repair",
          phase: "target_swapped",
          targetDir,
          ...(backedUp ? { backupDir } : {}),
          ...(prior ? { previousRecord: prior } : {}),
          nextRecord,
          updatedAt: new Date().toISOString(),
        }, options.baseDir);

        const nextManifest = {
          version: 1 as const,
          managed: { ...manifest.managed, [agent]: nextRecord },
        };
        await ops.writeManifest(nextManifest, options.baseDir);

        await ops.writeJournal({
          version: 1,
          txId,
          agent,
          action: effectiveAction as "install" | "update" | "repair",
          phase: "manifest_committed",
          targetDir,
          ...(backedUp ? { backupDir } : {}),
          ...(prior ? { previousRecord: prior } : {}),
          nextRecord,
          updatedAt: new Date().toISOString(),
        }, options.baseDir);
        manifestCommitted = true;

        if (backedUp && existsSync(backupDir)) {
          await ops.rm(backupDir, { recursive: true, force: true });
        }
        await removeInstallTxJournal(options.baseDir, ops.unlink);

        options.onProgress?.({ agent, phase: "completed", message: `Installed ${agent} (${nextRecord.version}).` });
        outcomes.push({
          agent,
          action: effectiveAction,
          status: "completed",
          ownership: "pace-managed",
          version: nextRecord.version,
          message: `Installed ${agent} (${nextRecord.version}) via verified ACP handshake.`,
        });
      } catch (error) {
        const rollback = await rollbackFailedAgentStep({
          txId,
          agent,
          action: effectiveAction as "install" | "update" | "repair",
          baseDir: options.baseDir,
          targetDir,
          stageDir,
          backupDir,
          journalPrepared,
          swapped,
          backedUp,
          previousRecord: prior,
          manifestCommitted,
          originalError: error,
          ops,
        });
        if (rollback.unresolvedRecovery) unresolvedRecovery = true;

        const wasCancelled = Boolean(options.signal?.aborted) || /cancelled/i.test(String(error));
        if (wasCancelled) cancelled = true;
        options.onProgress?.({
          agent,
          phase: wasCancelled ? "cancelled" : "failed",
          message: rollback.message,
        });
        outcomes.push({
          agent,
          action: effectiveAction,
          status: wasCancelled ? "cancelled" : "failed",
          ownership: liveDescriptor.ownership,
          ...(rollback.preservedBackupDir ? { preservedBackupDir: rollback.preservedBackupDir } : {}),
          message: rollback.message,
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

type RollbackStepInput = {
  txId: string;
  agent: SelectableAgentId;
  action: "install" | "update" | "repair" | "remove";
  baseDir?: string;
  targetDir: string;
  stageDir?: string;
  backupDir?: string;
  journalPrepared: boolean;
  swapped: boolean;
  backedUp: boolean;
  previousRecord?: ManagedAgentRecord;
  manifestCommitted: boolean;
  originalError: unknown;
  ops: InstallFileOps;
};

type RollbackStepResult = {
  unresolvedRecovery: boolean;
  preservedBackupDir?: string;
  message: string;
};

async function rollbackFailedAgentStep(input: RollbackStepInput): Promise<RollbackStepResult> {
  const {
    txId,
    agent,
    action,
    baseDir,
    targetDir,
    stageDir,
    backupDir,
    journalPrepared,
    swapped,
    backedUp,
    previousRecord,
    manifestCommitted,
    originalError,
    ops,
  } = input;

  if (manifestCommitted) {
    const preservedBackupDir = backedUp && backupDir && existsSync(backupDir) ? backupDir : undefined;
    return {
      unresolvedRecovery: Boolean(preservedBackupDir) || existsSync(installTxPath(baseDir)),
      ...(preservedBackupDir ? { preservedBackupDir } : {}),
      message: String(originalError),
    };
  }

  if (!journalPrepared) {
    if (stageDir && existsSync(stageDir)) {
      await ops.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
    return {
      unresolvedRecovery: existsSync(installTxPath(baseDir)),
      message: String(originalError),
    };
  }

  // Record rolling_back in WAL before any destructive cleanup/swap; never swallow transition failure.
  if (swapped || backedUp || action === "remove") {
    try {
      await ops.writeJournal({
        version: 1,
        txId,
        agent,
        action,
        phase: "rolling_back",
        targetDir,
        ...(!swapped && stageDir && existsSync(stageDir) ? { stageDir } : {}),
        ...(backedUp && backupDir ? { backupDir } : {}),
        ...(previousRecord ? { previousRecord } : {}),
        updatedAt: new Date().toISOString(),
      }, baseDir);
    } catch (journalErr) {
      const preservedBackupDir = backedUp && backupDir && existsSync(backupDir) ? backupDir : undefined;
      return {
        unresolvedRecovery: true,
        ...(preservedBackupDir ? { preservedBackupDir } : {}),
        message: new AgentInstallStorageError(
          `Operation failed (${String(originalError)}) and transitioning WAL journal to rolling_back failed; refusing destructive rollback${preservedBackupDir ? ` (preserved backup at ${preservedBackupDir})` : ""}: ${String(journalErr)}`,
          journalErr,
        ).message,
      };
    }
  }

  if (swapped && existsSync(targetDir)) {
    try {
      await ops.rm(targetDir, { recursive: true, force: true });
    } catch (rmErr) {
      const preservedBackupDir = backedUp && backupDir && existsSync(backupDir) ? backupDir : undefined;
      const detail = preservedBackupDir ? `preserved backup at ${preservedBackupDir}` : `could not clear ${targetDir}`;
      return {
        unresolvedRecovery: true,
        ...(preservedBackupDir ? { preservedBackupDir } : {}),
        message: new AgentInstallRollbackError(
          `Operation failed (${String(originalError)}) and clearing swapped target failed; ${detail}: ${String(rmErr)}`,
          preservedBackupDir ?? backupDir ?? targetDir,
          rmErr,
        ).message,
      };
    }
  }

  if (backedUp && backupDir && existsSync(backupDir)) {
    if (existsSync(targetDir)) {
      return {
        unresolvedRecovery: true,
        preservedBackupDir: backupDir,
        message: new AgentInstallRollbackError(
          `Operation failed (${String(originalError)}) and rollback restore blocked because ${targetDir} still exists; preserved backup at ${backupDir}`,
          backupDir,
        ).message,
      };
    }
    try {
      await ops.rename(backupDir, targetDir);
    } catch (rollbackErr) {
      return {
        unresolvedRecovery: true,
        preservedBackupDir: backupDir,
        message: new AgentInstallRollbackError(
          `Operation failed (${String(originalError)}) and rollback restore failed; preserved backup at ${backupDir}: ${String(rollbackErr)}`,
          backupDir,
          rollbackErr,
        ).message,
      };
    }
  }

  try {
    await restoreManifestRecordIfNeeded(agent, previousRecord, baseDir, ops.writeManifest);
  } catch (manifestErr) {
    const preservedBackupDir = backedUp && backupDir && existsSync(backupDir) ? backupDir : undefined;
    return {
      unresolvedRecovery: true,
      ...(preservedBackupDir ? { preservedBackupDir } : {}),
      message: new AgentInstallStorageError(
        `Operation failed (${String(originalError)}) and restoring previous manifest failed; recovery journal retained: ${String(manifestErr)}`,
        manifestErr,
      ).message,
    };
  }

  if (!swapped && stageDir && existsSync(stageDir)) {
    try {
      await ops.rm(stageDir, { recursive: true, force: true });
    } catch (stageErr) {
      return {
        unresolvedRecovery: true,
        message: `Operation failed (${String(originalError)}) and cleaning staging directory failed: ${String(stageErr)}`,
      };
    }
  }

  try {
    await removeInstallTxJournal(baseDir, ops.unlink);
  } catch (unlinkErr) {
    return {
      unresolvedRecovery: true,
      message: `Operation failed (${String(originalError)}) and removing recovery journal failed: ${String(unlinkErr)}`,
    };
  }

  return {
    unresolvedRecovery: existsSync(installTxPath(baseDir)),
    message: String(originalError),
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
  const checkHandshake = options.checkHandshake ?? true;
  const verify = options.verifyHandshake ?? ((agent, opts) => verifyAgentHandshake(agent, { ...opts, resolveOptions: options.resolveOptions }));
  const results: CatalogAgentStatus[] = [];
  for (const entry of AGENT_CATALOG) {
    if (!entry.verified || !entry.selectable || !isSelectableAgentId(entry.id)) {
      results.push({
        entry,
        installed: false,
        ready: false,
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
    if (checkHandshake && descriptor.installed && descriptor.compatiblePlatform) {
      try {
        handshake = await verify(entry.id, {
          cwd: options.cwd,
          baseDir: options.baseDir,
          descriptor,
          signal: options.signal,
        });
      } catch (error) {
        handshake = {
          ok: false,
          agent: entry.id,
          ownership: descriptor.ownership,
          compatibleVersion: false,
          authMethods: [],
          error: String(error instanceof Error ? error.message : error),
        };
      }
    }
    const version = handshake?.version ?? descriptor.packageVersion;
    const compatibleVersion = handshake ? handshake.compatibleVersion : descriptor.compatibleVersion;
    const ready = Boolean(
      descriptor.installed &&
      descriptor.compatiblePlatform &&
      compatibleVersion &&
      (handshake ? handshake.ok : entry.installMethod !== "external"),
    );
    const detail = !descriptor.compatiblePlatform
      ? (descriptor.reason ?? "Unsupported platform")
      : !descriptor.installed
        ? (descriptor.reason ?? entry.installGuidance)
        : handshake && !handshake.ok
          ? (handshake.error ?? "ACP compatibility verification failed")
          : !compatibleVersion
            ? (descriptor.reason ?? `Version ${version ?? "unknown"} below minimum ${entry.minVersion}`)
            : entry.installMethod === "external" && !handshake
              ? "External binary detected; ACP compatibility unverified"
              : `${descriptor.ownership === "pace-managed" ? "Pace-managed" : "User-managed"}${version ? ` (${version})` : ""}`;

    results.push({
      entry,
      installed: descriptor.installed,
      ready,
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
