import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { PaceStore } from "../sessions.js";
import type { Session } from "../../shared/types.js";

export const artifactDirectory = (store: PaceStore, session: Session) => join(store.conversationDir(session.projectPath, session.id), "artifacts");
export const legacyArtifactDirectory = (project: string) => join(project, ".pace", "artifacts");

export function artifactPath(store: PaceStore, session: Session, reference: string): string {
  if (/^artifacts\/[^/\\]+\.md$/.test(reference)) return join(store.conversationDir(session.projectPath, session.id), reference);
  if (/^\.pace\/artifacts\/[^/\\]+\.md$/.test(reference)) return join(session.projectPath, reference);
  return reference;
}

export function planArtifactReference(sessionId: string, request: string, existing?: string, separate = false): string {
  if (!separate && /^artifacts\/[^/\\]+\.pace-plan\.md$/.test(existing ?? "")) return existing!;
  const slug = request.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48).replace(/-$/, "") || "implementation";
  return `artifacts/${slug}-${sessionId.slice(0, 8)}${separate ? `-${Date.now()}` : ""}.pace-plan.md`;
}

export async function savePlanArtifact(directory: string, sessionId: string, request: string, plan: string, existing?: string): Promise<string> {
  const reference = planArtifactReference(sessionId, request, existing);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, reference.slice("artifacts/".length)), `${plan.trim()}\n`, "utf8");
  return reference;
}

/** A small workspace convention for Codex, only when the user mentions artifacts. */
export function artifactPrompt(prompt: string, directory?: string): string {
  if (!/\bartifacts?\b/i.test(prompt) && !/artefakt/i.test(prompt)) return prompt;
  if (!directory) return prompt;
  return `Pace artifact storage for this conversation: ${directory}. When asked to create or update an artifact, write a descriptive Markdown file there, read existing artifacts there when relevant, and include its absolute path in your final response. Keep the user's request authoritative.\n\nUser request:\n${prompt}`;
}

export type ConversationArtifact = {
  id: string;
  name: string;
  reference: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  isPlan: boolean;
};

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "? B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** List Markdown artifacts strictly confined within this conversation directory (skips symlinks escaping it). */
export async function listConversationArtifacts(store: PaceStore, session: Session): Promise<ConversationArtifact[]> {
  const directory = artifactDirectory(store, session);
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const realDir = await realpath(directory);
  const results: ConversationArtifact[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const candidate = join(directory, entry.name);
    try {
      const resolved = await realpath(candidate);
      if (dirname(resolved) !== realDir) continue;
      const info = await stat(resolved);
      results.push({
        id: artifactId(session.id, entry.name),
        name: entry.name,
        reference: `artifacts/${entry.name}`,
        path: candidate,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
        isPlan: entry.name.endsWith(".pace-plan.md"),
      });
    } catch {
      // Skip unreadable or vanished entries safely.
    }
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function artifactSnapshot(directory: string): Promise<Map<string, number>> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  const files = await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".md"))
    .map(async entry => [entry.name, (await stat(join(directory, entry.name))).mtimeMs] as const));
  return new Map(files);
}

export function changedArtifacts(before: Map<string, number>, after: Map<string, number>): string[] {
  return [...after].filter(([name, time]) => before.get(name) !== time).map(([name]) => `artifacts/${name}`).sort();
}

/** Identity is scoped to this conversation and filename, independent of ordering/content. */
export function artifactId(sessionId: string, name: string): string {
  return `a-${createHash("sha256").update(`${sessionId}\0${name}`).digest("hex").slice(0, 8)}`;
}

export async function resolveArtifactId(store: PaceStore, session: Session, id: string): Promise<string> {
  if (!/^a-[a-f0-9]{4,8}$/i.test(id)) throw new Error("Invalid artifact ID. Choose an a-… ID from /artifacts.");
  const directory = artifactDirectory(store, session);
  const files = await artifactSnapshot(directory);
  const matches = [...files.keys()].filter(name => artifactId(session.id, name).startsWith(id.toLowerCase()));
  if (!matches.length) throw new Error(`Artifact ${id} was not found in this conversation. Use /artifacts.`);
  if (matches.length !== 1) throw new Error(`Artifact ${id} is ambiguous. Use a unique ID from /artifacts.`);
  const path = await realpath(join(directory, matches[0]!));
  if (dirname(path) !== await realpath(directory)) throw new Error("Artifact is outside this conversation.");
  return path;
}

export function artifactLabel(store: PaceStore, session: Session, reference: string): string {
  const path = artifactPath(store, session, reference);
  return /^artifacts\/[^/\\]+\.md$/.test(reference) ? `[${artifactId(session.id, reference.slice(10))}] ${path}` : path;
}

export type ArtifactCardStatus = "ready" | "missing" | "snapshot" | "unsafe";
export type ArtifactActionKind = "view" | "review" | "execute" | "open";

export type ArtifactCardMeta = {
  id?: string;
  reference: string;
  name: string;
  resolvedPath?: string;
  sizeBytes?: number;
  isPlan: boolean;
  legacy: boolean;
  status: ArtifactCardStatus;
};

const CONVERSATION_ARTIFACT_RE = /^artifacts\/([^/\\]+\.md)$/;
const LEGACY_ARTIFACT_RE = /^\.pace\/artifacts\/([^/\\]+\.md)$/;

function hasTraversalSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes("..");
}

function isPlanName(name: string, reference: string, session: Pick<Session, "planArtifact">): boolean {
  return name.endsWith(".pace-plan.md") || session.planArtifact === reference;
}

