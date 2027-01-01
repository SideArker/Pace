import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { compareSemver } from "../../../shared/agent-catalog.js";
import { codexConfigPath, parseCodexMcpToml, readCodexConfigMcpEntries } from "../codex-migration.js";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  hashSecurityOptionValues,
  isSecurityRelevantMcpOption,
} from "../registry.js";
import type { DiscoveredMcpEntry, McpTransportConfig } from "../types.js";
import {
  formatTomlKey,
  formatTomlString,
  formatTomlStringArray,
  readCodexEnabledPlugins,
  readTomlTableStringValue,
  removeTomlTableTree,
  upsertTomlTableKeys,
  writeConfigFileAtomic,
} from "./toml-edit.js";
import {
  McpConsentRequiredError,
  type NativeMcpAdapter,
  type NativeMcpApplyResult,
  type NativeMcpChangePlan,
  type NativeMcpChangeRequest,
} from "./types.js";

const SUPPORTED_PLUGIN_MCP_KEYS = new Set([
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

function resolveCodexHome(codexHome?: string): string {
  return codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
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

function safeResolveInside(baseDir: string, relPath: string): string | undefined {
  const base = resolve(baseDir);
  const resolved = resolve(base, relPath);
  const rel = relative(base, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return resolved;
}

function pickLatestVersionDir(versions: string[]): string | undefined {
  if (!versions.length) return undefined;
  return [...versions].sort((a, b) => {
    const cmp = compareSemver(a, b);
    if (cmp !== undefined && cmp !== 0) return cmp;
    return a.localeCompare(b);
  }).at(-1);
}

async function readCodexPluginMcpEntries(
  codexHome: string,
  configToml: string,
): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const plugins = readCodexEnabledPlugins(configToml);
  if (!plugins.size) return { entries, warnings };

  const configPath = join(codexHome, "config.toml");
  for (const [pluginId, pluginEnabled] of plugins) {
    const atIdx = pluginId.lastIndexOf("@");
    if (atIdx <= 0 || atIdx === pluginId.length - 1) continue;
    const pluginName = pluginId.slice(0, atIdx);
    const marketplace = pluginId.slice(atIdx + 1);
    if (!/^[A-Za-z0-9._-]+$/.test(pluginName) || !/^[A-Za-z0-9._-]+$/.test(marketplace)) continue;

    const versionsRoot = join(codexHome, "plugins", "cache", marketplace, pluginName);
    let versions: string[];
    try {
      versions = (await readdir(versionsRoot, { withFileTypes: true }))
        .filter(d => d.isDirectory())
        .map(d => d.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      warnings.push(`Cannot inspect Codex plugin "${pluginId}" at ${versionsRoot}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const latestVersion = pickLatestVersionDir(versions);
    if (!latestVersion) continue;

    const pluginDir = join(versionsRoot, latestVersion);
    const manifestPath = join(pluginDir, ".codex-plugin", "plugin.json");
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      warnings.push(`Could not parse Codex plugin manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const mcpRef = typeof manifest.mcpServers === "string" ? manifest.mcpServers.trim() : undefined;
    if (!mcpRef) continue;
    const mcpPath = safeResolveInside(pluginDir, mcpRef);
    if (!mcpPath) {
      warnings.push(`Skipped Codex plugin "${pluginId}" MCP path "${mcpRef}" (outside plugin directory).`);
      continue;
    }

    let parsedMcp: unknown;
    try {
      parsedMcp = JSON.parse(await readFile(mcpPath, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      warnings.push(`Could not parse Codex plugin MCP file ${mcpPath}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!parsedMcp || typeof parsedMcp !== "object" || Array.isArray(parsedMcp)) continue;
    const servers = (parsedMcp as Record<string, unknown>).mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) continue;

    for (const [name, rawEntry] of Object.entries(servers as Record<string, unknown>)) {
      if (!MCP_NAME_PATTERN.test(name) || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        warnings.push(`Skipped Codex plugin "${pluginId}" MCP server "${name}" (invalid format).`);
        continue;
      }
      const data = rawEntry as Record<string, unknown>;
      const unsupportedOptions = Object.keys(data).filter(k => !SUPPORTED_PLUGIN_MCP_KEYS.has(k)).sort();
      const securityValues: Record<string, unknown> = {};
      for (const opt of unsupportedOptions) {
        if (isSecurityRelevantMcpOption(opt)) securityValues[opt] = data[opt];
      }
      const securityOptionDigest = hashSecurityOptionValues(securityValues);
      const entryEnabled = data.enabled !== false && data.disabled !== true;
      const enabled = pluginEnabled && entryEnabled;

      if (typeof data.command === "string" && data.command.trim()) {
        const args = Array.isArray(data.args) ? data.args.map(v => String(v)) : [];
        const envSecrets = toStringRecord(data.env, k => MCP_ENV_NAME_PATTERN.test(k));
        entries.push({
          agent: "codex",
          sourcePath: configPath,
          sourceKind: "plugin",
          pluginId,
          name,
          enabled,
          scope: "global",
          transport: {
            type: "stdio",
            command: data.command.trim(),
            args,
            ...(envSecrets ? { envKeys: Object.keys(envSecrets).sort() } : {}),
          },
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
          if (protocol !== "http:" && protocol !== "https:") throw new Error("protocol");
        } catch {
          warnings.push(`Skipped Codex plugin "${pluginId}" MCP server "${name}" (invalid URL).`);
          continue;
        }
        const headers = toStringRecord(data.headers, k => k.trim().length > 0);
        const transport: McpTransportConfig = {
          type: data.type === "sse" || data.transport === "sse" ? "sse" : "http",
          url,
          ...(headers ? { headerNames: Object.keys(headers).sort() } : {}),
        };
        entries.push({
          agent: "codex",
          sourcePath: configPath,
          sourceKind: "plugin",
          pluginId,
          name,
          enabled,
          scope: "global",
          transport,
          ...(headers ? { headers } : {}),
          ...(unsupportedOptions.length ? { unsupportedOptions } : {}),
          ...(securityOptionDigest ? { securityOptionDigest } : {}),
        });
      }
    }
  }
  return { entries, warnings };
}

function isProjectTrustedInCodex(configToml: string, projectPath: string): boolean {
  const candidates = new Set([resolve(projectPath), projectPath]);
  for (const cand of candidates) {
    if (readTomlTableStringValue(configToml, ["projects", cand], "trust_level") === "trusted") {
      return true;
    }
  }
  return false;
}

type CodexMutationPayload =
  | { mode: "plugin_toggle"; pluginId: string; enabled: boolean }
  | { mode: "remove"; serverName: string }
  | {
    mode: "upsert_server";
    serverName: string;
    enabled?: boolean;
    transport?: McpTransportConfig;
    envSecrets?: Record<string, string>;
    headers?: Record<string, string>;
    unsetEnvKeys?: string[];
  };

function applyCodexTomlPayload(content: string, payload: CodexMutationPayload): string {
  if (payload.mode === "plugin_toggle") {
    return upsertTomlTableKeys(content, ["plugins", payload.pluginId], {
      enabled: payload.enabled ? "true" : "false",
    });
  }
  if (payload.mode === "remove") {
    return removeTomlTableTree(content, ["mcp_servers", payload.serverName]);
  }
  let next = content;
  const basePath = ["mcp_servers", payload.serverName];
  const updates: Record<string, string | null> = {};
  if (payload.enabled !== undefined) {
    updates.enabled = payload.enabled ? "true" : "false";
  }
  if (payload.transport) {
    if (payload.transport.type === "stdio") {
      updates.command = formatTomlString(payload.transport.command);
      updates.args = formatTomlStringArray(payload.transport.args);
      updates.url = null;
      updates.bearer_token_env_var = null;
      next = removeTomlTableTree(next, [...basePath, "http_headers"]);
    } else {
      updates.url = formatTomlString(payload.transport.url);
      updates.bearer_token_env_var = payload.transport.bearerTokenEnvVar
        ? formatTomlString(payload.transport.bearerTokenEnvVar)
        : null;
      updates.command = null;
      updates.args = null;
      next = removeTomlTableTree(next, [...basePath, "env"]);
    }
  }
  if (Object.keys(updates).length) {
    next = upsertTomlTableKeys(next, basePath, updates);
  }
  if (payload.envSecrets || payload.unsetEnvKeys?.length) {
    const envUpdates: Record<string, string | null> = {};
    for (const k of payload.unsetEnvKeys ?? []) {
      if (MCP_ENV_NAME_PATTERN.test(k)) envUpdates[k] = null;
    }
    for (const [k, v] of Object.entries(payload.envSecrets ?? {})) {
      if (MCP_ENV_NAME_PATTERN.test(k)) envUpdates[k] = formatTomlString(v);
    }
    if (Object.keys(envUpdates).length) {
      next = upsertTomlTableKeys(next, [...basePath, "env"], envUpdates);
    }
  }
  if (payload.headers && Object.keys(payload.headers).length) {
    const headerUpdates: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(payload.headers)) {
      if (k.trim()) headerUpdates[k] = formatTomlString(v);
    }
    if (Object.keys(headerUpdates).length) {
      next = upsertTomlTableKeys(next, [...basePath, "http_headers"], headerUpdates);
    }
  }
  return next;
}

export const codexNativeMcpAdapter: NativeMcpAdapter = {
  id: "codex",
  agent: "codex",
  displayName: "Codex",
  capabilities: {
    canDiscover: true,
    canEnableDisable: true,
    canEdit: true,
    canRemove: true,
    canAdd: true,
    supportsProjectScope: true,
    supportsPluginDiscovery: true,
    restartRequired: true,
    unsupportedSources: [
      "Project .codex/config.toml entries are ignored by Codex unless the project is marked trust_level = \"trusted\".",
    ],
  },

  watchPaths(options) {
    const home = resolveCodexHome(options.codexHome);
    const paths = [
      codexConfigPath(options.codexHome),
      join(home, "plugins", "cache"),
    ];
    if (options.project) {
      paths.push(join(resolve(options.project), ".codex", "config.toml"));
    }
    return paths;
  },

  async read(options) {
    const warnings: string[] = [];
    const entries: DiscoveredMcpEntry[] = [];
    const home = resolveCodexHome(options.codexHome);
    const userConfigPath = codexConfigPath(options.codexHome);
    let userConfigToml = "";

    try {
      const codex = await readCodexConfigMcpEntries(options.codexHome);
      warnings.push(...codex.warnings);
      for (const item of codex.entries) {
        entries.push({
          agent: "codex",
          sourcePath: codex.sourcePath,
          sourceKind: "user",
          name: item.name,
          enabled: item.enabled,
          scope: "global",
          transport: item.transport,
          ...(item.envSecrets ? { envSecrets: item.envSecrets } : {}),
          ...(item.headers ? { headers: item.headers } : {}),
          ...(item.requiresReauth ? { requiresReauth: true } : {}),
          ...(item.unsupportedOptions?.length ? { unsupportedOptions: item.unsupportedOptions } : {}),
          ...(item.securityOptionDigest ? { securityOptionDigest: item.securityOptionDigest } : {}),
        });
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }

    try {
      userConfigToml = await readFile(userConfigPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read Codex config ${userConfigPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (userConfigToml) {
      const pluginRes = await readCodexPluginMcpEntries(home, userConfigToml);
      entries.push(...pluginRes.entries);
      warnings.push(...pluginRes.warnings);
    }

    if (options.project) {
      const projectPath = resolve(options.project);
      const projConfigPath = join(projectPath, ".codex", "config.toml");
      try {
        const projToml = await readFile(projConfigPath, "utf8");
        const parsed = parseCodexMcpToml(projToml);
        if (parsed.entries.length > 0 && !isProjectTrustedInCodex(userConfigToml, projectPath)) {
          warnings.push(`Skipped project Codex MCP config ${projConfigPath} (project is not marked trusted in Codex config.toml).`);
        } else {
          warnings.push(...parsed.warnings);
          for (const item of parsed.entries) {
            entries.push({
              agent: "codex",
              sourcePath: projConfigPath,
              sourceKind: "project",
              name: item.name,
              enabled: item.enabled,
              scope: "project",
              projectPath,
              transport: item.transport,
              ...(item.envSecrets ? { envSecrets: item.envSecrets } : {}),
              ...(item.headers ? { headers: item.headers } : {}),
              ...(item.requiresReauth ? { requiresReauth: true } : {}),
              ...(item.unsupportedOptions?.length ? { unsupportedOptions: item.unsupportedOptions } : {}),
              ...(item.securityOptionDigest ? { securityOptionDigest: item.securityOptionDigest } : {}),
            });
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          warnings.push(`Cannot read project Codex MCP config ${projConfigPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    return { entries, warnings };
  },

  async planChange(request: NativeMcpChangeRequest, options): Promise<NativeMcpChangePlan> {
    const target = request.target;
    const defaultUserPath = codexConfigPath(options.codexHome);
    const projectTargetPath = request.scope === "project" && (request.projectPath ?? options.project)
      ? join(resolve(request.projectPath ?? options.project!), ".codex", "config.toml")
      : undefined;
    const sourceKind = target?.sourceKind ?? (request.scope === "project" ? "project" : "user");
    const targetPath = target?.sourcePath ?? projectTargetPath ?? defaultUserPath;

    if (sourceKind === "plugin") {
      if (request.kind === "enable" || request.kind === "disable") {
        if (!target?.pluginId) {
          return {
            agent: "codex",
            agentDisplayName: "Codex",
            kind: request.kind,
            serverName: request.name,
            targetPath,
            sourceKind,
            summary: `Cannot ${request.kind} "${request.name}" (missing plugin identifier).`,
            changes: [],
            restartRequired: true,
            writable: false,
            reason: "Missing Codex plugin ID.",
          };
        }
        const enabling = request.kind === "enable";
        return {
          agent: "codex",
          agentDisplayName: "Codex",
          kind: request.kind,
          serverName: request.name,
          targetPath,
          sourceKind,
          pluginId: target.pluginId,
          affectsWholePlugin: true,
          summary: `${enabling ? "Enable" : "Disable"} Codex plugin "${target.pluginId}"`,
          changes: [
            `Set [plugins.${formatTomlKey(target.pluginId)}] enabled = ${enabling ? "true" : "false"}`,
            `Affects all skills and MCP servers provided by plugin "${target.pluginId}".`,
          ],
          restartRequired: true,
          writable: true,
          applyData: {
            targetPath,
            payload: { mode: "plugin_toggle", pluginId: target.pluginId, enabled: enabling } satisfies CodexMutationPayload,
          },
        };
      }
      return {
        agent: "codex",
        agentDisplayName: "Codex",
        kind: request.kind,
        serverName: request.name,
        targetPath,
        sourceKind,
        pluginId: target?.pluginId,
        summary: `Plugin-managed MCP server "${request.name}" cannot be edited or removed directly.`,
        changes: [],
        restartRequired: true,
        writable: false,
        reason: `Managed by Codex plugin "${target?.pluginId ?? request.name}". You can enable or disable the plugin instead.`,
      };
    }

    if (request.kind === "enable" || request.kind === "disable") {
      const enabling = request.kind === "enable";
      return {
        agent: "codex",
        agentDisplayName: "Codex",
        kind: request.kind,
        serverName: request.name,
        targetPath,
        sourceKind,
        summary: `${enabling ? "Enable" : "Disable"} "${request.name}" in Codex`,
        changes: [`Set [mcp_servers.${formatTomlKey(request.name)}] enabled = ${enabling ? "true" : "false"}`],
        restartRequired: true,
        writable: true,
        applyData: {
          targetPath,
          payload: { mode: "upsert_server", serverName: request.name, enabled: enabling } satisfies CodexMutationPayload,
        },
      };
    }

    if (request.kind === "remove") {
      return {
        agent: "codex",
        agentDisplayName: "Codex",
        kind: "remove",
        serverName: request.name,
        targetPath,
        sourceKind,
        summary: `Remove "${request.name}" from Codex`,
        changes: [`Remove [mcp_servers.${formatTomlKey(request.name)}] and its subtables.`],
        restartRequired: true,
        writable: true,
        applyData: {
          targetPath,
          payload: { mode: "remove", serverName: request.name } satisfies CodexMutationPayload,
        },
      };
    }

    // add / edit
    if (request.transport?.type === "sse") {
      return {
        agent: "codex",
        agentDisplayName: "Codex",
        kind: request.kind,
        serverName: request.name,
        targetPath,
        sourceKind,
        summary: `Cannot configure SSE server "${request.name}" natively in Codex.`,
        changes: [],
        restartRequired: true,
        writable: false,
        reason: "Codex native config.toml supports stdio and streamable HTTP, not SSE.",
      };
    }

    const changes: string[] = [];
    if (request.transport?.type === "stdio") {
      changes.push(`command = ${request.transport.command}`);
      changes.push(`args = ${JSON.stringify(request.transport.args)}`);
    } else if (request.transport?.type === "http") {
      changes.push(`url = ${request.transport.url}`);
      if (request.transport.bearerTokenEnvVar) {
        changes.push(`bearer_token_env_var = ${request.transport.bearerTokenEnvVar}`);
      } else if (request.kind === "edit") {
        changes.push("clear bearer_token_env_var (if set)");
      }
    }
    for (const key of Object.keys(request.envSecrets ?? {}).sort()) {
      changes.push(`env.${key} = [masked]`);
    }
    for (const key of (request.unsetEnvKeys ?? []).sort()) {
      changes.push(`unset env.${key}`);
    }
    for (const key of Object.keys(request.headers ?? {}).sort()) {
      changes.push(`http_headers.${key} = [masked]`);
    }

    return {
      agent: "codex",
      agentDisplayName: "Codex",
      kind: request.kind,
      serverName: request.name,
      targetPath,
      sourceKind,
      summary: `${request.kind === "add" ? "Add" : "Update"} "${request.name}" in Codex`,
      changes,
      restartRequired: true,
      writable: true,
      applyData: {
        targetPath,
        payload: {
          mode: "upsert_server",
          serverName: request.name,
          ...(request.kind === "add" ? { enabled: true } : {}),
          ...(request.transport ? { transport: request.transport } : {}),
          ...(request.envSecrets ? { envSecrets: request.envSecrets } : {}),
          ...(request.headers ? { headers: request.headers } : {}),
          ...(request.unsetEnvKeys ? { unsetEnvKeys: request.unsetEnvKeys } : {}),
        } satisfies CodexMutationPayload,
      },
    };
  },

  async applyChange(plan, consent): Promise<NativeMcpApplyResult> {
    if (!consent.approved) {
      throw new McpConsentRequiredError();
    }
    if (!plan.writable || !plan.applyData) {
      throw new Error(plan.reason ?? `Cannot modify Codex MCP configuration at ${plan.targetPath}.`);
    }
    const { targetPath, payload } = plan.applyData as { targetPath: string; payload: CodexMutationPayload };
    let current = "";
    try {
      current = await readFile(targetPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const next = applyCodexTomlPayload(current, payload);
    if (next === current) {
      return { changed: false, summary: `No changes needed for "${plan.serverName}" in Codex.`, restartRequired: false };
    }
    await writeConfigFileAtomic(targetPath, next);
    return {
      changed: true,
      summary: `${plan.summary}. Restart active Codex sessions to apply.`,
      restartRequired: true,
    };
  },
};
