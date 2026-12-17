import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";
import { useFocusScope, useScopedInput } from "../input/index.js";
import { TranscriptBlocksView, type Line } from "../../components/Transcript.js";
import {
  buildViewportSlice,
  projectTranscript,
  searchTranscriptBlocks,
  type TranscriptBlock,
} from "../features/transcript-projection.js";

export type TranscriptViewportState = {
  autoFollow: boolean;
  anchorBlockKey?: string;
  anchorLineOffset: number;
  expandedGroupKeys: ReadonlySet<string>;
  expandedActionKeys: ReadonlySet<string>;
  searchOpen: boolean;
  searchQuery: string;
  searchMatchIndex: number;
  focusedTargetKey?: string;
};

export function createTranscriptViewportState(): TranscriptViewportState {
  return {
    autoFollow: true,
    anchorBlockKey: undefined,
    anchorLineOffset: 0,
    expandedGroupKeys: new Set<string>(),
    expandedActionKeys: new Set<string>(),
    searchOpen: false,
    searchQuery: "",
    searchMatchIndex: 0,
    focusedTargetKey: undefined,
  };
}

function collectExpandableTargets(blocks: readonly TranscriptBlock[]): string[] {
  const targets: string[] = [];
  for (const block of blocks) {
    if (block.kind === "activity-group") {
      for (const item of block.visibleItems) {
        if (item.line.activity?.detail) targets.push(item.key);
      }
      if (block.hiddenCount > 0 || (block.expanded && block.items.length > 5)) {
        targets.push(block.key);
      }
    } else if (block.line.role === "plan" || block.line.role === "handoff" || block.line.role === "debug") {
      targets.push(block.key);
    }
  }
  return targets;
}

