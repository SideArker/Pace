import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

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

function unquoteTomlKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

export function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

export function formatTomlStringArray(values: readonly string[]): string {
  return `[${values.map(v => JSON.stringify(v)).join(", ")}]`;
}

function stripLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) { escaped = false; continue; }
    if (inDouble && ch === "\\") { escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inDouble && ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseTableHeader(line: string): string[] | undefined {
  const stripped = stripLineComment(line).trim();
  if (!stripped.startsWith("[") || !stripped.endsWith("]")) return undefined;
  const inner = stripped.startsWith("[[") && stripped.endsWith("]]")
    ? stripped.slice(2, -2).trim()
    : stripped.slice(1, -1).trim();
  if (!inner) return undefined;
  const parts: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escaped) { cur += ch; escaped = false; continue; }
    if (inDouble && ch === "\\") { cur += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; cur += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; cur += ch; continue; }
    if (!inSingle && !inDouble && ch === ".") {
      if (cur.trim()) parts.push(unquoteTomlKey(cur));
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(unquoteTomlKey(cur));
  return parts.length ? parts : undefined;
}

function extractAssignmentKey(line: string): string | undefined {
  const stripped = stripLineComment(line).trim();
  if (!stripped || stripped.startsWith("[")) return undefined;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (escaped) { escaped = false; continue; }
    if (inDouble && ch === "\\") { escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inDouble && ch === "=") {
      return unquoteTomlKey(stripped.slice(0, i));
    }
  }
  return undefined;
}

function countUnclosedBrackets(line: string): number {
  const stripped = stripLineComment(line);
  let sq = false;
  let dq = false;
  let esc = false;
  let br = 0;
  let cu = 0;
  for (const ch of stripped) {
    if (esc) { esc = false; continue; }
    if (dq && ch === "\\") { esc = true; continue; }
    if (!sq && ch === '"') { dq = !dq; continue; }
    if (!dq && ch === "'") { sq = !sq; continue; }
    if (!sq && !dq) {
      if (ch === "[") br++;
      else if (ch === "]") br--;
      else if (ch === "{") cu++;
      else if (ch === "}") cu--;
    }
  }
  return br + cu;
}

type TomlSection = {
  path?: string[];
  lines: string[];
};

function splitSections(content: string): { eol: string; hasTrailingNewline: boolean; sections: TomlSection[] } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingNewline = content.length > 0 && (content.endsWith("\n") || content.endsWith("\r\n"));
  const rawLines = content.length === 0 ? [] : content.split(/\r?\n/);
  if (hasTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const sections: TomlSection[] = [];
  let current: TomlSection = { path: undefined, lines: [] };
  sections.push(current);

  for (const line of rawLines) {
    const header = parseTableHeader(line);
    if (header) {
      current = { path: header, lines: [line] };
      sections.push(current);
    } else {
      current.lines.push(line);
    }
  }
  return { eol, hasTrailingNewline: hasTrailingNewline || content.length === 0, sections };
}

function joinSections(eol: string, hasTrailingNewline: boolean, sections: readonly TomlSection[]): string {
  const lines = sections.flatMap(sec => sec.lines);
  if (lines.length === 0) return "";
  return lines.join(eol) + (hasTrailingNewline ? eol : "");
}

function pathEquals(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return Boolean(a && a.length === b.length && a.every((part, idx) => part === b[idx]));
}

function pathStartsWith(a: readonly string[] | undefined, prefix: readonly string[]): boolean {
  return Boolean(a && a.length >= prefix.length && prefix.every((part, idx) => a[idx] === part));
}

