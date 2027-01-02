import React from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import {
  getNativeMcpAdapter,
  isSecurityRelevantMcpOption,
  summarizeMcpOptions,
  type McpServerView,
  type McpSessionAttachment,
  type McpToolInfo,
} from "../../core/mcp/index.js";
import type { AgentName } from "../../shared/usage.js";
import { useTheme } from "../../ui/theme/tokens.js";
import { Divider, type BadgeTone } from "../../ui/primitives/index.js";
import {
  agentAvailability,
  agentDisplayName,
  clampText,
  filterTools,
  formatAuthDetail,
  formatEndpoint,
  formatSourceDetail,
  getServerTools,
  isAgentEnabledForServer,
  serverDetailStatus,
  serverHasDiagnostics,
  summarizeToolSchema,
  type HitRegion,
  type McpAgentInfo,
} from "./model.js";

export type DetailActionId =
  | "test"
  | "edit"
  | "login"
  | "logout"
  | "remove"
  | "confirm_remove"
  | "cancel_remove"
  | "adopt"
  | "review_change"
  | "diagnostics"
  | "back_from_diagnostics";

export type DetailFocusItem =
  | { kind: "agent_all" }
  | { kind: "agent"; agent: AgentName }
  | { kind: "tool_search" }
  | { kind: "tool"; name: string }
  | { kind: "action"; id: DetailActionId };

export type DetailActionSpec = {
  id: DetailActionId;
  label: string;
  tone?: "accent" | "primary" | "error" | "muted";
};

export function getDetailActions(
  item: McpServerView,
  options: {
    hasTest: boolean;
    hasCandidate: boolean;
    confirmingRemove: boolean;
  },
): DetailActionSpec[] {
  if (options.confirmingRemove) {
    return [
      { id: "cancel_remove", label: "Keep server", tone: "muted" },
      { id: "confirm_remove", label: "Confirm remove", tone: "error" },
    ];
  }
  if (item.nativeChange === "removed") {
    const out: DetailActionSpec[] = [];
    if (serverHasDiagnostics(item)) {
      out.push({ id: "diagnostics", label: "Diagnostics", tone: "muted" });
    }
    out.push({ id: "remove", label: "Remove", tone: "error" });
    return out;
  }
  if (item.ownership === "native" || item.ownership === "both") {
    const effValues = Object.values(item.effectiveAgents ?? {});
    const canEditNative = effValues.some(eff => eff?.canEdit);
    const canRemoveNative = effValues.some(eff => eff?.canRemove);
    const out: DetailActionSpec[] = [];
    if (options.hasTest) {
      out.push({ id: "test", label: "Test connection", tone: "accent" });
    }
    if (canEditNative) {
      out.push({ id: "edit", label: "Edit", tone: "accent" });
    }
    if (serverHasDiagnostics(item)) {
      out.push({ id: "diagnostics", label: "Diagnostics", tone: "muted" });
    }
    if (canRemoveNative) {
      out.push({ id: "remove", label: "Remove", tone: "error" });
    }
    return out;
  }
  const out: DetailActionSpec[] = [];
  if (options.hasTest) {
    out.push({ id: "test", label: "Test connection", tone: "accent" });
  }
  out.push({ id: "edit", label: "Edit", tone: "accent" });
  if (item.transport.type === "http" || item.transport.type === "sse") {
    out.push({ id: "login", label: "Sign in", tone: "accent" });
    if (item.authStatus === "oauth_authenticated" || item.authStatus === "oauth_expired") {
      out.push({ id: "logout", label: "Log out", tone: "muted" });
    }
  }
  if (serverHasDiagnostics(item)) {
    out.push({ id: "diagnostics", label: "Diagnostics", tone: "muted" });
  }
  out.push({ id: "remove", label: "Remove", tone: "error" });
  return out;
}

export function getDetailFocusItems(
  item: McpServerView,
  agents: readonly AgentName[],
  toolQuery: string,
  options: {
    hasTest: boolean;
    hasCandidate: boolean;
    confirmingRemove: boolean;
    showDiagnostics: boolean;
  },
): DetailFocusItem[] {
  if (options.showDiagnostics) {
    return [{ kind: "action", id: "back_from_diagnostics" }];
  }
  const items: DetailFocusItem[] = [];
  if (agents.some(agent => item.effectiveAgents?.[agent]?.configured !== "removed")) {
    items.push({ kind: "agent_all" });
  }
  for (const agent of agents) {
    if (item.effectiveAgents?.[agent]?.configured === "removed") continue;
    items.push({ kind: "agent", agent });
  }
  items.push({ kind: "tool_search" });
  const tools = filterTools(getServerTools(item), toolQuery);
  for (const tool of tools) {
    items.push({ kind: "tool", name: tool.name });
  }
  const actions = getDetailActions(item, options);
  for (const action of actions) {
    items.push({ kind: "action", id: action.id });
  }
  return items;
}

