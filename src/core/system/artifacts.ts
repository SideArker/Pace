import { createHash } from "node:crypto";
import { mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
