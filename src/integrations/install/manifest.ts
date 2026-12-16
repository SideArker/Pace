import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SelectableAgentId } from "../../shared/agent-catalog.js";

export type ManagedAgentRecord = {
  agent: SelectableAgentId;
  packageName: string;
  version: string;
  ownership: "pace-managed";
  installDir: string;
  entrypoint: string;
  installedAt: string;
  updatedAt: string;
  verifiedHandshakeAt?: string;
  source: string;
};

export type ManagedAgentsManifest = {
  version: 1;
  managed: Partial<Record<SelectableAgentId, ManagedAgentRecord>>;
};

export function resolvePaceHome(baseDir?: string): string {
  return baseDir ?? process.env.PACE_HOME ?? join(homedir(), ".pace");
}

export function agentsRootDir(baseDir?: string): string {
  return join(resolvePaceHome(baseDir), "agents");
}

export function agentInstallDir(agent: SelectableAgentId, baseDir?: string): string {
  return join(agentsRootDir(baseDir), agent);
}

export function agentManifestPath(baseDir?: string): string {
  return join(agentsRootDir(baseDir), "manifest.json");
}

function emptyManifest(): ManagedAgentsManifest {
  return { version: 1, managed: {} };
}

function parseManifestText(text: string): ManagedAgentsManifest {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    throw new Error("Invalid agent install manifest version.");
  }
  const rawManaged = (parsed as { managed?: unknown }).managed;
  if (!rawManaged || typeof rawManaged !== "object" || Array.isArray(rawManaged)) {
    throw new Error("Invalid agent install manifest structure.");
  }
  return {
    version: 1,
    managed: rawManaged as Partial<Record<SelectableAgentId, ManagedAgentRecord>>,
  };
}

export function readManagedAgentsManifestSync(baseDir?: string): ManagedAgentsManifest {
  const path = agentManifestPath(baseDir);
  if (!existsSync(path)) return emptyManifest();
  return parseManifestText(readFileSync(path, "utf8"));
}

export async function readManagedAgentsManifest(baseDir?: string): Promise<ManagedAgentsManifest> {
  const path = agentManifestPath(baseDir);
  try {
    return parseManifestText(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyManifest();
    throw error;
  }
}

export async function writeManagedAgentsManifest(
  manifest: ManagedAgentsManifest,
  baseDir?: string,
): Promise<void> {
  const path = agentManifestPath(baseDir);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.manifest-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") await chmod(tempPath, 0o600);
    await rename(tempPath, path);
    if (process.platform !== "win32") await chmod(path, 0o600);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}
