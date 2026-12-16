import { constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { accessSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  getCatalogAgent,
  isPlatformCompatible,
  isVersionCompatible,
  type AgentInstallOwnership,
  type SelectableAgentId,
} from "../../shared/agent-catalog.js";
import {
  agentInstallDir,
  hasPositivePaceOwnership,
  readInstallTxJournalSync,
  readManagedAgentsManifestSync,
} from "./manifest.js";

export type AgentLaunchDescriptor = {
  agent: SelectableAgentId;
  ownership: AgentInstallOwnership;
  installed: boolean;
  compatiblePlatform: boolean;
  compatibleVersion: boolean;
  executable?: string;
  args?: string[];
  sessionArgs?: string[];
  packageVersion?: string;
  installDir?: string;
  entrypoint?: string;
  reason?: string;
};

export class AgentNotInstalledError extends Error {
  constructor(
    readonly agent: SelectableAgentId,
    message: string,
  ) {
    super(message);
    this.name = "AgentNotInstalledError";
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinaryOnPath(
  binaryName: string,
  pathEnv: string = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!pathEnv) return undefined;
  const exts = platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `${binaryName}${ext}`);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

function resolvePackageEntrypoint(pkgDir: string): { version?: string; entrypoint?: string; error?: string } {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return { error: `Missing package.json in ${pkgDir}` };
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
      version?: unknown;
      main?: unknown;
      bin?: unknown;
    };
    const version = typeof pkg.version === "string" ? pkg.version : undefined;
    let relEntry: string | undefined;
    if (typeof pkg.bin === "string") relEntry = pkg.bin;
    else if (pkg.bin && typeof pkg.bin === "object") {
      const binRecord = pkg.bin as Record<string, unknown>;
      const preferred = binRecord["codex-acp"] ?? Object.values(binRecord).find(v => typeof v === "string");
      if (typeof preferred === "string") relEntry = preferred;
    }
    if (!relEntry && typeof pkg.main === "string") relEntry = pkg.main;
    if (!relEntry) return { version, error: `No bin or main entrypoint declared in ${pkgJsonPath}` };
    const absEntry = resolve(pkgDir, relEntry);
    const relFromPkg = relative(resolve(pkgDir), absEntry);
    if (!relFromPkg || relFromPkg.startsWith("..") || isAbsolute(relFromPkg)) {
      return { version, error: `Unsafe package entrypoint outside ${pkgDir}: ${relEntry}` };
    }
    if (!existsSync(absEntry)) return { version, error: `Entrypoint missing on disk: ${absEntry}` };
    const realPkg = realpathSync(pkgDir);
    const realEntry = realpathSync(absEntry);
    const realRel = relative(realPkg, realEntry);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
      return { version, error: `Unsafe symlinked package entrypoint outside ${pkgDir}: ${relEntry}` };
    }
    return { version, entrypoint: absEntry };
  } catch (error) {
    return { error: `Failed to inspect ${pkgJsonPath}: ${String(error)}` };
  }
}

export type DescriptorResolveOptions = {
  baseDir?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  requireResolve?: (specifier: string) => string;
};

export type ResolvePackageOptions = Pick<DescriptorResolveOptions, "platform" | "arch" | "execPath"> & {
  requireExactPinned?: boolean;
};

export function resolvePackageDescriptorInDir(
  agent: SelectableAgentId,
  installDir: string,
  ownership: "pace-managed" | "user-managed",
  options: ResolvePackageOptions = {},
): AgentLaunchDescriptor {
  const entry = getCatalogAgent(agent);
  if (!entry || !entry.packageName) {
    return {
      agent,
      ownership: "missing",
      installed: false,
      compatiblePlatform: false,
      compatibleVersion: false,
      reason: `Agent ${agent} has no npm package descriptor.`,
    };
  }
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const compatiblePlatform = isPlatformCompatible(entry, platform, arch);
  if (!compatiblePlatform) {
    return {
      agent,
      ownership: "missing",
      installed: false,
      compatiblePlatform: false,
      compatibleVersion: false,
      reason: `${entry.name} is unsupported on ${platform}/${arch}.`,
    };
  }
  const pkgDir = join(installDir, "node_modules", ...entry.packageName.split("/"));
  const resolved = resolvePackageEntrypoint(pkgDir);
  if (!resolved.entrypoint) {
    return {
      agent,
      ownership,
      installed: false,
      compatiblePlatform: true,
      compatibleVersion: false,
      installDir,
      ...(resolved.version ? { packageVersion: resolved.version } : {}),
      reason: resolved.error ?? `${entry.packageName} entrypoint is missing.`,
    };
  }
  let pkgName: string | undefined;
  try {
    pkgName = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { name?: string }).name;
  } catch {
    pkgName = undefined;
  }
  if (pkgName !== entry.packageName) {
    return {
      agent,
      ownership,
      installed: false,
      compatiblePlatform: true,
      compatibleVersion: false,
      installDir,
      ...(resolved.version ? { packageVersion: resolved.version } : {}),
      reason: `Unexpected package name ${pkgName ?? "unknown"}; expected ${entry.packageName}.`,
    };
  }
  const compatibleVersion = options.requireExactPinned && entry.pinnedVersion
    ? resolved.version === entry.pinnedVersion
    : isVersionCompatible(resolved.version, entry.minVersion);
  return {
    agent,
    ownership,
    installed: true,
    compatiblePlatform: true,
    compatibleVersion,
    executable: options.execPath ?? process.execPath,
    args: [resolved.entrypoint],
    ...(resolved.version ? { packageVersion: resolved.version } : {}),
    installDir,
    entrypoint: resolved.entrypoint,
    ...(!compatibleVersion
      ? {
          reason: options.requireExactPinned && entry.pinnedVersion
            ? `${entry.name} version ${resolved.version ?? "unknown"} does not match pinned ${entry.pinnedVersion}.`
            : `${entry.name} version ${resolved.version ?? "unknown"} is below minimum ${entry.minVersion}.`,
        }
      : {}),
  };
}