function setKeysInSectionLines(
  lines: string[],
  updates: Record<string, string | null>,
): string[] {
  const out: string[] = [];
  const handled = new Set<string>();
  const headerLine = lines[0];
  out.push(headerLine!);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const key = extractAssignmentKey(line);
    if (key !== undefined && key in updates) {
      // Skip continuation lines of multi-line arrays/inline tables.
      let balance = countUnclosedBrackets(line);
      while (balance > 0 && i + 1 < lines.length) {
        i++;
        balance += countUnclosedBrackets(lines[i]!);
      }
      const replacement = updates[key];
      if (replacement !== null) {
        out.push(`${formatTomlKey(key)} = ${replacement}`);
        handled.add(key);
      }
      continue;
    }
    out.push(line);
  }

  const additions: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (value !== null && !handled.has(key)) {
      additions.push(`${formatTomlKey(key)} = ${value}`);
    }
  }
  if (additions.length) {
    // Insert before trailing blank lines so formatting stays tight.
    let insertAt = out.length;
    while (insertAt > 1 && out[insertAt - 1]!.trim() === "") insertAt--;
    out.splice(insertAt, 0, ...additions);
  }
  return out;
}

/** Update or create keys inside a specific TOML table path while preserving all unrelated content/comments. */
export function upsertTomlTableKeys(
  content: string,
  tablePath: readonly string[],
  updates: Record<string, string | null>,
): string {
  const { eol, hasTrailingNewline, sections } = splitSections(content);
  const idx = sections.findIndex(sec => pathEquals(sec.path, tablePath));
  if (idx >= 0) {
    sections[idx] = { path: sections[idx]!.path, lines: setKeysInSectionLines(sections[idx]!.lines, updates) };
    return joinSections(eol, hasTrailingNewline, sections);
  }
  const additions = Object.entries(updates)
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([k, v]) => `${formatTomlKey(k)} = ${v}`);
  if (!additions.length) return content;

  const last = sections[sections.length - 1];
  const needsGap = Boolean(
    sections.some(sec => sec.lines.some(line => line.trim() !== ""))
    && last
    && last.lines.length > 0
    && last.lines[last.lines.length - 1]!.trim() !== "",
  );
  const header = `[${tablePath.map(formatTomlKey).join(".")}]`;
  const newLines = [...(needsGap ? [""] : []), header, ...additions];
  sections.push({ path: [...tablePath], lines: newLines });
  return joinSections(eol, true, sections);
}

/** Remove a TOML table and all its nested subtables while preserving unrelated sections and comments. */
export function removeTomlTableTree(content: string, tablePrefix: readonly string[]): string {
  const { eol, hasTrailingNewline, sections } = splitSections(content);
  const kept = sections.filter(sec => !pathStartsWith(sec.path, tablePrefix));
  if (kept.length === sections.length) return content;
  // Collapse trailing empty lines cleanly at EOF.
  const last = kept[kept.length - 1];
  if (last && last.lines.length) {
    while (last.lines.length > 1 && last.lines[last.lines.length - 1]!.trim() === "") {
      last.lines.pop();
    }
  }
  return joinSections(eol, hasTrailingNewline, kept);
}

/** Read a single string table key (e.g. `trust_level`) from a TOML document without modifying it. */
export function readTomlTableStringValue(
  content: string,
  tablePath: readonly string[],
  key: string,
): string | undefined {
  const { sections } = splitSections(content);
  const section = sections.find(sec => pathEquals(sec.path, tablePath));
  if (!section) return undefined;
  for (let i = 1; i < section.lines.length; i++) {
    const line = stripLineComment(section.lines[i]!).trim();
    if (extractAssignmentKey(line) !== key) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    return unquoteTomlKey(line.slice(eq + 1));
  }
  return undefined;
}

/** Read all `[plugins."<id>"] enabled = true/false` flags from Codex config.toml. */
export function readCodexEnabledPlugins(content: string): Map<string, boolean> {
  const { sections } = splitSections(content);
  const out = new Map<string, boolean>();
  for (const sec of sections) {
    if (!sec.path || sec.path.length !== 2 || sec.path[0] !== "plugins") continue;
    const pluginId = sec.path[1]!;
    let enabled = true;
    for (let i = 1; i < sec.lines.length; i++) {
      const line = stripLineComment(sec.lines[i]!).trim();
      if (extractAssignmentKey(line) !== "enabled") continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const val = line.slice(eq + 1).trim();
      if (val === "false") enabled = false;
      else if (val === "true") enabled = true;
    }
    out.set(pluginId, enabled);
  }
  return out;
}
