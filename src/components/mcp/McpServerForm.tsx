import React from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import type { McpTransportType } from "../../core/mcp/index.js";
import type { AgentName } from "../../shared/usage.js";
import { useTheme } from "../../ui/theme/tokens.js";
import { Divider } from "../../ui/primitives/index.js";
import {
  agentDisplayName,
  clampText,
  type HitRegion,
  type McpAuthMode,
  type McpFormDraft,
} from "./model.js";

export type FormFieldId =
  | "name"
  | "transport"
  | "url"
  | "command"
  | "arg_input"
  | "scope"
  | "auth"
  | "bearer"
  | "env_name"
  | "env_value"
  | "env_add"
  | "agent:all"
  | `agent:${AgentName}`
  | "test"
  | "cancel"
  | "save";

export function isTextFormField(field: FormFieldId): field is "name" | "url" | "command" | "arg_input" | "bearer" | "env_name" | "env_value" {
  return field === "name"
    || field === "url"
    || field === "command"
    || field === "arg_input"
    || field === "bearer"
    || field === "env_name"
    || field === "env_value";
}

export function getFormFieldOrder(
  draft: McpFormDraft,
  agents: readonly AgentName[],
  hasTest: boolean,
): FormFieldId[] {
  const fields: FormFieldId[] = [];
  if (draft.mode === "add") fields.push("name");
  fields.push("transport");
  if (draft.transport === "stdio") {
    fields.push("command", "arg_input");
  } else {
    fields.push("url");
  }
  fields.push("scope");
  if (draft.transport === "stdio") {
    fields.push("env_name", "env_value", "env_add");
  } else {
    fields.push("auth");
    if (draft.authMode === "bearer") fields.push("bearer");
  }
  if (agents.length > 0) {
    fields.push("agent:all");
  }
  for (const agent of agents) {
    fields.push(`agent:${agent}`);
  }
  if (draft.mode === "edit" && hasTest) fields.push("test");
  fields.push("cancel", "save");
  return fields;
}

type FormRow = {
  key: string;
  render: () => React.ReactNode;
  hits?: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }>;
  isFocused?: boolean;
};

