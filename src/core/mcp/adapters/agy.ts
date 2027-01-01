import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  McpStaleMutationError,
  canonicalMcpEndpoint,
  hashSecurityOptionValues,
  isSecurityRelevantMcpOption,
} from "../registry.js";
import type { DiscoveredMcpEntry, McpSourceKind, McpToolInfo, McpTransportConfig } from "../types.js";
import { hashConfigContent, writeConfigFileAtomic } from "./toml-edit.js";
import {
  McpConsentRequiredError,
  type NativeMcpAdapter,
  type NativeMcpApplyResult,
  type NativeMcpCachedTools,
  type NativeMcpChangePlan,
  type NativeMcpChangeRequest,
} from "./types.js";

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

function resolveAgyHome(agyHome?: string): string {
  return agyHome ?? process.env.GEMINI_HOME ?? join(homedir(), ".gemini");
}

/** Verified user-level AGY / Gemini CLI MCP config locations (no invented project paths). */
export function agyMcpConfigPaths(agyHome?: string): string[] {
  const dir = resolveAgyHome(agyHome);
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

function canonicalEntryHash(raw: unknown): string {
  if (raw === undefined) return "ABSENT";
  return hashConfigContent(JSON.stringify(raw, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[key] = (v as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return v;
  }));
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AGY JSON config root must be an object.");
  }
  return parsed as Record<string, unknown>;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function endpointFromRawAgyServer(raw: Record<string, unknown>): string | undefined {
  if (typeof raw.command === "string" && raw.command.trim()) {
    const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
    return canonicalMcpEndpoint({ type: "stdio", command: raw.command.trim(), args });
  }
  const urlCandidate = [raw.url, raw.serverUrl, raw.httpUrl].find(v => typeof v === "string" && v.trim()) as string | undefined;
  if (urlCandidate) {
    const declaredType = typeof raw.type === "string"
      ? raw.type.toLowerCase()
      : typeof raw.transport === "string"
        ? raw.transport.toLowerCase()
        : undefined;
    try {
      return canonicalMcpEndpoint({
        type: declaredType === "sse" ? "sse" : "http",
        url: urlCandidate.trim(),
      });
    } catch {
      return urlCandidate.trim();
    }
  }
  return undefined;
}

function hasAgyCredentials(raw: Record<string, unknown>): boolean {
  return Boolean(
    (raw.headers && typeof raw.headers === "object" && Object.keys(raw.headers as object).length)
    || (raw.env && typeof raw.env === "object" && Object.keys(raw.env as object).length),
  );
}

/**
 * Pure file-only parser for AGY / Gemini JSON `mcpServers` entries (`~/.gemini/config/mcp_config.json`,
 * plugin `mcp_config.json`, and legacy `~/.gemini/settings.json`).
 * Never spawns native CLIs, never mutates the file, and never copies foreign OAuth tokens.
 */
export function parseAgyMcpJson(
  content: string,
  sourcePath: string,
  meta: { sourceKind?: McpSourceKind; pluginId?: string; readOnly?: boolean; pluginEnabled?: boolean } = {},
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
    const securityValues: Record<string, unknown> = {};
    for (const opt of unsupportedOptions) {
      if (isSecurityRelevantMcpOption(opt)) securityValues[opt] = data[opt];
    }
    const securityOptionDigest = hashSecurityOptionValues(securityValues);
    const entryEnabled = data.enabled !== false && data.disabled !== true;
    const enabled = meta.pluginEnabled === false ? false : entryEnabled;

    const baseMeta = {
      agent: "agy" as const,
      sourcePath,
      ...(meta.sourceKind ? { sourceKind: meta.sourceKind } : {}),
      ...(meta.pluginId ? { pluginId: meta.pluginId } : {}),
      ...(meta.readOnly ? { readOnly: true } : {}),
    };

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
        ...baseMeta,
        name,
        enabled,
        scope: "global",
        transport,
        ...(envSecrets ? { envSecrets } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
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
      const transport: McpTransportConfig = {
        type: transportType,
        url,
        ...(headers ? { headerNames: Object.keys(headers).sort() } : {}),
      };
      entries.push({
        ...baseMeta,
        name,
        enabled,
        scope: "global",
        transport,
        ...(headers ? { headers } : {}),
        ...(requiresReauth ? { requiresReauth: true } : {}),
        ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
        ...(securityOptionDigest ? { securityOptionDigest } : {}),
      });
      continue;
    }

    warnings.push(`Skipped AGY MCP server "${name}" in ${sourcePath} (missing command or url).`);
  }

  return { entries, warnings };
}