export function sameDetailFocus(a: DetailFocusItem | undefined, b: DetailFocusItem | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "agent" && b.kind === "agent") return a.agent === b.agent;
  if (a.kind === "tool" && b.kind === "tool") return a.name === b.name;
  if (a.kind === "action" && b.kind === "action") return a.id === b.id;
  return true;
}

function wrapLines(text: string, width: number): string[] {
  const safeWidth = Math.max(8, width);
  const paragraphs = text.split("\n");
  const out: string[] = [];
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      if (!line) {
        line = word.length > safeWidth ? word.slice(0, safeWidth) : word;
        let rest = word.length > safeWidth ? word.slice(safeWidth) : "";
        while (rest.length > 0) {
          out.push(line);
          line = rest.slice(0, safeWidth);
          rest = rest.slice(safeWidth);
        }
      } else if (stringWidth(line) + 1 + stringWidth(word) <= safeWidth) {
        line = `${line} ${word}`;
      } else {
        out.push(line);
        line = word.length > safeWidth ? word.slice(0, safeWidth) : word;
        let rest = word.length > safeWidth ? word.slice(safeWidth) : "";
        while (rest.length > 0) {
          out.push(line);
          line = rest.slice(0, safeWidth);
          rest = rest.slice(safeWidth);
        }
      }
    }
    if (line) out.push(line);
  }
  return out;
}

type RenderedRow = {
  key: string;
  render: () => React.ReactNode;
  hits?: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }>;
  isFocused?: boolean;
};

