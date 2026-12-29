import React, { useMemo, useState } from "react";
import { Box, Text } from "ink";
import { PACE_VERSION } from "../../shared/version.js";
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_SCOPE_LABELS,
  matchesKeybinding,
  searchKeybindings,
  useFocusScope,
  useScopedInput,
  type KeybindingDefinition,
  type KeybindingScope,
} from "../input/index.js";
import { Dialog, Divider, KeyHint, StatusBadge } from "../primitives/index.js";
import { useTheme } from "../theme/tokens.js";

export type HelpCommandEntry = {
  command: string;
  args?: string;
  description: string;
  source?: "pace" | "acp" | "skill";
};

type HelpScopeFilter = KeybindingScope | "all" | "commands";

const SCOPE_SHORT_LABELS: Record<HelpScopeFilter, string> = {
  all: "All",
  commands: "Commands",
  global: "Global",
  composer: "Composer",
  transcript: "Transcript",
  dock: "Dock",
  review: "Review",
  modal: "Modal",
  manager: "Managers",
  setup: "Setup",
};

const SCOPE_FILTERS: readonly HelpScopeFilter[] = [
  "all",
  "commands",
  "global",
  "composer",
  "transcript",
  "dock",
  "review",
  "modal",
  "manager",
  "setup",
];

type HelpRow =
  | { kind: "header"; label: string }
  | { kind: "binding"; binding: KeybindingDefinition }
  | { kind: "command"; entry: HelpCommandEntry };

export function buildShortcutHelpRows(
  bindings: readonly KeybindingDefinition[],
  commands: readonly HelpCommandEntry[] = [],
): HelpRow[] {
  const rows: HelpRow[] = [];
  if (commands.length) {
    rows.push({ kind: "header", label: "Commands" });
    for (const entry of commands) {
      rows.push({ kind: "command", entry });
    }
  }
  let lastScope: KeybindingScope | undefined;
  for (const binding of bindings) {
    if (binding.scope !== lastScope) {
      rows.push({ kind: "header", label: KEYBINDING_SCOPE_LABELS[binding.scope] });
      lastScope = binding.scope;
    }
    rows.push({ kind: "binding", binding });
  }
  return rows;
}

