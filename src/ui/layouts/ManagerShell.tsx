import React from "react";
import { Box, Text } from "ink";
import { TWO_COLUMN_MIN_WIDTH } from "../../components/layout.js";
import { useTheme } from "../theme/tokens.js";
import { Divider, Panel, StatusBadge, type BadgeTone } from "../primitives/index.js";

export type ManagerNavItem = {
  id: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: BadgeTone;
  section?: string;
  disabled?: boolean;
};

export type ManagerShellLayout = {
  contentWidth: number;
  split: boolean;
  navWidth: number;
  detailWidth: number;
  bodyHeight: number;
  compact: boolean;
};

export function computeManagerShellLayout(
  width: number,
  height: number,
  options?: { navRatio?: number; maxNavWidth?: number; headerRows?: number; hasHeaderRow?: boolean; hasActions?: boolean; forceSinglePane?: boolean },
): ManagerShellLayout {
  const safeWidth = Math.max(20, width);
  const safeHeight = Math.max(6, height);
  const contentWidth = Math.max(1, safeWidth - 2);
  const compact = safeHeight < 20;
  const split = !options?.forceSinglePane && safeWidth >= TWO_COLUMN_MIN_WIDTH;
  const ratio = options?.navRatio ?? 0.28;
  const maxNav = options?.maxNavWidth ?? 38;
  const navWidth = split
    ? Math.min(maxNav, Math.max(20, Math.floor(contentWidth * ratio)))
    : contentWidth;
  // 1 column for the vertical divider + 1 column gap on each side inside split mode
  const detailWidth = split ? Math.max(1, contentWidth - navWidth - 3) : contentWidth;
  const headerCount = options?.headerRows ?? (options?.hasHeaderRow ? 1 : 0);
  const chromeRows = 3 + headerCount + (options?.hasActions ? 2 : 0);
  const bodyHeight = Math.max(1, safeHeight - chromeRows);
  return { contentWidth, split, navWidth, detailWidth, bodyHeight, compact };
}

export function computeManagerListWindow(
  itemCount: number,
  selectedIndex: number,
  maxRows: number,
  hasSubtitles: boolean,
  scrollOffset?: number,
): { start: number; capacity: number; perItemRows: 1 | 2; end: number } {
  if (itemCount <= 0) return { start: 0, capacity: 0, perItemRows: 1, end: 0 };
  const safeMax = Math.max(1, maxRows);
  const clamped = Math.max(0, Math.min(selectedIndex, itemCount - 1));
  const perItemRows: 1 | 2 = hasSubtitles && safeMax >= 4 ? 2 : 1;
  const maxWithoutIndicator = Math.floor(safeMax / perItemRows);
  const needsIndicator = itemCount > maxWithoutIndicator;
  const capacity = Math.max(1, Math.floor((safeMax - (needsIndicator ? 1 : 0)) / perItemRows));
  const maxStart = Math.max(0, itemCount - capacity);
  const start = scrollOffset !== undefined
    ? Math.max(0, Math.min(scrollOffset, maxStart))
    : Math.max(0, Math.min(clamped - Math.floor(capacity / 2), maxStart));
  return { start, capacity, perItemRows, end: Math.min(itemCount, start + capacity) };
}