export function McpServerDetail({
  item,
  agents,
  agentInfoByName,
  sessionMcp,
  sessionId,
  width,
  height,
  originCol,
  originRow,
  paneFocused,
  focusItem,
  toolQuery,
  toolSearching,
  expandedTools,
  scrollOffset,
  confirmingRemove,
  showDiagnostics,
  discoveryWarnings,
  hasTest,
  hasCandidate,
  loadingTools = false,
  output,
  isNarrow,
  onToggleAllAgents,
  onToggleAgent,
  onFocusToolSearch,
  onToggleTool,
  onAction,
  onBackToList,
  onHitsChange,
}: {
  item: McpServerView;
  agents: readonly AgentName[];
  agentInfoByName: ReadonlyMap<AgentName, McpAgentInfo>;
  sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>;
  sessionId?: string;
  width: number;
  height: number;
  originCol: number;
  originRow: number;
  paneFocused: boolean;
  focusItem?: DetailFocusItem;
  toolQuery: string;
  toolSearching: boolean;
  expandedTools: ReadonlySet<string>;
  scrollOffset: number;
  confirmingRemove: boolean;
  showDiagnostics: boolean;
  discoveryWarnings: readonly string[];
  hasTest: boolean;
  hasCandidate: boolean;
  loadingTools?: boolean;
  output?: string;
  isNarrow: boolean;
  onToggleAllAgents: () => void;
  onToggleAgent: (agent: AgentName) => void;
  onFocusToolSearch: () => void;
  onToggleTool: (name: string) => void;
  onAction: (id: DetailActionId) => void;
  onBackToList: () => void;
  onHitsChange: (hits: HitRegion[], maxScroll: number, focusedRow?: number) => void;
}) {
  const theme = useTheme();
  const safeWidth = Math.max(16, width);
  const safeHeight = Math.max(4, height);
  const toneColor = (tone: BadgeTone) =>
    tone === "success" ? theme.success
      : tone === "warning" ? theme.warning
        : tone === "error" ? theme.error
          : tone === "accent" ? theme.accent
            : theme.muted;

  const rows: RenderedRow[] = [];

  if (showDiagnostics) {
    rows.push({
      key: "diag-head",
      render: () => (
        <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
          <Text color={theme.foreground} bold wrap="truncate-end">{item.name} · Diagnostics</Text>
          <Text color={theme.muted}>Esc Back</Text>
        </Box>
      ),
      hits: [{
        colStartOffset: Math.max(0, safeWidth - 8),
        colEndOffset: safeWidth - 1,
        onClick: () => onAction("back_from_diagnostics"),
      }],
    });
    rows.push({ key: "diag-div", render: () => <Divider width={safeWidth} /> });
    if (item.sources?.length) {
      for (let i = 0; i < item.sources.length; i++) {
        const src = item.sources[i]!;
        const summarized = src.unsupportedOptions?.length ? summarizeMcpOptions(src.unsupportedOptions) : [];
        const securityCount = src.unsupportedOptions?.filter(isSecurityRelevantMcpOption).length ?? 0;
        const kindTag = src.sourceKind ? ` · ${src.sourceKind}` : "";
        const pluginTag = src.pluginId ? ` (${src.pluginId})` : "";
        const roTag = src.readOnly ? " · read-only" : "";
        rows.push({
          key: `diag-src-${i}`,
          render: () => (
            <Text color={theme.accent} wrap="truncate-end">
              {agentDisplayName(src.agent)}{kindTag}{pluginTag}{roTag} · {src.sourcePath}
            </Text>
          ),
        });
        if (src.nativeName) {
          rows.push({
            key: `diag-native-${i}`,
            render: () => <Text color={theme.dim} wrap="truncate-end">Native name: {src.nativeName}</Text>,
          });
        }
        const optText = summarized.length
          ? `Unsupported native options: ${summarized.join(", ")}`
          : "No unsupported native options.";
        for (const [li, line] of wrapLines(optText, safeWidth).entries()) {
          rows.push({
            key: `diag-opt-${i}-${li}`,
            render: () => <Text color={theme.muted}>{line}</Text>,
          });
        }
        if (securityCount > 0) {
          for (const [li, line] of wrapLines("Security-relevant options are not silently dropped when sharing across agents.", safeWidth).entries()) {
            rows.push({
              key: `diag-sec-${i}-${li}`,
              render: () => <Text color={theme.warning}>{line}</Text>,
            });
          }
        }
      }
    } else {
      rows.push({
        key: "diag-none",
        render: () => <Text color={theme.dim}>No native provenance diagnostics for this server.</Text>,
      });
    }
    if (item.hasConflict && item.conflictDetail) {
      rows.push({ key: "diag-cblank", render: () => <Text>{" "}</Text> });
      rows.push({ key: "diag-chead", render: () => <Text color={theme.warning} bold>Registration conflict</Text> });
      wrapLines(item.conflictDetail, safeWidth).forEach((line, li) => {
        rows.push({
          key: `diag-c-${li}`,
          render: () => <Text color={theme.warning}>{line}</Text>,
        });
      });
    }
    const unsupportedNotes = agents.flatMap(agent => {
      const adapter = getNativeMcpAdapter(agent);
      return (adapter?.capabilities.unsupportedSources ?? []).map(note => `${agentDisplayName(agent)}: ${note}`);
    });
    if (unsupportedNotes.length) {
      rows.push({ key: "diag-ublank", render: () => <Text>{" "}</Text> });
      rows.push({ key: "diag-uhead", render: () => <Text color={theme.muted} bold>Discovery limitations</Text> });
      unsupportedNotes.forEach((note, idx) => {
        wrapLines(note, safeWidth).forEach((line, li) => {
          rows.push({
            key: `diag-u-${idx}-${li}`,
            render: () => <Text color={theme.dim}>{line}</Text>,
          });
        });
      });
    }
    const uniqueWarnings = [...new Set(discoveryWarnings)];
    if (uniqueWarnings.length) {
      rows.push({ key: "diag-wblank", render: () => <Text>{" "}</Text> });
      rows.push({
        key: "diag-whead",
        render: () => <Text color={theme.warning} bold>Config errors ({uniqueWarnings.length})</Text>,
      });
      uniqueWarnings.forEach((warning, idx) => {
        wrapLines(warning, safeWidth).forEach((line, li) => {
          rows.push({
            key: `diag-w-${idx}-${li}`,
            render: () => <Text color={theme.warning}>{line}</Text>,
          });
        });
      });
    }
    rows.push({ key: "diag-bblank", render: () => <Text>{" "}</Text> });
    rows.push({
      key: "diag-back",
      render: () => (
        <Text color={paneFocused ? theme.primary : theme.accent} bold={paneFocused}>
          {paneFocused ? "› Back to server" : "Back to server"}
        </Text>
      ),
      hits: [{
        colStartOffset: 0,
        colEndOffset: Math.min(safeWidth - 1, 16),
        onClick: () => onAction("back_from_diagnostics"),
      }],
    });
  } else {
    const status = serverDetailStatus(item, agents, sessionMcp, sessionId);
    const statusLabel = `● ${status.label}`;
    const compactVertical = safeHeight < 20;

    // 1. Server name, transport, scope and status
    rows.push({
      key: "head-name",
      render: () => (
        <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
          <Box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
            {isNarrow ? <Text color={theme.muted}>←</Text> : null}
            <Text color={theme.foreground} bold wrap="truncate-end">{item.name}</Text>
          </Box>
          <Box flexShrink={0} marginLeft={1}>
            <Text color={toneColor(status.tone)} bold={status.tone !== "muted"}>{statusLabel}</Text>
          </Box>
        </Box>
      ),
      hits: isNarrow ? [{
        colStartOffset: 0,
        colEndOffset: 2,
        onClick: onBackToList,
      }] : undefined,
    });
    const scopeLabel = item.scope === "project" ? "Project" : "Global";
    rows.push({
      key: "head-meta",
      render: () => (
        <Text color={theme.muted} wrap="truncate-end">
          {item.transport.type.toUpperCase()} · {scopeLabel}
        </Text>
      ),
    });
    if (!compactVertical) {
      rows.push({ key: "gap-1", render: () => <Text>{" "}</Text> });
    }

    // 2. Agent access with interactive per-agent enable/disable controls and actual availability
    rows.push({
      key: "agents-title",
      render: () => <Text color={theme.accent} bold>AGENT ACCESS</Text>,
    });

    const configColWidth = safeWidth >= 46 ? 16 : 14;
    const availColWidth = safeWidth >= 52 ? 16 : 12;
    const agentColWidth = Math.max(8, safeWidth - configColWidth - availColWidth);
    const showTableHeader = safeWidth >= 34;

    if (showTableHeader) {
      rows.push({
        key: "agents-header",
        render: () => (
          <Box flexDirection="row" width={safeWidth}>
            <Box width={agentColWidth}><Text color={theme.dim}>AGENT</Text></Box>
            <Box width={configColWidth}><Text color={theme.dim}>CONFIGURATION</Text></Box>
            <Box width={availColWidth}><Text color={theme.dim}>AVAILABILITY</Text></Box>
          </Box>
        ),
      });
    }

    if (agents.length > 0) {
      const enabledCount = agents.filter(agent => isAgentEnabledForServer(item, agent)).length;
      const allSelected = enabledCount === agents.length;
      const isFocused = paneFocused && focusItem?.kind === "agent_all";
      const rowBg = isFocused ? theme.selection : undefined;
      const countTone: BadgeTone = allSelected ? "success" : enabledCount > 0 ? "warning" : "muted";
      rows.push({
        key: "agent-all",
        isFocused,
        render: () => (
          <Box flexDirection="row" width={safeWidth} backgroundColor={rowBg}>
            <Box width={agentColWidth}>
              <Text color={isFocused ? theme.primary : theme.foreground} bold={isFocused} backgroundColor={rowBg} wrap="truncate-end">
                All agents
              </Text>
            </Box>
            <Box width={configColWidth}>
              <Text color={allSelected ? theme.primary : theme.muted} bold={isFocused} backgroundColor={rowBg} wrap="truncate-end">
                {allSelected ? "[x] Select all" : "[ ] Select all"}
              </Text>
            </Box>
            <Box width={availColWidth}>
              <Text color={toneColor(countTone)} backgroundColor={rowBg} wrap="truncate-end">
                {enabledCount}/{agents.length} enabled
              </Text>
            </Box>
          </Box>
        ),
        hits: [{
          colStartOffset: 0,
          colEndOffset: safeWidth - 1,
          onClick: onToggleAllAgents,
        }],
      });
    }

    for (const agent of agents) {
      const enabled = isAgentEnabledForServer(item, agent);
      const avail = agentAvailability(item, agent, sessionMcp, sessionId, agentInfoByName.get(agent));
      const isFocused = paneFocused && focusItem?.kind === "agent" && focusItem.agent === agent;
      const removed = item.effectiveAgents?.[agent]?.configured === "removed";
      const toggleText = removed ? "Removed" : enabled ? "[x] Enabled" : "[ ] Disabled";
      const rowBg = isFocused ? theme.selection : undefined;
      rows.push({
        key: `agent-${agent}`,
        isFocused,
        render: () => (
          <Box flexDirection="row" width={safeWidth} backgroundColor={rowBg}>
            <Box width={agentColWidth}>
              <Text color={isFocused ? theme.primary : theme.foreground} bold={isFocused} backgroundColor={rowBg} wrap="truncate-end">
                {agentDisplayName(agent)}
              </Text>
            </Box>
            <Box width={configColWidth}>
              <Text color={enabled ? theme.primary : theme.muted} bold={isFocused} backgroundColor={rowBg} wrap="truncate-end">
                {toggleText}
              </Text>
            </Box>
            <Box width={availColWidth}>
              <Text color={toneColor(avail.tone)} backgroundColor={rowBg} wrap="truncate-end">
                {avail.label}
              </Text>
            </Box>
          </Box>
        ),
        hits: removed ? [] : [{
          colStartOffset: 0,
          colEndOffset: safeWidth - 1,
          onClick: () => onToggleAgent(agent),
        }],
      });
    }

    rows.push({ key: "div-conn", render: () => <Divider width={safeWidth} /> });

    // 3. Connection and authentication details
    const kvLabelWidth = safeWidth >= 46 ? 16 : 14;
    const kvValueWidth = Math.max(10, safeWidth - kvLabelWidth);
    const endpoint = formatEndpoint(item);
    const authText = formatAuthDetail(item);
    const sourceText = formatSourceDetail(item);

    rows.push({
      key: "kv-conn",
      render: () => (
        <Box flexDirection="row" width={safeWidth}>
          <Box width={kvLabelWidth}><Text color={theme.muted}>Connection</Text></Box>
          <Box width={kvValueWidth}><Text color={theme.foreground} wrap="truncate-end">{clampText(endpoint, kvValueWidth)}</Text></Box>
        </Box>
      ),
    });
    rows.push({
      key: "kv-auth",
      render: () => (
        <Box flexDirection="row" width={safeWidth}>
          <Box width={kvLabelWidth}><Text color={theme.muted}>Authentication</Text></Box>
          <Box width={kvValueWidth}><Text color={theme.foreground} wrap="truncate-end">{clampText(authText, kvValueWidth)}</Text></Box>
        </Box>
      ),
    });
    rows.push({
      key: "kv-source",
      render: () => (
        <Box flexDirection="row" width={safeWidth}>
          <Box width={kvLabelWidth}><Text color={theme.muted}>Source</Text></Box>
          <Box width={kvValueWidth}><Text color={theme.foreground} wrap="truncate-end">{clampText(sourceText, kvValueWidth)}</Text></Box>
        </Box>
      ),
    });

    const notes: Array<{ text: string; tone: "warning" | "muted" }> = [];
    if (item.hasConflict) {
      notes.push({ text: "Conflicting registrations share this name · d for diagnostics", tone: "warning" });
    }
    if (item.nativeChange === "removed") {
      notes.push({ text: "Removed from native config (not active)", tone: "warning" });
    }
    if (serverHasDiagnostics(item) && !item.hasConflict && item.nativeChange !== "removed") {
      notes.push({ text: "See source details · d for diagnostics", tone: "muted" });
    }
    const uniqueWarnings = [...new Set(discoveryWarnings)];
    if (uniqueWarnings.length) {
      notes.push({
        text: uniqueWarnings.length === 1
          ? `${clampText(uniqueWarnings[0]!, safeWidth - 14)} · d details`
          : `${uniqueWarnings.length} config error(s) · d for diagnostics`,
        tone: "warning",
      });
    }
    for (const [idx, note] of notes.entries()) {
      rows.push({
        key: `note-${idx}`,
        render: () => (
          <Text color={note.tone === "warning" ? theme.warning : theme.dim} wrap="truncate-end">
            {note.text}
          </Text>
        ),
      });
    }

    rows.push({ key: "div-tools", render: () => <Divider width={safeWidth} /> });

    // 4. Searchable, expandable tool list with short descriptions
    const allTools = getServerTools(item);
    const filtered = filterTools(allTools, toolQuery);
    const searchFocused = toolSearching || (paneFocused && focusItem?.kind === "tool_search");
    const searchText = toolSearching
      ? `/ ${toolQuery}▌`
      : toolQuery
        ? `/ ${toolQuery}`
        : "/ Find tool";
    const searchWidth = Math.min(20, Math.max(12, Math.floor(safeWidth * 0.36)));

    const cachedTag = item.verification.status === "cached_metadata" ? " · cached" : "";
    rows.push({
      key: "tools-head",
      isFocused: searchFocused,
      render: () => (
        <Box flexDirection="row" justifyContent="space-between" width={safeWidth} backgroundColor={searchFocused && !toolSearching ? theme.selection : undefined}>
          <Text color={theme.accent} bold>
            TOOLS ({filtered.length}{toolQuery.trim() && filtered.length !== allTools.length ? `/${allTools.length}` : ""})
            {cachedTag ? <Text color={theme.dim} bold={false}>{cachedTag}</Text> : null}
          </Text>
          <Box width={searchWidth} justifyContent="flex-end">
            <Text color={searchFocused ? theme.primary : theme.muted} wrap="truncate-end">{searchText}</Text>
          </Box>
        </Box>
      ),
      hits: [{
        colStartOffset: Math.max(0, safeWidth - searchWidth),
        colEndOffset: safeWidth - 1,
        onClick: onFocusToolSearch,
      }],
    });
    rows.push({ key: "tools-head-div", render: () => <Divider width={safeWidth} /> });

    const showRowDividers = safeHeight >= 22 && filtered.length <= 10;
    if (loadingTools) {
      rows.push({
        key: "tools-loading",
        render: () => <Text color={theme.warning} wrap="truncate-end">Loading tools…</Text>,
      });
    } else if (!allTools.length) {
      const emptyMsg = item.verification.status === "auth_required"
        ? "Authentication required to discover tools."
        : item.verification.status === "failed"
          ? "Connection failed. Run Test connection to retry."
          : item.verification.status === "verified_independent"
            ? "No tools reported by this server."
            : hasTest
              ? "Run Test connection to discover tools."
              : "No tool metadata loaded.";
      rows.push({
        key: "tools-empty",
        render: () => <Text color={item.verification.status === "failed" ? theme.error : item.verification.status === "auth_required" ? theme.warning : theme.muted} wrap="truncate-end">{emptyMsg}</Text>,
      });
    } else if (!filtered.length) {
      rows.push({
        key: "tools-nomatch",
        render: () => <Text color={theme.muted} wrap="truncate-end">No tools match &quot;{toolQuery}&quot;.</Text>,
      });
    } else {
      const maxNameLen = Math.min(
        Math.max(16, Math.floor(safeWidth * 0.36)),
        Math.max(14, ...filtered.map(t => t.name.length + 5)),
      );
      const descWidth = Math.max(8, safeWidth - maxNameLen);

      const renderToolRows = (tool: McpToolInfo) => {
        const expanded = expandedTools.has(tool.name);
        const focused = paneFocused && focusItem?.kind === "tool" && focusItem.name === tool.name;
        const rowBg = focused ? theme.selection : undefined;
        const shortDesc = tool.description?.replace(/\s+/g, " ").trim() ?? "";
        rows.push({
          key: `tool-${tool.name}`,
          isFocused: focused,
          render: () => (
            <Box flexDirection="row" width={safeWidth} backgroundColor={rowBg}>
              <Box width={maxNameLen} flexShrink={0}>
                <Text color={focused ? theme.primary : theme.foreground} bold={focused || expanded} backgroundColor={rowBg} wrap="truncate-end">
                  {expanded ? "▾ " : "▸ "}{tool.name}
                </Text>
              </Box>
              {!expanded && shortDesc ? (
                <Box width={descWidth} flexShrink={1}>
                  <Text color={theme.muted} backgroundColor={rowBg} wrap="truncate-end">
                    {clampText(shortDesc, descWidth)}
                  </Text>
                </Box>
              ) : null}
            </Box>
          ),
          hits: [{
            colStartOffset: 0,
            colEndOffset: safeWidth - 1,
            onClick: () => onToggleTool(tool.name),
          }],
        });
        if (expanded) {
          const detailLines = tool.description
            ? wrapLines(tool.description, Math.max(10, safeWidth - 2))
            : ["No description provided."];
          detailLines.forEach((line, li) => {
            rows.push({
              key: `tool-${tool.name}-d-${li}`,
              render: () => <Text color={theme.muted}>{"  "}{line}</Text>,
            });
          });
          const schemaFields = summarizeToolSchema(tool.inputSchema);
          if (schemaFields.length) {
            rows.push({
              key: `tool-${tool.name}-ph`,
              render: () => <Text color={theme.dim}>{"  "}Parameters:</Text>,
            });
            for (const field of schemaFields) {
              const reqTag = field.required ? "*" : "";
              const prefix = `    ${field.name}${reqTag} (${field.type})`;
              const desc = field.description ? ` — ${field.description.replace(/\s+/g, " ")}` : "";
              wrapLines(`${prefix}${desc}`, Math.max(10, safeWidth - 2)).forEach((line, li) => {
                rows.push({
                  key: `tool-${tool.name}-p-${field.name}-${li}`,
                  render: () => (
                    <Text color={li === 0 ? theme.foreground : theme.dim}>
                      {li === 0 ? line : `      ${line.trimStart()}`}
                    </Text>
                  ),
                });
              });
            }
          } else {
            rows.push({
              key: `tool-${tool.name}-noparam`,
              render: () => <Text color={theme.dim}>{"  "}No parameters.</Text>,
            });
          }
        }
      };

      filtered.forEach((tool, idx) => {
        renderToolRows(tool);
        if (showRowDividers && idx < filtered.length - 1) {
          rows.push({ key: `tool-div-${tool.name}`, render: () => <Divider width={safeWidth} /> });
        }
      });
    }

    // Collect bottom pinned section (divider + optional output/confirm + management actions).
    const bottomRows: RenderedRow[] = [];
    bottomRows.push({ key: "div-actions", render: () => <Divider width={safeWidth} /> });

    // Optional transient output (e.g. OAuth sign-in URL or test status output)
    if (output) {
      const outputLines = output.trim().split("\n").slice(-3);
      outputLines.forEach((rawLine, idx) => {
        wrapLines(rawLine, safeWidth).forEach((line, li) => {
          bottomRows.push({
            key: `out-${idx}-${li}`,
            render: () => <Text color={theme.muted}>{line}</Text>,
          });
        });
      });
    }

    // Inline remove confirmation prompt
    if (confirmingRemove) {
      const removeText = item.nativeChange === "removed"
        ? `Remove stale ${item.name} entry from Pace?`
        : item.ownership === "native" || Object.values(item.effectiveAgents ?? {}).some(eff => eff?.canRemove)
          ? `Continue to review removing ${item.name} from native agent config?`
          : item.sources?.length
            ? `Remove ${item.name} from Pace? Native config is kept unchanged.`
            : `Remove ${item.name} and its stored Pace credentials?`;
      wrapLines(removeText, safeWidth).forEach((line, li) => {
        bottomRows.push({
          key: `rm-msg-${li}`,
          render: () => <Text color={theme.warning}>{line}</Text>,
        });
      });
    } else if (!compactVertical && safeHeight >= 24) {
      bottomRows.push({ key: "gap-actions", render: () => <Text>{" "}</Text> });
    }

    // 5. Management actions row
    const actionSpecs = getDetailActions(item, { hasTest, hasCandidate, confirmingRemove });
    if (actionSpecs.length) {
      const gap = 3;
      const actionPositions: Array<{ spec: DetailActionSpec; start: number; end: number }> = [];
      let cursor = 0;
      const flushActionRow = (snapshot: Array<{ spec: DetailActionSpec; start: number; end: number }>) => {
        const hasFocusedAction = snapshot.some(({ spec: s }) => paneFocused && focusItem?.kind === "action" && focusItem.id === s.id);
        bottomRows.push({
          key: `actions-row-${bottomRows.length}`,
          isFocused: hasFocusedAction,
          render: () => (
            <Box flexDirection="row" gap={gap} width={safeWidth}>
              {snapshot.map(({ spec: s }) => {
                const focused = paneFocused && focusItem?.kind === "action" && focusItem.id === s.id;
                const color = s.tone === "error" ? theme.error
                  : s.tone === "muted" ? theme.muted
                    : s.tone === "primary" ? theme.primary
                      : theme.accent;
                return (
                  <Text
                    key={s.id}
                    color={focused ? theme.primary : color}
                    backgroundColor={focused ? theme.selection : undefined}
                    bold={focused}
                  >
                    {s.label}
                  </Text>
                );
              })}
            </Box>
          ),
          hits: snapshot.map(({ spec: s, start, end }) => ({
            colStartOffset: start,
            colEndOffset: end,
            onClick: () => onAction(s.id),
          })),
        });
      };
      for (const spec of actionSpecs) {
        const len = stringWidth(spec.label);
        if (cursor > 0 && cursor + gap + len > safeWidth) {
          flushActionRow([...actionPositions]);
          actionPositions.length = 0;
          cursor = 0;
        }
        actionPositions.push({ spec, start: cursor, end: cursor + len - 1 });
        cursor += len + gap;
      }
      if (actionPositions.length) {
        flushActionRow([...actionPositions]);
      }
    }

    const pinFooter = safeHeight >= 16 && bottomRows.length < safeHeight - 4;
    if (!pinFooter) {
      rows.push(...bottomRows);
    } else {
      const scrollViewport = safeHeight - bottomRows.length;
      const needsScroll = rows.length > scrollViewport && scrollViewport >= 3;
      const visibleHeight = needsScroll ? scrollViewport - 1 : scrollViewport;
      const effectiveMaxScroll = Math.max(0, rows.length - visibleHeight);
      const focusedRow = rows.findIndex(row => row.isFocused);
      const clampedScroll = Math.max(0, Math.min(scrollOffset, effectiveMaxScroll));
      const visible = rows.slice(clampedScroll, clampedScroll + visibleHeight);

      const hits: HitRegion[] = [];
      visible.forEach((row, idx) => {
        if (!row.hits?.length) return;
        for (const h of row.hits) {
          hits.push({
            row: originRow + idx,
            colStart: originCol + h.colStartOffset,
            colEnd: originCol + h.colEndOffset,
            onClick: h.onClick,
          });
        }
      });
      const bottomStartIdx = safeHeight - bottomRows.length;
      bottomRows.forEach((row, idx) => {
        if (!row.hits?.length) return;
        for (const h of row.hits) {
          hits.push({
            row: originRow + bottomStartIdx + idx,
            colStart: originCol + h.colStartOffset,
            colEnd: originCol + h.colEndOffset,
            onClick: h.onClick,
          });
        }
      });
      onHitsChange(hits, effectiveMaxScroll, focusedRow >= 0 ? focusedRow : undefined);

      const fillerCount = Math.max(0, bottomStartIdx - visible.length - (needsScroll ? 1 : 0));
      return (
        <Box flexDirection="column" width={safeWidth} height={safeHeight} overflowY="hidden">
          {visible.map(row => (
            <Box key={row.key} width={safeWidth} height={1} flexShrink={0} overflowX="hidden">
              {row.render()}
            </Box>
          ))}
          {needsScroll ? (
            <Box width={safeWidth} height={1} flexShrink={0} justifyContent="flex-end">
              <Text color={theme.dim}>
                {clampedScroll + 1}–{clampedScroll + visible.length} of {rows.length}
              </Text>
            </Box>
          ) : null}
          {Array.from({ length: fillerCount }, (_, i) => (
            <Box key={`fill-${i}`} width={safeWidth} height={1} flexShrink={0}>
              <Text>{" "}</Text>
            </Box>
          ))}
          {bottomRows.map(row => (
            <Box key={row.key} width={safeWidth} height={1} flexShrink={0} overflowX="hidden">
              {row.render()}
            </Box>
          ))}
        </Box>
      );
    }
  }

  const maxScroll = Math.max(0, rows.length - safeHeight);
  const needsScrollIndicator = maxScroll > 0 && safeHeight >= 3;
  const visibleHeight = needsScrollIndicator ? safeHeight - 1 : safeHeight;
  const effectiveMaxScroll = Math.max(0, rows.length - visibleHeight);
  const focusedRow = rows.findIndex(row => row.isFocused);
  const clampedScroll = Math.max(0, Math.min(scrollOffset, effectiveMaxScroll));
  const visible = rows.slice(clampedScroll, clampedScroll + visibleHeight);

  const hits: HitRegion[] = [];
  visible.forEach((row, idx) => {
    if (!row.hits?.length) return;
    for (const h of row.hits) {
      hits.push({
        row: originRow + idx,
        colStart: originCol + h.colStartOffset,
        colEnd: originCol + h.colEndOffset,
        onClick: h.onClick,
      });
    }
  });
  onHitsChange(hits, effectiveMaxScroll, focusedRow >= 0 ? focusedRow : undefined);

  return (
    <Box flexDirection="column" width={safeWidth} height={safeHeight} overflowY="hidden">
      {visible.map(row => (
        <Box key={row.key} width={safeWidth} height={1} flexShrink={0} overflowX="hidden">
          {row.render()}
        </Box>
      ))}
      {needsScrollIndicator ? (
        <Box width={safeWidth} height={1} flexShrink={0} justifyContent="flex-end">
          <Text color={theme.dim}>
            {clampedScroll + 1}–{clampedScroll + visible.length} of {rows.length}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
