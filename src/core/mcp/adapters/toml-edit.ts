import { createHash } from "node:crypto";
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { parse, patch } from "@decimalturn/toml-patch";

/**
 * Atomic, permission-preserving file write for native agent configs.
 * Writes a temp file in the target directory, fsyncs, matches the original file mode (default 0600), and renames.
 */
export async function writeConfigFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  let mode = 0o600;
  try {
    const info = await stat(filePath);
    mode = info.mode & 0o777;
  } catch {
    // New file keeps 0600.
  }
  const temp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let renamed = false;
  try {
    handle = await open(temp, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await chmod(temp, mode);
    }
    await rename(temp, filePath);
    renamed = true;
    if (process.platform !== "win32") {
      await chmod(filePath, mode);
    }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (!renamed) await unlink(temp).catch(() => {});
    throw error;
  }
}

/** Deterministic SHA-256 content hash used to detect concurrent config edits between consent and write. */
export function hashConfigContent(content: string | null | undefined): string {
  if (content === null || content === undefined) return "ENOENT";
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** Parse a TOML document strictly via `@decimalturn/toml-patch`. Empty/whitespace input returns `{}`. */
export function parseTomlObject(content: string): Record<string, unknown> {
  if (!content.trim()) return {};
  const parsed = parse(content, { integersAsBigInt: false }) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("TOML root must be a table object.");
  }
  return parsed as Record<string, unknown>;
}

/** Deep-clone plain TOML values while preserving Date subclasses, arrays, and nested objects. */
function cloneTomlValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(cloneTomlValue) as unknown as T;
  if (value instanceof Date) return value;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = cloneTomlValue(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Patch a TOML document using CST-preserving `@decimalturn/toml-patch`, preserving comments,
 * inline tables, nested tables, quoted keys, and multiline values.
 * Re-parses the resulting TOML before returning so invalid output can never be written.
 */
export function patchTomlDocument(
  currentContent: string,
  mutator: (doc: Record<string, unknown>) => void,
): string {
  const original = parseTomlObject(currentContent);
  const nextDoc = cloneTomlValue(original);
  mutator(nextDoc);
  const output = currentContent.trim()
    ? patch(currentContent, nextDoc, { inlineTableStart: 3 })
    : patch("", nextDoc, { inlineTableStart: 3 });
  // Validate final output strictly before callers may persist it to disk.
  parseTomlObject(output);
  return output;
}

/** Read a single string value at a nested TOML table path (returns undefined if missing or invalid TOML). */
export function readTomlTableStringValue(
  content: string,
  tablePath: readonly string[],
  key: string,
): string | undefined {
  let cursor: unknown;
  try {
    cursor = parseTomlObject(content);
  } catch {
    return undefined;
  }
  for (const segment of tablePath) {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
  const val = (cursor as Record<string, unknown>)[key];
  return typeof val === "string" ? val : undefined;
}

/** Read all `[plugins."<id>"] enabled = true/false` flags from Codex config.toml. */
export function readCodexEnabledPlugins(content: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseTomlObject(content);
  } catch {
    return out;
  }
  const plugins = parsed.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return out;
  for (const [pluginId, raw] of Object.entries(plugins as Record<string, unknown>)) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const enabled = (raw as Record<string, unknown>).enabled;
      out.set(pluginId, enabled !== false);
    } else {
      out.set(pluginId, true);
    }
  }
  return out;
}
