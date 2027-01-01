import type { AgentName } from "../../../shared/usage.js";
import { agyNativeMcpAdapter, agyMcpConfigPaths, parseAgyMcpJson } from "./agy.js";
import { codexNativeMcpAdapter } from "./codex.js";
import type { NativeMcpAdapter, NativeMcpAdapterOptions } from "./types.js";

export * from "./types.js";
export { agyMcpConfigPaths, agyNativeMcpAdapter, parseAgyMcpJson, codexNativeMcpAdapter };

export const NATIVE_MCP_ADAPTERS: readonly NativeMcpAdapter[] = [
  codexNativeMcpAdapter,
  agyNativeMcpAdapter,
];

export function listNativeMcpAdapters(): readonly NativeMcpAdapter[] {
  return NATIVE_MCP_ADAPTERS;
}

export function getNativeMcpAdapter(
  agent: string,
  adapters: readonly NativeMcpAdapter[] = NATIVE_MCP_ADAPTERS,
): NativeMcpAdapter | undefined {
  return adapters.find(adapter => adapter.id === agent);
}

export function getNativeMcpDisplayName(
  agent: string,
  adapters: readonly NativeMcpAdapter[] = NATIVE_MCP_ADAPTERS,
): string {
  return getNativeMcpAdapter(agent, adapters)?.displayName ?? agent;
}

export function resolveUnsupportedAgentAdapter(agent: string): NativeMcpAdapter {
  return {
    id: agent as AgentName,
    agent: agent as AgentName,
    displayName: agent,
    capabilities: {
      canDiscover: false,
      canEnableDisable: false,
      canEdit: false,
      canRemove: false,
      canAdd: false,
      supportsProjectScope: false,
      supportsPluginDiscovery: false,
      restartRequired: false,
      unsupportedSources: [`Direct native MCP management is not supported for "${agent}".`],
    },
    read: async () => ({ entries: [], warnings: [] }),
    planChange: async request => ({
      agent: agent as AgentName,
      agentDisplayName: agent,
      kind: request.kind,
      serverName: request.name,
      targetPath: "",
      sourceKind: "user",
      summary: `Direct native MCP management is not supported for "${agent}".`,
      changes: [],
      restartRequired: false,
      writable: false,
      reason: `Agent "${agent}" does not have a supported native MCP adapter.`,
    }),
  };
}

export function getNativeWatchPaths(
  options: NativeMcpAdapterOptions = {},
  adapters: readonly NativeMcpAdapter[] = NATIVE_MCP_ADAPTERS,
): string[] {
  const paths = new Set<string>();
  for (const adapter of adapters) {
    for (const p of adapter.watchPaths?.(options) ?? []) paths.add(p);
  }
  return [...paths];
}
