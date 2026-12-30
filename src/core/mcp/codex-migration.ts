import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import {
  MCP_NAME_PATTERN,
  McpStorageError,
  RESERVED_MCP_NAMES,
  addMcpServer,
  loadMcpRegistry,
  mcpCompatibilityForAgents,
  withMcpLock,
} from "./registry.js";
import type { McpAgentCapabilities, McpMigrationResult, McpServerView, McpTransportConfig } from "./types.js";

const SUPPORTED_CODEX_MCP_KEYS = new Set([
  "command",
  "args",
  "env",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "enabled",
]);

const CODEX_OAUTH_INDICATOR_KEYS = new Set([
  "scopes",
  "oauth_resource",
]);

export type ParsedCodexMcpEntry = {
  name: string;
  enabled: boolean;
  transport: McpTransportConfig;
  envSecrets?: Record<string, string>;
  headers?: Record<string, string>;
  requiresReauth?: boolean;
  unsupportedOptions?: string[];
};

export function codexConfigPath(codexHome?: string): string {
  const dir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(dir, "config.toml");
}

function codexCredentialsPath(codexHome?: string): string {
  const dir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(dir, ".credentials.json");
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
 * Check read-only whether Codex stores OAuth credentials for specific MCP servers without ever copying tokens.
 * Returns lowercased server names or URLs that appear in Codex's local credential metadata, or an empty set.
 */
async function readCodexOAuthServerHints(codexHome?: string): Promise<Set<string>> {
  const hints = new Set<string>();
  try {
    const raw = JSON.parse(await readFile(codexCredentialsPath(codexHome), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return hints;
    const record = raw as Record<string, unknown>;
    const mcpBucket = record.mcp_oauth ?? record.mcp ?? record;
    if (mcpBucket && typeof mcpBucket === "object" && !Array.isArray(mcpBucket)) {
      for (const [key, val] of Object.entries(mcpBucket as Record<string, unknown>)) {
        if (!val || typeof val !== "object") continue;
        hints.add(key.toLowerCase());
        const obj = val as Record<string, unknown>;
        if (typeof obj.server_name === "string") hints.add(obj.server_name.toLowerCase());
        if (typeof obj.server_url === "string") hints.add(obj.server_url.toLowerCase());
      }
    }
  } catch {
    // Missing or non-JSON Codex credentials file simply means no OAuth hint is available.
  }
  return hints;
}

/**
 * Pure file-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml`.
 * Never spawns `codex` CLI and never mutates the source file.
 * Audits unsupported Codex TOML options explicitly instead of dropping them silently.
 */
export function parseCodexMcpToml(
  content: string,
  oauthHints?: ReadonlySet<string>,
): { entries: ParsedCodexMcpEntry[]; warnings: string[] } {
  const rawByName = new Map<string, Record<string, unknown>>();
  const extraSubtables = new Map<string, Set<string>>();
  const warnings: string[] = [];
  let currentPath: string[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    let line = stripTomlComment(lines[i]!).trim();
    if (!line) continue;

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
      if (currentPath[0] === "mcp_servers" && currentPath[1]) {
        if (!rawByName.has(currentPath[1])) rawByName.set(currentPath[1], {});
        if (currentPath.length >= 3 && currentPath[2] !== "env" && currentPath[2] !== "http_headers") {
          const subs = extraSubtables.get(currentPath[1]) ?? new Set<string>();
          subs.add(currentPath.slice(2).join("."));
          extraSubtables.set(currentPath[1], subs);
        }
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
    const unsupportedSet = new Set<string>(extraSubtables.get(name) ?? []);
    for (const key of Object.keys(data)) {
      if (!SUPPORTED_CODEX_MCP_KEYS.has(key)) unsupportedSet.add(key);
    }
    const unsupportedOptions = [...unsupportedSet].sort();
    if (unsupportedOptions.length) {
      warnings.push(`Codex MCP server "${name}" has unsupported option(s) not migrated to Pace: ${unsupportedOptions.join(", ")}.`);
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
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
      });
      continue;
    }
    if (typeof data.url === "string" && data.url.trim()) {
      const url = data.url.trim();
      const bearer = typeof data.bearer_token_env_var === "string" && data.bearer_token_env_var.trim()
        ? data.bearer_token_env_var.trim()
        : undefined;
      const rawHeaders = data.http_headers && typeof data.http_headers === "object" && !Array.isArray(data.http_headers)
        ? Object.fromEntries(Object.entries(data.http_headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
      const hasTomlOAuthIndicator = Object.keys(data).some(k => CODEX_OAUTH_INDICATOR_KEYS.has(k));
      const hasCodexOAuthHint = Boolean(
        oauthHints && (oauthHints.has(name.toLowerCase()) || oauthHints.has(url.toLowerCase())),
      );
      // Do NOT assume a public HTTP server with no bearer/headers requires OAuth.
      // Only flag requiresReauth when OAuth indicators or Codex OAuth credentials are present.
      const requiresReauth =
        !bearer &&
        !(rawHeaders && Object.keys(rawHeaders).length) &&
        (hasTomlOAuthIndicator || hasCodexOAuthHint);
      if (requiresReauth) {
        warnings.push(`Codex OAuth credentials for "${name}" were not copied; run 'pace mcp login ${name}' in Pace.`);
      }
      entries.push({
        name,
        enabled,
        transport: {
          type: "http",
          url,
          ...(bearer ? { bearerTokenEnvVar: bearer } : {}),
          ...(rawHeaders && Object.keys(rawHeaders).length ? { headerNames: Object.keys(rawHeaders).sort() } : {}),
        },
        ...(rawHeaders && Object.keys(rawHeaders).length ? { headers: rawHeaders } : {}),
        ...(requiresReauth ? { requiresReauth: true } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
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
    const oauthHints = await readCodexOAuthServerHints(codexHome);
    const parsed = parseCodexMcpToml(content, oauthHints);
    return { sourcePath, ...parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { sourcePath, entries: [], warnings: [] };
    }
    throw new McpStorageError(
      `Cannot read Codex MCP config ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`,
      sourcePath,
      error,
    );
  }
}

/**
 * Pure file-only map of Codex native `[mcp_servers.*]` names (lowercased) to enabled/disabled state.
 * Used to avoid duplicate registrations or silent shadowing when Pace starts a Codex ACP session.
 */
export async function readCodexNativeMcpMap(codexHome?: string): Promise<Map<string, "enabled" | "disabled">> {
  const { entries } = await readCodexConfigMcpEntries(codexHome);
  const map = new Map<string, "enabled" | "disabled">();
  for (const entry of entries) {
    if (!RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) {
      map.set(entry.name.toLowerCase(), entry.enabled ? "enabled" : "disabled");
    }
  }
  return map;
}

/**
 * List read-only Codex config MCP servers that have not yet been migrated into Pace's registry.
 * Pure file read — zero native CLI invocations. Surfaces unreadable config errors instead of swallowing them.
 */
export async function listUnmigratedCodexViews(options: {
  baseDir?: string;
  codexHome?: string;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  env?: NodeJS.ProcessEnv;
  codexEntries?: Awaited<ReturnType<typeof readCodexConfigMcpEntries>>["entries"];
} = {}): Promise<McpServerView[]> {
  const env = options.env ?? process.env;
  const [registry, entries] = await Promise.all([
    loadMcpRegistry(options.baseDir),
    options.codexEntries
      ? Promise.resolve(options.codexEntries)
      : readCodexConfigMcpEntries(options.codexHome).then(res => res.entries),
  ]);
  const existing = new Set(registry.servers.map(s => s.name.toLowerCase()));
  return entries
    .filter(entry => !existing.has(entry.name.toLowerCase()) && !RESERVED_MCP_NAMES.has(entry.name.toLowerCase()))
    .map(entry => ({
      name: entry.name,
      enabled: entry.enabled,
      owner: "codex-config" as const,
      scope: "global" as const,
      transport: structuredClone(entry.transport),
      authStatus: entry.transport.type === "stdio"
        ? "not_required" as const
        : entry.transport.bearerTokenEnvVar
          ? (env[entry.transport.bearerTokenEnvVar]?.trim() ? "env_configured" as const : "env_missing" as const)
          : entry.requiresReauth
            ? "auth_required" as const
            : "not_required" as const,
      verification: { status: "not_verified" as const },
      compatibility: mcpCompatibilityForAgents(entry.transport.type, undefined, options.capabilitiesByAgent),
    }));
}

/**
 * Explicit, non-destructive, idempotent migration of `[mcp_servers.*]` from `~/.codex/config.toml`
 * into Pace's owned MCP registry. Never modifies `~/.codex/config.toml` and never copies foreign OAuth tokens.
 */
export async function migrateCodexMcpServers(options: {
  baseDir?: string;
  codexHome?: string;
  onlyNames?: readonly string[];
} = {}): Promise<McpMigrationResult> {
  const { sourcePath, entries, warnings } = await readCodexConfigMcpEntries(options.codexHome);
  const filter = options.onlyNames?.length
    ? new Set(options.onlyNames.map(name => name.trim().toLowerCase()).filter(Boolean))
    : undefined;
  const selectedEntries = filter
    ? entries.filter(entry => filter.has(entry.name.toLowerCase()))
    : entries;
  const result: McpMigrationResult = {
    sourcePath,
    found: selectedEntries.length,
    imported: [],
    skippedExisting: [],
    skippedReserved: [],
    needsReauth: [],
    unsupportedOptions: {},
    warnings: [...warnings],
  };

  // Check existing Pace registry under lock before per-server transactions (no nested lock).
  const initialRegistry = await loadMcpRegistry(options.baseDir);
  const existing = new Set(initialRegistry.servers.map(s => s.name.toLowerCase()));

  for (const entry of selectedEntries) {
    if (entry.unsupportedOptions?.length) {
      result.unsupportedOptions[entry.name] = [...entry.unsupportedOptions];
    }
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) {
      result.skippedReserved.push(entry.name);
      continue;
    }
    if (existing.has(entry.name.toLowerCase())) {
      result.skippedExisting.push(entry.name);
      continue;
    }
    try {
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
      existing.add(entry.name.toLowerCase());
      result.imported.push(entry.name);
      if (entry.requiresReauth) result.needsReauth.push(entry.name);
    } catch (error) {
      if (error instanceof Error && /already exists/i.test(error.message)) {
        existing.add(entry.name.toLowerCase());
        result.skippedExisting.push(entry.name);
        continue;
      }
      throw error;
    }
  }

  if (result.imported.length) {
    result.warnings.push(
      `Source ${sourcePath} was kept unchanged. Codex continues loading its native config.toml entries directly (Pace avoids duplicate ACP registrations on Codex) while sharing migrated servers with compatible agents like AGY.`,
    );
  }

  return result;
}