function inspectConfinedSync(
  directory: string,
  name: string,
  reference: string,
  id: string | undefined,
  legacy: boolean,
  session: Pick<Session, "planArtifact" | "plan">,
): ArtifactCardMeta {
  const candidate = join(directory, name);
  const isPlan = isPlanName(name, reference, session);
  const canSnapshot = session.planArtifact === reference && Boolean(session.plan?.trim());
  try {
    const realDir = realpathSync(directory);
    const resolved = realpathSync(candidate);
    if (dirname(resolved) !== realDir) {
      return { id, reference, name, isPlan, legacy, status: "unsafe" };
    }
    const info = statSync(resolved);
    if (!info.isFile()) {
      return { id, reference, name, isPlan, legacy, status: canSnapshot ? "snapshot" : "missing", resolvedPath: canSnapshot ? candidate : undefined };
    }
    return { id, reference, name, resolvedPath: candidate, sizeBytes: info.size, isPlan, legacy, status: "ready" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        id,
        reference,
        name,
        resolvedPath: canSnapshot ? candidate : undefined,
        isPlan,
        legacy,
        status: canSnapshot ? "snapshot" : "missing",
      };
    }
    return { id, reference, name, isPlan, legacy, status: "missing" };
  }
}

/**
 * Inspect an artifact reference once (at line-creation time, never per frame) using realpath
 * confinement inside conversation or legacy project artifact directories.
 */
export function inspectArtifactSync(
  store: PaceStore,
  session: Session,
  reference: string,
): ArtifactCardMeta {
  if (!reference || hasTraversalSegment(reference)) {
    return {
      reference,
      name: basename(reference || "artifact"),
      isPlan: false,
      legacy: false,
      status: "unsafe",
    };
  }
  const convMatch = CONVERSATION_ARTIFACT_RE.exec(reference);
  if (convMatch) {
    const name = convMatch[1]!;
    return inspectConfinedSync(
      artifactDirectory(store, session),
      name,
      reference,
      artifactId(session.id, name),
      false,
      session,
    );
  }
  const legacyMatch = LEGACY_ARTIFACT_RE.exec(reference);
  if (legacyMatch) {
    const name = legacyMatch[1]!;
    return inspectConfinedSync(
      legacyArtifactDirectory(session.projectPath),
      name,
      reference,
      undefined,
      true,
      session,
    );
  }
  const name = basename(reference);
  const isPlan = isPlanName(name, reference, session);
  const convDir = artifactDirectory(store, session);
  const legacyDir = legacyArtifactDirectory(session.projectPath);
  const abs = isAbsolute(reference) ? resolve(reference) : resolve(session.projectPath, reference);
  if (abs.startsWith(convDir + sep) && dirname(abs) === convDir && name.endsWith(".md")) {
    return inspectConfinedSync(convDir, name, `artifacts/${name}`, artifactId(session.id, name), false, session);
  }
  if (abs.startsWith(legacyDir + sep) && dirname(abs) === legacyDir && name.endsWith(".md")) {
    return inspectConfinedSync(legacyDir, name, `.pace/artifacts/${name}`, undefined, true, session);
  }
  return {
    reference,
    name,
    isPlan,
    legacy: false,
    status: session.planArtifact === reference && session.plan?.trim() ? "snapshot" : "missing",
  };
}

/** Parse a rendered `role: "artifact"` line when explicit structured metadata was not attached. */
export function parseArtifactLineFallback(text: string): ArtifactCardMeta {
  const match = /^\[(a-[a-f0-9]{4,8})\]\s+(.+)$/i.exec(text.trim());
  const id = match?.[1]?.toLowerCase();
  const path = (match?.[2] ?? text).trim();
  const name = basename(path) || path || "artifact";
  const isPlan = name.endsWith(".pace-plan.md");
  const legacy = path.includes(`${sep}.pace${sep}artifacts${sep}`) || path.startsWith(".pace/artifacts/");
  if (!path || hasTraversalSegment(path)) {
    return { id, reference: path, name, isPlan, legacy, status: "unsafe" };
  }
  return {
    id,
    reference: path,
    name,
    resolvedPath: path,
    isPlan,
    legacy,
    status: "ready",
  };
}

/** Return only genuinely applicable, safe actions for an artifact card. */
export function artifactActionsFor(meta: ArtifactCardMeta): readonly ArtifactActionKind[] {
  if (meta.status === "unsafe" || meta.status === "missing") return [];
  if (meta.status === "snapshot") return ["view"];
  return meta.isPlan ? ["view", "review", "execute"] : ["view", "execute", "open"];
}

/** Re-verify artifact existence and realpath confinement right before running an action. */
export async function resolveSafeArtifactPath(store: PaceStore, session: Session, meta: ArtifactCardMeta): Promise<string> {
  if (meta.status === "unsafe" || hasTraversalSegment(meta.reference)) {
    throw new Error("Artifact path is outside allowed storage.");
  }
  if (!meta.legacy && meta.id && CONVERSATION_ARTIFACT_RE.test(meta.reference)) {
    return resolveArtifactId(store, session, meta.id);
  }
  const legacyMatch = LEGACY_ARTIFACT_RE.exec(meta.reference);
  if (legacyMatch) {
    const directory = legacyArtifactDirectory(session.projectPath);
    const realDir = await realpath(directory);
    const candidate = join(directory, legacyMatch[1]!);
    const resolved = await realpath(candidate);
    if (dirname(resolved) !== realDir) throw new Error("Artifact is outside project artifact storage.");
    const info = await stat(resolved);
    if (!info.isFile()) throw new Error("Artifact is not a regular file.");
    return resolved;
  }
  if (!meta.legacy && meta.id) {
    return resolveArtifactId(store, session, meta.id);
  }
  throw new Error("Artifact path cannot be verified safely.");
}
