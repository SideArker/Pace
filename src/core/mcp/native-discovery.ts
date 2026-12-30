import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentName } from "../../shared/usage.js";
import { readCodexConfigMcpEntries } from "./codex-migration.js";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  syncDiscoveredMcpServers,
} from "./registry.js";
import type { DiscoveredMcpEntry, McpDiscoveryResult, McpTransportConfig } from "./types.js";

const SUPPORTED_AGY_MCP_KEYS = new Set([
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "type",
  "transport",
  "disabled",
  "enabled",
]);

const AGY_OAUTH_INDICATOR_KEYS = new Set([
  "oauth",
  "scopes",
  "oauth_resource",
]);

/** Verified user-level AGY / Gemini CLI MCP config locations (no invented project paths). */
export function agyMcpConfigPaths(agyHome?: string): string[] {
  const dir = agyHome ?? process.env.GEMINI_HOME ?? join(homedir(), ".gemini");
  return [
    join(dir, "config", "mcp_config.json"),
    join(dir, "settings.json"),
  ];
}

function toStringRecord(raw: unknown, filterKey?: (key: string) => boolean): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (filterKey && !filterKey(k)) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Pure file-only parser for AGY / Gemini JSON `mcpServers` entries (`~/.gemini/config/mcp_config.json`, `~/.gemini/settings.json`).
 * Never spawns native CLIs, never mutates the file, and never copies foreign OAuth tokens.
 */
export function parseAgyMcpJson(
  content: string,
  sourcePath: string,
): { entries: DiscoveredMcpEntry[]; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    return {
      entries: [],
      warnings: [`Could not parse AGY MCP config ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: [], warnings: [`AGY MCP config ${sourcePath} is not a JSON object.`] };
  }
  const mcpServers = (parsed as Record<string, unknown>).mcpServers;
  if (mcpServers === undefined) return { entries: [], warnings: [] };
  if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
    return { entries: [], warnings: [`AGY MCP config ${sourcePath} has an invalid mcpServers section.`] };
  }

  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];

  for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    if (!MCP_NAME_PATTERN.test(name)) {
      warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid server name).`);
      continue;
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid entry format).`);
      continue;
    }
    const data = rawEntry as Record<string, unknown>;
    const unsupportedOptions = Object.keys(data)
      .filter(key => !SUPPORTED_AGY_MCP_KEYS.has(key))
      .sort();
    if (unsupportedOptions.length) {
      warnings.push(`AGY MCP server "${name}" has unsupported option(s): ${unsupportedOptions.join(", ")}.`);
    }
    const enabled = data.enabled !== false && data.disabled !== true;

    if (typeof data.command === "string" && data.command.trim()) {
      const args = Array.isArray(data.args) ? data.args.map(v => String(v)) : [];
      const envSecrets = toStringRecord(data.env, k => MCP_ENV_NAME_PATTERN.test(k));
      const transport: McpTransportConfig = {
        type: "stdio",
        command: data.command.trim(),
        args,
        ...(envSecrets ? { envKeys: Object.keys(envSecrets).sort() } : {}),
      };
      entries.push({
        agent: "agy",
        sourcePath,
        name,
        enabled,
        scope: "global",
        transport,
        ...(envSecrets ? { envSecrets } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
      });
      continue;
    }

    const urlCandidate = [data.url, data.serverUrl, data.httpUrl].find(v => typeof v === "string" && v.trim()) as string | undefined;
    if (urlCandidate) {
      const url = urlCandidate.trim();
      try {
        const protocol = new URL(url).protocol;
        if (protocol !== "http:" && protocol !== "https:") throw new Error("unsupported protocol");
      } catch {
        warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (invalid HTTP/HTTPS URL).`);
        continue;
      }
      const declaredType = typeof data.type === "string"
        ? data.type.toLowerCase()
        : typeof data.transport === "string"
          ? data.transport.toLowerCase()
          : undefined;
      if (declaredType && declaredType !== "http" && declaredType !== "sse" && declaredType !== "streamable-http") {
        warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (unsupported transport "${declaredType}").`);
        continue;
      }
      const transportType: "http" | "sse" = declaredType === "sse" ? "sse" : "http";
      const headers = toStringRecord(data.headers, k => k.trim().length > 0);
      const hasOAuthIndicator = Object.keys(data).some(k => AGY_OAUTH_INDICATOR_KEYS.has(k));
      const requiresReauth = !headers && hasOAuthIndicator;
      if (requiresReauth) {
        warnings.push(`AGY OAuth credentials for "${name}" were not copied; authenticate in Pace if needed.`);
      }
      const transport: McpTransportConfig = {
        type: transportType,
        url,
        ...(headers ? { headerNames: Object.keys(headers).sort() } : {}),
      };
      entries.push({
        agent: "agy",
        sourcePath,
        name,
        enabled,
        scope: "global",
        transport,
        ...(headers ? { headers } : {}),
        ...(requiresReauth ? { requiresReauth: true } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
      });
      continue;
    }

    warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (missing command or url).`);
  }

  return { entries, warnings };
}

