import { publicSnapshot } from "./public-transcript.js";
import { acquireProcessLock, ownerIsLive, processIsLive, readOwner, type LockOwner, type ProcessLock } from "./process-lock.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolvePaceHome } from "../shared/pace-home.js";
import { basename, dirname, resolve, join } from "node:path";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { DEFAULT_CONFIG, isRecord, parseConfig } from "../shared/config.js";
import type { Config, Notice, QueuedOperation, Session } from "../shared/types.js";
import { normalizeProject, projectKey } from "./session-model.js";
import { conversationMetadata, parseSession, parseSessionSummary } from "./session-record.js";
import { legacySessionSummaries, parseLegacySession, remapLegacySession, relocateLegacyArtifacts } from "./legacy-conversations.js";
import { keyedRecords, reapplyChanges, SessionConflictError } from "./sessions-revisions.js";
export { SessionConflictError } from "./sessions-revisions.js";
export { normalizeProject, projectKey, newSession, rewindConversation, deleteConversationTurn, undoConversationTurn, retryableTurn } from "./session-model.js";
export { parseSessionSummary } from "./session-record.js";

export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(resolve(path, ".."), { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
type Activation = boolean | (() => boolean);
type SessionIdentity = Pick<Session, "id" | "projectPath">;
const writeQueues = new Map<string, Promise<unknown>>();
const snapshotBaseline = Symbol("PaceStore session baseline");
type SnapshotSession = Session & { [snapshotBaseline]?: Session };
const revisionBaselines = new Map<string, WeakRef<Session>>();
const recentRevisionBaselines = new Map<string, Session>();
const executionScope = new AsyncLocalStorage<{ key: string; active: boolean; kind: "execution" | "idle" }>();
const activeAttempts = new Set<string>();
const releasedAttempts = new Set<string>();
const MAX_TRACKED_REVISIONS = 2000;
const MAX_STRONG_REVISION_BASELINES = 4;

function attachBaseline(session: Session, baseline: Session): void {
  // Enumerable symbols survive object spread, but JSON and structuredClone omit
  // them. A copied session therefore keeps only the baseline it actually uses.
  Object.defineProperty(session, snapshotBaseline, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: baseline,
  });
}

function attemptKey(session: SessionIdentity, attemptId: string): string {
  return `${resolve(session.projectPath)}:${session.id}:${attemptId}`;
}
function validateDispatchedLifecycle(previous: Session | undefined, next: Session): void {
  const saved = new Map((previous?.dispatchedOperations ?? []).map(record => [record.id, record]));
  const current = new Map((next.dispatchedOperations ?? []).map(record => [record.id, record]));
  const allowed: Record<string, readonly string[]> = {
    waiting: ["waiting", "dispatched"],
    dispatched: ["dispatched", "delivered", "completed", "interrupted"],
    delivered: ["delivered", "completed", "interrupted"],
    completed: ["completed"],
    interrupted: ["interrupted"],
  };
  for (const [id, prior] of saved) {
    const record = current.get(id);
    if (!record) throw new Error(`Dispatched operation ${id} cannot be removed from durable history`);
    const allowedTransition = allowed[prior.state]?.includes(record.state) ||
      (prior.state === "dispatched" && record.state === "waiting" && record.outcome === "deferred");
    if (!allowedTransition)
      throw new Error(`Invalid queued operation lifecycle transition: ${prior.state} -> ${record.state}`);
    if (!isDeepStrictEqual(prior.operation, record.operation))
      throw new Error(`Dispatched operation ${id} identity cannot change`);
  }
}
export function registerActiveAttempt(session: SessionIdentity, attemptId: string): () => void {
  const key = attemptKey(session, attemptId);
  releasedAttempts.delete(key);
  activeAttempts.add(key);
  return () => { activeAttempts.delete(key); releasedAttempts.add(key); };
}
export function isActiveAttempt(session: SessionIdentity, attemptId: string): boolean {
  return activeAttempts.has(attemptKey(session, attemptId));
}

async function attemptOwnerIsLive(session: SessionIdentity, id: string, owner?: LockOwner): Promise<boolean> {
  if (isActiveAttempt(session, id)) return true;
  if (!owner) return false;
  if (releasedAttempts.has(attemptKey(session, id))) return !!owner.child && await processIsLive(owner.child);
  return ownerIsLive(owner);
}

export class PaceStore {
  private activationQueue: Promise<void> = Promise.resolve();
  constructor(
    readonly baseDir = resolvePaceHome(),
    readonly notice: Notice = () => {},
  ) {}
  get dataDir(): string { return join(this.baseDir, "v2"); }
  get configPath(): string { return join(this.dataDir, "config.json"); }
  sessionDir(project: string): string {
    return join(this.dataDir, "sessions", projectKey(project));
  }
  conversationDir(project: string, sessionId: string): string {
    return join(this.sessionDir(project), sessionId);
  }
  async saveFeedback(session: Session, comment = ""): Promise<string> {
    const capturedAt = new Date().toISOString();
    const id = randomUUID();
    const file = `${capturedAt.replace(/[:.]/g, "-")}-${id}.json`;
    const directory = join(this.baseDir, "feedback", "inbox");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, file);
    await atomicJson(path, {
      version: 1,
      id,
      capturedAt,
      comment,
      projectPath: session.projectPath,
      session: publicSnapshot(session, structuredClone(session)),
    });
    return path;
  }
  async loadConfig(): Promise<Config> {
    try { return parseConfig(JSON.parse(await readFile(this.configPath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(DEFAULT_CONFIG);
      this.notice(`Config unavailable: ${String(error)}`); throw error;
    }
  }
  async saveConfig(config: Config): Promise<void> {
    await atomicJson(this.configPath, parseConfig(config));
  }
  /** Import one historical snapshot without replacing any existing development conversation. */
  async importSnapshot(
    snapshot: Session,
    prepare?: (snapshot: Session) => Promise<{ snapshot: Session; rollback?: () => Promise<void> }>,
  ): Promise<boolean> {
    if (snapshot.metadataOnly) throw new Error("Cannot import picker metadata as a conversation");
    return this.serial(snapshot, async () => {
      if (await this.readSaved(snapshot)) return false;
      let rollback: (() => Promise<void>) | undefined;
      try {
        const prepared = prepare ? await prepare(structuredClone(snapshot)) : { snapshot };
        rollback = prepared.rollback;
        if (prepared.snapshot.id !== snapshot.id || normalizeProject(prepared.snapshot.projectPath) !== normalizeProject(snapshot.projectPath))
          throw new Error("An imported conversation must preserve its ID and project");
        const candidate = { ...prepared.snapshot, revision: 1 };
        const persisted = parseSession(publicSnapshot(candidate, JSON.parse(JSON.stringify(candidate))), normalizeProject(candidate.projectPath));
        if (!persisted) throw new Error("Cannot import invalid Pace conversation history");
        await atomicJson(this.key(persisted), persisted);
        void this.cacheMetadata(persisted).catch(() => {});
        this.track(persisted);
        return true;
      } catch (error) {
        await rollback?.().catch(() => {});
        throw error;
      }
    });
  }
  async load(project: string, sessionId: string): Promise<Session | undefined> {
    const path = this.key({ projectPath: project, id: sessionId });
    let session: Session | undefined;
    try {
      const raw: unknown = JSON.parse(await readFile(path, "utf8"));
      session = parseSession(raw, normalizeProject(project));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        session = await this.importLegacySession(project, sessionId);
      } else {
        this.notice(`Session ${sessionId} unavailable: ${String(error)}`);
        return;
      }
    }
    if (session) {
      this.track(session);
      await this.recoverInterruptedAttempts(session, false);
    }
    return session;
  }
  private async importLegacySession(project: string, id: string): Promise<Session | undefined> {
    const summary = (await this.listSummaries(project)).find(item => item.id === id);
    if (!summary?.legacySourceId) return;
    return this.serial(summary, async () => {
      const saved = await this.readSaved(summary);
      if (saved) {
        if (saved.legacySourceId !== summary.legacySourceId) throw new Error("Conversation ID changed; reopen the conversation picker");
        return saved;
      }
      const source = join(this.baseDir, "sessions", projectKey(project));
      const path = join(source, `${summary.legacySourceId}.json`);
      const session = parseLegacySession(JSON.parse(await readFile(path, "utf8")), normalizeProject(project));
      if (!session || session.id !== summary.legacySourceId) throw new Error("Invalid saved conversation; original data is unchanged");
      for (const lock of [`${path}.execution`, ...(session.attempts ?? []).filter(item => ["running", "awaiting_user"].includes(item.status))
        .map(item => `${path}.attempt-${encodeURIComponent(item.id)}`)]) {
        const owner = await readOwner(lock);
        if (owner && await ownerIsLive(owner)) throw new Error("Wait for the previous Pace process to finish this conversation");
      }
      for (const attempt of session.attempts ?? [])
        if (["running", "awaiting_user"].includes(attempt.status) && attempt.owner && await ownerIsLive(attempt.owner))
          throw new Error("Wait for the previous Pace process to finish this conversation");
      remapLegacySession(session, id);
      const copyIfPresent = async (from: string, to: string) => {
        const exists = await stat(from).then(() => true).catch(error => { if (error.code === "ENOENT") return false; throw error; });
        if (exists) await cp(from, to, { recursive: true, force: false });
      };
      await copyIfPresent(join(source, summary.legacySourceId!), this.conversationDir(project, id));
      await copyIfPresent(join(source, "edit-blobs"), join(this.sessionDir(project), "edit-blobs"));
      relocateLegacyArtifacts(session, join(source, summary.legacySourceId!), this.conversationDir(project, id));
      return this.write(session, 0, false);
    });
  }
  async list(project: string): Promise<Session[]> {
    const sessions: Session[] = [];
    for (const summary of await this.listSummaries(project)) {
      try {
        const session = await this.load(project, summary.id);
        if (session) sessions.push(session);
      } catch (error) { this.notice(`Session ${summary.id} unavailable: ${String(error)}`); }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async listSummaries(project: string): Promise<Session[]> {
    const path = this.sessionDir(project);
    const files = await readdir(path).catch(error => {
      if (error.code !== "ENOENT") this.notice(`Sessions unavailable: ${String(error)}`);
      return [];
    });
    const sessions: Session[] = [];
    for (const file of files.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
      try {
        const session = await this.readMetadata(path, file);
        if (session) sessions.push(session);
        else this.notice(`Ignoring invalid session ${file}`);
      } catch { this.notice(`Ignoring unreadable session ${file}`); }
    }
    try {
      const deleted = await readdir(join(path, "legacy-deleted")).catch(error => { if (error.code === "ENOENT") return []; throw error; });
      sessions.push(...await legacySessionSummaries(this.baseDir, normalizeProject(project), sessions, deleted.map(name => name.replace(/\.json$/, ""))));
    }
    catch (error) { this.notice(`Older conversations unavailable: ${String(error)}`); }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private async readMetadata(directory: string, file: string): Promise<Session | undefined> {
    const path = join(directory, file), cache = join(directory, "metadata", file);
    const info = await stat(path);
    const source = JSON.stringify([info.size, info.mtimeMs, info.ctimeMs, info.ino]);
    const parse = (value: unknown) => {
      if (!isRecord(value) || typeof value.projectPath !== "string" || projectKey(value.projectPath) !== basename(directory)) return;
      const metadata = parseSessionSummary(value, normalizeProject(value.projectPath));
      return metadata?.id === file.slice(0, -5) ? metadata : undefined;
    };
    try {
      const saved = JSON.parse(await readFile(cache, "utf8"));
      if (isRecord(saved) && saved.version === 3 && saved.source === source) {
        const metadata = parse(saved.record);
        if (metadata) return metadata;
      }
    } catch { /* Missing/stale caches are rebuilt from the authoritative file. */ }
    const raw = JSON.parse(await readFile(path, "utf8"));
    const full = isRecord(raw) && typeof raw.projectPath === "string" ? parseSession(raw, normalizeProject(raw.projectPath)) : undefined;
    const metadata = full ? parse(full) : undefined;
    if (metadata) void atomicJson(cache, { version: 3, source, record: metadata }).catch(() => {});
    return metadata;
  }
  private async cacheMetadata(session: Session): Promise<void> {
    const info = await stat(this.key(session));
    await atomicJson(join(this.sessionDir(session.projectPath), "metadata", `${session.id}.json`), {
      version: 3, source: JSON.stringify([info.size, info.mtimeMs, info.ctimeMs, info.ino]),
      record: conversationMetadata(session),
    });
  }
  async listProjects(options?: { summariesOnly?: boolean }): Promise<{ projectPath: string; exists: boolean; sessions: Session[] }[]> {
    const projects: { projectPath: string; exists: boolean; sessions: Session[] }[] = [];
    const seen = new Set<string>();
    for (const root of [join(this.dataDir, "sessions"), join(this.baseDir, "sessions")]) {
      const legacy = root !== join(this.dataDir, "sessions");
      const entries = await readdir(root, { withFileTypes: true }).catch(error => {
        if (error.code !== "ENOENT") this.notice(`Projects unavailable: ${String(error)}`);
        return [];
      });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const directory = join(root, entry.name);
        const files = await readdir(directory).catch(() => []);
        for (const file of files.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
          try {
            let value: unknown;
            if (legacy && options?.summariesOnly) {
              try { value = JSON.parse(await readFile(join(directory, "metadata", file), "utf8")).record; }
              catch { /* Discover the path from the full record if no cache exists. */ }
            }
            value ??= !legacy && options?.summariesOnly ? await this.readMetadata(directory, file)
              : JSON.parse(await readFile(join(directory, file), "utf8"));
            if (!isRecord(value) || typeof value.projectPath !== "string" || projectKey(value.projectPath) !== entry.name) continue;
            const projectPath = normalizeProject(value.projectPath);
            if (seen.has(projectPath)) break;
            const valid = legacy ? parseLegacySession(value, projectPath, true) : parseSessionSummary(value, projectPath);
            if (!valid) continue;
            const sessions = options?.summariesOnly ? await this.listSummaries(projectPath) : await this.list(projectPath);
            if (!sessions.length) continue;
            const exists = await stat(projectPath).then(info => info.isDirectory()).catch(() => false);
            projects.push({ projectPath, exists, sessions });
            seen.add(projectPath);
            break;
          } catch { /* Another session in the directory may still be valid. */ }
        }
      }
    }
    return projects.sort((a, b) => (b.sessions[0]?.updatedAt ?? "").localeCompare(a.sessions[0]?.updatedAt ?? ""));
  }
  /** Move sessions from a missing project path to an existing project directory.
   * The original directory is retained outside session discovery as a rollback copy. */
  async reconnectProject(from: string, to: string): Promise<number> {
    const oldProject = normalizeProject(from);
    const newProject = normalizeProject(to);
    if (oldProject === newProject) throw new Error("Choose a different project path");
    if (await stat(oldProject).then(() => true).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    })) throw new Error("The original project path still exists");
    if (!await stat(newProject).then(info => info.isDirectory()).catch(() => false))
      throw new Error("The new project path must be an existing directory");
    // Older conversations must be writable in the current namespace before relocation.
    await this.list(oldProject);
    const source = this.sessionDir(oldProject);
    const target = this.sessionDir(newProject);
    if (await stat(target).then(() => true).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    })) throw new Error("The new project already has saved sessions");
    const files = await readdir(source);
    const sessionFiles = files.filter(name => /^[0-9a-f-]{36}\.json$/.test(name));
    if (!sessionFiles.length) throw new Error("No saved sessions at the original project path");
    const sessions: Session[] = [];
    for (const file of sessionFiles) {
      const value: unknown = JSON.parse(await readFile(join(source, file), "utf8"));
      const session = parseSession(value, oldProject);
      if (!session || `${session.id}.json` !== file) throw new Error(`Invalid saved session: ${file}`);
      sessions.push({ ...session, projectPath: newProject });
    }
    let activeId: string | undefined;
    if (files.includes("active.json")) {
      const active: unknown = JSON.parse(await readFile(join(source, "active.json"), "utf8"));
      if (!isRecord(active) || typeof active.id !== "string" || !sessions.some(item => item.id === active.id))
        throw new Error("Invalid active session at the original project path");
      activeId = active.id;
    }
    const root = join(this.dataDir, "sessions");
    const staged = join(root, `.reconnect-${randomUUID()}`);
    const archiveRoot = join(this.baseDir, "reconnected");
    const archive = join(archiveRoot, `${projectKey(oldProject)}-${randomUUID()}`);
    await mkdir(staged, { recursive: true });
    try {
      for (const session of sessions) {
        await atomicJson(join(staged, `${session.id}.json`), session);
        const convoDir = join(source, session.id);
        if (await stat(convoDir).then(s => s.isDirectory()).catch(() => false)) {
          await cp(convoDir, join(staged, session.id), { recursive: true });
        }
      }
      if (activeId) await atomicJson(join(staged, "active.json"), { id: activeId });
      await mkdir(archiveRoot, { recursive: true });
      await rename(source, archive);
      try {
        await rename(staged, target);
      } catch (error) {
        await rename(archive, source);
        throw error;
      }
      for (const session of sessions) if (session.legacySourceId)
        await atomicJson(join(source, "legacy-deleted", `${session.legacySourceId}.json`), { reconnectedTo: newProject });
      return sessions.length;
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => {});
    }
  }
  async latest(project: string): Promise<Session | undefined> {
    const summaries = await this.listSummaries(project);
    let selected = summaries[0];
    for (const directory of [this.sessionDir(project), join(this.baseDir, "sessions", projectKey(project))]) {
      try {
        const active: unknown = JSON.parse(await readFile(join(directory, "active.json"), "utf8"));
        if (isRecord(active) && typeof active.id === "string") {
          const match = summaries.find(item => item.id === active.id);
          if (match) { selected = match; break; }
        }
      } catch { /* Fall back to the newest valid conversation. */ }
    }
    return selected ? this.load(project, selected.id) : undefined;
  }
  /** A running record with no live owner belongs to a previous Pace process or a stopped run. */
  async recoverInterruptedAttempts(session: Session, activate: Activation = false): Promise<boolean> {
    const candidates = (session.attempts ?? []).filter(attempt =>
      ["running", "awaiting_user"].includes(attempt.status) && !isActiveAttempt(session, attempt.id));
    const interrupted: string[] = [];
    for (const attempt of candidates) {
      try {
        const owner = await readOwner(`${this.key(session)}.attempt-${encodeURIComponent(attempt.id)}`) ?? attempt.owner;
        if (await attemptOwnerIsLive(session, attempt.id, owner)) continue;
        interrupted.push(attempt.id);
      } catch { /* An unknown owner is protected until it can be inspected. */ }
    }
    const dispatchedCandidates = (session.dispatchedOperations ?? []).filter(record =>
      record.state === "dispatched" || record.state === "delivered");
    const executionOwner = dispatchedCandidates.length
      ? await readOwner(`${this.key(session)}.execution`).catch(() => undefined)
      : undefined;
    const executionLive = executionOwner ? await ownerIsLive(executionOwner).catch(() => true) : false;
    const interruptedDispatched: string[] = [];
    for (const record of dispatchedCandidates) {
      if (record.attemptId) {
        if (isActiveAttempt(session, record.attemptId)) continue;
        if (!interrupted.includes(record.attemptId)) {
          const attempt = (session.attempts ?? []).find(item => item.id === record.attemptId);
          if (attempt && ["running", "awaiting_user"].includes(attempt.status)) continue;
          if (!attempt && executionLive) continue;
        }
        interruptedDispatched.push(record.id);
      } else if (!executionLive) {
        interruptedDispatched.push(record.id);
      }
    }
    if (!interrupted.length && !interruptedDispatched.length) return false;
    const recovered = await this.update(session, async latest => {
      let interruptedLeadAttempt = false;
      for (const attempt of latest.attempts ?? []) {
        if (!interrupted.includes(attempt.id) || !["running", "awaiting_user"].includes(attempt.status) || isActiveAttempt(latest, attempt.id)) continue;
        const owner = await readOwner(`${this.key(latest)}.attempt-${encodeURIComponent(attempt.id)}`).catch(() => attempt.owner) ?? attempt.owner;
        if (await attemptOwnerIsLive(session, attempt.id, owner)) continue;
        attempt.status = "failed";
        attempt.finishedAt = new Date().toISOString();
        attempt.error ??= "Pace stopped before this execution's final state was saved; continue from the saved thread and observations.";
        if (attempt.role === "main" || attempt.role === "scout" || attempt.role === "verifier") {
          interruptedLeadAttempt = true;
        }
        if ((attempt.role === "main" || attempt.role === "scout") && latest.activeTask?.id === attempt.taskId) {
          latest.activeTask.assessment = "unknown";
          if (latest.activeTask.workflow) { latest.activeTask.workflow.status = "pending"; latest.activeTask.workflow.needsAssessment = true; }
        }
      }
      const interruptedDeferredOp = !!latest.deferredTurn?.operation?.id && interruptedDispatched.includes(latest.deferredTurn.operation.id);
      for (const record of latest.dispatchedOperations ?? []) {
        if (!interruptedDispatched.includes(record.id)) continue;
        if (record.state !== "dispatched" && record.state !== "delivered") continue;
        if (record.attemptId && isActiveAttempt(latest, record.attemptId)) continue;
        record.state = "interrupted";
        record.outcome = "uncertain";
        record.completedAt ??= new Date().toISOString();
        record.error ??= "Pace stopped before this dispatched operation completed; it was not returned to the queue to avoid duplicate execution.";
      }
      if ((interruptedLeadAttempt || interruptedDeferredOp) && latest.deferredTurn) {
        // An interrupted lead attempt or deferred operation may already have executed; never replay it automatically.
        latest.deferredTurn = undefined;
      }
    }, activate);
    Object.assign(session, recovered);
    if (!("deferredTurn" in recovered)) delete session.deferredTurn;
    this.track(session);
    return true;
  }
  /** All admission takes the write lock before inspecting/acquiring execution ownership. */
  private async claim(identity: SessionIdentity, idle = false): Promise<ProcessLock> {
    return this.serial(identity, async () => {
      const lease = await acquireProcessLock(`${this.key(identity)}.execution`, false, idle);
      try {
        // An admitted attempt may not have reached its first durable write yet.
        if (idle) {
          const path = this.key(identity), directory = dirname(path), prefix = basename(path) + ".attempt-";
          for (const name of await readdir(directory)) {
            if (!name.startsWith(prefix) || /\.(?:tmp|recovery)$/.test(name)) continue;
            const owner = await readOwner(join(directory, name));
            if (owner && await ownerIsLive(owner)) throw new Error("Session execution is owned by an admitted attempt; wait for it to finish");
          }
        }
        const latest = await this.readSaved(identity);
        for (const attempt of latest?.attempts ?? []) {
          if (!["running", "awaiting_user"].includes(attempt.status) || !idle && (attempt.role === "aside" || attempt.role === "status" && !["checkpoint", "native_compaction"].includes(attempt.stage))) continue;
          const owner = await readOwner(`${this.key(identity)}.attempt-${encodeURIComponent(attempt.id)}`) ?? attempt.owner;
          if (await attemptOwnerIsLive(identity, attempt.id, owner)) throw new Error("Session execution is owned by an active attempt; wait for it to finish");
        }
        return lease;
      } catch (error) { await lease.release(); throw error; }
    });
  }
  async withExecution<T>(session: Session, work: () => Promise<T>): Promise<T> {
    const current = executionScope.getStore();
    if (current?.active && current.kind === "execution" && current.key === this.key(session)) return work();
    const lease = await this.claim(session);
    const scope = { key: this.key(session), active: true, kind: "execution" as const };
    try {
      return await executionScope.run(scope, async () => {
        await this.saveChanges(session, false);
        return work();
      });
    } finally { scope.active = false; await lease.release(); }
  }
  /** Claim the exact durable queue revision and keep execution ownership through dispatch. */
  async withQueuedOperation<T>(
    identity: SessionIdentity,
    expected: QueuedOperation,
    work: (session: Session, operation: QueuedOperation) => Promise<T>,
    validate: (session: Session, operation: QueuedOperation) => boolean = () => true,
  ): Promise<T | undefined> {
    const lease = await this.claim(identity);
    const scope = { key: this.key(identity), active: true, kind: "execution" as const };
    try {
      const durableExpected = JSON.parse(JSON.stringify(expected)) as typeof expected;
      return await executionScope.run(scope, async () => {
        const saved = await this.serial(identity, async () => {
          const latest = await this.readSaved(identity);
          if (!latest || latest.id !== durableExpected.sessionId || durableExpected.sessionId !== identity.id) return undefined;
          const index = (latest.queuedPrompts ?? []).findIndex(item => typeof item !== "string" && item.id === durableExpected.id);
          const current = index < 0 ? undefined : latest.queuedPrompts![index];
          if (!current || typeof current === "string" || !isDeepStrictEqual(current, durableExpected) || !validate(latest, current)) return undefined;
          const previous = latest.dispatchedOperations?.find(record => record.id === durableExpected.id);
          if (previous && previous.state !== "waiting") return undefined;
          latest.queuedPrompts!.splice(index, 1);
          const record = { id: current.id, operation: { ...current }, state: "dispatched" as const, claimedAt: new Date().toISOString() };
          latest.dispatchedOperations = [...(latest.dispatchedOperations ?? []).filter(entry => entry.id !== current.id), record];
          return this.write(latest, latest.revision ?? 0, false);
        });
        if (!saved) return undefined;
        const claimed = saved.dispatchedOperations?.find(record => record.id === durableExpected.id)?.operation;
        if (!claimed) throw new Error("Queued operation claim was not persisted");
        return work(saved, claimed);
      });
    } finally { scope.active = false; await lease.release(); }
  }
  /** Hold admission throughout file restoration as well as the final state write. */
  async withIdleSession<T>(identity: SessionIdentity, work: (latest: Session) => Promise<T>): Promise<T> {
    const lease = await this.claim(identity, true);
    const scope = { key: this.key(identity), active: true, kind: "idle" as const };
    try {
      const latest = await this.readSaved(identity) ?? ("turns" in identity && !(identity as Session).revision ? structuredClone(identity as Session) : undefined);
      if (!latest) throw new Error("Pace session not found");
      this.track(latest);
      return await executionScope.run(scope, () => work(latest));
    } finally { scope.active = false; await lease.release(); }
  }
  async ownAttempt(identity: SessionIdentity, id: string): Promise<ProcessLock> {
    return this.serial(identity, async () => {
      const owner = await readOwner(`${this.key(identity)}.execution`);
      if (owner?.idle && await ownerIsLive(owner)) throw new Error("Session history or context change is owned; wait for it to finish");
      return acquireProcessLock(`${this.key(identity)}.attempt-${encodeURIComponent(id)}`);
    });
  }
  async activate(session: Session): Promise<void> {
    const write = () => atomicJson(
      join(this.sessionDir(session.projectPath), "active.json"),
      { id: session.id },
    );
    const pending = this.activationQueue.then(write, write);
    this.activationQueue = pending.catch(() => {});
    await pending;
  }
  private key(session: SessionIdentity): string {
    if (!/^[0-9a-f-]{36}$/.test(session.id)) throw new Error("Invalid Pace session ID");
    const path = resolve(this.sessionDir(session.projectPath), `${session.id}.json`);
    const canonical = (value: string): string => { try { return realpathSync(value); } catch { const parent = resolve(value, ".."); return parent === value ? value : join(canonical(parent), value.slice(parent.length + 1)); } };
    return canonical(path);
  }
  private track(session: Session): void {
    const baseline = structuredClone(session);
    attachBaseline(session, baseline);
    const key = `${this.key(session)}:${session.revision ?? 0}`;
    revisionBaselines.set(key, new WeakRef(baseline));
    recentRevisionBaselines.delete(key);
    recentRevisionBaselines.set(key, baseline);
    while (recentRevisionBaselines.size > MAX_STRONG_REVISION_BASELINES)
      recentRevisionBaselines.delete(recentRevisionBaselines.keys().next().value!);
    while (revisionBaselines.size > MAX_TRACKED_REVISIONS)
      revisionBaselines.delete(revisionBaselines.keys().next().value!);
  }
  /** Release store-owned strong snapshots when the UI unloads an idle history. */
  releaseSession(session: SessionIdentity): void {
    const prefix = `${this.key(session)}:`;
    for (const key of recentRevisionBaselines.keys()) if (key.startsWith(prefix)) recentRevisionBaselines.delete(key);
    for (const key of revisionBaselines.keys()) if (key.startsWith(prefix)) revisionBaselines.delete(key);
  }
  private async readSaved(identity: SessionIdentity): Promise<Session | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(this.key(identity), "utf8"));
      const session = parseSession(value, normalizeProject(identity.projectPath));
      if (!session || session.id !== identity.id) throw new Error("Saved Pace session is invalid");
      return session;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  private async serial<T>(identity: SessionIdentity, operation: () => Promise<T>): Promise<T> {
    const key = this.key(identity);
    const previous = writeQueues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      const lock = await acquireProcessLock(`${key}.write-lock`, true);
      try { return await operation(); } finally { await lock.release(); }
    });
    writeQueues.set(key, pending);
    try { return await pending; }
    finally { if (writeQueues.get(key) === pending) writeQueues.delete(key); }
  }
  private async write(session: Session, revision: number, activate: Activation): Promise<Session> {
    if (session.metadataOnly) throw new Error("Load the full conversation before saving picker metadata");
    validateDispatchedLifecycle(await this.readSaved(session), session);
    const scope = executionScope.getStore();
    if (!scope?.active || scope.key !== this.key(session)) {
      const latest = await this.readSaved(session);
      if (latest && (latest.threadId !== session.threadId || latest.turns.some(turn => !session.turns.some(item => item.at === turn.at)))) {
        const owner = await readOwner(`${this.key(session)}.execution`);
        if (owner && await ownerIsLive(owner)) throw new Error("Session execution is owned; wait before changing history or context");
      }
    }
    session.revision = revision + 1;
    session.updatedAt = new Date().toISOString();
    // Validate the version before any projection or normalization.
    const persisted = parseSession(publicSnapshot(session, JSON.parse(JSON.stringify(session))), normalizeProject(session.projectPath));
    if (!persisted) throw new Error("Cannot save invalid Pace session");
    await atomicJson(this.key(persisted), persisted);
    // This derived cache may fail without invalidating the durable conversation.
    void this.cacheMetadata(persisted).catch(() => {});
    this.track(persisted);
    if (typeof activate === "function" ? activate() : activate) await this.activate(persisted);
    return persisted;
  }
  private refreshCaller(caller: Session, captured: Session, saved: Session): void {
    const target = caller as unknown as Record<string, unknown>;
    const before = captured as unknown as Record<string, unknown>;
    const after = saved as unknown as Record<string, unknown>;
    const trackedBaseline = (saved as SnapshotSession)[snapshotBaseline] ?? structuredClone(saved);
    let baseline = trackedBaseline as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      let value = after[key];
      if (key !== "revision" && key !== "updatedAt" && !isDeepStrictEqual(target[key], before[key])) {
        // Preserve edits made during I/O AND independent records merged from
        // disk. Keeping the whole local array would delete unseen records on
        // the next save, because its baseline already contains those records.
        const [baseValue, localValue, savedValue] = [before[key], target[key], after[key]]
          .map(item => item === undefined ? undefined : JSON.parse(JSON.stringify(item)));
        try { value = reapplyChanges(baseValue, localValue, savedValue, key); }
        catch (error) {
          if (!(error instanceof SessionConflictError)) throw error;
          // The write already committed. Retain the conflicting local intent
          // and its original baseline so a later save still fails closed.
          if (baseline === trackedBaseline) baseline = structuredClone(trackedBaseline) as unknown as Record<string, unknown>;
          if (Object.hasOwn(before, key)) baseline[key] = structuredClone(before[key]);
          else delete baseline[key];
          continue;
        }
      }
      if (isDeepStrictEqual(target[key], value)) continue;
      if (keyedRecords.has(key) && Array.isArray(target[key]) && Array.isArray(value)) {
        const existing = new Map((target[key] as Record<string, unknown>[]).map(record => [record.id, record]));
        target[key] = (value as Record<string, unknown>[]).map(record => {
          const current = existing.get(record.id);
          return isDeepStrictEqual(current, record) ? current : structuredClone(record);
        });
      } else if (value !== undefined) target[key] = structuredClone(value);
      else delete target[key];
    }
    attachBaseline(caller, baseline as unknown as Session);
  }
  refreshQueue(
    session: Session,
    prompts: Session["queuedPrompts"],
    dispatchedOperations?: Session["dispatchedOperations"],
    hasDispatchedUpdate = false,
  ): void {
    session.queuedPrompts = structuredClone(prompts);
    if (hasDispatchedUpdate) session.dispatchedOperations = structuredClone(dispatchedOperations);
    const baseline = (session as SnapshotSession)[snapshotBaseline];
    if (baseline) {
      attachBaseline(session, {
        ...baseline,
        queuedPrompts: structuredClone(prompts),
        ...(hasDispatchedUpdate ? { dispatchedOperations: structuredClone(dispatchedOperations) } : {}),
      });
    }
  }
  /** Strict whole-snapshot write. Stale snapshots are never merged implicitly. */
  async save(session: Session, activate: Activation = true): Promise<void> {
    if (session.metadataOnly) throw new Error("Load the full conversation before saving picker metadata");
    const captured = structuredClone(session);
    await this.serial(captured, async () => {
      const latest = await this.readSaved(captured);
      if ((captured.revision ?? 0) !== (latest?.revision ?? 0)) throw new SessionConflictError("revision");
      const saved = await this.write(captured, latest?.revision ?? 0, activate);
      this.refreshCaller(session, captured, saved);
    });
  }
  /** Reapply a tracked snapshot's concrete changes on the newest persisted revision. */
  async saveChanges(session: Session, activate: Activation = true): Promise<void> {
    if (session.metadataOnly) throw new Error("Load the full conversation before saving picker metadata");
    await this.serial(session, async () => {
      // Earlier writes may refresh this same object. Capture its state and
      // baseline together only after those writes finish, including on failure.
      const captured = structuredClone(session);
      const revisionKey = `${this.key(captured)}:${captured.revision ?? 0}`;
      const baseline = (session as SnapshotSession)[snapshotBaseline] ??
        recentRevisionBaselines.get(revisionKey) ?? revisionBaselines.get(revisionKey)?.deref();
      const latest = await this.readSaved(captured);
      if (!latest) {
        if ((captured.revision ?? 0) !== 0) throw new SessionConflictError("revision");
        const saved = await this.write(captured, 0, activate);
        this.refreshCaller(session, captured, saved);
        return;
      }
      if (!baseline) throw new SessionConflictError("unknown snapshot baseline");
      // Compare the JSON values that will actually be persisted. Optional
      // undefined properties inside arrays are not edits to saved records.
      const desired = JSON.parse(JSON.stringify(captured)) as Session;
      // Metadata belongs to the store, not to a user change.
      desired.revision = baseline.revision;
      desired.updatedAt = baseline.updatedAt;
      // reapplyChanges treats its inputs as read-only; the tracked baseline is
      // already isolated from the caller and need not be copied a second time.
      const merged = reapplyChanges(baseline, desired, latest, "") as Session;
      const saved = await this.write(merged, latest.revision ?? 0, activate);
      this.refreshCaller(session, captured, saved);
    });
  }
  /** Preserve a rejected snapshot before returning a fresh, usable caller. */
  async recoverConflict(session: Session, conflict?: SessionConflictError): Promise<{ session: Session; snapshotPath: string }> {
    const recovery = await this.serial(session, async () => {
      const latest = await this.readSaved(session);
      if (!latest) throw new Error("Pace session not found");
      const snapshotPath = join(this.conversationDir(session.projectPath, session.id), "recovery", `${randomUUID()}.json`);
      await atomicJson(snapshotPath, publicSnapshot(session, { ...session, recoveryDiagnostics: { field: conflict?.field, baseRevision: session.revision ?? 0, latestRevision: latest.revision ?? 0 } }));
      this.track(latest);
      return { session: latest, snapshotPath };
    });
    await this.recoverInterruptedAttempts(recovery.session, false);
    return recovery;
  }
  /** Serialized latest-state mutation, including callers using independent store instances. */
  async update(identity: SessionIdentity, mutate: (latest: Session) => void | Promise<void>, activate: Activation = true): Promise<Session> {
    return this.serial(identity, async () => {
      const latest = await this.readSaved(identity);
      if (!latest) throw new Error("Pace session not found");
      const revision = latest.revision ?? 0;
      await mutate(latest);
      if (latest.id !== identity.id || latest.projectPath !== normalizeProject(identity.projectPath))
        throw new Error("Session update cannot change identity");
      return this.write(latest, revision, activate);
    });
  }
  /** State-only context changes need admission and mutation in the same write transaction. */
  async updateIdle(identity: SessionIdentity, mutate: (latest: Session) => void | Promise<void>, activate: Activation = true): Promise<Session> {
    return this.update(identity, async latest => {
      const owner = await readOwner(`${this.key(identity)}.execution`);
      if (owner && await ownerIsLive(owner)) throw new Error("Wait for the current turn to finish; session execution is owned");
      await mutate(latest);
    }, activate);
  }
  /** Remove an idle conversation and its saved artifacts through the same per-session write queue. */
  async delete(identity: SessionIdentity): Promise<void> {
    await this.withIdleSession(identity, async () => this.serial(identity, async () => {
      const saved = await this.readSaved(identity);
      if (!saved) throw new Error("Pace session not found");
      if (saved.legacySourceId)
        await atomicJson(join(this.sessionDir(identity.projectPath), "legacy-deleted", `${saved.legacySourceId}.json`), { deletedAt: new Date().toISOString() });
      const activePath = join(this.sessionDir(identity.projectPath), "active.json");
      const active = await readFile(activePath, "utf8").then(JSON.parse).catch(() => undefined);
      await rm(this.key(identity));
      await rm(join(this.sessionDir(identity.projectPath), "metadata", `${identity.id}.json`), { force: true });
      await rm(this.conversationDir(identity.projectPath, identity.id), { recursive: true, force: true });
      if (isRecord(active) && active.id === identity.id) await rm(activePath, { force: true });
    }));
  }
}
