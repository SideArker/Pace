import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdin, useStdout } from "ink";
import { useTheme } from "../theme/tokens.js";
import {
  FULLSCREEN_MOUSE_DISABLE,
  FULLSCREEN_MOUSE_ENABLE,
  SGR_MOUSE_ANY_RE,
  parseSgrMouseEvents,
  useFocusScope,
  useScopedInput,
} from "../input/index.js";
import { artifactActionsFor, parseArtifactLineFallback, type ArtifactActionKind, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { copyTextToClipboard, type ClipboardResult } from "../../core/system/clipboard.js";
import { openLink } from "../../core/system/links.js";
import { HeaderLogo } from "../../components/Header.js";
import { TranscriptBlocksView, type Line } from "../../components/Transcript.js";
import {
  buildViewportSlice,
  TranscriptExpandableTargetCache,
  TranscriptProjectionCache,
  TranscriptSearchIndex,
  TranscriptViewportCache,
  type TranscriptBlock,
} from "../features/transcript-projection.js";
import {
  captureSelectionSnapshot,
  extractBlockCopyText,
  extractSelectionText,
  isSelectionSnapshotValid,
  normalizeSelection,
  resolveVisibleLinkTarget,
  resolveVisibleSelectionPoint,
  sameSelectionPoint,
  type SelectionPoint,
  type SelectionSnapshot,
  type SelectionSnapshotEnv,
  type TranscriptSelection,
} from "../features/transcript-selection.js";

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
  sessionKey,
  width,
  height,
  tick,
  outputsExpanded,
  expandAllGroups = false,
  focused,
  inputActive,
  state,
  onStateChange,
  onReturnToComposer,
  onArtifactAction,
  emptyState,
  showLogo = true,
  originCol = 2,
  originRow = 3,
  copyOnSelect = true,
  onCopy,
  onCopyResult,
  baseDir,
  onOpenLink,
  onLinkResult,
}: {
  lines: readonly Line[];
  linesRevision?: number;
  linesChangedFrom?: number;
  sessionKey?: string;
  width: number;
  height: number;
  tick?: number;
  outputsExpanded: boolean;
  expandAllGroups?: boolean;
  focused: boolean;
  inputActive: boolean;
  state: TranscriptViewportState;
  onStateChange: (updater: (prev: TranscriptViewportState) => TranscriptViewportState) => void;
  onReturnToComposer: () => void;
  onArtifactAction?: (meta: ArtifactCardMeta, action: ArtifactActionKind) => void;
  emptyState?: React.ReactNode;
  showLogo?: boolean;
  /** 1-based terminal column/row where the transcript viewport begins. */
  originCol?: number;
  originRow?: number;
  copyOnSelect?: boolean;
  onCopy?: (text: string) => Promise<ClipboardResult>;
  onCopyResult?: (result: ClipboardResult, text: string) => void;
  baseDir?: string;
  onOpenLink?: (target: string, label: string) => Promise<void>;
  onLinkResult?: (ok: boolean, label: string, error?: string) => void;
}) {
  const theme = useTheme();
  const { internal_eventEmitter } = useStdin() as { internal_eventEmitter?: { on?: (event: string, listener: (data: unknown) => void) => void; off?: (event: string, listener: (data: unknown) => void) => void; removeListener?: (event: string, listener: (data: unknown) => void) => void } };
  const { stdout } = useStdout();
  const projectionCache = useRef(new TranscriptProjectionCache());
  const measurementCache = useRef(new TranscriptViewportCache());
  const targetCache = useRef(new TranscriptExpandableTargetCache());
  const searchIndex = useRef(new TranscriptSearchIndex());
  const [selection, setSelection] = useState<TranscriptSelection | undefined>(undefined);
  const selectionRef = useRef<TranscriptSelection | undefined>(undefined);
  selectionRef.current = selection;
  const selectionSnapshotRef = useRef<SelectionSnapshot | undefined>(undefined);
  const dragSnapshotRef = useRef<SelectionSnapshot | undefined>(undefined);
  const selectionEnvRef = useRef<{
    blocks: readonly TranscriptBlock[];
    blockOrder: ReadonlyMap<string, number>;
    env: SelectionSnapshotEnv;
  } | undefined>(undefined);
  const draggingRef = useRef(false);
  const movedDuringDragRef = useRef(false);
  const dragAnchorRef = useRef<SelectionPoint | undefined>(undefined);
  const pressModRef = useRef<{ ctrl: boolean; meta: boolean } | undefined>(undefined);
  const pendingFocusRef = useRef<SelectionPoint | undefined>(undefined);
  const dragTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    // Fullscreen supports mouse-wheel scrolling and app-owned click/drag text selection simultaneously.
    stdout.write(FULLSCREEN_MOUSE_ENABLE);
    const cleanup = () => { stdout.write(FULLSCREEN_MOUSE_DISABLE); };
    process.once("exit", cleanup);
    return () => {
      mountedRef.current = false;
      if (dragTimerRef.current) clearTimeout(dragTimerRef.current);
      process.off("exit", cleanup);
      cleanup();
    };
  }, [stdout]);

  const projection = useMemo(
    () => projectionCache.current.project(lines, { expandedGroupKeys: state.expandedGroupKeys, expandAllGroups, outputsExpanded, includeHeader: showLogo }, linesChangedFrom),
    [lines, linesRevision, linesChangedFrom, state.expandedGroupKeys, expandAllGroups, outputsExpanded, showLogo],
  );
  const blocks = projection.blocks;
  const blockOrder = useMemo(() => new Map(blocks.map((block, index) => [block.key, index])), [blocks, projection.revision]);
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
  const selectableOptions = useMemo(
    () => ({
      outputsExpanded,
      detailsExpanded: outputsExpanded,
      livePreview: true,
      expandedActionKeys: state.expandedActionKeys,
      activitySpacingRows,
    }),
    [outputsExpanded, state.expandedActionKeys, activitySpacingRows],
  );
  const snapshotEnv = useMemo<SelectionSnapshotEnv>(
    () => ({
      sessionKey,
      width,
      activitySpacingRows,
      outputsExpanded,
      expandAllGroups,
      options: selectableOptions,
    }),
    [sessionKey, width, activitySpacingRows, outputsExpanded, expandAllGroups, selectableOptions],
  );
  selectionEnvRef.current = { blocks, blockOrder, env: snapshotEnv };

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
      selectableOptions,
      measurementCache.current,
      projection.revision,
      projection.changedBlockIndex,
    ),
    [blocks, projection.revision, projection.changedBlockIndex, width, bodyHeight, state.autoFollow, state.anchorBlockKey, state.anchorLineOffset, selectableOptions],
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

  const cancelDrag = () => {
    if (dragTimerRef.current) {
      clearTimeout(dragTimerRef.current);
      dragTimerRef.current = undefined;
    }
    draggingRef.current = false;
    movedDuringDragRef.current = false;
    dragAnchorRef.current = undefined;
    pressModRef.current = undefined;
    dragSnapshotRef.current = undefined;
    pendingFocusRef.current = undefined;
  };

  const clearSelection = () => {
    if (dragTimerRef.current) {
      clearTimeout(dragTimerRef.current);
      dragTimerRef.current = undefined;
    }
    pendingFocusRef.current = undefined;
    selectionSnapshotRef.current = undefined;
    if (selectionRef.current) {
      selectionRef.current = undefined;
      setSelection(undefined);
    }
  };

  useEffect(() => {
    if (selectionRef.current && !isSelectionSnapshotValid(selectionSnapshotRef.current, blocks, blockOrder, snapshotEnv)) {
      clearSelection();
    }
    if (draggingRef.current && !isSelectionSnapshotValid(dragSnapshotRef.current, blocks, blockOrder, snapshotEnv)) {
      cancelDrag();
    }
  }, [blocks, blockOrder, snapshotEnv]);

  const performCopy = async (text: string) => {
    try {
      const result = await (onCopy ? onCopy(text) : copyTextToClipboard(text));
      if (mountedRef.current) onCopyResult?.(result, text);
    } catch (error) {
      if (mountedRef.current) onCopyResult?.({ ok: false, reason: error instanceof Error ? error.message : String(error) }, text);
    }
  };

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

  const bodyOriginRow = originRow + (showSearchBar ? 1 : 0);
  const mouseHandler = useRef<(data: unknown) => void>(() => {});
  mouseHandler.current = data => {
    if (!inputActive || typeof data !== "string" || !SGR_MOUSE_ANY_RE.test(data)) return;
    const events = parseSgrMouseEvents(data);
    if (!events.length) return;
    let totalWheelDelta = 0;
    for (const event of events) {
      if (event.kind === "wheel") {
        totalWheelDelta += event.delta;
        continue;
      }
      const localX = event.col - originCol;
      const localY = event.row - bodyOriginRow;
      if (event.kind === "press" && event.button === "left") {
        if (localX < 0 || localX >= width || localY < 0 || localY >= bodyHeight) {
          cancelDrag();
          clearSelection();
          continue;
        }
        const anchor = resolveVisibleSelectionPoint(slice.blocks, localY, localX, width, selectableOptions);
        if (!anchor) continue;
        draggingRef.current = true;
        movedDuringDragRef.current = false;
        dragAnchorRef.current = anchor;
        pressModRef.current = { ctrl: event.ctrl, meta: event.meta };
        dragSnapshotRef.current = captureSelectionSnapshot(blocks, blockOrder, { anchor, focus: anchor }, snapshotEnv);
        pendingFocusRef.current = anchor;
        if (dragTimerRef.current) {
          clearTimeout(dragTimerRef.current);
          dragTimerRef.current = undefined;
        }
        continue;
      }
      if (event.kind === "drag" && draggingRef.current && dragAnchorRef.current) {
        if (!isSelectionSnapshotValid(dragSnapshotRef.current, blocks, blockOrder, snapshotEnv)) {
          cancelDrag();
          clearSelection();
          continue;
        }
        const clampedX = Math.max(0, Math.min(width, localX));
        const clampedY = Math.max(0, Math.min(bodyHeight - 1, localY));
        const focus = resolveVisibleSelectionPoint(slice.blocks, clampedY, clampedX, width, selectableOptions);
        if (!focus || sameSelectionPoint(focus, pendingFocusRef.current)) continue;
        const nextAnchor = dragAnchorRef.current;
        const nextDragSnapshot = captureSelectionSnapshot(blocks, blockOrder, { anchor: nextAnchor, focus }, snapshotEnv);
        if (!nextDragSnapshot) {
          cancelDrag();
          clearSelection();
          continue;
        }
        pendingFocusRef.current = focus;
        dragSnapshotRef.current = nextDragSnapshot;
        if (!sameSelectionPoint(focus, nextAnchor)) movedDuringDragRef.current = true;
        if (!dragTimerRef.current) {
          dragTimerRef.current = setTimeout(() => {
            dragTimerRef.current = undefined;
            const latestFocus = pendingFocusRef.current;
            const latestEnv = selectionEnvRef.current;
            if (!mountedRef.current || !latestFocus || !movedDuringDragRef.current || !latestEnv) return;
            if (!isSelectionSnapshotValid(dragSnapshotRef.current, latestEnv.blocks, latestEnv.blockOrder, latestEnv.env)) {
              cancelDrag();
              clearSelection();
              return;
            }
            const nextSel: TranscriptSelection = { anchor: nextAnchor, focus: latestFocus };
            const nextSnap = captureSelectionSnapshot(latestEnv.blocks, latestEnv.blockOrder, nextSel, latestEnv.env);
            if (!nextSnap) {
              cancelDrag();
              clearSelection();
              return;
            }
            selectionSnapshotRef.current = nextSnap;
            selectionRef.current = nextSel;
            setSelection(nextSel);
          }, 16);
        }
        continue;
      }
      if (event.kind === "release" && draggingRef.current) {
        if (dragTimerRef.current) {
          clearTimeout(dragTimerRef.current);
          dragTimerRef.current = undefined;
        }
        const anchor = dragAnchorRef.current;
        const pressMod = pressModRef.current;
        const anchorValid = isSelectionSnapshotValid(dragSnapshotRef.current, blocks, blockOrder, snapshotEnv);
        const focus = pendingFocusRef.current ?? selectionRef.current?.focus ?? anchor;
        const didDrag = movedDuringDragRef.current;
        cancelDrag();
        if (!didDrag) {
          clearSelection();
          const wantsOpen = event.ctrl || event.meta || pressMod?.ctrl || pressMod?.meta;
          if (wantsOpen) {
            const hit = resolveVisibleLinkTarget(slice.blocks, localY, localX, width, selectableOptions, baseDir);
            if (hit) {
              void Promise.resolve(onOpenLink ? onOpenLink(hit.target, hit.label) : openLink(hit.target))
                .then(() => { if (mountedRef.current) onLinkResult?.(true, hit.label); })
                .catch(error => { if (mountedRef.current) onLinkResult?.(false, hit.label, error instanceof Error ? error.message : String(error)); });
            }
          }
          continue;
        }
        if (!anchorValid || !anchor || !focus || sameSelectionPoint(anchor, focus)) {
          clearSelection();
          continue;
        }
        const finalSelection: TranscriptSelection = { anchor, focus };
        const finalSnapshot = captureSelectionSnapshot(blocks, blockOrder, finalSelection, snapshotEnv);
        if (!finalSnapshot) {
          clearSelection();
          continue;
        }
        selectionSnapshotRef.current = finalSnapshot;
        selectionRef.current = finalSelection;
        setSelection(finalSelection);
        if (copyOnSelect) {
          const text = extractSelectionText(blocks, blockOrder, finalSelection, width, selectableOptions);
          if (text.length > 0) void performCopy(text);
        }
      }
    }
    if (totalWheelDelta !== 0) scrollBy(totalWheelDelta);
  };
  useEffect(() => {
    if (!internal_eventEmitter?.on) return;
    const onInput = (data: unknown) => mouseHandler.current(data);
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

  // Global scroll, copy-selection, & search shortcuts while passive fullscreen chat is active.
  useScopedInput(
    (input, key) => {
      if (SGR_MOUSE_ANY_RE.test(input)) return true;
      if (!inputActive) return false;
      if (key.ctrl && input.toLowerCase() === "c" && selectionRef.current) {
        const valid = isSelectionSnapshotValid(selectionSnapshotRef.current, blocks, blockOrder, snapshotEnv);
        const text = valid ? extractSelectionText(blocks, blockOrder, selectionRef.current, width, selectableOptions) : "";
        clearSelection();
        if (text.length > 0) void performCopy(text);
        return true;
      }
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

  // Focused transcript keyboard navigation.
  useScopedInput(
    (input, key) => {
      if (!inputActive || !focused || state.searchOpen) return false;
      if (key.escape) {
        if (selectionRef.current) {
          clearSelection();
          return true;
        }
        onReturnToComposer();
        return true;
      }
      if (key.ctrl && input.toLowerCase() === "c" && selectionRef.current) {
        const valid = isSelectionSnapshotValid(selectionSnapshotRef.current, blocks, blockOrder, snapshotEnv);
        const text = valid ? extractSelectionText(blocks, blockOrder, selectionRef.current, width, selectableOptions) : "";
        clearSelection();
        if (text.length > 0) void performCopy(text);
        return true;
      }
      if (!key.ctrl && !key.meta && input === "y") {
        if (selectionRef.current && isSelectionSnapshotValid(selectionSnapshotRef.current, blocks, blockOrder, snapshotEnv)) {
          const text = extractSelectionText(blocks, blockOrder, selectionRef.current, width, selectableOptions);
          if (text.length > 0) void performCopy(text);
          return true;
        }
        if (selectionRef.current) clearSelection();
        const keyToCopy = state.focusedTargetKey ?? targets.at(-1);
        const block = keyToCopy ? targetCache.current.blockFor(keyToCopy) : slice.blocks.at(-1)?.block;
        const text = extractBlockCopyText(block);
        if (text.length > 0) void performCopy(text);
        else onCopyResult?.({ ok: false, reason: "Nothing to copy in focused block." }, "");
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

  const selectionView = useMemo(() => {
    if (!selection) return undefined;
    if (!isSelectionSnapshotValid(selectionSnapshotRef.current, blocks, blockOrder, snapshotEnv)) return undefined;
    const norm = normalizeSelection(selection, blockOrder);
    if (!norm) return undefined;
    return { order: blockOrder, norm };
  }, [selection, blocks, blockOrder, snapshotEnv]);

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
              baseDir={baseDir}
              rowWindows={rowWindows}
              selectionView={selectionView}
            />
          </Box>
        )}
      </Box>
    </Box>
  );
});
