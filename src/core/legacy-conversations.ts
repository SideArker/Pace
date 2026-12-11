import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { isRecord } from "../shared/config.js";
import type { Route, Session } from "../shared/types.js";
import { contextKey } from "./context.js";
import { projectKey } from "./session-model.js";
import { parseSession, parseSessionSummary } from "./session-record.js";

const native = { agent: "codex", backend: "app-server" };
const uuid = /^[0-9a-f-]{36}$/;

function nativeRoute(value: unknown, delegated = false): Route {
  if (!isRecord(value) || value.agent !== undefined && value.agent !== native.agent ||
      value.backend !== undefined && value.backend !== native.backend) throw new Error("Invalid legacy Codex route");
  return { ...value, ...native, ...(delegated && value.model && !value.effort ? { selection: "vex" as const } : {}) };
}

/** Old Pace supported only Codex App Server. Qualify its saved state, not opaque prompts/tool traces. */
export function parseLegacySession(value: unknown, project: string, summaryOnly = false): Session | undefined {
  if (!isRecord(value) || value.schemaVersion !== undefined && value.schemaVersion !== 1 ||
      typeof value.id !== "string" || !uuid.test(value.id) || value.projectPath !== project) return;
  const record = structuredClone(value);
  try {
    const qualify = (item: unknown, delegated = false) => {
      if (!isRecord(item)) return;
      for (const key of ["route", "planRoute", "mainRoute"]) if (item[key] !== undefined) item[key] = nativeRoute(item[key], delegated);
      if (typeof item.threadId === "string") item.agentSession = { ...native, id: item.threadId };
      if (typeof item.mainThreadId === "string") item.mainAgentSession = { ...native, id: item.mainThreadId };
    };
    record.schemaVersion = 2;
    record.legacySourceId = record.id;
    qualify(record, true);
    for (const key of ["turns", "undoneTurns", "attempts", "sideAnswers", "steeringRecords", "compactions", "checkpointGenerations"])
      if (Array.isArray(record[key])) for (const item of record[key]) {
        qualify(item);
        if (isRecord(item) && Array.isArray(item.stages)) item.stages.forEach(stage => qualify(stage));
      }
    qualify(record.checkpoint);
    qualify(record.verifier, true);
    if (typeof record.verifierThreadId === "string" && !isRecord(record.verifier))
      record.verifier = { route: structuredClone(record.planRoute ?? record.route), threadId: record.verifierThreadId, agentSession: { ...native, id: record.verifierThreadId } };
    if (isRecord(record.activeTask)) qualify(record.activeTask.workflow);
    if (isRecord(record.manualWorkflow) && isRecord(record.manualWorkflow.routes))
      for (const [key, route] of Object.entries(record.manualWorkflow.routes))
        if (route !== "vex") record.manualWorkflow.routes[key] = nativeRoute(route, true);
    if (isRecord(record.contextByThread)) record.contextByThread = Object.fromEntries(
      Object.entries(record.contextByThread).map(([id, reading]) => [contextKey(native, id), reading]));
    return summaryOnly ? parseSessionSummary(record, project) : !record.metadataOnly ? parseSession(record, project) : undefined;
  } catch { return; }
}

/** Keep both conversations when the old and current namespaces contain the same UUID. */
export function legacyTargetId(project: string, sourceId: string): string {
  const hash = createHash("sha256").update(`legacy:${projectKey(project)}:${sourceId}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function remapLegacySession(session: Session, id: string): Session {
  const sourceId = session.id;
  session.id = id;
  for (const operation of [...session.queuedPrompts ?? [], session.deferredTurn?.operation, ...[...session.turns, ...session.undoneTurns ?? []].map(turn => turn.operation)])
    if (isRecord(operation) && operation.sessionId === sourceId) operation.sessionId = id;
  for (const record of session.steeringRecords ?? []) if (record.sessionId === sourceId) record.sessionId = id;
  return session;
}

export function relocateLegacyArtifacts(session: Session, from: string, to: string): void {
  const relocate = (path: string) => path.startsWith(from + sep) ? to + path.slice(from.length) : path;
  if (session.planArtifact) session.planArtifact = relocate(session.planArtifact);
  if (session.executionSource?.artifact) session.executionSource.artifact = relocate(session.executionSource.artifact);
  for (const turn of [...session.turns, ...session.undoneTurns ?? []])
    if (turn.artifacts) turn.artifacts = turn.artifacts.map(relocate);
  for (const attempt of session.attempts ?? []) for (const observation of attempt.observations)
    if (observation.paths) observation.paths = observation.paths.map(relocate);
}

export async function legacySessionSummaries(baseDir: string, project: string, current: Session[], deleted: string[] = []): Promise<Session[]> {
  const directory = join(baseDir, "sessions", projectKey(project));
  const files = await readdir(directory).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  const imported = new Set([...deleted, ...current.map(item => item.legacySourceId)]);
  const occupied = new Set(current.map(item => item.id));
  const sessions: Session[] = [];
  for (const file of files.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
    if (imported.has(file.slice(0, -5))) continue;
    try {
      const path = join(directory, file), info = await stat(path);
      const source = JSON.stringify([info.size, info.mtimeMs, info.ctimeMs, info.ino]);
      let session: Session | undefined;
      try {
        const cache = JSON.parse(await readFile(join(directory, "metadata", file), "utf8"));
        if (isRecord(cache) && cache.version === 1 && cache.source === source) session = parseLegacySession(cache.record, project, true);
      } catch { /* Legacy caches are read-only; invalid ones fall back to the source. */ }
      session ??= parseLegacySession(JSON.parse(await readFile(path, "utf8")), project, true);
      if (!session || `${session.id}.json` !== file) continue;
      if (occupied.has(session.id)) remapLegacySession(session, legacyTargetId(project, session.id));
      if (occupied.has(session.id)) throw new Error("Legacy conversation ID collides with saved data");
      // Old pending work is retained on import, but discovery must not execute it.
      session.queuedPrompts = []; session.deferredTurn = undefined; session.attempts = undefined;
      sessions.push(session);
    } catch { /* One unreadable conversation must not block other conversations. */ }
  }
  return sessions;
}