async function readAgyPluginsConfig(agyHome: string): Promise<Record<string, { enabled?: boolean }>> {
  const cfgPath = join(agyHome, "config", "config.json");
  try {
    const parsed = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, unknown>;
    if (!parsed.plugins || typeof parsed.plugins !== "object" || Array.isArray(parsed.plugins)) {
      return {};
    }
    return parsed.plugins as Record<string, { enabled?: boolean }>;
  } catch {
    return {};
  }
}

async function readAgyPluginName(pluginDir: string, fallback: string): Promise<string> {
  for (const rel of ["plugin.json", join(".antigravity-plugin", "plugin.json")]) {
    try {
      const parsed = JSON.parse(await readFile(join(pluginDir, rel), "utf8")) as Record<string, unknown>;
      if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
    } catch {
      // Try next manifest path.
    }
  }
  return fallback;
}

async function readAgyPluginMcpEntries(agyHome: string): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const pluginsDir = join(agyHome, "config", "plugins");
  let dirs: string[];
  try {
    dirs = (await readdir(pluginsDir, { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries, warnings };
    warnings.push(`Cannot read AGY plugins directory ${pluginsDir}: ${error instanceof Error ? error.message : String(error)}`);
    return { entries, warnings };
  }
  const pluginsCfg = await readAgyPluginsConfig(agyHome);
  for (const dirName of dirs) {
    const pluginDir = join(pluginsDir, dirName);
    const pluginId = await readAgyPluginName(pluginDir, dirName);
    const pluginEnabled = pluginsCfg[pluginId]?.enabled !== false && pluginsCfg[dirName]?.enabled !== false;
    const mcpCfgPath = join(pluginDir, "mcp_config.json");
    let raw: string | undefined;
    try {
      raw = await readFile(mcpCfgPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read AGY plugin MCP config ${mcpCfgPath}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    if (raw !== undefined) {
      const parsed = parseAgyMcpJson(raw, mcpCfgPath, {
        sourceKind: "plugin",
        pluginId,
        pluginEnabled,
      });
      entries.push(...parsed.entries);
      warnings.push(...parsed.warnings);
      continue;
    }
    // Report honestly when a plugin only ships mcp.json (verified: agy ignores mcp.json without mcp_config.json).
    try {
      await readFile(join(pluginDir, "mcp.json"), "utf8");
      warnings.push(`AGY plugin "${pluginId}" ships mcp.json without mcp_config.json; agy does not load it automatically.`);
    } catch {
      // No MCP config in this plugin.
    }
  }
  return { entries, warnings };
}

type AgyMutationPayload =
  | { mode: "plugin_toggle"; pluginId: string; enabled: boolean }
  | { mode: "toggle_server"; serverName: string; enabled: boolean }
  | { mode: "remove_server"; serverName: string }
  | {
    mode: "upsert_server";
    serverName: string;
    transport: McpTransportConfig;
    clearExistingCredentials?: boolean;
    envSecrets?: Record<string, string>;
    headers?: Record<string, string>;
    unsetEnvKeys?: string[];
  };

function readAgyRawTarget(root: Record<string, unknown>, payload: AgyMutationPayload): unknown {
  if (payload.mode === "plugin_toggle") {
    const plugins = root.plugins;
    return plugins && typeof plugins === "object" && !Array.isArray(plugins)
      ? (plugins as Record<string, unknown>)[payload.pluginId]
      : undefined;
  }
  const mcpServers = root.mcpServers;
  return mcpServers && typeof mcpServers === "object" && !Array.isArray(mcpServers)
    ? (mcpServers as Record<string, unknown>)[payload.serverName]
    : undefined;
}

function applyAgyJsonPayload(currentRaw: string, payload: AgyMutationPayload): string {
  const root = parseJsonObject(currentRaw);

  if (payload.mode === "plugin_toggle") {
    const plugins = (root.plugins && typeof root.plugins === "object" && !Array.isArray(root.plugins))
      ? { ...(root.plugins as Record<string, unknown>) }
      : {};
    const prev = (plugins[payload.pluginId] && typeof plugins[payload.pluginId] === "object" && !Array.isArray(plugins[payload.pluginId]))
      ? { ...(plugins[payload.pluginId] as Record<string, unknown>) }
      : {};
    prev.enabled = payload.enabled;
    plugins[payload.pluginId] = prev;
    root.plugins = plugins;
    const out = JSON.stringify(root, null, 2) + "\n";
    parseJsonObject(out);
    return out;
  }

  const mcpServers = (root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers))
    ? { ...(root.mcpServers as Record<string, unknown>) }
    : {};

  if (payload.mode === "remove_server") {
    if (!(payload.serverName in mcpServers)) return currentRaw;
    delete mcpServers[payload.serverName];
    root.mcpServers = mcpServers;
    const out = JSON.stringify(root, null, 2) + "\n";
    parseJsonObject(out);
    return out;
  }

  if (payload.mode === "toggle_server") {
    const existing = mcpServers[payload.serverName];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error(`AGY MCP server "${payload.serverName}" was not found in mcp_config.json.`);
    }
    const nextEntry: Record<string, unknown> = { ...(existing as Record<string, unknown>) };
    nextEntry.disabled = !payload.enabled;
    delete nextEntry.enabled;
    mcpServers[payload.serverName] = nextEntry;
    root.mcpServers = mcpServers;
    const out = JSON.stringify(root, null, 2) + "\n";
    parseJsonObject(out);
    return out;
  }

  // upsert_server: preserve unrelated keys (e.g. trust, disabled) while clearing credentials on endpoint change.
  const prev = (mcpServers[payload.serverName] && typeof mcpServers[payload.serverName] === "object" && !Array.isArray(mcpServers[payload.serverName]))
    ? { ...(mcpServers[payload.serverName] as Record<string, unknown>) }
    : {};

  if (payload.clearExistingCredentials) {
    delete prev.env;
    delete prev.headers;
  }

  if (payload.transport.type === "stdio") {
    delete prev.url;
    delete prev.serverUrl;
    delete prev.httpUrl;
    delete prev.headers;
    delete prev.type;
    delete prev.transport;
    prev.command = payload.transport.command;
    prev.args = [...payload.transport.args];
    const prevEnv = (prev.env && typeof prev.env === "object" && !Array.isArray(prev.env))
      ? { ...(prev.env as Record<string, unknown>) }
      : {};
    for (const key of payload.unsetEnvKeys ?? []) delete prevEnv[key];
    for (const [k, v] of Object.entries(payload.envSecrets ?? {})) {
      if (MCP_ENV_NAME_PATTERN.test(k)) prevEnv[k] = v;
    }
    if (Object.keys(prevEnv).length) prev.env = prevEnv;
    else delete prev.env;
  } else {
    delete prev.command;
    delete prev.args;
    delete prev.env;
    delete prev.url;
    delete prev.httpUrl;
    prev.serverUrl = payload.transport.url;
    if (payload.transport.type === "sse") prev.type = "sse";
    else delete prev.type;
    const prevHeaders = (prev.headers && typeof prev.headers === "object" && !Array.isArray(prev.headers))
      ? { ...(prev.headers as Record<string, unknown>) }
      : {};
    for (const [k, v] of Object.entries(payload.headers ?? {})) {
      if (k.trim()) prevHeaders[k] = v;
    }
    if (Object.keys(prevHeaders).length) prev.headers = prevHeaders;
    else if (payload.headers) delete prev.headers;
  }
  if (prev.disabled === undefined) prev.disabled = false;
  mcpServers[payload.serverName] = prev;
  root.mcpServers = mcpServers;
  const out = JSON.stringify(root, null, 2) + "\n";
  parseJsonObject(out);
  return out;
}

export const agyNativeMcpAdapter: NativeMcpAdapter = {
  id: "agy",
  agent: "agy",
  displayName: "AGY",
  capabilities: {
    canDiscover: true,
    canEnableDisable: true,
    canEdit: true,
    canRemove: true,
    canAdd: true,
    supportsProjectScope: false,
    supportsPluginDiscovery: true,
    restartRequired: true,
    unsupportedSources: [
      "Project-level MCP configs (e.g. .gemini/settings.json) are not loaded by agy.",
      "Legacy ~/.gemini/settings.json is read-only; AGY manages servers in ~/.gemini/config/mcp_config.json.",
    ],
  },

  watchPaths(options) {
    const home = resolveAgyHome(options.agyHome);
    return [
      join(home, "config", "mcp_config.json"),
      join(home, "settings.json"),
      join(home, "config", "config.json"),
      join(home, "config", "plugins"),
    ];
  },

  async read(options) {
    const warnings: string[] = [];
    const entries: DiscoveredMcpEntry[] = [];
    const home = resolveAgyHome(options.agyHome);

    const userPath = join(home, "config", "mcp_config.json");
    try {
      const content = await readFile(userPath, "utf8");
      const parsed = parseAgyMcpJson(content, userPath, { sourceKind: "user" });
      entries.push(...parsed.entries);
      warnings.push(...parsed.warnings);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read AGY MCP config ${userPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const legacyPath = join(home, "settings.json");
    try {
      const content = await readFile(legacyPath, "utf8");
      const parsed = parseAgyMcpJson(content, legacyPath, { sourceKind: "legacy", readOnly: true });
      entries.push(...parsed.entries);
      warnings.push(...parsed.warnings);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read AGY MCP config ${legacyPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const pluginRes = await readAgyPluginMcpEntries(home);
    entries.push(...pluginRes.entries);
    warnings.push(...pluginRes.warnings);

    return { entries, warnings };
  },

  async readCachedTools(entry, options): Promise<NativeMcpCachedTools | undefined> {
    const home = resolveAgyHome(options.agyHome);
    const cacheRoot = join(home, "antigravity-cli", "mcp");
    let dirs: string[];
    try {
      dirs = (await readdir(cacheRoot, { withFileTypes: true }))
        .filter(d => d.isDirectory())
        .map(d => d.name);
    } catch {
      return undefined;
    }
    const candidates = [entry.name.toLowerCase()];
    if (entry.pluginId) candidates.push(`${entry.pluginId}_${entry.name}`.toLowerCase());
    const matchedDir = dirs.find(d => candidates.includes(d.toLowerCase()));
    if (!matchedDir) return undefined;

    const dirPath = join(cacheRoot, matchedDir);
    let files: string[];
    try {
      files = (await readdir(dirPath)).filter(f => f.endsWith(".json")).sort();
    } catch {
      return undefined;
    }
    const tools: McpToolInfo[] = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(await readFile(join(dirPath, file), "utf8")) as Record<string, unknown>;
        if (typeof parsed.name !== "string" || !parsed.name.trim()) continue;
        const description = typeof parsed.description === "string" && parsed.description.trim()
          ? parsed.description.trim()
          : undefined;
        const inputSchema = parsed.parameters && typeof parsed.parameters === "object" && !Array.isArray(parsed.parameters)
          ? parsed.parameters as Record<string, unknown>
          : undefined;
        tools.push({
          name: parsed.name.trim(),
          ...(description ? { description } : {}),
          ...(inputSchema ? { inputSchema } : {}),
        });
      } catch {
        // Ignore unreadable/non-schema JSON files.
      }
    }
    if (!tools.length) return undefined;
    return { tools, sourceLabel: "Cached AGY metadata" };
  },

  async planChange(request: NativeMcpChangeRequest, options): Promise<NativeMcpChangePlan> {
    const home = resolveAgyHome(options.agyHome);
    const userPath = join(home, "config", "mcp_config.json");
    const target = request.target;
    const sourceKind = target?.sourceKind ?? request.targetRef?.sourceKind ?? "user";
    const pluginId = target?.pluginId ?? request.targetRef?.pluginId;
    const registrationKey = request.targetRef?.registrationKey;

    if (sourceKind === "legacy") {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: target?.sourcePath ?? request.targetRef?.sourcePath ?? join(home, "settings.json"),
        sourceKind: "legacy",
        summary: `Legacy settings.json entry "${request.name}" is read-only.`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: "Legacy ~/.gemini/settings.json is not managed by agy. Use ~/.gemini/config/mcp_config.json instead.",
      };
    }

    if (sourceKind === "plugin") {
      const cfgPath = join(home, "config", "config.json");
      if (request.kind === "enable" || request.kind === "disable") {
        if (!pluginId) {
          return {
            agent: "agy",
            agentDisplayName: "AGY",
            kind: request.kind,
            serverName: request.name,
            ...(registrationKey ? { registrationKey } : {}),
            targetPath: cfgPath,
            sourceKind: "plugin",
            summary: `Cannot ${request.kind} "${request.name}" (missing plugin identifier).`,
            changes: [],
            restartRequired: true,
            writable: false,
            reason: "Missing AGY plugin ID.",
          };
        }
        let currentRaw: string | null = null;
        let root: Record<string, unknown>;
        try {
          currentRaw = await readOptionalFile(cfgPath);
          root = parseJsonObject(currentRaw ?? "");
        } catch (error) {
          return {
            agent: "agy",
            agentDisplayName: "AGY",
            kind: request.kind,
            serverName: request.name,
            ...(registrationKey ? { registrationKey } : {}),
            targetPath: cfgPath,
            sourceKind: "plugin",
            summary: `Cannot safely parse AGY config ${cfgPath}.`,
            changes: [],
            restartRequired: false,
            writable: false,
            reason: `Refusing to edit invalid JSON in ${cfgPath}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const enabling = request.kind === "enable";
        const payload: AgyMutationPayload = { mode: "plugin_toggle", pluginId, enabled: enabling };
        return {
          agent: "agy",
          agentDisplayName: "AGY",
          kind: request.kind,
          serverName: request.name,
          ...(registrationKey ? { registrationKey } : {}),
          targetPath: cfgPath,
          sourceKind: "plugin",
          pluginId,
          affectsWholePlugin: true,
          expectedFileHash: hashConfigContent(currentRaw),
          expectedEntryFingerprint: canonicalEntryHash(readAgyRawTarget(root, payload)),
          summary: `${enabling ? "Enable" : "Disable"} AGY plugin "${pluginId}"`,
          changes: [
            `Set plugins.${pluginId}.enabled = ${enabling ? "true" : "false"}`,
            `Affects all skills and MCP servers provided by plugin "${pluginId}".`,
          ],
          restartRequired: true,
          writable: true,
          applyData: { targetPath: cfgPath, payload },
        };
      }
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: target?.sourcePath ?? request.targetRef?.sourcePath ?? cfgPath,
        sourceKind: "plugin",
        ...(pluginId ? { pluginId } : {}),
        summary: `Plugin-managed MCP server "${request.name}" cannot be edited or removed directly.`,
        changes: [],
        restartRequired: true,
        writable: false,
        reason: `Managed by AGY plugin "${pluginId ?? request.name}". You can enable or disable the plugin instead.`,
      };
    }

    let currentRaw: string | null = null;
    let root: Record<string, unknown>;
    try {
      currentRaw = await readOptionalFile(userPath);
      root = parseJsonObject(currentRaw ?? "");
    } catch (error) {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        summary: `Cannot safely parse AGY config ${userPath}.`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: `Refusing to edit invalid JSON in ${userPath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const expectedFileHash = hashConfigContent(currentRaw);
    const existingServers = root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? root.mcpServers as Record<string, unknown>
      : {};
    const existingEntry = existingServers[request.name] as Record<string, unknown> | undefined;

    if (request.kind === "add" && existingEntry !== undefined) {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        summary: `AGY MCP server "${request.name}" already exists.`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: `"${request.name}" already exists in ${userPath}. Edit the existing entry instead.`,
      };
    }

    if ((request.kind === "enable" || request.kind === "disable" || request.kind === "edit" || request.kind === "remove") && !existingEntry) {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        summary: `AGY MCP server "${request.name}" was not found in ${userPath}.`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: `"${request.name}" was not found in ${userPath}. Refresh and try again.`,
      };
    }

    const expectedEntryFingerprint = request.kind === "add" ? "ABSENT" : canonicalEntryHash(existingEntry);

    if (request.kind === "enable" || request.kind === "disable") {
      const enabling = request.kind === "enable";
      const payload: AgyMutationPayload = { mode: "toggle_server", serverName: request.name, enabled: enabling };
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        expectedFileHash,
        expectedEntryFingerprint,
        summary: `${enabling ? "Enable" : "Disable"} "${request.name}" in AGY`,
        changes: [`Set mcpServers.${request.name}.disabled = ${enabling ? "false" : "true"}`],
        restartRequired: true,
        writable: true,
        applyData: { targetPath: userPath, payload },
      };
    }

    if (request.kind === "remove") {
      const payload: AgyMutationPayload = { mode: "remove_server", serverName: request.name };
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: "remove",
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        expectedFileHash,
        expectedEntryFingerprint,
        summary: `Remove "${request.name}" from AGY`,
        changes: [`Delete mcpServers.${request.name}`],
        restartRequired: true,
        writable: true,
        applyData: { targetPath: userPath, payload },
      };
    }

    if (!request.transport) {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        summary: `Missing transport settings for "${request.name}".`,
        changes: [],
        restartRequired: true,
        writable: false,
        reason: "Missing transport configuration.",
      };
    }

    if (request.scope === "project") {
      return {
        agent: "agy",
        agentDisplayName: "AGY",
        kind: request.kind,
        serverName: request.name,
        ...(registrationKey ? { registrationKey } : {}),
        targetPath: userPath,
        sourceKind: "user",
        summary: `AGY does not support project-scoped MCP servers.`,
        changes: [],
        restartRequired: false,
        writable: false,
        reason: "AGY only loads user-level MCP config (~/.gemini/config/mcp_config.json).",
      };
    }

    const prevEndpoint = existingEntry ? endpointFromRawAgyServer(existingEntry) : undefined;
    const nextEndpoint = canonicalMcpEndpoint(request.transport);
    const endpointChanged = Boolean(request.kind === "edit" && existingEntry && prevEndpoint !== nextEndpoint);
    const clearExistingCredentials = Boolean(endpointChanged && existingEntry && hasAgyCredentials(existingEntry));

    const changes: string[] = [];
    if (request.transport.type === "stdio") {
      changes.push(`command = ${request.transport.command}`);
      changes.push(`args = ${JSON.stringify(request.transport.args)}`);
    } else {
      changes.push(`serverUrl = ${request.transport.url}`);
      if (request.transport.type === "sse") changes.push(`type = "sse"`);
    }
    if (clearExistingCredentials) {
      changes.push("Clear existing credentials/headers because the endpoint changed.");
    }
    for (const key of Object.keys(request.envSecrets ?? {}).sort()) {
      changes.push(`env.${key} = [masked]`);
    }
    for (const key of (request.unsetEnvKeys ?? []).sort()) {
      changes.push(`unset env.${key}`);
    }
    for (const key of Object.keys(request.headers ?? {}).sort()) {
      changes.push(`headers.${key} = [masked]`);
    }

    const payload: AgyMutationPayload = {
      mode: "upsert_server",
      serverName: request.name,
      transport: request.transport,
      ...(clearExistingCredentials ? { clearExistingCredentials: true } : {}),
      ...(request.envSecrets ? { envSecrets: request.envSecrets } : {}),
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.unsetEnvKeys ? { unsetEnvKeys: request.unsetEnvKeys } : {}),
    };

    return {
      agent: "agy",
      agentDisplayName: "AGY",
      kind: request.kind,
      serverName: request.name,
      ...(registrationKey ? { registrationKey } : {}),
      targetPath: userPath,
      sourceKind: "user",
      expectedFileHash,
      expectedEntryFingerprint,
      summary: `${request.kind === "add" ? "Add" : "Update"} "${request.name}" in AGY`,
      changes,
      restartRequired: true,
      writable: true,
      applyData: { targetPath: userPath, payload },
    };
  },

  async applyChange(plan, consent): Promise<NativeMcpApplyResult> {
    if (!consent.approved) {
      throw new McpConsentRequiredError();
    }
    if (!plan.writable || !plan.applyData) {
      throw new Error(plan.reason ?? `Cannot modify AGY MCP configuration at ${plan.targetPath}.`);
    }
    const { targetPath, payload } = plan.applyData as { targetPath: string; payload: AgyMutationPayload };
    const currentRaw = await readOptionalFile(targetPath);
    if (plan.expectedFileHash !== undefined && hashConfigContent(currentRaw) !== plan.expectedFileHash) {
      throw new McpStaleMutationError(
        `AGY config ${targetPath} changed after consent was requested; refresh and review before retrying.`,
      );
    }
    const parsed = parseJsonObject(currentRaw ?? "");
    if (plan.expectedEntryFingerprint !== undefined) {
      const currentEntryHash = canonicalEntryHash(readAgyRawTarget(parsed, payload));
      if (currentEntryHash !== plan.expectedEntryFingerprint) {
        throw new McpStaleMutationError(
          `AGY MCP server "${plan.serverName}" changed in ${targetPath}; refresh and review before retrying.`,
        );
      }
    }
    const next = applyAgyJsonPayload(currentRaw ?? "", payload);
    parseJsonObject(next);
    if (next === (currentRaw ?? "")) {
      return { changed: false, summary: `No changes needed for "${plan.serverName}" in AGY.`, restartRequired: false };
    }
    await writeConfigFileAtomic(targetPath, next);
    return {
      changed: true,
      summary: `${plan.summary}. Restart active AGY sessions to apply.`,
      restartRequired: true,
    };
  },
};
