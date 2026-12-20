import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecord } from "../shared/config.js";
import type { Session } from "../shared/types.js";
import { normalizeProject, projectKey, type PaceStore } from "./sessions.js";
import { parseSession } from "./session-record.js";
import { legacyTargetId, parseLegacySession, remapLegacySession } from "./legacy-conversations.js";

const UUID_FILE = /^[0-9a-f-]{36}\.json$/i;
const SESSION_ARTIFACT = /^artifacts\/([^/\\]+\.md)$/;
const PROJECT_ARTIFACT = /^\.pace\/artifacts\/([^/\\]+\.md)$/;
const DETACHED_KEYS = new Set([
  "acpSessions", "agentSessions", "agentSession", "threadId", "threadTurnCount", "turnId",
  "contextByThread", "autoLaunchThreadId", "verifierThreadId", "mainThreadId", "mainAgentSession", "owner",
]);

export type HistoryImportResult = {
  imported: number;
  alreadyPresent: number;
  invalid: number;
  conflicts: number;
  artifactsCopied: number;
  artifactsMissing: number;
};

class HistoryArtifactConflict extends Error {}

function below(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function realpathForFutureDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(await realpathForFutureDirectory(parent), basename(absolute));
  }
}

function detachNativeState(session: Session): Session {
  const copy = structuredClone(session) as unknown as Record<string, unknown>;
  const scrub = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(scrub); return; }
    if (!isRecord(value)) return;
    for (const key of DETACHED_KEYS) delete value[key];
    for (const child of Object.values(value)) scrub(child);
  };
  scrub(copy);
  delete copy.activeTask;
  delete copy.deferredTurn;
  copy.queuedPrompts = [];
  const importedAt = new Date().toISOString();
  if (Array.isArray(copy.attempts)) for (const attempt of copy.attempts) {
    if (!isRecord(attempt) || !["pending", "running", "awaiting_user"].includes(String(attempt.status))) continue;
    attempt.status = "failed";
    attempt.finishedAt = importedAt;
    attempt.error = "Imported historical snapshot. Production execution state was detached and cannot resume in pace-overhaul.";
  }
  return copy as unknown as Session;
}

function artifactReferences(session: Session): string[] {
  const refs = new Set<string>();
  const add = (value: unknown) => { if (typeof value === "string") refs.add(value); };
  add(session.planArtifact);
  add(session.pendingPlanArtifact);
  add(session.executionSource?.artifact);
  for (const turn of [...session.turns, ...session.undoneTurns ?? []]) for (const ref of turn.artifacts ?? []) add(ref);
  for (const attempt of session.attempts ?? []) for (const observation of attempt.observations) for (const ref of observation.paths ?? []) add(ref);
  return [...refs];
}

function rewriteArtifactReferences(session: Session, references: Map<string, string>): void {
  const walk = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if ((key === "planArtifact" || key === "pendingPlanArtifact" || key === "artifact") && typeof child === "string") {
        value[key] = references.get(child) ?? child;
      } else if ((key === "artifacts" || key === "paths") && Array.isArray(child)) {
        value[key] = child.map(item => typeof item === "string" ? references.get(item) ?? item : item);
      } else walk(child);
    }
  };
  walk(session);
}

async function stableArtifactBytes(path: string, allowedDirectory: string): Promise<Buffer | undefined> {
  try {
    const [root, file] = await Promise.all([realpath(allowedDirectory), realpath(path)]);
    if (!below(root, file)) return;
    const before = await stat(file);
    if (!before.isFile()) return;
    const bytes = await readFile(file);
    const after = await stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || bytes.length !== after.size) return;
    return bytes;
  } catch { return; }
}

