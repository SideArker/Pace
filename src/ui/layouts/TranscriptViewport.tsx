import React, { useEffect, useMemo, useRef } from "react";
import { Box, Text, useStdin, useStdout } from "ink";
import { useTheme } from "../theme/tokens.js";
import { useFocusScope, useScopedInput } from "../input/index.js";
import { artifactActionsFor, parseArtifactLineFallback, type ArtifactActionKind, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { HeaderLogo } from "../../components/Header.js";
import { TranscriptBlocksView, type Line } from "../../components/Transcript.js";
import {
  buildViewportSlice,
  TranscriptExpandableTargetCache,
  TranscriptProjectionCache,
  TranscriptSearchIndex,
  TranscriptViewportCache,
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
  focusedArtifactActionIndex: number;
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
    focusedArtifactActionIndex: 0,
  };
}

export const TranscriptViewport = React.memo(function TranscriptViewport({
  lines,
  linesRevision = 0,
  linesChangedFrom = 0,
  width,
  height,
  tick,
  outputsExpanded,
  focused,
  inputActive,
  state,
  onStateChange,
  onReturnToComposer,
  onArtifactAction,
  emptyState,
  showLogo = true,
}: {
  lines: readonly Line[];
  linesRevision?: number;
  linesChangedFrom?: number;
  width: number;
  height: number;
  tick?: number;
  outputsExpanded: boolean;
  focused: boolean;
  inputActive: boolean;
  state: TranscriptViewportState;
  onStateChange: (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => void;
  onReturnToComposer: () => void;
  onArtifactAction?: (meta: ArtifactCardMeta, action: ArtifactActionKind) => void;
  emptyState?: React.ReactNode;
  showLogo?: boolean;
}) {
  const theme = useTheme();
  const { internal_eventEmitter } = useStdin() as { internal_eventEmitter?: { on?: (event: string, listener: (data: unknown) => void) => void; off?: (event: string, listener: (data: unknown) => void) => void; removeListener?: (event: string, listener: (data: unknown) => void) => void } };
  const { stdout } = useStdout();
  const projectionCache = useRef(new TranscriptProjectionCache());
  const measurementCache = useRef(new TranscriptViewportCache());
  const targetCache = useRef(new TranscriptExpandableTargetCache());
  const searchIndex = useRef(new TranscriptSearchIndex());
  useEffect(() => {
    // Fullscreen owns transcript scrolling, so ask the terminal to report wheel input.
    stdout.write("\u001b[?1000h\u001b[?1006h");
    return () => { stdout.write("\u001b[?1006l\u001b[?1000l"); };
  }, [stdout]);
  const projection = useMemo(
    () => projectionCache.current.project(lines, { expandedGroupKeys: state.expandedGroupKeys, outputsExpanded, includeHeader: showLogo }, linesChangedFrom),
    [lines, linesRevision, linesChangedFrom, state.expandedGroupKeys, outputsExpanded, showLogo],
  );
  const blocks = projection.blocks;
  const searchMatches = useMemo(
    () => (state.searchOpen && state.searchQuery ? searchIndex.current.search(blocks, state.searchQuery, projection.revision, projection.changedBlockIndex) : []),
    [blocks, projection.revision, state.searchOpen, state.searchQuery],
  );
  const highlightedBlockKeys = useMemo(
    () => new Set(searchMatches),
    [searchMatches, projection.revision],
  );
  const targets = useMemo(
    () => targetCache.current.get(blocks, projection.revision, projection.changedBlockIndex),
    [blocks, projection.revision, projection.changedBlockIndex],
  );

  const showSearchBar = state.searchOpen;
  const bodyHeight = Math.max(1, height - (showSearchBar ? 1 : 0));
  const activitySpacingRows = bodyHeight >= 20 && width >= 100 ? 2 : 1;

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
      { outputsExpanded, detailsExpanded: outputsExpanded, livePreview: true, expandedActionKeys: state.expandedActionKeys, activitySpacingRows },
      measurementCache.current,
      projection.revision,
      projection.changedBlockIndex,
    ),
    [blocks, projection.revision, projection.changedBlockIndex, width, bodyHeight, state.autoFollow, state.anchorBlockKey, state.anchorLineOffset, outputsExpanded, state.expandedActionKeys],
  );
  const rowWindows = useMemo(
    () => new Map(slice.blocks.map(item => [item.block.key, {
      offset: item.rowOffset ?? 0,
      rows: item.visibleRows ?? item.rowCount,
      totalRows: item.rowCount,
      activityItems: item.visibleActivityItems,
      activityToggleVisible: item.activityToggleVisible,
    }])),
    [slice],
  );

  const scrollBy = (delta: number) => {
    onStateChange(prev => {
      const next = buildViewportSlice(
        blocks,
        width,
        bodyHeight,
        {
          autoFollow: prev.autoFollow,
          anchorBlockKey: prev.anchorBlockKey,
          anchorLineOffset: prev.anchorLineOffset,
          scrollDelta: delta,
        },
        { outputsExpanded, detailsExpanded: outputsExpanded, livePreview: true, expandedActionKeys: prev.expandedActionKeys, activitySpacingRows },
        measurementCache.current,
        projection.revision,
        projection.changedBlockIndex,
      );
      if (
        prev.autoFollow === next.atBottom &&
        prev.anchorBlockKey === next.anchorBlockKey &&
        prev.anchorLineOffset === next.anchorLineOffset
      ) {
        return prev;
      }
      return {
        ...prev,
        autoFollow: next.atBottom,
        anchorBlockKey: next.anchorBlockKey,
        anchorLineOffset: next.anchorLineOffset,
      };
    });
  };
  const wheelHandler = useRef<(data: unknown) => void>(() => {});
  wheelHandler.current = data => {
    if (!inputActive || typeof data !== "string") return;
    let totalDelta = 0;
    for (const match of data.matchAll(/\u001b?\[<(64|65);\d+;\d+M/g)) {
      totalDelta += match[1] === "64" ? -3 : 3;
    }
    if (totalDelta !== 0) scrollBy(totalDelta);
  };
  useEffect(() => {
    if (!internal_eventEmitter?.on) return;
    const onInput = (data: unknown) => wheelHandler.current(data);
    internal_eventEmitter.on("input", onInput);
    return () => {
      if (internal_eventEmitter.off) internal_eventEmitter.off("input", onInput);
      else internal_eventEmitter.removeListener?.("input", onInput);
    };
  }, [internal_eventEmitter]);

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
      if (/\u001b?\[<\d+;\d+;\d+[Mm]/.test(input)) return true;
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

  const cycleSearchMatch = (delta: 1 | -1) => {
    if (!searchMatches.length) return;
    const nextIdx = (state.searchMatchIndex + delta + searchMatches.length) % searchMatches.length;
    const targetKey = searchMatches[nextIdx];
    if (!targetKey) return;
    onStateChange(prev => ({
      ...prev,
      autoFollow: false,
      anchorBlockKey: targetKey,
      anchorLineOffset: 0,
      searchMatchIndex: nextIdx,
    }));
  };

  const applySearchQuery = (nextQuery: string) => {
    const matches = nextQuery
      ? searchIndex.current.search(blocks, nextQuery, projection.revision, projection.changedBlockIndex)
      : [];
    const firstMatch = matches[0];
    onStateChange(prev => ({
      ...prev,
      searchQuery: nextQuery,
      searchMatchIndex: 0,
      ...(firstMatch ? { autoFollow: false, anchorBlockKey: firstMatch, anchorLineOffset: 0 } : {}),
    }));
  };

  const moveFocusTarget = (delta: 1 | -1) => {
    if (!targets.length) {
      scrollBy(delta);
      return;
    }
    const idx = state.focusedTargetKey
      ? targetCache.current.indexOf(state.focusedTargetKey)
      : (delta < 0 ? Math.max(0, targets.length - 1) : -1);
    const nextIdx = Math.max(0, Math.min(targets.length - 1, idx + delta));
    const nextKey = targets[nextIdx];
    if (!nextKey) return;
    const targetBlock = targetCache.current.blockFor(nextKey);
    const targetSlice = targetBlock ? slice.blocks.find(item => item.block.key === targetBlock.key) : undefined;
    const targetMetrics = measurementCache.current.activityTarget(nextKey);
    const targetOffset = targetMetrics?.rowOffset ?? 0;
    const targetRows = targetMetrics?.rowCount ?? 1;
    const targetVisible = !!targetSlice && targetOffset < (targetSlice.rowOffset ?? 0) + (targetSlice.visibleRows ?? targetSlice.rowCount) &&
      targetOffset + targetRows > (targetSlice.rowOffset ?? 0);
    onStateChange(prev => ({
      ...prev,
      focusedTargetKey: nextKey,
      focusedArtifactActionIndex: 0,
      ...(targetBlock && !targetVisible
        ? { autoFollow: false, anchorBlockKey: targetBlock.key, anchorLineOffset: targetOffset }
        : {}),
    }));
  };

  // Search bar input trap when Ctrl+F search is open.
  useScopedInput(
    (input, key) => {
      if (!inputActive || !state.searchOpen) return false;
      if (key.escape) {
        onStateChange(prev => ({ ...prev, searchOpen: false, searchQuery: "", searchMatchIndex: 0 }));
        return true;
      }
      if (key.return || key.downArrow) {
        cycleSearchMatch(1);
        return true;
      }
      if (key.upArrow) {
        cycleSearchMatch(-1);
        return true;
      }
      if (key.backspace || key.delete) {
        applySearchQuery(state.searchQuery.slice(0, -1));
        return true;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        applySearchQuery("");
        return true;
      }
      if (!key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input) {
        applySearchQuery(state.searchQuery + input);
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
        moveFocusTarget(-1);
        return true;
      }
      if (key.downArrow) {
        moveFocusTarget(1);
        return true;
      }
      if (key.leftArrow || key.rightArrow) {
        const keyToInspect = state.focusedTargetKey ?? targets.at(-1);
        const block = keyToInspect ? targetCache.current.blockFor(keyToInspect) : undefined;
        if (block?.kind === "entry" && block.line.role === "artifact") {
          const meta = block.line.artifact ?? parseArtifactLineFallback(block.line.text);
          const actions = artifactActionsFor(meta);
          if (actions.length > 1) {
            const delta = key.leftArrow ? -1 : 1;
            onStateChange(prev => ({
              ...prev,
              focusedArtifactActionIndex: (prev.focusedArtifactActionIndex + delta + actions.length) % actions.length,
            }));
          }
          return true;
        }
        return false;
      }
      if (key.return || input === " ") {
        const keyToToggle = state.focusedTargetKey ?? targets.at(-1);
        if (!keyToToggle) return false;
        const block = targetCache.current.blockFor(keyToToggle);
        if (block?.kind === "entry" && block.line.role === "artifact") {
          const meta = block.line.artifact ?? parseArtifactLineFallback(block.line.text);
          const actions = artifactActionsFor(meta);
          const action = actions[Math.max(0, Math.min(state.focusedArtifactActionIndex, actions.length - 1))];
          if (action && onArtifactAction) onArtifactAction(meta, action);
          return true;
        }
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
      if (!key.ctrl && !key.meta && onArtifactAction) {
        const quick: Record<string, ArtifactActionKind> = { v: "view", r: "review", e: "execute", o: "open" };
        const action = quick[input.toLowerCase()];
        if (action) {
          const keyToInspect = state.focusedTargetKey ?? targets.at(-1);
          const block = keyToInspect ? targetCache.current.blockFor(keyToInspect) : undefined;
          if (block?.kind === "entry" && block.line.role === "artifact") {
            const meta = block.line.artifact ?? parseArtifactLineFallback(block.line.text);
            if (artifactActionsFor(meta).includes(action)) onArtifactAction(meta, action);
            return true;
          }
        }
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
        {!lines.length && emptyState ? (
          <Box flexDirection="column" width={width} flexShrink={0}>
            {showLogo ? (
              <Box flexDirection="column" marginBottom={1}>
                <HeaderLogo width={width} />
              </Box>
            ) : null}
            {emptyState}
          </Box>
        ) : (
          <Box flexDirection="column" width={width} flexShrink={0}>
            <TranscriptBlocksView
              blocks={slice.blocks.map(item => item.block)}
              outputsExpanded={outputsExpanded}
              detailsExpanded={outputsExpanded}
              livePreview
              width={width}
              tick={tick}
              expandedActionKeys={state.expandedActionKeys}
              focusedTargetKey={focused ? (state.focusedTargetKey ?? targets.at(-1)) : undefined}
              focusedArtifactActionIndex={focused ? state.focusedArtifactActionIndex : 0}
              highlightedBlockKeys={highlightedBlockKeys}
              activitySpacingRows={activitySpacingRows}
              rowWindows={rowWindows}
            />
          </Box>
        )}
      </Box>
    </Box>
  );
});