export async function readAllNativeMcpEntries(options: {
  codexHome?: string;
  agyHome?: string;
  agents?: readonly AgentName[];
} = {}): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const wantCodex = !options.agents || options.agents.includes("codex");
  const wantAgy = !options.agents || options.agents.includes("agy");

  // Codex config.toml
  if (wantCodex) {
    try {
      const codex = await readCodexConfigMcpEntries(options.codexHome);
      warnings.push(...codex.warnings);
      for (const item of codex.entries) {
        entries.push({
          agent: "codex",
          sourcePath: codex.sourcePath,
          name: item.name,
          enabled: item.enabled,
          scope: "global",
          transport: item.transport,
          ...(item.envSecrets ? { envSecrets: item.envSecrets } : {}),
          ...(item.headers ? { headers: item.headers } : {}),
          ...(item.requiresReauth ? { requiresReauth: true } : {}),
          ...(item.unsupportedOptions?.length ? { unsupportedOptions: item.unsupportedOptions } : {}),
        });
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }

  // AGY JSON configs (global mcp_config.json and settings.json)
  if (wantAgy) {
    for (const path of agyMcpConfigPaths(options.agyHome)) {
      try {
        const content = await readFile(path, "utf8");
        const parsed = parseAgyMcpJson(content, path);
        entries.push(...parsed.entries);
        warnings.push(...parsed.warnings);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        warnings.push(`Cannot read AGY MCP config ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return { entries, warnings };
}

/** Build per-agent native MCP name -> enabled/disabled maps for collision avoidance. */
export function buildNativeCollisionMaps(
  entries: readonly DiscoveredMcpEntry[],
): Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> {
  const out: Partial<Record<AgentName, Record<string, "enabled" | "disabled">>> = {};
  for (const entry of entries) {
    if (RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const bucket = (out[entry.agent] ??= {});
    const key = entry.name.toLowerCase();
    // If multiple native files for the same agent define the same name, an enabled entry wins over disabled.
    if (bucket[key] !== "enabled") {
      bucket[key] = entry.enabled ? "enabled" : "disabled";
    }
  }
  return out;
}

/**
 * Pure read-only native MCP map for one agent (used by buildSessionMcpServers to skip duplicate ACP registrations).
 */
export async function readNativeMcpMapForAgent(
  agent: AgentName,
  options: { codexHome?: string; agyHome?: string } = {},
): Promise<{ map: Map<string, "enabled" | "disabled">; warnings: string[] }> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    codexHome: options.codexHome,
    agyHome: options.agyHome,
    agents: [agent],
  });
  const map = new Map<string, "enabled" | "disabled">();
  for (const entry of entries) {
    if (entry.agent !== agent || RESERVED_MCP_NAMES.has(entry.name.toLowerCase())) continue;
    const key = entry.name.toLowerCase();
    if (map.get(key) !== "enabled") {
      map.set(key, entry.enabled ? "enabled" : "disabled");
    }
  }
  return { map, warnings };
}

/**
 * Automatically discover verified native MCP configurations across supported agents (Codex & AGY)
 * and register new entries idempotently into Pace's existing registry without overwriting user edits,
 * disabled states, credentials, or native files.
 */
export async function discoverAndSyncNativeMcpServers(options: {
  baseDir?: string;
  codexHome?: string;
  agyHome?: string;
} = {}): Promise<McpDiscoveryResult> {
  const { entries, warnings } = await readAllNativeMcpEntries({
    codexHome: options.codexHome,
    agyHome: options.agyHome,
  });
  const nativeCollisions = buildNativeCollisionMaps(entries);
  const synced = await syncDiscoveredMcpServers(entries, options.baseDir);
  return {
    added: synced.added,
    merged: synced.merged,
    skippedReserved: synced.skippedReserved,
    needsReauth: synced.needsReauth,
    warnings: [...warnings, ...synced.warnings],
    nativeCollisions,
  };
}
