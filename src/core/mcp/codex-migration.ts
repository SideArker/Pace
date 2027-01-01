import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseTomlObject } from "./adapters/toml-edit.js";
import { MCP_NAME_PATTERN, McpStorageError, RESERVED_MCP_NAMES, hashSecurityOptionValues, isSecurityRelevantMcpOption } from "./registry.js";
import type { McpTransportConfig } from "./types.js";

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
  securityOptionDigest?: string;
};

export function codexConfigPath(codexHome?: string): string {
  const dir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(dir, "config.toml");
}

function codexCredentialsPath(codexHome?: string): string {
  const dir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  return join(dir, ".credentials.json");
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
 * Pure file-only parser for `[mcp_servers.<name>]` sections in `~/.codex/config.toml` backed by
 * `@decimalturn/toml-patch` so inline tables, nested tables, quoted keys, and multiline values parse identically to edits.
 * Never spawns `codex` CLI and never mutates the source file.
 * Audits unsupported Codex TOML options explicitly instead of dropping them silently.
 */
export function parseCodexMcpToml(
  content: string,
  oauthHints?: ReadonlySet<string>,
): { entries: ParsedCodexMcpEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  let root: Record<string, unknown>;
  try {
    root = parseTomlObject(content);
  } catch (error) {
    return {
      entries: [],
      warnings: [`Could not parse Codex MCP TOML: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const mcpServers = root.mcp_servers;
  if (mcpServers === undefined) return { entries: [], warnings };
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return { entries: [], warnings: ["Codex config has an invalid mcp_servers section."] };
  }

  const entries: ParsedCodexMcpEntry[] = [];
  for (const [name, rawServer] of Object.entries(mcpServers as Record<string, unknown>)) {
    if (!MCP_NAME_PATTERN.test(name)) {
      warnings.push(`Skipped Codex MCP server "${name}" (invalid server name).`);
      continue;
    }
    if (!rawServer || typeof rawServer !== "object" || Array.isArray(rawServer)) {
      warnings.push(`Skipped Codex MCP server "${name}" (invalid entry format).`);
      continue;
    }
    const data = rawServer as Record<string, unknown>;
    const unsupportedSet = new Set<string>();
    const securityValues: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(data)) {
      if (SUPPORTED_CODEX_MCP_KEYS.has(key)) continue;
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const subEntries = Object.entries(val as Record<string, unknown>);
        if (subEntries.length > 0 && key === "tools") {
          for (const [subKey, subVal] of subEntries) {
            const optName = `${key}.${subKey}`;
            unsupportedSet.add(optName);
            if (isSecurityRelevantMcpOption(optName)) securityValues[optName] = subVal;
          }
          continue;
        }
      }
      unsupportedSet.add(key);
      if (isSecurityRelevantMcpOption(key)) securityValues[key] = val;
    }

    const unsupportedOptions = [...unsupportedSet].sort();
    const securityOptionDigest = hashSecurityOptionValues(securityValues);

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
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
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
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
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
