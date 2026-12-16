export type SelectableAgentId = "codex" | "agy";
export type CatalogAgentId = SelectableAgentId | "claude-code";
export type AgentInstallOwnership = "pace-managed" | "user-managed" | "missing";
export type AgentInstallMethod = "npm" | "external" | "unverified";

export type TrustedAgentSource =
  | { kind: "npm"; registry: string; packageSpec: string; docsUrl: string }
  | { kind: "external"; binary: string; docsUrl: string }
  | { kind: "unverified"; note: string };

export type AgentCatalogEntry = {
  id: CatalogAgentId;
  name: string;
  verified: boolean;
  selectable: boolean;
  installMethod: AgentInstallMethod;
  packageName?: string;
  pinnedVersion?: string;
  minVersion?: string;
  platforms: readonly NodeJS.Platform[];
  architectures: readonly string[];
  trustedSource: TrustedAgentSource;
  authGuidance: string;
  installGuidance: string;
};

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  {
    id: "codex",
    name: "Codex",
    verified: true,
    selectable: true,
    installMethod: "npm",
    packageName: "@agentclientprotocol/codex-acp",
    pinnedVersion: "2.13.0",
    minVersion: "2.13.0",
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    trustedSource: {
      kind: "npm",
      registry: "https://registry.npmjs.org",
      packageSpec: "@agentclientprotocol/codex-acp@2.13.0",
      docsUrl: "https://github.com/agentclientprotocol/codex-acp",
    },
    authGuidance: "ACP authenticate",
    installGuidance: "Run 'pace agents install codex' (or install @agentclientprotocol/codex-acp >= 2.13.0).",
  },
  {
    id: "agy",
    name: "AGY",
    verified: true,
    selectable: true,
    installMethod: "external",
    pinnedVersion: "1.5.32",
    minVersion: "1.5.31",
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    trustedSource: {
      kind: "external",
      binary: "agy",
      docsUrl: "https://antigravity.google",
    },
    authGuidance: "agy acp --login",
    installGuidance: "Install Antigravity ('agy' CLI >= 1.5.31) from https://antigravity.google and ensure 'agy' is on PATH.",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    verified: false,
    selectable: false,
    installMethod: "unverified",
    platforms: ["linux", "darwin", "win32"],
    architectures: ["x64", "arm64"],
    trustedSource: {
      kind: "unverified",
      note: "Future integration; requires verified ACP adapter, install source, and auth flow before selection.",
    },
    authGuidance: "Unverified",
    installGuidance: "Claude Code ACP integration is not yet verified or selectable in Pace.",
  },
];

export function getCatalogAgent(id: string): AgentCatalogEntry | undefined {
  return AGENT_CATALOG.find(entry => entry.id === id);
}

export function isSelectableAgentId(id: string): id is SelectableAgentId {
  return id === "codex" || id === "agy";
}

export function listSelectableCatalogAgents(): readonly AgentCatalogEntry[] {
  return AGENT_CATALOG.filter(entry => entry.verified && entry.selectable);
}

export function isPlatformCompatible(
  entry: Pick<AgentCatalogEntry, "platforms" | "architectures">,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return entry.platforms.includes(platform) && entry.architectures.includes(arch);
}

export type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

export function parseSemver(raw: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a: string, b: string): number | undefined {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return undefined;
  for (const [left, right] of [[pa.major, pb.major], [pa.minor, pb.minor], [pa.patch, pb.patch]] as const) {
    if (left !== right) return left < right ? -1 : 1;
  }
  if (!pa.prerelease.length && !pb.prerelease.length) return 0;
  if (!pa.prerelease.length) return 1;
  if (!pb.prerelease.length) return -1;
  const max = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < max; i++) {
    const la = pa.prerelease[i];
    const rb = pb.prerelease[i];
    if (la === undefined) return -1;
    if (rb === undefined) return 1;
    if (la === rb) continue;
    const na = /^\d+$/.test(la);
    const nb = /^\d+$/.test(rb);
    if (na && nb) return Number(la) < Number(rb) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return la < rb ? -1 : 1;
  }
  return 0;
}

export function isVersionCompatible(version: string | undefined, minVersion: string | undefined): boolean {
  if (!minVersion) return true;
  if (!version) return false;
  const cmp = compareSemver(version, minVersion);
  return cmp !== undefined && cmp >= 0;
}