export function TranscriptViewport({
  lines,
  width,
  height,
  tick,
  outputsExpanded,
  focused,
  inputActive,
  state,
  onStateChange,
  onReturnToComposer,
  emptyState,
}: {
  lines: readonly Line[];
  width: number;
  height: number;
  tick: number;
  outputsExpanded: boolean;
  focused: boolean;
  inputActive: boolean;
  state: TranscriptViewportState;
  onStateChange: (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => void;
  onReturnToComposer: () => void;
  emptyState?: React.ReactNode;
}) {
  const theme = useTheme();
  const blocks = useMemo(
    () => projectTranscript(lines, { expandedGroupKeys: state.expandedGroupKeys, outputsExpanded }),
    [lines, state.expandedGroupKeys, outputsExpanded],
  );
  const searchMatches = useMemo(
    () => (state.searchOpen && state.searchQuery ? searchTranscriptBlocks(blocks, state.searchQuery) : []),
    [blocks, state.searchOpen, state.searchQuery],
  );
  const highlightedBlockKeys = useMemo(
    () => new Set(searchMatches),
    [searchMatches],
  );
  const targets = useMemo(() => collectExpandableTargets(blocks), [blocks]);

  const showSearchBar = state.searchOpen;
  const preliminarySlice = buildViewportSlice(
    blocks,
    width,
    Math.max(1, height - (showSearchBar ? 1 : 0)),
    {
      autoFollow: state.autoFollow,
      anchorBlockKey: state.anchorBlockKey,
      anchorLineOffset: state.anchorLineOffset,
    },
    { outputsExpanded, detailsExpanded: outputsExpanded, livePreview: true, expandedActionKeys: state.expandedActionKeys },
  );
  const showFooterBar = !state.autoFollow || focused || preliminarySlice.totalRows > height;
  const chromeRows = (showSearchBar ? 1 : 0) + (showFooterBar ? 1 : 0);
  const bodyHeight = Math.max(1, height - chromeRows);

  const slice = useMemo(
    () => buildViewportSlice(
      blocks,
      width,
      bodyHeight,
      {
        autoFollow: state.autoFollow,
        anchorBlockKey: state.anchorBlockKey,
        anchorLineOffset: state.anchorLineOffset,
      },
      { outputsExpanded, detailsExpanded: outputsExpanded, livePreview: true, expandedActionKeys: state.expandedActionKeys },
    ),
    [blocks, width, bodyHeight, state.autoFollow, state.anchorBlockKey, state.anchorLineOffset, outputsExpanded, state.expandedActionKeys],
  );

  const scrollBy = (delta: number) => {
    const next = buildViewportSlice(
      blocks,
      width,
      bodyHeight,
      {
        autoFollow: state.autoFollow,
        anchorBlockKey: state.anchorBlockKey,
        anchorLineOffset: state.anchorLineOffset,
        scrollDelta: delta,
      },
      { outputsExpanded, detailsExpanded: outputsExpanded, livePreview: true, expandedActionKeys: state.expandedActionKeys },
    );
    onStateChange(prev => ({
      ...prev,
      autoFollow: next.atBottom,
      anchorBlockKey: next.anchorBlockKey,
      anchorLineOffset: next.anchorLineOffset,
    }));
  };

  const jumpToBlock = (blockKey: string) => {
    onStateChange(prev => ({
      ...prev,
      autoFollow: false,
      anchorBlockKey: blockKey,
      anchorLineOffset: 0,
    }));
  };

  useFocusScope("transcript", focused && inputActive);

  // Global scroll & search shortcuts while passive fullscreen chat is active.
  useScopedInput(
    (input, key) => {
      if (!inputActive) return false;
      if (key.pageUp) {
        scrollBy(-Math.max(1, bodyHeight - 2));
        return true;
      }
      if (key.pageDown) {
        scrollBy(Math.max(1, bodyHeight - 2));
        return true;
      }
      if (key.ctrl && input.toLowerCase() === "f") {
        onStateChange(prev => ({
          ...prev,
          searchOpen: true,
          searchMatchIndex: 0,
        }));
        return true;
      }
      return false;
    },
    { isActive: inputActive, scope: "global", priority: 58 },
  );

  // Search bar input trap when Ctrl+F search is open.
  useScopedInput(
    (input, key) => {
      if (!inputActive || !state.searchOpen) return false;
      if (key.escape) {
        onStateChange(prev => ({ ...prev, searchOpen: false, searchQuery: "", searchMatchIndex: 0 }));
        return true;
      }
      if (key.return || key.downArrow) {
        if (!searchMatches.length) return true;
        const nextIdx = (state.searchMatchIndex + 1) % searchMatches.length;
        const targetKey = searchMatches[nextIdx]!;
        onStateChange(prev => ({
          ...prev,
          autoFollow: false,
          anchorBlockKey: targetKey,
          anchorLineOffset: 0,
          searchMatchIndex: nextIdx,
        }));
        return true;
      }
      if (key.upArrow) {
        if (!searchMatches.length) return true;
        const nextIdx = (state.searchMatchIndex - 1 + searchMatches.length) % searchMatches.length;
        const targetKey = searchMatches[nextIdx]!;
        onStateChange(prev => ({
          ...prev,
          autoFollow: false,
          anchorBlockKey: targetKey,
          anchorLineOffset: 0,
          searchMatchIndex: nextIdx,
        }));
        return true;
      }
      if (key.backspace || key.delete) {
        const nextQuery = state.searchQuery.slice(0, -1);
        const matches = searchTranscriptBlocks(blocks, nextQuery);
        onStateChange(prev => ({
          ...prev,
          searchQuery: nextQuery,
          searchMatchIndex: 0,
          ...(matches[0] ? { autoFollow: false, anchorBlockKey: matches[0], anchorLineOffset: 0 } : {}),
        }));
        return true;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        onStateChange(prev => ({ ...prev, searchQuery: "", searchMatchIndex: 0 }));
        return true;
      }
      if (!key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input) {
        const nextQuery = state.searchQuery + input;
        const matches = searchTranscriptBlocks(blocks, nextQuery);
        onStateChange(prev => ({
          ...prev,
          searchQuery: nextQuery,
          searchMatchIndex: 0,
          ...(matches[0] ? { autoFollow: false, anchorBlockKey: matches[0], anchorLineOffset: 0 } : {}),
        }));
        return true;
      }
      return true;
    },
    { isActive: inputActive && state.searchOpen, scope: "transcript", trap: true, priority: 110 },
  );

  // Focused transcript keyboard navigation (F6 -> transcript).
  useScopedInput(
    (input, key) => {
      if (!inputActive || !focused || state.searchOpen) return false;
      if (key.escape) {
        onReturnToComposer();
        return true;
      }
      if (key.home || input === "g") {
        if (blocks[0]) jumpToBlock(blocks[0].key);
        return true;
      }
      if (key.end || input === "G") {
        onStateChange(prev => ({
          ...prev,
          autoFollow: true,
          anchorBlockKey: undefined,
          anchorLineOffset: 0,
        }));
        return true;
      }
      if (key.upArrow) {
        if (targets.length) {
          const idx = state.focusedTargetKey ? targets.indexOf(state.focusedTargetKey) : targets.length;
          const nextIdx = Math.max(0, idx - 1);
          const nextKey = targets[nextIdx]!;
          const targetBlock = blocks.find(b => b.key === nextKey || (b.kind === "activity-group" && b.items.some(i => i.key === nextKey)));
          onStateChange(prev => ({
            ...prev,
            focusedTargetKey: nextKey,
            ...(targetBlock && !slice.blocks.some(sb => sb.block.key === targetBlock.key)
              ? { autoFollow: false, anchorBlockKey: targetBlock.key, anchorLineOffset: 0 }
              : {}),
          }));
        } else {
          scrollBy(-1);
        }
        return true;
      }
      if (key.downArrow) {
        if (targets.length) {
          const idx = state.focusedTargetKey ? targets.indexOf(state.focusedTargetKey) : -1;
          const nextIdx = Math.min(targets.length - 1, idx + 1);
          const nextKey = targets[nextIdx]!;
          const targetBlock = blocks.find(b => b.key === nextKey || (b.kind === "activity-group" && b.items.some(i => i.key === nextKey)));
          onStateChange(prev => ({
            ...prev,
            focusedTargetKey: nextKey,
            ...(targetBlock && !slice.blocks.some(sb => sb.block.key === targetBlock.key)
              ? { autoFollow: false, anchorBlockKey: targetBlock.key, anchorLineOffset: 0 }
              : {}),
          }));
        } else {
          scrollBy(1);
        }
        return true;
      }
      if (key.return || input === " ") {
        const keyToToggle = state.focusedTargetKey ?? targets.at(-1);
        if (!keyToToggle) return false;
        onStateChange(prev => {
          if (keyToToggle.startsWith("group:")) {
            const nextGroups = new Set(prev.expandedGroupKeys);
            if (nextGroups.has(keyToToggle)) nextGroups.delete(keyToToggle);
            else nextGroups.add(keyToToggle);
            return { ...prev, expandedGroupKeys: nextGroups };
          }
          const nextActions = new Set(prev.expandedActionKeys);
          if (nextActions.has(keyToToggle)) nextActions.delete(keyToToggle);
          else nextActions.add(keyToToggle);
          return { ...prev, expandedActionKeys: nextActions };
        });
        return true;
      }
      return false;
    },
    { isActive: inputActive && focused && !state.searchOpen, scope: "transcript", priority: 48 },
  );

  return (
    <Box flexDirection="column" width={width} height={height} overflowY="hidden">
      {showSearchBar ? (
        <Box width={width} justifyContent="space-between" flexShrink={0}>
          <Text color={theme.focus} wrap="truncate">
            Find: {state.searchQuery || "type to search…"}
          </Text>
          <Text color={theme.muted} wrap="truncate">
            {state.searchQuery
              ? searchMatches.length
                ? `${state.searchMatchIndex + 1}/${searchMatches.length} · ↑↓ Next · Esc Close`
                : "0 matches · Esc Close"
              : "↑↓ Match · Esc Close"}
          </Text>
        </Box>
      ) : null}
      <Box flexDirection="column" width={width} height={bodyHeight} overflowY="hidden">
        {!blocks.length && emptyState ? (
          emptyState
        ) : (
          <Box flexDirection="column" width={width} flexShrink={0} marginTop={-slice.anchorLineOffset}>
            <TranscriptBlocksView
              blocks={slice.blocks.map(item => item.block)}
              outputsExpanded={outputsExpanded}
              detailsExpanded={outputsExpanded}
              livePreview
              width={width}
              tick={tick}
              expandedActionKeys={state.expandedActionKeys}
              focusedTargetKey={focused ? state.focusedTargetKey : undefined}
              highlightedBlockKeys={highlightedBlockKeys}
            />
          </Box>
        )}
      </Box>
      {showFooterBar ? (
        <Box width={width} justifyContent="space-between" flexShrink={0}>
          <Text color={!state.autoFollow ? theme.warning : focused ? theme.focus : theme.dim} wrap="truncate">
            {!state.autoFollow
              ? `↑ Scrolled (${slice.endRow}/${slice.totalRows} rows)`
              : focused
                ? "Transcript focused"
                : "Live"}
          </Text>
          <Text color={theme.muted} wrap="truncate">
            {focused
              ? "↑↓ Select · Enter Expand · PgUp/PgDn Scroll · End Latest · Esc Composer"
              : !state.autoFollow
                ? "PgUp/PgDn Scroll · F6 Focus · End Latest"
                : "PgUp Scroll · Ctrl+F Find"}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