export function resolveAgentLaunchDescriptorSync(
  agent: SelectableAgentId,
  options: DescriptorResolveOptions = {},
): AgentLaunchDescriptor {
  const entry = getCatalogAgent(agent);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (!entry) {
    return {
      agent,
      ownership: "missing",
      installed: false,
      compatiblePlatform: false,
      compatibleVersion: false,
      reason: `Unknown agent: ${agent}`,
    };
  }
  const compatiblePlatform = isPlatformCompatible(entry, platform, arch);
  if (!compatiblePlatform) {
    return {
      agent,
      ownership: "missing",
      installed: false,
      compatiblePlatform: false,
      compatibleVersion: false,
      reason: `${entry.name} is unsupported on ${platform}/${arch}.`,
    };
  }

  if (agent === "codex") {
    const managedDir = agentInstallDir("codex", options.baseDir);
    let manifest: ReturnType<typeof readManagedAgentsManifestSync> = { version: 1, managed: {} };
    try {
      manifest = readManagedAgentsManifestSync(options.baseDir);
    } catch {
      manifest = { version: 1, managed: {} };
    }
    let pendingTx: ReturnType<typeof readInstallTxJournalSync>;
    try {
      pendingTx = readInstallTxJournalSync(options.baseDir);
    } catch {
      pendingTx = undefined;
    }
    const pendingRemoval = pendingTx?.agent === "codex" && pendingTx.action === "remove" && pendingTx.phase !== "prepared";
    const positive = hasPositivePaceOwnership("codex", managedDir, manifest);

    if (!pendingRemoval && positive.ok && positive.record) {
      const managedDescriptor = resolvePackageDescriptorInDir("codex", managedDir, "pace-managed", options);
      return managedDescriptor;
    }
    if (!positive.ok && existsSync(managedDir) && lstatSync(managedDir).isSymbolicLink()) {
      // Never treat a symlinked ~/.pace/agents/codex as Pace-managed.
    }

    // Detect compatible user-managed @agentclientprotocol/codex-acp in ambient Node resolution without taking ownership.
    const resolveMod = options.requireResolve ?? ((spec: string) => createRequire(import.meta.url).resolve(spec));
    let pkgDir: string | undefined;
    try {
      pkgDir = dirname(resolveMod("@agentclientprotocol/codex-acp/package.json"));
    } catch {
      try {
        let dir = dirname(resolveMod("@agentclientprotocol/codex-acp"));
        while (true) {
          const pkgJson = join(dir, "package.json");
          if (existsSync(pkgJson)) {
            const parsed = JSON.parse(readFileSync(pkgJson, "utf8")) as { name?: string };
            if (parsed.name === "@agentclientprotocol/codex-acp") {
              pkgDir = dir;
              break;
            }
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        pkgDir = undefined;
      }
    }
    if (pkgDir) {
      const resolved = resolvePackageEntrypoint(pkgDir);
      if (resolved.entrypoint) {
        const compatibleVersion = isVersionCompatible(resolved.version, entry.minVersion);
        return {
          agent: "codex",
          ownership: "user-managed",
          installed: true,
          compatiblePlatform: true,
          compatibleVersion,
          executable: options.execPath ?? process.execPath,
          args: [resolved.entrypoint],
          ...(resolved.version ? { packageVersion: resolved.version } : {}),
          entrypoint: resolved.entrypoint,
          ...(!compatibleVersion
            ? { reason: `${entry.name} version ${resolved.version ?? "unknown"} is below minimum ${entry.minVersion}.` }
            : {}),
        };
      }
    }

    const pathBinary = resolveBinaryOnPath("codex-acp", options.pathEnv, platform);
    if (pathBinary) {
      return {
        agent: "codex",
        ownership: "user-managed",
        installed: true,
        compatiblePlatform: true,
        compatibleVersion: true,
        executable: pathBinary,
        args: [],
      };
    }

    return {
      agent: "codex",
      ownership: "missing",
      installed: false,
      compatiblePlatform: true,
      compatibleVersion: false,
      reason: `${entry.name} ACP adapter (${entry.packageName}) is not installed. ${entry.installGuidance}`,
    };
  }

  // AGY: user-managed external binary on PATH.
  const agyBinary = resolveBinaryOnPath("agy", options.pathEnv, platform);
  if (agyBinary) {
    return {
      agent: "agy",
      ownership: "user-managed",
      installed: true,
      compatiblePlatform: true,
      compatibleVersion: true,
      executable: "agy",
      args: ["acp"],
      sessionArgs: ["--stdio", "--process-per-session"],
      entrypoint: agyBinary,
    };
  }

  return {
    agent: "agy",
    ownership: "missing",
    installed: false,
    compatiblePlatform: true,
    compatibleVersion: false,
    reason: `${entry.name} CLI ('agy') was not found on PATH. ${entry.installGuidance}`,
  };
}
