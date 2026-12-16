import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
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

export type InstallTxPhase = "prepared" | "backed_up" | "target_swapped" | "manifest_committed" | "rolling_back";

export type InstallTxRecord = {
  version: 1;
  txId: string;
  agent: SelectableAgentId;
  action: "install" | "update" | "repair" | "remove";
  phase: InstallTxPhase;
  targetDir: string;
  stageDir?: string;
  backupDir?: string;
  previousRecord?: ManagedAgentRecord;
  nextRecord?: ManagedAgentRecord;
  updatedAt: string;
};

export class AgentInstallStorageError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "AgentInstallStorageError";
  }
}

export class AgentInstallRollbackError extends AgentInstallStorageError {
  constructor(
    message: string,
    readonly backupDir: string,
    cause?: unknown,
  ) {
    super(message, cause);
    this.name = "AgentInstallRollbackError";
  }
}

export type InstallFileOps = {
  rename: (oldPath: string, newPath: string) => Promise<void>;
  rm: (path: string, opts: { recursive?: boolean; force?: boolean }) => Promise<void>;
  unlink: (path: string) => Promise<void>;
  writeManifest: (manifest: ManagedAgentsManifest, baseDir?: string) => Promise<void>;
  writeJournal: (tx: InstallTxRecord, baseDir?: string) => Promise<void>;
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

export function installTxPath(baseDir?: string): string {
  return join(agentsRootDir(baseDir), ".install-tx.json");
}

function emptyManifest(): ManagedAgentsManifest {
  return { version: 1, managed: {} };
}

function parseManifestText(text: string): ManagedAgentsManifest {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    throw new AgentInstallStorageError("Invalid agent install manifest version.");
  }
  const rawManaged = (parsed as { managed?: unknown }).managed;
  if (!rawManaged || typeof rawManaged !== "object" || Array.isArray(rawManaged)) {
    throw new AgentInstallStorageError("Invalid agent install manifest structure.");
  }
  return {
    version: 1,
    managed: rawManaged as Partial<Record<SelectableAgentId, ManagedAgentRecord>>,
  };
}

function parseInstallTxText(text: string): InstallTxRecord {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new AgentInstallStorageError("Corrupted agent install transaction journal.");
  }
  const record = parsed as Partial<InstallTxRecord>;
  if (
    record.version !== 1 ||
    typeof record.txId !== "string" ||
    (record.agent !== "codex" && record.agent !== "agy") ||
    !["install", "update", "repair", "remove"].includes(String(record.action)) ||
    !["prepared", "backed_up", "target_swapped", "manifest_committed", "rolling_back"].includes(String(record.phase)) ||
    typeof record.targetDir !== "string"
  ) {
    throw new AgentInstallStorageError("Invalid agent install transaction journal fields.");
  }
  return record as InstallTxRecord;
}

export function hasPositivePaceOwnership(
  agent: SelectableAgentId,
  targetDir: string,
  manifest: ManagedAgentsManifest,
): { ok: true; record?: ManagedAgentRecord } | { ok: false; reason: string } {
  const record = manifest.managed[agent];
  const exists = existsSync(targetDir);
  if (!exists) {
    return { ok: true, ...(record ? { record } : {}) };
  }
  let stat;
  try {
    stat = lstatSync(targetDir);
  } catch (error) {
    return { ok: false, reason: `Cannot inspect ${targetDir}: ${String(error)}` };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      ok: false,
      reason: `Refusing to replace or delete ${targetDir}: path is not a regular Pace-owned directory.`,
    };
  }
  if (
    !record ||
    record.agent !== agent ||
    record.ownership !== "pace-managed" ||
    resolve(record.installDir) !== resolve(targetDir)
  ) {
    return {
      ok: false,
      reason: `Refusing to replace or delete ${targetDir}: missing positive pace-managed ownership record in manifest.json.`,
    };
  }
  return { ok: true, record };
}

export function readManagedAgentsManifestSync(baseDir?: string): ManagedAgentsManifest {
  const path = agentManifestPath(baseDir);
  if (!existsSync(path)) return emptyManifest();
  return parseManifestText(readFileSync(path, "utf8"));
}

export function readInstallTxJournalSync(baseDir?: string): InstallTxRecord | undefined {
  const path = installTxPath(baseDir);
  if (!existsSync(path)) return undefined;
  return parseInstallTxText(readFileSync(path, "utf8"));
}