async function prepareArtifacts(
  store: PaceStore,
  sourceConversation: string,
  session: Session,
): Promise<{ snapshot: Session; rollback: () => Promise<void>; copied: number; missing: number }> {
  const sourceConversationArtifacts = join(sourceConversation, "artifacts");
  const sourceProjectArtifacts = join(session.projectPath, ".pace", "artifacts");
  const candidates = new Map<string, { bytes: Buffer; source: string; refs: Set<string> }>();
  const referenceMap = new Map<string, string>();
  let missing = 0;

  for (const ref of artifactReferences(session)) {
    let sourcePath: string | undefined;
    let allowedDirectory: string | undefined;
    let targetName: string | undefined;
    let rewritten = ref;
    const sessionMatch = SESSION_ARTIFACT.exec(ref);
    const projectMatch = PROJECT_ARTIFACT.exec(ref);
    if (sessionMatch) {
      sourcePath = join(sourceConversationArtifacts, sessionMatch[1]!);
      allowedDirectory = sourceConversationArtifacts;
      targetName = sessionMatch[1]!;
    } else if (projectMatch) {
      sourcePath = join(sourceProjectArtifacts, projectMatch[1]!);
      allowedDirectory = sourceProjectArtifacts;
      targetName = `project-${projectMatch[1]!}`;
      rewritten = `artifacts/${targetName}`;
    } else if (isAbsolute(ref)) {
      const path = resolve(ref);
      const sessionRoot = resolve(sourceConversationArtifacts);
      const projectRoot = resolve(sourceProjectArtifacts);
      if (below(sessionRoot, path) && /^artifacts[\\/][^/\\]+\.md$/.test(relative(sourceConversation, path))) {
        sourcePath = path;
        allowedDirectory = sourceConversationArtifacts;
        targetName = path.split(/[\\/]/).at(-1);
        rewritten = `artifacts/${targetName}`;
      } else if (below(projectRoot, path) && /^artifacts[\\/][^/\\]+\.md$/.test(relative(sourceProjectArtifacts, path))) {
        sourcePath = path;
        allowedDirectory = sourceProjectArtifacts;
        targetName = `project-${path.split(/[\\/]/).at(-1)}`;
        rewritten = `artifacts/${targetName}`;
      }
    }
    if (!sourcePath || !allowedDirectory || !targetName) continue;
    const bytes = await stableArtifactBytes(sourcePath, allowedDirectory);
    if (!bytes) { missing += 1; continue; }
    const current = candidates.get(targetName);
    if (current && !current.bytes.equals(bytes)) throw new HistoryArtifactConflict(`Artifact name collision: ${targetName}`);
    if (current) current.refs.add(ref);
    else candidates.set(targetName, { bytes, source: sourcePath, refs: new Set([ref]) });
    referenceMap.set(ref, rewritten);
  }

  const targetDirectory = join(store.conversationDir(session.projectPath, session.id), "artifacts");
  const created: Array<{ path: string; ino: number }> = [];
  let copied = 0;
  try {
    if (candidates.size) await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
    for (const [name, candidate] of candidates) {
      const target = join(targetDirectory, name);
      const existing = await lstat(target).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (existing) {
        if (!existing.isFile() || !(await readFile(target)).equals(candidate.bytes)) throw new HistoryArtifactConflict(`Development artifact already exists: ${name}`);
        continue;
      }
      const temporary = join(targetDirectory, `.${name}.${randomUUID()}.import.tmp`);
      try {
        await writeFile(temporary, candidate.bytes, { flag: "wx", mode: 0o600 });
        await link(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!(await readFile(target)).equals(candidate.bytes)) throw new HistoryArtifactConflict(`Development artifact already exists: ${name}`);
        continue;
      } finally { await rm(temporary, { force: true }).catch(() => {}); }
      const createdFile = await lstat(target);
      created.push({ path: target, ino: createdFile.ino });
      copied += 1;
    }
    const prepared = structuredClone(session);
    rewriteArtifactReferences(prepared, referenceMap);
    return {
      snapshot: prepared,
      copied,
      missing,
      rollback: async () => {
        await Promise.all(created.map(async file => {
          const current = await lstat(file.path).catch(() => undefined);
          if (current?.ino === file.ino) await rm(file.path, { force: true }).catch(() => {});
        }));
      },
    };
  } catch (error) {
    await Promise.all(created.map(file => rm(file.path, { force: true }).catch(() => {})));
    throw error;
  }
}

/** Copy read-only snapshots from a production Pace home into the isolated development store. */
export async function importProductionHistory(store: PaceStore, sourceBaseDir: string): Promise<HistoryImportResult> {
  const [source, target] = await Promise.all([realpathForFutureDirectory(sourceBaseDir), realpathForFutureDirectory(store.baseDir)]);
  const sourceToTarget = relative(source, target);
  const targetToSource = relative(target, source);
  const outside = (path: string) => path === ".." || path.startsWith(`..${sep}`);
  if (!outside(sourceToTarget) || !outside(targetToSource))
    throw new Error("Production and development Pace homes must be separate, non-nested directories");
  const result: HistoryImportResult = { imported: 0, alreadyPresent: 0, invalid: 0, conflicts: 0, artifactsCopied: 0, artifactsMissing: 0 };
  const seenByProject = new Map<string, Map<string, Session>>();
  const seenFor = async (projectPath: string) => {
    const key = projectKey(projectPath);
    let seen = seenByProject.get(key);
    if (!seen) {
      seen = new Map((await store.listSummaries(projectPath)).map(session => [session.id, session]));
      seenByProject.set(key, seen);
    }
    return seen;
  };
  for (const rootName of ["v2/sessions", "sessions"]) {
    const sourceSessions = join(source, rootName);
    const projects = await readdir(sourceSessions, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const project of projects.filter(item => item.isDirectory())) {
      const directory = join(sourceSessions, project.name);
      const files = await readdir(directory, { withFileTypes: true });
      for (const file of files.filter(item => item.isFile() && UUID_FILE.test(item.name))) {
      try {
        const raw: unknown = JSON.parse(await readFile(join(directory, file.name), "utf8"));
        if (!isRecord(raw) || typeof raw.projectPath !== "string" || projectKey(raw.projectPath) !== project.name) { result.invalid += 1; continue; }
        const session = rootName === "sessions"
          ? parseLegacySession(raw, normalizeProject(raw.projectPath))
          : parseSession(raw, normalizeProject(raw.projectPath));
        if (!session || `${session.id}.json`.toLowerCase() !== file.name.toLowerCase()) { result.invalid += 1; continue; }
        const seen = await seenFor(session.projectPath);
        if (rootName === "sessions" && seen.has(session.id)) {
          if (seen.get(session.id)?.legacySourceId === session.id) { result.alreadyPresent += 1; continue; }
          remapLegacySession(session, legacyTargetId(session.projectPath, session.id));
        }
        if (seen.has(session.id)) { result.alreadyPresent += 1; continue; }
        const snapshot = detachNativeState(session);
        let copied = 0, missing = 0;
        const imported = await store.importSnapshot(snapshot, async current => {
          const prepared = await prepareArtifacts(store, join(directory, file.name.slice(0, -5)), current);
          copied = prepared.copied;
          missing = prepared.missing;
          return { snapshot: prepared.snapshot, rollback: prepared.rollback };
        });
        if (imported) {
          result.imported += 1;
          result.artifactsCopied += copied;
          result.artifactsMissing += missing;
          seen.set(snapshot.id, snapshot);
        } else result.alreadyPresent += 1;
      } catch (error) {
        if (error instanceof HistoryArtifactConflict) result.conflicts += 1;
        else result.invalid += 1;
      }
      }
    }
  }
  return result;
}