export function ShortcutHelpModal({
  width,
  height,
  initialScope = "all",
  bindings = DEFAULT_KEYBINDINGS,
  commands = [],
  onClose,
}: {
  width: number;
  height: number;
  initialScope?: HelpScopeFilter;
  bindings?: readonly KeybindingDefinition[];
  commands?: readonly HelpCommandEntry[];
  onClose: () => void;
}) {
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<HelpScopeFilter>(initialScope);
  const [scrollOffset, setScrollOffset] = useState(0);

  useFocusScope("modal", true);

  const normalizedQuery = query.trim().toLowerCase();
  const availableScopes = useMemo(
    () => (commands.length ? SCOPE_FILTERS : SCOPE_FILTERS.filter(s => s !== "commands")),
    [commands.length],
  );

  const filteredCommands = useMemo(() => {
    if (!commands.length || (scopeFilter !== "all" && scopeFilter !== "commands")) return [];
    if (!normalizedQuery) return commands;
    return commands.filter(item =>
      item.command.toLowerCase().includes(normalizedQuery) ||
      (item.args ?? "").toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery) ||
      (item.source ?? "").toLowerCase().includes(normalizedQuery),
    );
  }, [commands, scopeFilter, normalizedQuery]);

  const filteredBindings = useMemo(() => {
    if (scopeFilter === "commands") return [];
    return searchKeybindings(query, scopeFilter, bindings);
  }, [query, scopeFilter, bindings]);

  const rows = useMemo(
    () => buildShortcutHelpRows(filteredBindings, filteredCommands),
    [filteredBindings, filteredCommands],
  );

  // Overhead: Dialog borders (2) + title (1) + search bar (1) + divider (1) + footer (1) = 6 rows.
  const compact = height < 12;
  const maxBodyRows = Math.max(1, height - (compact ? 5 : 7));
  const maxOffset = Math.max(0, rows.length - maxBodyRows);
  const clampedOffset = Math.min(scrollOffset, maxOffset);
  const visibleRows = rows.slice(clampedOffset, clampedOffset + maxBodyRows);

  useScopedInput(
    (input, key) => {
      if (
        matchesKeybinding("modal.close", input, key, bindings) ||
        matchesKeybinding("modal.helpClose", input, key, bindings)
      ) {
        onClose();
        return true;
      }
      if (matchesKeybinding("modal.scopeCycle", input, key, bindings)) {
        const index = Math.max(0, availableScopes.indexOf(scopeFilter));
        const next = availableScopes[(index + (key.shift ? -1 : 1) + availableScopes.length) % availableScopes.length]!;
        setScopeFilter(next);
        setScrollOffset(0);
        return true;
      }
      if (key.upArrow) {
        setScrollOffset(prev => Math.max(0, prev - 1));
        return true;
      }
      if (key.downArrow) {
        setScrollOffset(prev => Math.min(maxOffset, prev + 1));
        return true;
      }
      if (key.pageUp) {
        setScrollOffset(prev => Math.max(0, prev - maxBodyRows));
        return true;
      }
      if (key.pageDown) {
        setScrollOffset(prev => Math.min(maxOffset, prev + maxBodyRows));
        return true;
      }
      if (key.backspace || key.delete) {
        setQuery(prev => prev.slice(0, -1));
        setScrollOffset(0);
        return true;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        setQuery("");
        setScrollOffset(0);
        return true;
      }
      if (key.leftArrow || key.rightArrow) {
        const index = Math.max(0, availableScopes.indexOf(scopeFilter));
        const delta = key.leftArrow ? -1 : 1;
        setScopeFilter(availableScopes[(index + delta + availableScopes.length) % availableScopes.length]!);
        setScrollOffset(0);
        return true;
      }
      if (!key.ctrl && !key.meta && !key.return && !key.escape && !key.tab && !key.f1 && !key.f6 && !key.fn && input) {
        setQuery(prev => prev + input);
        setScrollOffset(0);
        return true;
      }
      return true;
    },
    { scope: "modal", trap: true, priority: 120 },
  );

  const scopeLabel = scopeFilter === "all"
    ? "All"
    : scopeFilter === "commands"
      ? "Commands"
      : KEYBINDING_SCOPE_LABELS[scopeFilter];
  const innerWidth = Math.max(20, width - 4);
  const keyColumnWidth = Math.min(24, Math.max(11, Math.floor(innerWidth * 0.36)));

  return (
    <Box width={width} maxHeight={height} overflowY="hidden" flexDirection="column">
      <Dialog
        title={width < 52 ? "Help" : commands.length ? "Commands & Shortcuts" : "Keyboard Shortcuts"}
        subtitle={`· Pace ${PACE_VERSION}`}
        width={width}
        footer={
          <Box gap={2} flexWrap="nowrap" overflowX="hidden">
            <KeyHint keys="Esc" label="Close" active />
            <KeyHint keys="←→/Tab" label="Scope" />
            {!compact ? <KeyHint keys="↑↓" label="Scroll" /> : null}
          </Box>
        }
      >
        {width >= 58 ? (
          <Box flexWrap="wrap" columnGap={1} width={innerWidth}>
            {availableScopes.map(scope => {
              const active = scope === scopeFilter;
              const label = SCOPE_SHORT_LABELS[scope];
              return (
                <Text key={scope} color={active ? theme.focus : theme.muted} bold={active}>
                  {active ? `[${label}]` : ` ${label} `}
                </Text>
              );
            })}
          </Box>
        ) : null}
        <Box justifyContent="space-between" width={innerWidth} gap={1}>
          <Text color={query ? theme.foreground : theme.muted} wrap="truncate">
            {query ? `Filter: ${query}` : width < 52 ? "Type to filter…" : commands.length ? "Type to filter commands & shortcuts…" : "Type to filter shortcuts…"}
          </Text>
          <StatusBadge label={scopeLabel} tone={scopeFilter === "all" ? "muted" : "accent"} />
        </Box>
        {!compact ? <Divider width={innerWidth} /> : null}
        {visibleRows.length === 0 ? (
          <Text color={theme.muted} wrap="truncate">
            {commands.length ? "No matching commands or shortcuts." : "No matching shortcuts."}
          </Text>
        ) : (
          visibleRows.map((row, idx) =>
            row.kind === "header" ? (
              <Text key={`h-${row.label}-${idx}`} color={theme.accent} bold wrap="truncate">
                {row.label}
              </Text>
            ) : row.kind === "command" ? (
              <Box key={`c-${row.entry.command}-${idx}`} width={innerWidth} gap={1}>
                <Box width={keyColumnWidth} flexShrink={0}>
                  <Text color={row.entry.source === "skill" ? theme.accent : theme.primary} bold wrap="truncate">
                    {row.entry.command}{row.entry.args ? ` ${row.entry.args}` : ""}
                  </Text>
                </Box>
                <Text color={theme.foreground} wrap="truncate">
                  {row.entry.description}
                </Text>
              </Box>
            ) : (
              <Box key={row.binding.id} width={innerWidth} gap={1}>
                <Box width={keyColumnWidth} flexShrink={0}>
                  <Text color={theme.focus} bold wrap="truncate">
                    {row.binding.label}
                  </Text>
                </Box>
                <Text color={theme.foreground} wrap="truncate">
                  {row.binding.description}
                </Text>
              </Box>
            ),
          )
        )}
      </Dialog>
    </Box>
  );
}