export async function readManagedAgentsManifest(baseDir?: string): Promise<ManagedAgentsManifest> {
  const path = agentManifestPath(baseDir);
  try {
    return parseManifestText(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyManifest();
    if (error instanceof AgentInstallStorageError) throw error;
    throw new AgentInstallStorageError(`Failed to read agent manifest: ${String(error)}`, error);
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
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw new AgentInstallStorageError(`Failed to write agent manifest: ${String(error)}`, error);
  }
}

export async function readInstallTxJournal(baseDir?: string): Promise<InstallTxRecord | undefined> {
  const path = installTxPath(baseDir);
  try {
    return parseInstallTxText(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof AgentInstallStorageError) throw error;
    throw new AgentInstallStorageError(`Failed to read install transaction journal: ${String(error)}`, error);
  }
}

export async function writeInstallTxJournal(tx: InstallTxRecord, baseDir?: string): Promise<void> {
  const path = installTxPath(baseDir);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.install-tx-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(tx, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") await chmod(tempPath, 0o600);
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw new AgentInstallStorageError(`Failed to write install transaction journal: ${String(error)}`, error);
  }
}

export async function removeInstallTxJournal(
  baseDir?: string,
  unlinkFn: (path: string) => Promise<void> = unlink,
): Promise<void> {
  const path = installTxPath(baseDir);
  try {
    await unlinkFn(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new AgentInstallStorageError(
      `Failed to remove install transaction journal (${path}): ${String(error)}`,
      error,
    );
  }
}

function sameManagedRecord(a: ManagedAgentRecord | undefined, b: ManagedAgentRecord | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.agent === b.agent &&
    a.packageName === b.packageName &&
    a.version === b.version &&
    a.ownership === b.ownership &&
    a.installDir === b.installDir &&
    a.entrypoint === b.entrypoint &&
    a.installedAt === b.installedAt &&
    a.updatedAt === b.updatedAt &&
    a.verifiedHandshakeAt === b.verifiedHandshakeAt &&
    a.source === b.source
  );
}

/** Restore `manifest.managed[agent]` to `previousRecord` (or remove it) if on-disk state diverged. */
export async function restoreManifestRecordIfNeeded(
  agent: SelectableAgentId,
  previousRecord: ManagedAgentRecord | undefined,
  baseDir: string | undefined,
  writeManifestFn: (manifest: ManagedAgentsManifest, baseDir?: string) => Promise<void> = writeManagedAgentsManifest,
): Promise<void> {
  const current = await readManagedAgentsManifest(baseDir);
  if (sameManagedRecord(current.managed[agent], previousRecord)) {
    return;
  }
  const next: ManagedAgentsManifest = {
    version: 1,
    managed: { ...current.managed },
  };
  if (previousRecord) {
    next.managed[agent] = previousRecord;
  } else {
    delete next.managed[agent];
  }
  await writeManifestFn(next, baseDir);
}

function isWithinAgentsRoot(root: string, candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  const rel = relative(resolve(root), resolve(candidate));
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function restoreBackupDir(
  safeBackup: string | undefined,
  safeTarget: string,
  ops: InstallFileOps,
): Promise<void> {
  if (!safeBackup || !existsSync(safeBackup)) return;
  if (existsSync(safeTarget)) {
    try {
      await ops.rm(safeTarget, { recursive: true, force: true });
    } catch (error) {
      throw new AgentInstallRollbackError(
        `Recovery could not clear ${safeTarget}; preserved backup at ${safeBackup}: ${String(error)}`,
        safeBackup,
        error,
      );
    }
  }
  try {
    await ops.rename(safeBackup, safeTarget);
  } catch (error) {
    throw new AgentInstallRollbackError(
      `Recovery rollback failed; preserved backup at ${safeBackup}: ${String(error)}`,
      safeBackup,
      error,
    );
  }
}

export async function recoverPendingInstallTxLocked(
  baseDir?: string,
  customOps?: Partial<InstallFileOps>,
): Promise<InstallTxRecord | undefined> {
  const tx = await readInstallTxJournal(baseDir);
  if (!tx) return undefined;

  const ops: InstallFileOps = {
    rename,
    rm,
    unlink,
    writeManifest: writeManagedAgentsManifest,
    writeJournal: writeInstallTxJournal,
    ...customOps,
  };
  const root = agentsRootDir(baseDir);
  const safeTarget = isWithinAgentsRoot(root, tx.targetDir) ? tx.targetDir : undefined;
  const safeBackup = isWithinAgentsRoot(root, tx.backupDir) ? tx.backupDir : undefined;
  const safeStage = isWithinAgentsRoot(root, tx.stageDir) ? tx.stageDir : undefined;

  if (!safeTarget) {
    throw new AgentInstallStorageError(`Refusing recovery for out-of-root targetDir: ${tx.targetDir}`);
  }

  if (tx.phase === "prepared") {
    if (tx.action === "remove") {
      await restoreBackupDir(safeBackup, safeTarget, ops);
    } else if (safeBackup && existsSync(safeBackup)) {
      // Crash occurred during or after rename(targetDir, backupDir), possibly even after rename(stageDir, targetDir)
      await restoreBackupDir(safeBackup, safeTarget, ops);
    } else if (!tx.backupDir && safeStage && !existsSync(safeStage) && existsSync(safeTarget)) {
      // Fresh install crashed immediately after rename(stageDir, targetDir) before target_swapped journal write
      await ops.rm(safeTarget, { recursive: true, force: true });
    }
    await restoreManifestRecordIfNeeded(tx.agent, tx.previousRecord, baseDir, ops.writeManifest);
    if (safeStage && existsSync(safeStage)) {
      await ops.rm(safeStage, { recursive: true, force: true });
    }
    await removeInstallTxJournal(baseDir, ops.unlink);
    return tx;
  }

  if (tx.phase === "backed_up" || tx.phase === "rolling_back") {
    await restoreBackupDir(safeBackup, safeTarget, ops);
    if (!safeBackup && tx.action !== "remove" && existsSync(safeTarget)) {
      // Fresh install rollback after target swap before manifest commit
      await ops.rm(safeTarget, { recursive: true, force: true });
    }
    await restoreManifestRecordIfNeeded(tx.agent, tx.previousRecord, baseDir, ops.writeManifest);
    if (safeStage && existsSync(safeStage)) {
      await ops.rm(safeStage, { recursive: true, force: true });
    }
    await removeInstallTxJournal(baseDir, ops.unlink);
    return tx;
  }

  if (tx.phase === "target_swapped") {
    if (tx.action === "remove") {
      const manifest = await readManagedAgentsManifest(baseDir);
      delete manifest.managed[tx.agent];
      await ops.writeManifest(manifest, baseDir);
      await ops.writeJournal({ ...tx, phase: "manifest_committed", updatedAt: new Date().toISOString() }, baseDir);
      if (safeBackup && existsSync(safeBackup)) {
        await ops.rm(safeBackup, { recursive: true, force: true });
      }
      await removeInstallTxJournal(baseDir, ops.unlink);
      return tx;
    }

    if (existsSync(safeTarget) && tx.nextRecord) {
      const manifest = await readManagedAgentsManifest(baseDir);
      manifest.managed[tx.agent] = tx.nextRecord;
      await ops.writeManifest(manifest, baseDir);
      await ops.writeJournal({ ...tx, phase: "manifest_committed", updatedAt: new Date().toISOString() }, baseDir);
      if (safeBackup && existsSync(safeBackup)) {
        await ops.rm(safeBackup, { recursive: true, force: true });
      }
      await removeInstallTxJournal(baseDir, ops.unlink);
      return tx;
    }

    await restoreBackupDir(safeBackup, safeTarget, ops);
    await restoreManifestRecordIfNeeded(tx.agent, tx.previousRecord, baseDir, ops.writeManifest);
    if (safeStage && existsSync(safeStage)) {
      await ops.rm(safeStage, { recursive: true, force: true });
    }
    await removeInstallTxJournal(baseDir, ops.unlink);
    return tx;
  }

  // phase === "manifest_committed"
  if (safeStage && existsSync(safeStage)) {
    await ops.rm(safeStage, { recursive: true, force: true });
  }
  if (safeBackup && existsSync(safeBackup)) {
    await ops.rm(safeBackup, { recursive: true, force: true });
  }
  await removeInstallTxJournal(baseDir, ops.unlink);
  return tx;
}