export function McpServerForm({
  draft,
  agents,
  focusedField,
  error,
  hasTest,
  busy,
  width,
  height,
  originCol,
  originRow,
  scrollOffset,
  onFocusField,
  onChangeDraft,
  onAddArg,
  onRemoveArg,
  onAddEnv,
  onRemoveExistingEnv,
  onRemoveDraftEnv,
  onToggleAllAgents,
  onToggleAgent,
  onTest,
  onCancel,
  onSave,
  onHitsChange,
}: {
  draft: McpFormDraft;
  agents: readonly AgentName[];
  focusedField: FormFieldId;
  error?: string;
  hasTest: boolean;
  busy: boolean;
  width: number;
  height: number;
  originCol: number;
  originRow: number;
  scrollOffset: number;
  onFocusField: (field: FormFieldId) => void;
  onChangeDraft: (updater: (prev: McpFormDraft) => McpFormDraft) => void;
  onAddArg: () => void;
  onRemoveArg: (index: number) => void;
  onAddEnv: () => void;
  onRemoveExistingEnv: (key: string) => void;
  onRemoveDraftEnv: (name: string) => void;
  onToggleAllAgents: () => void;
  onToggleAgent: (agent: AgentName) => void;
  onTest: () => void;
  onCancel: () => void;
  onSave: () => void;
  onHitsChange: (hits: HitRegion[], maxScroll: number, focusedRow?: number) => void;
}) {
  const theme = useTheme();
  const safeWidth = Math.max(16, width);
  const safeHeight = Math.max(4, height);
  const twoCol = safeWidth >= 48;
  const colGap = 3;
  const colWidth = twoCol ? Math.floor((safeWidth - colGap) / 2) : safeWidth;
  const rightColWidth = twoCol ? safeWidth - colGap - colWidth : safeWidth;
  const rightColStart = colWidth + colGap;
  const compact = safeHeight < 22 || (draft.transport === "stdio" && safeHeight < 28);

  const rows: FormRow[] = [];

  const titleText = draft.mode === "add"
    ? "Add MCP server"
    : `Edit ${draft.originalName ?? draft.name}`;
  const draftTag = draft.dirty ? " · draft" : "";
  rows.push({
    key: "form-head",
    render: () => (
      <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
        <Text color={theme.accent} bold wrap="truncate-end">
          {titleText}
          {draftTag ? <Text color={theme.dim}>{draftTag}</Text> : null}
        </Text>
        <Text color={theme.muted}>Esc Cancel</Text>
      </Box>
    ),
    hits: [{
      colStartOffset: Math.max(0, safeWidth - 10),
      colEndOffset: safeWidth - 1,
      onClick: onCancel,
    }],
  });
  if (!compact) rows.push({ key: "gap-head", render: () => <Text>{" "}</Text> });

  const renderInputValue = (value: string, placeholder: string, focused: boolean, fieldWidth: number, masked = false) => {
    const shown = masked ? "•".repeat(value.length) : value;
    const display = shown ? `${shown}${focused ? "▌" : ""}` : focused ? "▌" : placeholder;
    const clipped = display.length > fieldWidth ? display.slice(display.length - fieldWidth) : display;
    return (
      <Text
        color={shown ? theme.foreground : focused ? theme.primary : theme.dim}
        backgroundColor={focused ? theme.selection : undefined}
        wrap="truncate-end"
      >
        {clipped}
      </Text>
    );
  };

  const renderUnderline = (focused: boolean, w: number) => (
    <Text color={focused ? theme.borderFocus : theme.border}>{"─".repeat(Math.max(1, w))}</Text>
  );

  const transportOptions: Array<{ id: McpTransportType; label: string }> = [
    { id: "http", label: "HTTP" },
    { id: "sse", label: "SSE" },
    { id: "stdio", label: "STDIO" },
  ];

  const renderTransportChoice = (w: number) => {
    const focused = focusedField === "transport";
    return (
      <Box flexDirection="row" gap={2} width={w} backgroundColor={focused ? theme.selection : undefined}>
        {transportOptions.map(opt => {
          const active = draft.transport === opt.id;
          return (
            <Text
              key={opt.id}
              color={active ? (focused ? theme.primary : theme.foreground) : theme.muted}
              backgroundColor={focused ? theme.selection : undefined}
              bold={active}
            >
              {active ? `[${opt.label}]` : opt.label}
            </Text>
          );
        })}
      </Box>
    );
  };

  const transportHits = (offset: number): Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> => {
    const out: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> = [];
    let cursor = offset;
    for (const opt of transportOptions) {
      const label = draft.transport === opt.id ? `[${opt.label}]` : opt.label;
      const len = stringWidth(label);
      out.push({
        colStartOffset: cursor,
        colEndOffset: cursor + len - 1,
        onClick: () => {
          onFocusField("transport");
          onChangeDraft(prev => ({ ...prev, transport: opt.id, dirty: true }));
        },
      });
      cursor += len + 2;
    }
    return out;
  };

  if (draft.credentialsReset) {
    rows.push({ key: "credentials-reset", render: () => (
      <Text color={theme.warning} wrap="wrap">Endpoint changed: credentials cleared. Re-enter a token reference only if you trust the new endpoint.</Text>
    ) });
  }

  // Row 1: Server name + Transport
  if (twoCol) {
    rows.push({
      key: "r1-labels",
      render: () => (
        <Box flexDirection="row" gap={colGap} width={safeWidth}>
          <Box width={colWidth}><Text color={focusedField === "name" ? theme.primary : theme.muted}>Server name</Text></Box>
          <Box width={rightColWidth}><Text color={focusedField === "transport" ? theme.primary : theme.muted}>Transport</Text></Box>
        </Box>
      ),
    });
    rows.push({
      key: "r1-values",
      isFocused: focusedField === "name" || focusedField === "transport",
      render: () => (
        <Box flexDirection="row" gap={colGap} width={safeWidth}>
          <Box width={colWidth}>
            {draft.mode === "edit"
              ? <Text color={theme.foreground} bold wrap="truncate-end">{clampText(draft.name, colWidth)}</Text>
              : renderInputValue(draft.name, "e.g. GitHub", focusedField === "name", colWidth)}
          </Box>
          <Box width={rightColWidth}>{renderTransportChoice(rightColWidth)}</Box>
        </Box>
      ),
      hits: [
        ...(draft.mode === "add" ? [{ colStartOffset: 0, colEndOffset: colWidth - 1, onClick: () => onFocusField("name") }] : []),
        ...transportHits(rightColStart),
      ],
    });
    rows.push({
      key: "r1-lines",
      render: () => (
        <Box flexDirection="row" gap={colGap} width={safeWidth}>
          <Box width={colWidth}>{renderUnderline(focusedField === "name", colWidth)}</Box>
          <Box width={rightColWidth}>{renderUnderline(focusedField === "transport", rightColWidth)}</Box>
        </Box>
      ),
    });
  } else {
    rows.push({
      key: "name-label",
      render: () => <Text color={focusedField === "name" ? theme.primary : theme.muted}>Server name</Text>,
    });
    rows.push({
      key: "name-val",
      render: () => draft.mode === "edit"
        ? <Text color={theme.foreground} bold wrap="truncate-end">{draft.name}</Text>
        : renderInputValue(draft.name, "e.g. GitHub", focusedField === "name", safeWidth),
      hits: draft.mode === "add" ? [{ colStartOffset: 0, colEndOffset: safeWidth - 1, onClick: () => onFocusField("name") }] : undefined,
    });
    rows.push({ key: "name-line", render: () => renderUnderline(focusedField === "name", safeWidth) });
    rows.push({
      key: "tr-label",
      render: () => <Text color={focusedField === "transport" ? theme.primary : theme.muted}>Transport</Text>,
    });
    rows.push({
      key: "tr-val",
      render: () => renderTransportChoice(safeWidth),
      hits: transportHits(0),
    });
    rows.push({ key: "tr-line", render: () => renderUnderline(focusedField === "transport", safeWidth) });
  }

  if (!compact) rows.push({ key: "gap-2", render: () => <Text>{" "}</Text> });

  // Row 2: Conditional transport fields
  if (draft.transport === "stdio") {
    rows.push({
      key: "cmd-label",
      render: () => <Text color={focusedField === "command" ? theme.primary : theme.muted}>Command</Text>,
    });
    rows.push({
      key: "cmd-val",
      isFocused: focusedField === "command",
      render: () => renderInputValue(draft.command, "e.g. npx or /usr/local/bin/server", focusedField === "command", safeWidth),
      hits: [{ colStartOffset: 0, colEndOffset: safeWidth - 1, onClick: () => onFocusField("command") }],
    });
    rows.push({ key: "cmd-line", render: () => renderUnderline(focusedField === "command", safeWidth) });

    rows.push({
      key: "arg-label",
      render: () => (
        <Text color={focusedField === "arg_input" ? theme.primary : theme.muted}>
          Arguments{draft.args.length ? ` (${draft.args.length})` : ""} <Text color={theme.dim}>· Enter adds one literal arg</Text>
        </Text>
      ),
    });
    draft.args.forEach((arg, idx) => {
      rows.push({
        key: `arg-item-${idx}`,
        render: () => (
          <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
            <Text color={theme.foreground} wrap="truncate-end">{clampText(arg, safeWidth - 6)}</Text>
            <Text color={theme.error}>[×]</Text>
          </Box>
        ),
        hits: [{
          colStartOffset: Math.max(0, safeWidth - 3),
          colEndOffset: safeWidth - 1,
          onClick: () => onRemoveArg(idx),
        }],
      });
    });
    rows.push({
      key: "arg-input",
      isFocused: focusedField === "arg_input",
      render: () => (
        <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
          <Box flexGrow={1} flexShrink={1} minWidth={0}>
            {renderInputValue(draft.argInput, "+ Add argument", focusedField === "arg_input", safeWidth - 7)}
          </Box>
          <Text color={theme.accent}>[Add]</Text>
        </Box>
      ),
      hits: [
        { colStartOffset: 0, colEndOffset: Math.max(0, safeWidth - 6), onClick: () => onFocusField("arg_input") },
        { colStartOffset: Math.max(0, safeWidth - 5), colEndOffset: safeWidth - 1, onClick: onAddArg },
      ],
    });
    rows.push({ key: "arg-line", render: () => renderUnderline(focusedField === "arg_input", safeWidth) });
  } else {
    rows.push({
      key: "url-label",
      render: () => <Text color={focusedField === "url" ? theme.primary : theme.muted}>Server URL</Text>,
    });
    rows.push({
      key: "url-val",
      isFocused: focusedField === "url",
      render: () => renderInputValue(draft.url, "https://.../mcp", focusedField === "url", safeWidth),
      hits: [{ colStartOffset: 0, colEndOffset: safeWidth - 1, onClick: () => onFocusField("url") }],
    });
    rows.push({ key: "url-line", render: () => renderUnderline(focusedField === "url", safeWidth) });
  }

  if (!compact) rows.push({ key: "gap-3", render: () => <Text>{" "}</Text> });

  // Row 3: Scope + Authentication (HTTP/SSE)
  const scopeOptions: Array<{ id: "global" | "project"; label: string }> = [
    { id: "global", label: "Global" },
    { id: "project", label: "Project" },
  ];
  const authOptions: Array<{ id: McpAuthMode; label: string }> = [
    { id: "none", label: "None" },
    { id: "bearer", label: "Bearer" },
    { id: "oauth", label: "OAuth" },
  ];

  const renderScopeChoice = (w: number) => {
    const focused = focusedField === "scope";
    return (
      <Box flexDirection="row" gap={2} width={w} backgroundColor={focused ? theme.selection : undefined}>
        {scopeOptions.map(opt => {
          const active = draft.scope === opt.id;
          return (
            <Text key={opt.id} color={active ? (focused ? theme.primary : theme.foreground) : theme.muted} backgroundColor={focused ? theme.selection : undefined} bold={active}>
              {active ? `[${opt.label}]` : opt.label}
            </Text>
          );
        })}
      </Box>
    );
  };

  const scopeHits = (offset: number) => {
    const out: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> = [];
    let cursor = offset;
    for (const opt of scopeOptions) {
      const label = draft.scope === opt.id ? `[${opt.label}]` : opt.label;
      const len = stringWidth(label);
      out.push({
        colStartOffset: cursor,
        colEndOffset: cursor + len - 1,
        onClick: () => {
          onFocusField("scope");
          onChangeDraft(prev => ({ ...prev, scope: opt.id, dirty: true }));
        },
      });
      cursor += len + 2;
    }
    return out;
  };

  const renderAuthChoice = (w: number) => {
    const focused = focusedField === "auth";
    return (
      <Box flexDirection="row" gap={2} width={w} backgroundColor={focused ? theme.selection : undefined}>
        {authOptions.map(opt => {
          const active = draft.authMode === opt.id;
          return (
            <Text key={opt.id} color={active ? (focused ? theme.primary : theme.foreground) : theme.muted} backgroundColor={focused ? theme.selection : undefined} bold={active}>
              {active ? `[${opt.label}]` : opt.label}
            </Text>
          );
        })}
      </Box>
    );
  };

  const authHits = (offset: number) => {
    const out: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> = [];
    let cursor = offset;
    for (const opt of authOptions) {
      const label = draft.authMode === opt.id ? `[${opt.label}]` : opt.label;
      const len = stringWidth(label);
      out.push({
        colStartOffset: cursor,
        colEndOffset: cursor + len - 1,
        onClick: () => {
          onFocusField("auth");
          onChangeDraft(prev => ({ ...prev, authMode: opt.id, dirty: true }));
        },
      });
      cursor += len + 2;
    }
    return out;
  };

  if (draft.transport === "stdio") {
    rows.push({
      key: "scope-label",
      render: () => <Text color={focusedField === "scope" ? theme.primary : theme.muted}>Scope</Text>,
    });
    rows.push({
      key: "scope-val",
      render: () => renderScopeChoice(safeWidth),
      hits: scopeHits(0),
    });
    rows.push({ key: "scope-line", render: () => renderUnderline(focusedField === "scope", safeWidth) });

    if (!compact) rows.push({ key: "gap-env", render: () => <Text>{" "}</Text> });
    rows.push({
      key: "env-title",
      render: () => <Text color={theme.accent} bold>ENVIRONMENT SECRETS <Text color={theme.dim} bold={false}>(masked)</Text></Text>,
    });
    const activeExisting = draft.existingEnvKeys.filter(k => !draft.unsetEnvKeys.includes(k) && !draft.envEntries.some(e => e.name === k));
    for (const key of activeExisting) {
      rows.push({
        key: `env-existing-${key}`,
        render: () => (
          <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
            <Text color={theme.foreground} wrap="truncate-end">{key} = •••••••• <Text color={theme.dim}>(stored)</Text></Text>
            <Text color={theme.error}>[×]</Text>
          </Box>
        ),
        hits: [{
          colStartOffset: Math.max(0, safeWidth - 3),
          colEndOffset: safeWidth - 1,
          onClick: () => onRemoveExistingEnv(key),
        }],
      });
    }
    for (const entry of draft.envEntries) {
      rows.push({
        key: `env-draft-${entry.name}`,
        render: () => (
          <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
            <Text color={theme.foreground} wrap="truncate-end">{entry.name} = {"•".repeat(Math.max(4, Math.min(12, entry.value.length || 4)))}</Text>
            <Text color={theme.error}>[×]</Text>
          </Box>
        ),
        hits: [{
          colStartOffset: Math.max(0, safeWidth - 3),
          colEndOffset: safeWidth - 1,
          onClick: () => onRemoveDraftEnv(entry.name),
        }],
      });
    }
    if (twoCol) {
      const nameW = Math.floor((safeWidth - 10) * 0.45);
      const valW = Math.max(8, safeWidth - 10 - nameW);
      rows.push({
        key: "env-in-labels",
        render: () => (
          <Box flexDirection="row" gap={2} width={safeWidth}>
            <Box width={nameW}><Text color={focusedField === "env_name" ? theme.primary : theme.muted}>Var name</Text></Box>
            <Box width={valW}><Text color={focusedField === "env_value" ? theme.primary : theme.muted}>Value (masked)</Text></Box>
            <Box width={6}><Text>{" "}</Text></Box>
          </Box>
        ),
      });
      rows.push({
        key: "env-in-vals",
        isFocused: focusedField === "env_name" || focusedField === "env_value" || focusedField === "env_add",
        render: () => (
          <Box flexDirection="row" gap={2} width={safeWidth}>
            <Box width={nameW}>{renderInputValue(draft.envNameInput, "API_KEY", focusedField === "env_name", nameW)}</Box>
            <Box width={valW}>{renderInputValue(draft.envValueInput, "••••••", focusedField === "env_value", valW, true)}</Box>
            <Box width={6}>
              <Text color={focusedField === "env_add" ? theme.primary : theme.accent} backgroundColor={focusedField === "env_add" ? theme.selection : undefined} bold={focusedField === "env_add"}>
                [Add]
              </Text>
            </Box>
          </Box>
        ),
        hits: [
          { colStartOffset: 0, colEndOffset: nameW - 1, onClick: () => onFocusField("env_name") },
          { colStartOffset: nameW + 2, colEndOffset: nameW + 2 + valW - 1, onClick: () => onFocusField("env_value") },
          { colStartOffset: Math.max(0, safeWidth - 6), colEndOffset: safeWidth - 1, onClick: onAddEnv },
        ],
      });
    } else {
      rows.push({
        key: "env-n-label",
        render: () => <Text color={focusedField === "env_name" ? theme.primary : theme.muted}>Var name</Text>,
      });
      rows.push({
        key: "env-n-val",
        render: () => renderInputValue(draft.envNameInput, "API_KEY", focusedField === "env_name", safeWidth),
        hits: [{ colStartOffset: 0, colEndOffset: safeWidth - 1, onClick: () => onFocusField("env_name") }],
      });
      rows.push({
        key: "env-v-label",
        render: () => <Text color={focusedField === "env_value" ? theme.primary : theme.muted}>Value (masked)</Text>,
      });
      rows.push({
        key: "env-v-val",
        render: () => (
          <Box flexDirection="row" justifyContent="space-between" width={safeWidth}>
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              {renderInputValue(draft.envValueInput, "••••••", focusedField === "env_value", safeWidth - 7, true)}
            </Box>
            <Text color={focusedField === "env_add" ? theme.primary : theme.accent} bold={focusedField === "env_add"}>[Add]</Text>
          </Box>
        ),
        hits: [
          { colStartOffset: 0, colEndOffset: Math.max(0, safeWidth - 6), onClick: () => onFocusField("env_value") },
          { colStartOffset: Math.max(0, safeWidth - 5), colEndOffset: safeWidth - 1, onClick: onAddEnv },
        ],
      });
    }
  } else {
    if (twoCol) {
      rows.push({
        key: "r3-labels",
        render: () => (
          <Box flexDirection="row" gap={colGap} width={safeWidth}>
            <Box width={colWidth}><Text color={focusedField === "scope" ? theme.primary : theme.muted}>Scope</Text></Box>
            <Box width={rightColWidth}><Text color={focusedField === "auth" ? theme.primary : theme.muted}>Authentication</Text></Box>
          </Box>
        ),
      });
      rows.push({
        key: "r3-vals",
        isFocused: focusedField === "scope" || focusedField === "auth",
        render: () => (
          <Box flexDirection="row" gap={colGap} width={safeWidth}>
            <Box width={colWidth}>{renderScopeChoice(colWidth)}</Box>
            <Box width={rightColWidth}>{renderAuthChoice(rightColWidth)}</Box>
          </Box>
        ),
        hits: [...scopeHits(0), ...authHits(rightColStart)],
      });
      rows.push({
        key: "r3-lines",
        render: () => (
          <Box flexDirection="row" gap={colGap} width={safeWidth}>
            <Box width={colWidth}>{renderUnderline(focusedField === "scope", colWidth)}</Box>
            <Box width={rightColWidth}>{renderUnderline(focusedField === "auth", rightColWidth)}</Box>
          </Box>
        ),
      });
    } else {
      rows.push({ key: "sc-l", render: () => <Text color={focusedField === "scope" ? theme.primary : theme.muted}>Scope</Text> });
      rows.push({ key: "sc-v", render: () => renderScopeChoice(safeWidth), hits: scopeHits(0) });
      rows.push({ key: "sc-u", render: () => renderUnderline(focusedField === "scope", safeWidth) });
      rows.push({ key: "au-l", render: () => <Text color={focusedField === "auth" ? theme.primary : theme.muted}>Authentication</Text> });
      rows.push({ key: "au-v", render: () => renderAuthChoice(safeWidth), hits: authHits(0) });
      rows.push({ key: "au-u", render: () => renderUnderline(focusedField === "auth", safeWidth) });
    }

    if (draft.authMode === "bearer") {
      rows.push({
        key: "bearer-label",
        render: () => <Text color={focusedField === "bearer" ? theme.primary : theme.muted}>Bearer token env var</Text>,
      });
      rows.push({
        key: "bearer-val",
        isFocused: focusedField === "bearer",
        render: () => renderInputValue(draft.bearer, "e.g. MCP_TOKEN", focusedField === "bearer", safeWidth),
        hits: [{ colStartOffset: 0, colEndOffset: safeWidth - 1, onClick: () => onFocusField("bearer") }],
      });
      rows.push({ key: "bearer-line", render: () => renderUnderline(focusedField === "bearer", safeWidth) });
    } else if (draft.authMode === "oauth") {
      rows.push({
        key: "oauth-note",
        render: () => <Text color={theme.dim} wrap="truncate-end">Save first, then use Sign in to complete OAuth.</Text>,
      });
    }
  }

  if (!compact) rows.push({ key: "gap-4", render: () => <Text>{" "}</Text> });

  // Row 4: AGENT ACCESS checkboxes (Select all + each discovered agent)
  rows.push({
    key: "agent-access-title",
    render: () => <Text color={theme.accent} bold>AGENT ACCESS</Text>,
  });
  const allAgentsChecked = agents.length > 0 && agents.every(a => draft.agents.includes(a));
  const agentBoxes: Array<{ field: FormFieldId; label: string; checked: boolean; onClick: () => void }> = [];
  if (agents.length > 0) {
    agentBoxes.push({
      field: "agent:all",
      label: `[${allAgentsChecked ? "x" : " "}] Select all`,
      checked: allAgentsChecked,
      onClick: () => {
        onFocusField("agent:all");
        onToggleAllAgents();
      },
    });
  }
  for (const agent of agents) {
    const checked = draft.agents.includes(agent);
    agentBoxes.push({
      field: `agent:${agent}`,
      label: `[${checked ? "x" : " "}] ${agentDisplayName(agent)}`,
      checked,
      onClick: () => {
        onFocusField(`agent:${agent}`);
        onToggleAgent(agent);
      },
    });
  }
  const boxGap = 3;
  const agentLines: Array<typeof agentBoxes> = [];
  let currentLine: typeof agentBoxes = [];
  let lineCursor = 0;
  for (const box of agentBoxes) {
    const len = stringWidth(box.label);
    if (currentLine.length > 0 && lineCursor + boxGap + len > safeWidth) {
      agentLines.push(currentLine);
      currentLine = [];
      lineCursor = 0;
    }
    currentLine.push(box);
    lineCursor += len + boxGap;
  }
  if (currentLine.length) agentLines.push(currentLine);
  agentLines.forEach((lineItems, lineIdx) => {
    const hitsForLine: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> = [];
    let c = 0;
    for (const box of lineItems) {
      const len = stringWidth(box.label);
      hitsForLine.push({
        colStartOffset: c,
        colEndOffset: c + len - 1,
        onClick: box.onClick,
      });
      c += len + boxGap;
    }
    const lineFocused = lineItems.some(box => focusedField === box.field);
    rows.push({
      key: `agent-access-boxes-${lineIdx}`,
      isFocused: lineFocused,
      render: () => (
        <Box flexDirection="row" gap={boxGap} width={safeWidth}>
          {lineItems.map(box => {
            const focused = focusedField === box.field;
            return (
              <Text
                key={box.field}
                color={focused ? theme.primary : box.checked ? theme.foreground : theme.muted}
                backgroundColor={focused ? theme.selection : undefined}
                bold={focused || box.checked}
              >
                {box.label}
              </Text>
            );
          })}
        </Box>
      ),
      hits: hitsForLine,
    });
  });

  if (error) {
    rows.push({
      key: "form-error",
      render: () => <Text color={theme.error} wrap="truncate-end">{error}</Text>,
    });
  } else if (!compact) {
    rows.push({ key: "gap-5", render: () => <Text>{" "}</Text> });
  }

  rows.push({ key: "form-div", render: () => <Divider width={safeWidth} /> });

  // Form action row
  const buttons: Array<{ id: "test" | "cancel" | "save"; label: string; onClick: () => void }> = [];
  if (draft.mode === "edit" && hasTest) {
    buttons.push({ id: "test", label: "Test connection", onClick: onTest });
  }
  buttons.push({ id: "cancel", label: "Cancel", onClick: onCancel });
  buttons.push({ id: "save", label: busy ? "[ Saving… ]" : "[ Save server ]", onClick: onSave });

  const totalBtnWidth = buttons.reduce((sum, b) => sum + stringWidth(b.label), 0) + (buttons.length - 1) * 3;
  const startOffset = Math.max(0, safeWidth - totalBtnWidth);
  const btnHits: Array<{ colStartOffset: number; colEndOffset: number; onClick: () => void }> = [];
  let btnCursor = startOffset;
  for (const btn of buttons) {
    const len = stringWidth(btn.label);
    btnHits.push({
      colStartOffset: btnCursor,
      colEndOffset: btnCursor + len - 1,
      onClick: btn.onClick,
    });
    btnCursor += len + 3;
  }

  rows.push({
    key: "form-buttons",
    isFocused: focusedField === "test" || focusedField === "cancel" || focusedField === "save",
    render: () => (
      <Box flexDirection="row" justifyContent="flex-end" gap={3} width={safeWidth}>
        {buttons.map(btn => {
          const focused = focusedField === btn.id;
          const color = btn.id === "save"
            ? (focused ? theme.primary : theme.accent)
            : btn.id === "test"
              ? (focused ? theme.primary : theme.accent)
              : (focused ? theme.primary : theme.muted);
          return (
            <Text
              key={btn.id}
              color={color}
              backgroundColor={focused ? theme.selection : undefined}
              bold={focused || btn.id === "save"}
            >
              {btn.label}
            </Text>
          );
        })}
      </Box>
    ),
    hits: btnHits,
  });

  const needsScroll = rows.length > safeHeight && safeHeight >= 3;
  const visibleHeight = needsScroll ? safeHeight - 1 : safeHeight;
  const maxScroll = Math.max(0, rows.length - visibleHeight);
  const focusedRow = rows.findIndex(row => row.isFocused);
  const clampedScroll = Math.max(0, Math.min(scrollOffset, maxScroll));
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
  onHitsChange(hits, maxScroll, focusedRow >= 0 ? focusedRow : undefined);

  return (
    <Box flexDirection="column" width={safeWidth} height={safeHeight} overflowY="hidden">
      {visible.map(row => (
        <Box key={row.key} width={safeWidth} height={1} flexShrink={0} overflowX="hidden">
          {row.render()}
        </Box>
      ))}
      {needsScroll ? (
        <Box width={safeWidth} height={1} flexShrink={0} justifyContent="flex-end">
          <Text color={theme.dim}>{clampedScroll + 1}–{clampedScroll + visible.length} of {rows.length}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
