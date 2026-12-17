import React, { useMemo, useState } from "react";
import { Box, Text } from "ink";
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_SCOPE_LABELS,
  keybindingLabel,
  matchesKeybinding,
  searchKeybindings,
  useFocusScope,
  useScopedInput,
  type KeybindingDefinition,
  type KeybindingScope,
} from "../input/index.js";
import { Dialog, Divider, KeyHint, StatusBadge } from "../primitives/index.js";
import { useTheme } from "../theme/tokens.js";

const SCOPE_SHORT_LABELS: Record<KeybindingScope | "all", string> = {
  all: "All",
  global: "Global",
  composer: "Composer",
  transcript: "Transcript",
  dock: "Dock",
  review: "Review",
  modal: "Modal",
  manager: "Managers",
  setup: "Setup",
};

const SCOPE_FILTERS: readonly (KeybindingScope | "all")[] = [
  "all",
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
  | { kind: "binding"; binding: KeybindingDefinition };

export function buildShortcutHelpRows(
  bindings: readonly KeybindingDefinition[],
): HelpRow[] {
  const rows: HelpRow[] = [];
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
  onClose,
}: {
  width: number;
  height: number;
  initialScope?: KeybindingScope | "all";
  bindings?: readonly KeybindingDefinition[];
  onClose: () => void;
}) {
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<KeybindingScope | "all">(initialScope);
  const [scrollOffset, setScrollOffset] = useState(0);

  useFocusScope("modal", true);

  const filtered = useMemo(
    () => searchKeybindings(query, scopeFilter, bindings),
    [query, scopeFilter, bindings],
  );
  const rows = useMemo(() => buildShortcutHelpRows(filtered), [filtered]);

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
        const index = SCOPE_FILTERS.indexOf(scopeFilter);
        const next = SCOPE_FILTERS[(index + (key.shift ? -1 : 1) + SCOPE_FILTERS.length) % SCOPE_FILTERS.length]!;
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
        const index = SCOPE_FILTERS.indexOf(scopeFilter);
        const delta = key.leftArrow ? -1 : 1;
        setScopeFilter(SCOPE_FILTERS[(index + delta + SCOPE_FILTERS.length) % SCOPE_FILTERS.length]!);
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

  const scopeLabel = scopeFilter === "all" ? "All scopes" : KEYBINDING_SCOPE_LABELS[scopeFilter];
  const innerWidth = Math.max(20, width - 4);
  const keyColumnWidth = Math.min(20, Math.max(11, Math.floor(innerWidth * 0.34)));

  return (
    <Box width={width} maxHeight={height} overflowY="hidden" flexDirection="column">
      <Dialog
        title={width < 52 ? "Shortcuts" : "Keyboard Shortcuts"}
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
            {SCOPE_FILTERS.map(scope => {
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
            {query ? `Filter: ${query}` : width < 52 ? "Type to filter…" : "Type to filter shortcuts…"}
          </Text>
          <StatusBadge label={scopeLabel} tone={scopeFilter === "all" ? "muted" : "accent"} />
        </Box>
        {!compact ? <Divider width={innerWidth} /> : null}
        {visibleRows.length === 0 ? (
          <Text color={theme.muted} wrap="truncate">
            No matching shortcuts.
          </Text>
        ) : (
          visibleRows.map((row, idx) =>
            row.kind === "header" ? (
              <Text key={`h-${row.label}-${idx}`} color={theme.accent} bold wrap="truncate">
                {row.label}
              </Text>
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
