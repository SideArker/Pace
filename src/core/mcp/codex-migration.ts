import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import {
  DEFAULT_AGENT_MCP_CAPABILITIES,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  addMcpServer,
  loadMcpRegistry,
  mcpCompatibilityForAgents,
} from "./registry.js";
import type { McpAgentCapabilities, McpMigrationResult, McpServerView, McpTransportConfig } from "./types.js";

export type ParsedCodexMcpEntry = {
  name: string;
  enabled: boolean;
  transport: McpTransportConfig;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  requiresReauth?: boolean;
};

export function codexConfigPath(codexHome?: string): string {
  const dir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(dir, "config.toml");
}

function stripTomlComment(line: string): string {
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

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitTopLevel(text: string, sep = ","): string[] {
  const parts: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) { cur += ch; escaped = false; continue; }
    if (inDouble && ch === "\\") { cur += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; cur += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; cur += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === sep && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return unquoteTomlString(trimmed);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map(parseTomlValue);
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (!inner) return out;
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const key = unquoteTomlString(pair.slice(0, eq));
      out[key] = parseTomlValue(pair.slice(eq + 1));
    }
    return out;
  }
  return trimmed;
}

function parseSectionPath(header: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (escaped) { cur += ch; escaped = false; continue; }
    if (inDouble && ch === "\\") { cur += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; cur += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; cur += ch; continue; }
    if (!inSingle && !inDouble && ch === ".") {
      if (cur.trim()) parts.push(unquoteTomlString(cur));
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(unquoteTomlString(cur));
  return parts;
}

/**
 * Pure file-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml`.
 * Never spawns `codex` CLI and never mutates the source file.
 */
export function parseCodexMcpToml(content: string): { entries: ParsedCodexMcpEntry[]; warnings: string[] } {
  const rawByName = new Map<string, Record<string, unknown>>();
  const warnings: string[] = [];
  let currentPath: string[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    let line = stripTomlComment(lines[i]!).trim();
    if (!line) continue;

    // Join multi-line arrays/inline tables cleanly.
    const openCount = (s: string) => {
      let sq = false, dq = false, esc = false, br = 0, cu = 0;
      for (const ch of s) {
        if (esc) { esc = false; continue; }
        if (dq && ch === "\\") { esc = true; continue; }
        if (!sq && ch === '"') { dq = !dq; continue; }
        if (!dq && ch === "'") { sq = !sq; continue; }
        if (!sq && !dq) {
          if (ch === "[") br++; else if (ch === "]") br--;
          else if (ch === "{") cu++; else if (ch === "}") cu--;
        }
      }
      return br + cu;
    };
    while (!line.startsWith("[") && openCount(line) > 0 && i + 1 < lines.length) {
      i++;
      line += " " + stripTomlComment(lines[i]!).trim();
    }

    if (line.startsWith("[")) {
      if (!line.endsWith("]")) continue;
      const inner = line.startsWith("[[") && line.endsWith("]]") ? line.slice(2, -2).trim() : line.slice(1, -1).trim();
      currentPath = parseSectionPath(inner);
      if (currentPath[0] === "mcp_servers" && currentPath[1] && !rawByName.has(currentPath[1])) {
        rawByName.set(currentPath[1], {});
      }
      continue;
    }

    if (currentPath[0] !== "mcp_servers" || !currentPath[1]) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = unquoteTomlString(line.slice(0, eq));
    let val: unknown;
    try { val = parseTomlValue(line.slice(eq + 1)); } catch {
      warnings.push(`Skipped unparseable value for ${currentPath.join(".")}.${key}`);
      continue;
    }
    const bucket = rawByName.get(currentPath[1])!;
    if (currentPath.length === 2) {
      bucket[key] = val;
    } else if (currentPath.length === 3 && (currentPath[2] === "env" || currentPath[2] === "http_headers")) {
      const sub = (bucket[currentPath[2]] as Record<string, unknown> | undefined) ?? {};
      sub[key] = val;
      bucket[currentPath[2]] = sub;
    }
  }

  const entries: ParsedCodexMcpEntry[] = [];
  for (const [name, data] of rawByName) {
    if (!MCP_NAME_PATTERN.test(name)) {
      warnings.push(`Skipped Codex MCP server "${name}" (invalid server name).`);
      continue;
    }
    const enabled = data.enabled !== false;
    if (typeof data.command === "string" && data.command.trim()) {
      const args = Array.isArray(data.args) ? data.args.map(v => String(v)) : [];
      const rawEnv = data.env && typeof data.env === "object" && !Array.isArray(data.env)
        ? Object.fromEntries(Object.entries(data.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
      entries.push({
        name,
        enabled,
        transport: {
          type: "stdio",
          command: data.command.trim(),
          args,
          ...(rawEnv && Object.keys(rawEnv).length ? { envKeys: Object.keys(rawEnv).sort() } : {}),
        },
        ...(rawEnv && Object.keys(rawEnv).length ? { envSecrets: rawEnv } : {}),
      });
      continue;
    }
    if (typeof data.url === "string" && data.url.trim()) {
      const bearer = typeof data.bearer_token_env_var === "string" && data.bearer_token_env_var.trim()
        ? data.bearer_token_env_var.trim()
        : undefined;
      const rawHeaders = data.http_headers && typeof data.http_headers === "object" && !Array.isArray(data.http_headers)
        ? Object.fromEntries(Object.entries(data.http_headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
      entries.push({
        name,
        enabled,
        transport: {
          type: "http",
          url: data.url.trim(),
          ...(bearer ? { bearerTokenEnvVar: bearer } : {}),
          ...(rawHeaders && Object.keys(rawHeaders).length ? { headerNames: Object.keys(rawHeaders).sort() } : {}),
        },
        ...(rawHeaders && Object.keys(rawHeaders).length ? { headers: rawHeaders } : {}),
        // Never silently copy opaque Codex-owned OAuth tokens; require explicit Pace re-auth if no bearer env var.
        ...(!bearer && !(rawHeaders && Object.keys(rawHeaders).length) ? { requiresReauth: true } : {}),
      });
      continue;
    }
    warnings.push(`Skipped Codex MCP server "${name}" (missing command or url).`);
  }

  return { entries, warnings };
}

export async function readCodexConfigMcpEntries(codexHome?: string): Promise<{ sourcePath: string; entries: ParsedCodexMcpEntry[]; warnings: string[] }> {
  const sourcePath = codexConfigPath(codexHome);
  try {
    const content = await readFile(sourcePath, "utf8");
    const parsed = parseCodexMcpToml(content);
    return { sourcePath, ...parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { sourcePath, entries: [], warnings: [] };
    }
    throw error;
  }
}

/**
 * List read-only Codex config MCP servers that have not yet been migrated into Pace's registry.
 * Pure file read — zero native CLI invocations.
 */
export async function listUnmigratedCodexViews(options: {
  baseDir?: string;
  codexHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
} = {}): Promise<McpServerView[]> {
  const [registry, codex] = await Promise.all([
    loadMcpRegistry(options.baseDir),
    readCodexConfigMcpEntries(options.codexHome).catch(() => ({ sourcePath: codexConfigPath(options.codexHome), entries: [], warnings: [] })),
  ]);
  const existing = new Set(registry.servers.map(s => s.name));
  return codex.entries
    .filter(entry => !existing.has(entry.name) && !RESERVED_MCP_NAMES.has(entry.name.toLowerCase()))
    .map(entry => ({
      name: entry.name,
      enabled: entry.enabled,
      owner: "codex-config" as const,
      scope: "global" as const,
      transport: structuredClone(entry.transport),
      authStatus: entry.transport.type === "stdio"
        ? "not_required" as const
        : entry.transport.bearerTokenEnvVar
          ? (process.env[entry.transport.bearerTokenEnvVar]?.trim() ? "env_configured" as const : "env_missing" as const)
          : "auth_required" as const,
      verification: { status: "not_verified" as const },
      compatibility: mcpCompatibilityForAgents(entry.transport.type, undefined, options.capabilitiesByAgent ?? DEFAULT_AGENT_MCP_CAPABILITIES),
    }));
}

/**
 * Explicit, non-destructive, idempotent migration of `[mcp_servers.*]` from `~/.codex/config.toml`
 * into Pace's owned MCP registry. Never modifies `~/.codex/config.toml` and never copies foreign OAuth tokens.
 */
export async function migrateCodexMcpServers(options: {
  baseDir?: string;
  codexHome?: string;
} = {}): Promise<McpMigrationResult> {
  const { sourcePath, entries, warnings } = await readCodexConfigMcpEntries(options.codexHome);
  const existing = new Set((await loadMcpRegistry(options.baseDir)).servers.map(s => s.name));
  const result: McpMigrationResult = {
    sourcePath,
    found: entries.length,
    imported: [],
    skippedExisting: [],
    skippedReserved: [],
    needsReauth: [],
    warnings: [...warnings],
  };

  for (const entry of entries) {
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) {
      result.skippedReserved.push(entry.name);
      continue;
    }
    if (existing.has(entry.name)) {
      result.skippedExisting.push(entry.name);
      continue;
    }
    await addMcpServer({
      name: entry.name,
      enabled: entry.enabled,
      scope: "global",
      transport: entry.transport,
      envSecrets: entry.envSecrets,
      headers: entry.headers,
      migratedFrom: "codex",
      requiresReauth: entry.requiresReauth,
    }, options.baseDir);
    existing.add(entry.name);
    result.imported.push(entry.name);
    if (entry.requiresReauth) result.needsReauth.push(entry.name);
  }

  return result;
}