export function ManagerShell({
  title,
  breadcrumb,
  headerSubtitle,
  headerRight,
  backLabel = "Esc Back",
  width,
  height,
  headerRow,
  headerRows,
  navTitle,
  navTop,
  nav,
  detail,
  pane = "nav",
  focusPane = "nav",
  navRatio,
  maxNavWidth,
  forceSinglePane = false,
  loading,
  error,
  empty,
  actions,
  footer,
}: {
  title: string;
  breadcrumb?: string;
  headerSubtitle?: string;
  headerRight?: React.ReactNode;
  backLabel?: string;
  width: number;
  height: number;
  headerRow?: React.ReactNode;
  headerRows?: number;
  navTitle?: string;
  navTop?: React.ReactNode;
  nav: React.ReactNode;
  detail: React.ReactNode;
  /** Used in single-pane fallback (< 78 cols) to switch cleanly between list and detail views. */
  pane?: "nav" | "detail";
  /** Visual focus indicator when both panes are shown. */
  focusPane?: "nav" | "detail";
  navRatio?: number;
  maxNavWidth?: number;
  forceSinglePane?: boolean;
  loading?: string;
  error?: string;
  empty?: React.ReactNode;
  actions?: React.ReactNode;
  footer: React.ReactNode;
}) {
  const theme = useTheme();
  const hasActions = Boolean(actions || error);
  const extraHeaderRows = (headerSubtitle ? 1 : 0) + (headerRows ?? (headerRow ? 1 : 0));
  const layout = computeManagerShellLayout(width, height, {
    navRatio,
    maxNavWidth,
    headerRows: extraHeaderRows,
    hasActions,
    forceSinglePane,
  });

  const body = loading ? (
    <Box flexDirection="column" justifyContent="center" paddingY={1} width={layout.contentWidth}>
      <Text color={theme.warning}>{loading}</Text>
    </Box>
  ) : empty ? (
    <Box flexDirection="column" paddingY={1} width={layout.contentWidth}>
      {empty}
    </Box>
  ) : layout.split ? (
    <Box flexDirection="row" flexGrow={1} minHeight={0} width={layout.contentWidth} overflowX="hidden" overflowY="hidden">
      <Box flexDirection="column" width={layout.navWidth} flexShrink={0} paddingRight={1} overflowX="hidden" overflowY="hidden">
        {navTop}
        {navTitle ? (
          <Text color={focusPane === "nav" ? theme.accent : theme.muted} bold wrap="truncate-end">
            {navTitle}
          </Text>
        ) : null}
        <Box flexDirection="column" flexGrow={1} minHeight={0} overflowX="hidden" overflowY="hidden">
          {nav}
        </Box>
      </Box>
      <Box
        flexDirection="column"
        width={1}
        flexShrink={0}
        overflowY="hidden"
      >
        <Text color={theme.border}>{"│\n".repeat(Math.max(1, layout.bodyHeight)).trimEnd()}</Text>
      </Box>
      <Box flexDirection="column" width={layout.detailWidth + 2} flexGrow={1} minWidth={0} minHeight={0} paddingLeft={1} overflowX="hidden" overflowY="hidden">
        {detail}
      </Box>
    </Box>
  ) : (
    <Box flexDirection="column" flexGrow={1} minHeight={0} width={layout.contentWidth} overflowY="hidden">
      {pane === "nav" ? (
        <>
          {navTop}
          {navTitle ? <Text color={theme.accent} bold wrap="truncate-end">{navTitle}</Text> : null}
          {nav}
        </>
      ) : (
        detail
      )}
    </Box>
  );

  const actionSlot = hasActions ? (
    <Box flexDirection="column" width={layout.contentWidth} flexShrink={0}>
      {error ? <Text color={theme.error} wrap="truncate-end">{error}</Text> : null}
      {actions}
    </Box>
  ) : undefined;

  return (
    <Panel
      width={width}
      height={height}
      actions={actionSlot}
      footer={
        typeof footer === "string"
          ? <Text color={theme.muted} wrap="truncate-end">{footer}</Text>
          : footer
      }
    >
      <Box flexDirection="row" justifyContent="space-between" width={layout.contentWidth} flexShrink={0}>
        <Box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
          <Text color={theme.accent} bold wrap="truncate-end">{title}</Text>
          {breadcrumb ? <Text color={theme.muted} wrap="truncate-end">/ {breadcrumb}</Text> : null}
        </Box>
        <Box flexShrink={0}>
          {headerRight ?? <Text color={theme.muted}>{backLabel}</Text>}
        </Box>
      </Box>
      {headerSubtitle ? (
        <Box flexDirection="row" width={layout.contentWidth} flexShrink={0}>
          <Text color={theme.muted} wrap="truncate-end">{headerSubtitle}</Text>
        </Box>
      ) : null}
      {headerRow ? (
        <Box flexDirection="row" justifyContent="space-between" width={layout.contentWidth} flexShrink={0}>
          {headerRow}
        </Box>
      ) : null}
      <Box flexShrink={0} width={layout.contentWidth}>
        <Divider width={layout.contentWidth} />
      </Box>
      {body}
    </Panel>
  );
}

/** Windowed, searchable vertical rail list matching Pace's split manager screenshots. */
export function ManagerList({
  items,
  selectedIndex,
  width,
  maxRows,
  emptyText = "No matching items.",
  focused = true,
  highlightSelected = false,
  scrollOffset,
}: {
  items: readonly ManagerNavItem[];
  selectedIndex: number;
  width: number;
  maxRows: number;
  emptyText?: string;
  focused?: boolean;
  highlightSelected?: boolean;
  scrollOffset?: number;
}) {
  const theme = useTheme();
  if (!items.length) {
    return <Text color={theme.muted} wrap="truncate-end">{emptyText}</Text>;
  }
  const hasSubtitles = items.some(item => Boolean(item.subtitle));
  const { start, end, perItemRows } = computeManagerListWindow(
    items.length,
    selectedIndex,
    maxRows,
    hasSubtitles,
    scrollOffset,
  );
  const clamped = Math.max(0, Math.min(selectedIndex, items.length - 1));
  const visible = items.slice(start, end);
  const safeWidth = Math.max(6, width);
  return (
    <Box flexDirection="column" width={safeWidth} overflowX="hidden" overflowY="hidden">
      {visible.map((item, offset) => {
        const index = start + offset;
        const selected = index === clamped;
        const prevSection = index > 0 ? items[index - 1]?.section : undefined;
        const showSection = Boolean(item.section && item.section !== prevSection && offset > 0);
        const rowBg = selected && highlightSelected
          ? (focused ? theme.selection : theme.elevated ?? theme.selection)
          : undefined;
        return (
          <Box key={item.id} flexDirection="column" width={safeWidth} overflowX="hidden" backgroundColor={rowBg}>
            {showSection ? <Text color={theme.dim} wrap="truncate-end">{item.section}</Text> : null}
            <Box flexDirection="row" justifyContent="space-between" width={safeWidth} overflowX="hidden" backgroundColor={rowBg}>
              <Box flexGrow={1} flexShrink={1} minWidth={0} overflowX="hidden">
                <Text
                  color={selected ? (focused ? theme.primary : theme.accent) : item.disabled ? theme.dim : theme.foreground}
                  backgroundColor={rowBg}
                  bold={selected}
                  wrap="truncate-end"
                >
                  {selected ? "› " : "  "}{item.label}
                </Text>
              </Box>
              {item.badge ? (
                <Box flexShrink={0} marginLeft={1} backgroundColor={rowBg}>
                  <StatusBadge label={item.badge} tone={item.badgeTone ?? "muted"} />
                </Box>
              ) : null}
            </Box>
            {item.subtitle && perItemRows === 2 ? (
              <Text color={theme.muted} backgroundColor={rowBg} wrap="truncate-end">{"  "}{item.subtitle}</Text>
            ) : null}
          </Box>
        );
      })}
      {items.length > visible.length ? (
        <Text color={theme.dim} wrap="truncate-end">
          {start + 1}–{start + visible.length} of {items.length}
        </Text>
      ) : null}
    </Box>
  );
}
