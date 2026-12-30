import { randomUUID } from "node:crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { StatusBadge } from "../ui/primitives/index.js";
import { FileEdits, fileTurnActive, type ConversationEdits, type ConversationFileEdit } from "../core/file-edits.js";
import { reviewFileHistory, undoFileReview } from "../core/file-history.js";
import { copyTextToClipboard, type ClipboardResult } from "../core/system/clipboard.js";
import { readGitDiffFiles, readGitFileDiff, type GitDiffFile } from "../core/system/git.js";
import type { PaceStore } from "../core/sessions.js";
import type { Session } from "../shared/types.js";
import { useTheme, type ThemePalette } from "../shared/colors.js";
import { Composer } from "./Composer.js";
import { createHighlightState, highlightCodeLine, languageForPath } from "./markdown/code-highlight.js";
import {
  cleanCodeFromDiffRows,
  diffStats,
  displayFileLabels,
  hunkRowIndexes,
  parseDiffRows,
  sideBySideHunkIndexes,
  toSideBySideRows,
  validateCommentAnchor,
  type DiffRow,
  type FileReviewViewState,
  type ReviewComment,
} from "./diff-rows.js";
export { parseDiffRows } from "./diff-rows.js";

type Decision = "accepted" | "rejected";
type ReviewFileEntry = {
  source: "session" | "git";
  path: string;
  previousPath?: string;
  status: "Created" | "Deleted" | "Moved" | "Modified";
  accepted?: boolean;
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  added?: number;
  removed?: number;
  sessionEdit?: ConversationFileEdit;
  gitFile?: GitDiffFile;
};

type CommentTarget = {
  editingId?: string;
  path?: string;
  previousPath?: string;
  source: "session" | "git";
  oldLine?: number;
  newLine?: number;
  side?: "left" | "right" | "unified";
  snippet?: string;
  label: string;
};

function sessionStatus(edit: ConversationFileEdit): ReviewFileEntry["status"] {
  return edit.previousPath ? "Moved" : !edit.before ? "Created" : !edit.after ? "Deleted" : "Modified";
}

function fitText(text: string, maxWidth: number): string {
  const expanded = text.replace(/\t/g, "  ");
  if (maxWidth <= 0) return "";
  if (stringWidth(expanded) <= maxWidth) return expanded;
  if (maxWidth <= 1) return expanded.slice(0, maxWidth);
  let width = 0;
  let result = "";
  for (const ch of expanded) {
    const w = stringWidth(ch);
    if (width + w > maxWidth - 1) break;
    result += ch;
    width += w;
  }
  return `${result}…`;
}

function padDisplay(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - stringWidth(text));
  return pad ? `${text}${" ".repeat(pad)}` : text;
}

function buildHighlightedLines(rows: readonly DiffRow[], filePath?: string) {
  const lang = filePath ? languageForPath(filePath) : undefined;
  if (!lang) return undefined;
  const state = createHighlightState();
  return rows.map(row => {
    if (row.kind === "hunk") {
      state.inBlockComment = false;
      state.quote = undefined;
      return undefined;
    }
    if (row.kind === "meta") return undefined;
    return highlightCodeLine(row.text.slice(1).replace(/\t/g, "  "), lang, state);
  });
}

function renderDiffCodeContent(
  line: DiffRow,
  tokens: ReturnType<typeof highlightCodeLine> | undefined,
  theme: ThemePalette,
) {
  if (line.kind === "hunk") {
    return <Text color={theme.dim}>⋯</Text>;
  }
  if (line.kind === "meta") {
    return <Text color={theme.muted}>{line.text || " "}</Text>;
  }
  if (!tokens) {
    const color = line.kind === "addition" ? theme.success : line.kind === "deletion" ? theme.error : undefined;
    return <Text color={color}>{line.text.replace(/\t/g, "  ") || " "}</Text>;
  }
  const marker = line.text[0] ?? " ";
  const markerColor = line.kind === "addition" ? theme.diffAdd : line.kind === "deletion" ? theme.diffRemove : theme.dim;
  return (
    <>
      <Text color={markerColor}>{marker}</Text>
      {tokens.map((token, idx) => (
        <Text key={idx} color={token.color ? theme[token.color] : theme.foreground}>{token.text}</Text>
      ))}
    </>
  );
}

function formatCommentEntry(entry: ReviewComment): string {
  return `${entry.label}:\n${entry.snippet === undefined ? "" : `Code: ${entry.snippet}\n\n`}${entry.text}`;
}

export function FileDiffPanel({
  store,
  session,
  width,
  height,
  onClose,
  onChange,
  isActive,
  onComment,
  onBusyChange,
  onCopy,
  initialState,
  onStateChange,
}: {
  store: PaceStore;
  session: Session;
  width: number;
  height: number;
  onClose: () => void;
  onChange: (session: Session) => void;
  isActive: () => boolean;
  onComment: (text: string) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  onCopy?: (text: string) => Promise<ClipboardResult>;
  initialState?: FileReviewViewState;
  onStateChange?: (state: FileReviewViewState) => void;
}) {
  const theme = useTheme(session.kind);
  const statusColors = { Created: theme.success, Deleted: theme.error, Moved: theme.primary, Modified: theme.warning };
  const snapshotIds = JSON.stringify(session.turns.map(turn => turn.fileEdits).filter(id => id && id !== "none"));
  const [mode, setMode] = useState<"session" | "git">(initialState?.mode ?? "session");
  const [record, setRecord] = useState<ConversationEdits>();
  const [gitState, setGitState] = useState<{ isRepo: boolean; files: GitDiffFile[]; error?: string }>();
  const [fileIndex, setFileIndex] = useState(0);
  const [loadedPatch, setLoadedPatch] = useState<{ key: string; rows: DiffRow[] }>();
  const [offset, setOffset] = useState(initialState?.offset ?? 0);
  const [lineIndex, setLineIndex] = useState(initialState?.lineIndex ?? 0);
  const [diffFocused, setDiffFocused] = useState(false);
  const [viewMode, setViewMode] = useState<"unified" | "side-by-side">(initialState?.viewMode ?? "unified");
  const [sbsRowIndex, setSbsRowIndex] = useState(initialState?.sbsRowIndex ?? 0);
  const [sbsSide, setSbsSide] = useState<"left" | "right">(initialState?.sbsSide ?? "right");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Decision>();
  const [pendingClose, setPendingClose] = useState(false);
  const [commentTarget, setCommentTarget] = useState<CommentTarget>();
  const [queuedComments, setQueuedComments] = useState<ReviewComment[]>(initialState?.comments ?? []);
  const [managingComments, setManagingComments] = useState(false);
  const [commentCursor, setCommentCursor] = useState(0);
  const commenting = !!commentTarget;
  const [comment, setComment] = useState(initialState?.commentDraft ?? "");
  const [notice, setNotice] = useState("");
  const changing = useRef(false);
  const commentCursorRef = useRef(0);
  const selectedPath = useRef<string | undefined>(initialState?.filePath);
  const restoredForKey = useRef<string | undefined>(undefined);
  const edits = useMemo(() => new FileEdits(store, session), [store, session.projectPath, session.id]);

  const files = useMemo<ReviewFileEntry[]>(() => {
    if (mode === "git") {
      return (gitState?.files ?? []).map(gf => ({
        source: "git",
        path: gf.path,
        ...(gf.previousPath ? { previousPath: gf.previousPath } : {}),
        status: gf.status,
        staged: gf.staged,
        unstaged: gf.unstaged,
        untracked: gf.untracked,
        added: gf.added,
        removed: gf.removed,
        gitFile: gf,
      }));
    }
    return (record?.changes ?? []).map(edit => ({
      source: "session",
      path: edit.path,
      ...(edit.previousPath ? { previousPath: edit.previousPath } : {}),
      status: sessionStatus(edit),
      accepted: edit.review === "accepted",
      sessionEdit: edit,
    }));
  }, [mode, gitState, record]);

  const labels = useMemo(() => displayFileLabels(files.map(item => item.path)), [files]);
  const file = files[fileIndex];
  selectedPath.current = file?.path ?? selectedPath.current;

  const patchKey = useMemo(() => {
    if (!file) return "";
    if (file.source === "git" && file.gitFile) {
      return JSON.stringify(["git", file.gitFile.path, file.gitFile.previousPath, file.gitFile.staged, file.gitFile.unstaged, file.gitFile.untracked, revision]);
    }
    const se = file.sessionEdit;
    return se ? JSON.stringify(["session", se.path, se.previousPath, se.before, se.after]) : "";
  }, [file, revision]);

  const patchLoading = Boolean(file && loadedPatch?.key !== patchKey);
  const rows = loadedPatch?.key === patchKey ? loadedPatch.rows : [];
  const highlightedByRow = useMemo(() => buildHighlightedLines(rows, file?.path), [rows, file?.path]);
  const stats = useMemo(() => diffStats(rows), [rows]);
  const hunks = useMemo(() => hunkRowIndexes(rows), [rows]);
  const sideBySideRows = useMemo(() => toSideBySideRows(rows), [rows]);
  const sbsHunks = useMemo(() => sideBySideHunkIndexes(sideBySideRows), [sideBySideRows]);
  const sbsPairRows = useMemo(() => sideBySideRows.flatMap((entry, index) => entry.kind === "pair" && (entry.left || entry.right) ? [index] : []), [sideBySideRows]);
  const numberedRows = useMemo(() => rows.flatMap((row, index) => row.oldLine !== undefined || row.newLine !== undefined ? [index] : []), [rows]);
  const digits = Math.max(3, String(rows.reduce((max, row) => Math.max(max, row.oldLine ?? 0, row.newLine ?? 0), 0)).length);
  const commentManagerRows = managingComments ? Math.min(6, Math.max(3, queuedComments.length + 1)) : 0;
  const patchRows = Math.max(1, height - 6 - (commenting ? 3 : 0) - commentManagerRows);
  const split = width >= 50;
  const sidebarWidth = split ? Math.max(1, Math.floor((width - 2) * 0.18)) : 0;
  const detailWidth = Math.max(1, width - 2 - sidebarWidth);
  const canSideBySide = detailWidth >= 72;
  const showSideBySide = viewMode === "side-by-side" && canSideBySide;
  const active = isActive() || fileTurnActive(session.projectPath);
  const isGitMode = mode === "git";
  const locked = () => isGitMode || isActive() || fileTurnActive(session.projectPath) || !!record?.overlapped;
  const captureWarning = !isGitMode && record && !record.changes.length && snapshotIds === "[]" && !active
    ? session.turns.flatMap(turn => turn.systemMessages ?? []).filter(message => message.startsWith("File undo unavailable:")).at(-1)
    : undefined;

  const commentCountsByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of queuedComments) {
      if (c.path && c.source === mode) {
        map.set(c.path, (map.get(c.path) ?? 0) + 1);
      }
    }
    return map;
  }, [queuedComments, mode]);

  const commentedLines = useMemo(() => {
    const oldSet = new Set<number>();
    const newSet = new Set<number>();
    if (!file) return { oldSet, newSet };
    for (const c of queuedComments) {
      if (c.source === file.source && c.path === file.path) {
        if (c.oldLine !== undefined) oldSet.add(c.oldLine);
        if (c.newLine !== undefined) newSet.add(c.newLine);
      }
    }
    return { oldSet, newSet };
  }, [queuedComments, file]);

  const sbsHighlightMap = useMemo(() => {
    if (!highlightedByRow) return undefined;
    const map = new Map<DiffRow, ReturnType<typeof highlightCodeLine> | undefined>();
    rows.forEach((r, idx) => map.set(r, highlightedByRow[idx]));
    return map;
  }, [rows, highlightedByRow]);

  useEffect(() => {
    onStateChange?.({
      mode,
      filePath: file?.path ?? selectedPath.current,
      viewMode,
      offset,
      lineIndex,
      sbsRowIndex,
      sbsSide,
      comments: queuedComments,
      commentDraft: comment,
    });
  }, [onStateChange, mode, file?.path, viewMode, offset, lineIndex, sbsRowIndex, sbsSide, queuedComments, comment]);

  const activeSelection = useMemo<{ row?: DiffRow; side: "left" | "right" | "unified" }>(() => {
    if (!showSideBySide) return { row: rows[lineIndex], side: "unified" };
    const entry = sideBySideRows[sbsRowIndex];
    if (!entry || entry.kind !== "pair") return { row: undefined, side: sbsSide };
    if (sbsSide === "left") return entry.left ? { row: entry.left, side: "left" } : { row: entry.right, side: "right" };
    return entry.right ? { row: entry.right, side: "right" } : { row: entry.left, side: "left" };
  }, [showSideBySide, rows, lineIndex, sideBySideRows, sbsRowIndex, sbsSide]);

  const activeHunkPosition = useMemo(() => {
    const activeHunks = showSideBySide ? sbsHunks : hunks;
    const cursor = showSideBySide ? (diffFocused ? sbsRowIndex : offset) : lineIndex;
    if (!activeHunks.length) return 0;
    let current = 1;
    for (let i = 0; i < activeHunks.length; i++) {
      if (activeHunks[i]! <= cursor) current = i + 1;
      else break;
    }
    return current;
  }, [showSideBySide, sbsHunks, hunks, diffFocused, sbsRowIndex, offset, lineIndex]);

  useEffect(() => {
    setError(undefined);
    setConfirmation(undefined);
  }, [edits, snapshotIds, revision, mode]);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        if (mode === "session") {
          const value = await edits.conversation(session);
          if (current) {
            setRecord(previous => JSON.stringify(previous) === JSON.stringify(value) ? previous : value);
            const selectedIdx = selectedPath.current ? value.changes.findIndex(edit => edit.path === selectedPath.current) : -1;
            setFileIndex(index => selectedIdx >= 0 ? selectedIdx : Math.max(0, Math.min(index, Math.max(0, value.changes.length - 1))));
          }
        } else {
          const value = await readGitDiffFiles(session.projectPath);
          if (current) {
            setGitState(previous => JSON.stringify(previous) === JSON.stringify(value) ? previous : value);
            if (value.error) setError(value.error);
            const selectedIdx = selectedPath.current ? value.files.findIndex(item => item.path === selectedPath.current) : -1;
            setFileIndex(index => selectedIdx >= 0 ? selectedIdx : Math.max(0, Math.min(index, Math.max(0, value.files.length - 1))));
          }
        }
      } catch (err) {
        if (current) setError(String(err));
      } finally {
        if (current && mode === "session" && active) timer = setTimeout(() => { void refresh(); }, 2000);
      }
    };
    void refresh();
    return () => { current = false; clearTimeout(timer); };
  }, [edits, session.projectPath, snapshotIds, revision, active, mode]);

  useEffect(() => {
    let current = true;
    const shouldRestore = Boolean(initialState && restoredForKey.current === undefined && initialState.filePath === file?.path && initialState.mode === mode);
    if (!shouldRestore) setOffset(0);
    if (!file) return () => { current = false; };
    const loadPatch = file.source === "git" && file.gitFile
      ? readGitFileDiff(session.projectPath, file.gitFile)
      : file.sessionEdit ? edits.diff(file.sessionEdit) : Promise.resolve("");
    void loadPatch.then(value => {
      if (!current) return;
      const nextRows = parseDiffRows(value);
      setLoadedPatch({ key: patchKey, rows: nextRows });
      if (shouldRestore && initialState) {
        restoredForKey.current = patchKey;
        const maxIdx = Math.max(0, nextRows.length - 1);
        setLineIndex(Math.min(maxIdx, Math.max(0, initialState.lineIndex)));
        setOffset(Math.min(maxIdx, Math.max(0, initialState.offset)));
        setSbsRowIndex(Math.max(0, initialState.sbsRowIndex));
        setSbsSide(initialState.sbsSide);
        return;
      }
      restoredForKey.current = patchKey;
      const changed = nextRows.findIndex(item => item.kind === "addition" || item.kind === "deletion");
      const initialLine = Math.max(0, changed >= 0 ? changed : nextRows.findIndex(item => item.oldLine !== undefined || item.newLine !== undefined));
      setLineIndex(initialLine);
      const sbs = toSideBySideRows(nextRows);
      const targetRow = nextRows[initialLine];
      const sbsIdx = targetRow ? sbs.findIndex(entry => entry.kind === "pair" && (entry.left === targetRow || entry.right === targetRow)) : -1;
      setSbsRowIndex(Math.max(0, sbsIdx >= 0 ? sbsIdx : sbs.findIndex(entry => entry.kind === "pair")));
      setSbsSide(sbsIdx >= 0 && sbs[sbsIdx]?.left === targetRow ? "left" : "right");
    }).catch(err => { if (current) setError(String(err)); });
    return () => { current = false; };
  }, [edits, session.projectPath, patchKey]);

  const change = async (decision: Decision | "undo", wholeConversation = false) => {
    if (changing.current) return;
    if (isGitMode) {
      setNotice("Git diff is read-only; switch to Session diff (g) to review Pace edits.");
      setConfirmation(undefined);
      return;
    }
    if (locked()) {
      setError(record?.overlapped ? "Overlapping conversations: browsing and comments only." : "Wait for running work in this project before reviewing files.");
      setConfirmation(undefined);
      return;
    }
    if (decision === "undo" ? !session.lastFileReview : !file) return;
    if (!wholeConversation && decision === "accepted" && file?.accepted) {
      setNotice(`${file.path} is already accepted.`);
      return;
    }
    changing.current = true; setBusy(true); onBusyChange?.(true); setError(undefined); setConfirmation(undefined);
    try {
      if (decision === "undo") await undoFileReview(store, session);
      else await reviewFileHistory(store, session, decision, wholeConversation ? undefined : file!.path);
      onChange(session);
      setDiffFocused(false);
      setNotice(decision === "undo" ? "Last review decision undone." : `${wholeConversation ? "Conversation changes" : file!.path} ${decision}.`);
      setRevision(value => value + 1);
    } catch (err) { setError(String(err)); }
    finally { changing.current = false; setBusy(false); onBusyChange?.(false); }
  };

  const selectLine = (index: number) => {
    setLineIndex(index);
    setOffset(value => index < value ? index : index >= value + patchRows ? Math.max(0, index - patchRows + 1) : value);
  };
  const selectSbsRow = (index: number, preferredSide: "left" | "right" = sbsSide) => {
    const entry = sideBySideRows[index];
    setSbsRowIndex(index);
    if (entry?.kind === "pair") {
      const nextSide: "left" | "right" = preferredSide === "left"
        ? (entry.left ? "left" : "right")
        : (entry.right ? "right" : "left");
      setSbsSide(nextSide);
      const picked = nextSide === "left" ? entry.left : entry.right;
      const unifiedIdx = picked ? rows.indexOf(picked) : -1;
      if (unifiedIdx >= 0) setLineIndex(unifiedIdx);
    }
    setOffset(value => index < value ? index : index >= value + patchRows ? Math.max(0, index - patchRows + 1) : value);
  };
  const jumpHunk = (delta: -1 | 1) => {
    if (!hunks.length) {
      setNotice("No hunks in this file.");
      return;
    }
    const targetHunkPos = (activeHunkPosition - 1 + delta + hunks.length) % hunks.length;
    const hunkIdx = hunks[targetHunkPos]!;
    const nextHunkIdx = hunks[targetHunkPos + 1] ?? rows.length;
    const firstChanged = rows.findIndex((item, idx) => idx > hunkIdx && idx < nextHunkIdx && (item.kind === "addition" || item.kind === "deletion"));
    const targetLine = firstChanged >= 0 ? firstChanged : hunkIdx;
    setDiffFocused(true);
    setLineIndex(targetLine);
    if (showSideBySide) {
      const sbsHunkIdx = sbsHunks[targetHunkPos] ?? 0;
      const nextSbsHunkIdx = sbsHunks[targetHunkPos + 1] ?? sideBySideRows.length;
      const firstSbsPair = sideBySideRows.findIndex((entry, idx) => idx > sbsHunkIdx && idx < nextSbsHunkIdx && entry.kind === "pair" && (entry.left || entry.right));
      const targetSbs = firstSbsPair >= 0 ? firstSbsPair : sbsHunkIdx;
      const targetEntry = sideBySideRows[targetSbs];
      const nextSide: "left" | "right" = targetEntry?.kind === "pair" && targetEntry.left && !targetEntry.right ? "left" : "right";
      selectSbsRow(targetSbs, nextSide);
      setOffset(Math.max(0, Math.min(Math.max(0, sideBySideRows.length - patchRows), sbsHunkIdx)));
    } else {
      setOffset(Math.max(0, Math.min(Math.max(0, rows.length - patchRows), hunkIdx)));
    }
    setNotice(`Hunk ${targetHunkPos + 1}/${hunks.length}`);
  };
  const focusDiff = () => {
    if (!file || loadedPatch?.key !== patchKey) return;
    setDiffFocused(true);
    if (showSideBySide) {
      const visible = sbsPairRows.includes(sbsRowIndex) && sbsRowIndex >= offset && sbsRowIndex < offset + patchRows
        ? sbsRowIndex
        : sbsPairRows.find(index => index >= offset) ?? sbsPairRows.at(-1) ?? 0;
      selectSbsRow(visible);
      return;
    }
    const selected = lineIndex >= offset && lineIndex < offset + patchRows ? lineIndex
      : numberedRows.find(index => index >= offset) ?? numberedRows.at(-1) ?? 0;
    selectLine(selected);
  };
  const toggleSbsSide = (desired?: "left" | "right") => {
    if (!showSideBySide || !diffFocused) return;
    const entry = sideBySideRows[sbsRowIndex];
    if (!entry || entry.kind !== "pair") return;
    const nextSide = desired ?? (activeSelection.side === "left" ? "right" : "left");
    if (nextSide === "left" && !entry.left) { setNotice("No old line on this row."); return; }
    if (nextSide === "right" && !entry.right) { setNotice("No new line on this row."); return; }
    selectSbsRow(sbsRowIndex, nextSide);
    setNotice(nextSide === "left" ? "Selected old (left) side." : "Selected new (right) side.");
  };
  const copyCleanCode = async () => {
    if (!rows.length) { setNotice("No diff loaded to copy."); return; }
    let text: string;
    if (diffFocused) {
      const selected = activeSelection.row;
      if (!selected || selected.kind === "hunk" || selected.kind === "meta") {
        setNotice("Select a code line to copy.");
        return;
      }
      text = selected.text.slice(1);
    } else {
      text = cleanCodeFromDiffRows(rows);
      if (!text) { setNotice("No changed or context lines to copy."); return; }
    }
    try {
      const result = await (onCopy ? onCopy(text) : copyTextToClipboard(text));
      if (result.ok) {
        if (diffFocused) {
          const sideLabel = showSideBySide ? ` (${activeSelection.side === "left" ? "old" : "new"} side)` : "";
          setNotice(text === "" ? `Copied empty line${sideLabel}.` : `Copied selected diff line${sideLabel}.`);
        } else {
          setNotice("Copied diff code (new/context).");
        }
      } else {
        setError(result.reason ?? "Clipboard unavailable.");
      }
    } catch (err) {
      setError(`Could not copy code: ${String(err)}`);
    }
  };
  const startComment = () => {
    setError(undefined);
    setManagingComments(false);
    if (file && loadedPatch?.key !== patchKey) { setNotice("Wait for the diff to load."); return; }
    if (file && numberedRows.length && !diffFocused) {
      focusDiff();
      setNotice("Select a line with ↑/↓, then c or Enter to comment.");
      return;
    }
    const selected = diffFocused ? activeSelection.row : undefined;
    const numbered = selected && (selected.oldLine !== undefined || selected.newLine !== undefined);
    const includeOld = numbered && selected.oldLine !== undefined && (!showSideBySide || activeSelection.side === "left");
    const includeNew = numbered && selected.newLine !== undefined && (!showSideBySide || activeSelection.side === "right");
    const sourceTag = file?.source === "git" ? "git diff" : "conversation";
    const label = file
      ? `Review comment for ${sourceTag}, file ${file.path}${file.previousPath ? `, moved from ${file.previousPath}` : ""}${includeOld ? `, old line ${selected.oldLine}` : ""}${includeNew ? `, new line ${selected.newLine}` : ""}`
      : "Review comment";
    setCommentTarget({
      path: file?.path,
      previousPath: file?.previousPath,
      source: file?.source ?? mode,
      oldLine: includeOld ? selected.oldLine : undefined,
      newLine: includeNew ? selected.newLine : undefined,
      side: activeSelection.side,
      snippet: numbered ? selected.text : undefined,
      label,
    });
  };
  const editQueuedComment = (entry: ReviewComment) => {
    setManagingComments(false);
    commentCursorRef.current = entry.text.length;
    setComment(entry.text);
    setCommentTarget({
      editingId: entry.id,
      path: entry.path,
      previousPath: entry.previousPath,
      source: entry.source,
      oldLine: entry.oldLine,
      newLine: entry.newLine,
      side: entry.side,
      snippet: entry.snippet,
      label: entry.label,
    });
  };
  const saveComment = (text: string) => {
    if (changing.current || !text.trim() || !commentTarget) return;
    const trimmed = text.trim();
    if (commentTarget.editingId) {
      setQueuedComments(prev => prev.map(item => item.id === commentTarget.editingId ? { ...item, text: trimmed } : item));
      setNotice("Updated queued comment. Shift+S sends all.");
    } else {
      const next: ReviewComment = {
        id: randomUUID(),
        path: commentTarget.path,
        previousPath: commentTarget.previousPath,
        source: commentTarget.source,
        oldLine: commentTarget.oldLine,
        newLine: commentTarget.newLine,
        side: commentTarget.side,
        snippet: commentTarget.snippet,
        label: commentTarget.label,
        text: trimmed,
      };
      setQueuedComments(prev => [...prev, next]);
      setNotice(`Batched comment (${queuedComments.length + 1}). m manage · Shift+S send all.`);
    }
    setComment("");
    setCommentTarget(undefined);
  };
  const sendQueuedComments = async (): Promise<boolean> => {
    if (changing.current || !queuedComments.length) return false;
    changing.current = true; setBusy(true); setError(undefined);
    try {
      const payload = queuedComments.length === 1
        ? formatCommentEntry(queuedComments[0]!)
        : queuedComments.map((entry, idx) => `${idx + 1}. ${formatCommentEntry(entry)}`).join("\n\n");
      await onComment(payload);
      const count = queuedComments.length;
      setQueuedComments([]);
      setManagingComments(false);
      setNotice(`Sent ${count} review comment${count === 1 ? "" : "s"}.`);
      return true;
    } catch (err) { setError(String(err)); return false; }
    finally { changing.current = false; setBusy(false); }
  };
  const requestClose = () => {
    if (queuedComments.length > 0) {
      setConfirmation(undefined);
      setManagingComments(false);
      setPendingClose(true);
      return;
    }
    onClose();
  };

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (changing.current) return false;
    if (commenting) {
      if (key.escape) {
        setComment("");
        setCommentTarget(undefined);
        return true;
      }
      return false;
    }
    if (managingComments) {
      if (key.escape || input === "m") { setManagingComments(false); return true; }
      if (!queuedComments.length) return true;
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        setCommentCursor(idx => (idx + delta + queuedComments.length) % queuedComments.length);
        return true;
      }
      if (key.return || input === "e") {
        const target = queuedComments[commentCursor];
        if (target) editQueuedComment(target);
        return true;
      }
      if (key.backspace || key.delete || input === "d") {
        setQueuedComments(prev => {
          const next = prev.filter((_, idx) => idx !== commentCursor);
          setCommentCursor(idx => Math.max(0, Math.min(idx, next.length - 1)));
          if (!next.length) setManagingComments(false);
          return next;
        });
        setNotice("Removed queued comment.");
        return true;
      }
      if (input === "S") {
        void sendQueuedComments();
        return true;
      }
      return true;
    }
    if (pendingClose) {
      const lower = input.toLowerCase();
      if (key.escape || lower === "c" || lower === "n") {
        setPendingClose(false);
        return true;
      }
      if (lower === "k") {
        setPendingClose(false);
        onClose();
        return true;
      }
      if (lower === "d") {
        setPendingClose(false);
        setQueuedComments([]);
        onClose();
        return true;
      }
      if (lower === "s") {
        void sendQueuedComments().then(ok => {
          setPendingClose(false);
          if (ok) onClose();
        });
        return true;
      }
      return true;
    }
    if (key.rightArrow) { requestClose(); return true; }
    if (confirmation) {
      if (key.escape || input.toLowerCase() === "n") setConfirmation(undefined);
      else if (input.toLowerCase() === "y") void change(confirmation, true);
      return true;
    }
    if (matchesKeybinding("manager.close", input, key)) { requestClose(); return true; }
    if (diffFocused && (key.leftArrow || key.tab)) { setDiffFocused(false); return true; }
    if (!diffFocused && key.tab && file && loadedPatch?.key === patchKey) { focusDiff(); return true; }
    if (!diffFocused && (key.return || input === " ")) { focusDiff(); return true; }
    if (diffFocused && key.return) { startComment(); return true; }
    if (key.upArrow || key.downArrow || key.pageDown || key.pageUp || (diffFocused && input === " ")) {
      const page = key.pageDown || key.pageUp || input === " ";
      const direction = key.upArrow || key.pageUp ? -1 : 1;
      if (diffFocused && showSideBySide && sbsPairRows.length) {
        const position = Math.max(0, sbsPairRows.indexOf(sbsRowIndex));
        const next = Math.max(0, Math.min(sbsPairRows.length - 1, position + direction * (page ? patchRows : 1)));
        selectSbsRow(sbsPairRows[next]!);
      } else if (diffFocused && !showSideBySide && numberedRows.length) {
        const position = Math.max(0, numberedRows.indexOf(lineIndex));
        const next = Math.max(0, Math.min(numberedRows.length - 1, position + direction * (page ? patchRows : 1)));
        selectLine(numberedRows[next]!);
      } else if (page || diffFocused) {
        const total = showSideBySide ? sideBySideRows.length : rows.length;
        setOffset(value => Math.max(0, Math.min(Math.max(0, total - patchRows), value + direction * (page ? patchRows : 1))));
      } else {
        const count = files.length;
        if (count) setFileIndex(value => (value + direction + count) % count);
      }
      return true;
    }
    if (key.ctrl || key.meta) return false;
    if (input === "g") {
      setMode(prev => prev === "session" ? "git" : "session");
      setDiffFocused(false);
      setFileIndex(0);
      selectedPath.current = undefined;
      setNotice(mode === "session" ? "Switched to Git diff (read-only)." : "Switched to Session diff.");
      return true;
    }
    if (input === "m" && queuedComments.length) {
      setCommentCursor(idx => Math.max(0, Math.min(idx, queuedComments.length - 1)));
      setManagingComments(true);
      return true;
    }
    if (showSideBySide && diffFocused && input === "o") { toggleSbsSide(); return true; }
    if (showSideBySide && diffFocused && input === "h") { toggleSbsSide("left"); return true; }
    if (showSideBySide && diffFocused && input === "l") { toggleSbsSide("right"); return true; }
    if (input === "C") { startComment(); return true; }
    if (input === "S" && queuedComments.length) { void sendQueuedComments(); return true; }
    if (input === "n" || input === "]") { jumpHunk(1); return true; }
    if (input === "p" || input === "[") { jumpHunk(-1); return true; }
    if (input === "s") {
      if (!canSideBySide) setNotice("Side-by-side diff requires a wider terminal.");
      else if (viewMode === "unified") {
        const targetRow = rows[lineIndex];
        const sbsIdx = targetRow ? sideBySideRows.findIndex(entry => entry.kind === "pair" && (entry.left === targetRow || entry.right === targetRow)) : -1;
        const resolvedIdx = Math.max(0, sbsIdx >= 0 ? sbsIdx : sbsPairRows[0] ?? 0);
        const entry = sideBySideRows[resolvedIdx];
        const nextSide: "left" | "right" = entry?.kind === "pair" && entry.left === targetRow ? "left" : "right";
        setViewMode("side-by-side");
        setSbsRowIndex(resolvedIdx);
        setSbsSide(nextSide);
        setOffset(Math.max(0, Math.min(Math.max(0, sideBySideRows.length - patchRows), resolvedIdx - Math.floor(patchRows / 2))));
      } else {
        const selected = activeSelection.row;
        const nextLine = selected ? rows.indexOf(selected) : -1;
        const resolvedLine = nextLine >= 0 ? nextLine : lineIndex;
        setViewMode("unified");
        setLineIndex(resolvedLine);
        setOffset(Math.max(0, Math.min(Math.max(0, rows.length - patchRows), resolvedLine - Math.floor(patchRows / 2))));
      }
      return true;
    }
    if (input === "y") { void copyCleanCode(); return true; }
    if (matchesKeybinding("manager.comment", input, key)) { startComment(); return true; }
    if (matchesKeybinding("manager.diffUndo", input, key)) { void change("undo"); return true; }
    if (matchesKeybinding("manager.diffAcceptAll", input, key)) {
      if (isGitMode) { void change("accepted", true); return true; }
      if (file && !locked()) setConfirmation("accepted");
      else void change("accepted");
      return true;
    }
    if (matchesKeybinding("manager.diffRejectAll", input, key)) {
      if (isGitMode) { void change("rejected", true); return true; }
      if (file && !locked()) setConfirmation("rejected");
      else void change("rejected");
      return true;
    }
    if (matchesKeybinding("manager.diffAccept", input, key)) { void change("accepted"); return true; }
    if (matchesKeybinding("manager.diffReject", input, key)) { void change("rejected"); return true; }
    return false;
  }, { scope: commenting ? "composer" : "manager", priority: 60 });

  const start = Math.max(0, Math.min(fileIndex - Math.floor(patchRows / 2), files.length - patchRows));
  const row = activeSelection.row;
  const halfCol = Math.max(8, Math.floor((detailWidth - 4) / 2));
  const sbsDigits = Math.max(2, digits);

  const summaryText = () => {
    if (!file) {
      if (mode === "git") {
        if (!gitState) return "Loading Git diff…";
        if (!gitState.isRepo) return "Not a Git repository.";
        return "Working tree matches HEAD.";
      }
      if (!record) return "Loading conversation changes…";
      return snapshotIds === "[]" && !active ? "No saved file edits. Run a new agent turn to record changes." : "No file changes in this conversation.";
    }
    const modeNote = mode === "git"
      ? ` · ${file.untracked ? "untracked" : file.staged && file.unstaged ? "staged+unstaged" : file.staged ? "staged" : "unstaged"} · read-only`
      : record?.overlapped
        ? " · overlapping conversations (attribution unavailable)"
        : file.accepted ? " · Accepted" : "";
    const pos = diffFocused && row
      ? ` · ${showSideBySide
        ? (activeSelection.side === "left" ? (row.oldLine !== undefined ? `old ${row.oldLine}` : "old") : (row.newLine !== undefined ? `new ${row.newLine}` : "new"))
        : `${row.oldLine === undefined ? "" : `old ${row.oldLine}`}${row.oldLine !== undefined && row.newLine !== undefined ? " / " : ""}${row.newLine === undefined ? "" : `new ${row.newLine}`}`}`
      : "";
    return (
      <>
        {fileIndex + 1}/{files.length} files · {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path} ·{" "}
        <Text color={statusColors[file.status]}>{file.status}</Text>
        {rows.length ? <> · <Text color={theme.success}>+{stats.added}</Text> <Text color={theme.error}>-{stats.removed}</Text></> : null}
        {hunks.length ? ` · Hunk ${activeHunkPosition}/${hunks.length}` : ""}
        {modeNote}
        {pos}
      </>
    );
  };

  const renderDiffPane = () => {
    const paneWidth = split ? detailWidth : Math.max(1, width - 2);
    if (patchLoading) {
      return (
        <Box flexDirection="column" width={paneWidth} flexShrink={0} paddingLeft={split ? 1 : 0}>
          <Text bold color={theme.muted}>Diff</Text>
          <Text color={theme.muted}>Loading diff…</Text>
        </Box>
      );
    }
    if (showSideBySide) {
      const firstSbsHunk = sbsHunks[0];
      const visibleSbsRows: Array<{ entry: (typeof sideBySideRows)[number]; absIdx: number }> = [];
      for (let absIdx = offset; absIdx < sideBySideRows.length && visibleSbsRows.length < patchRows; absIdx++) {
        const entry = sideBySideRows[absIdx]!;
        if (entry.kind === "hunk" && absIdx === firstSbsHunk) continue;
        visibleSbsRows.push({ entry, absIdx });
      }
      return (
        <Box flexDirection="column" width={paneWidth} flexShrink={0} paddingLeft={split ? 1 : 0} overflowY="hidden">
          <Text bold color={diffFocused ? theme.primary : theme.muted} wrap="truncate-end">
            Side-by-side · {file ? `Hunk ${activeHunkPosition || 0}/${hunks.length}` : ""}{diffFocused ? ` · ${activeSelection.side === "left" ? "old" : "new"}` : ""}
          </Text>
          {visibleSbsRows.map(({ entry, absIdx }) => {
            if (entry.kind === "hunk") {
              return (
                <Text key={absIdx} color={theme.dim} wrap="truncate-end">
                  {" ".repeat(halfCol)} │ ⋯
                </Text>
              );
            }
            if (entry.kind === "meta") {
              return (
                <Text key={absIdx} color={theme.muted} wrap="truncate-end">
                  {entry.text || " "}
                </Text>
              );
            }
            const leftSelected = diffFocused && absIdx === sbsRowIndex && activeSelection.side === "left";
            const rightSelected = diffFocused && absIdx === sbsRowIndex && activeSelection.side === "right";
            const leftComment = entry.left?.oldLine !== undefined && commentedLines.oldSet.has(entry.left.oldLine);
            const rightComment = entry.right?.newLine !== undefined && commentedLines.newSet.has(entry.right.newLine);
            const leftText = entry.left
              ? fitText(`${leftSelected ? "❯" : leftComment ? "○" : " "}${String(entry.left.oldLine ?? "").padStart(sbsDigits)} ${entry.left.text}`, halfCol)
              : "";
            const rightText = entry.right
              ? fitText(`${rightSelected ? "❯" : rightComment ? "○" : " "}${String(entry.right.newLine ?? "").padStart(sbsDigits)} ${entry.right.text}`, halfCol)
              : "";
            const leftBg = leftSelected ? theme.badgeBg : entry.left?.kind === "deletion" ? theme.diffRemoveBg : highlightedByRow ? theme.codeBg : undefined;
            const rightBg = rightSelected ? theme.badgeBg : entry.right?.kind === "addition" ? theme.diffAddBg : highlightedByRow ? theme.codeBg : undefined;
            const leftTokens = entry.left ? sbsHighlightMap?.get(entry.left) : undefined;
            const rightTokens = entry.right ? sbsHighlightMap?.get(entry.right) : undefined;
            return (
              <Text key={absIdx} wrap="truncate-end">
                <Text backgroundColor={leftBg} color={entry.left?.kind === "deletion" ? (leftTokens ? theme.diffRemove : theme.error) : leftSelected ? theme.primary : undefined}>
                  {leftTokens && entry.left && stringWidth(leftText) < halfCol
                    ? (
                      <>
                        {`${leftSelected ? "❯" : leftComment ? "○" : " "}${String(entry.left.oldLine ?? "").padStart(sbsDigits)} `}
                        {renderDiffCodeContent(entry.left, leftTokens, theme)}
                        {" ".repeat(Math.max(0, halfCol - stringWidth(`${leftSelected ? "❯" : leftComment ? "○" : " "}${String(entry.left.oldLine ?? "").padStart(sbsDigits)} ${entry.left.text.replace(/\t/g, "  ")}`)))}
                      </>
                    )
                    : padDisplay(leftText, halfCol)}
                </Text>
                <Text color={theme.border}> │ </Text>
                <Text backgroundColor={rightBg} color={entry.right?.kind === "addition" ? (rightTokens ? theme.diffAdd : theme.success) : rightSelected ? theme.primary : undefined}>
                  {rightTokens && entry.right && stringWidth(rightText) < halfCol
                    ? (
                      <>
                        {`${rightSelected ? "❯" : rightComment ? "○" : " "}${String(entry.right.newLine ?? "").padStart(sbsDigits)} `}
                        {renderDiffCodeContent(entry.right, rightTokens, theme)}
                      </>
                    )
                    : rightText}
                </Text>
              </Text>
            );
          })}
        </Box>
      );
    }
    const firstHunk = hunks[0];
    const visibleRows: Array<{ line: DiffRow; absIdx: number }> = [];
    for (let absIdx = offset; absIdx < rows.length && visibleRows.length < patchRows; absIdx++) {
      const line = rows[absIdx]!;
      if (line.kind === "hunk" && absIdx === firstHunk) continue;
      visibleRows.push({ line, absIdx });
    }
    return (
      <Box flexDirection="column" width={paneWidth} flexShrink={0} paddingLeft={split ? 1 : 0} overflowY="hidden">
        <Text bold color={diffFocused ? theme.primary : theme.muted}>  {"Old".padStart(digits)} {"New".padStart(digits)} │ Diff</Text>
        {visibleRows.map(({ line, absIdx }) => {
          if (line.kind === "hunk") {
            return (
              <Box key={absIdx} width={Math.max(1, paneWidth - (split ? 1 : 0))}>
                <Text color={theme.dim} wrap="truncate-end">
                  {" ".repeat(digits * 2 + 3)} │ ⋯
                </Text>
              </Box>
            );
          }
          const selected = diffFocused && absIdx === lineIndex;
          const hasComment = (line.oldLine !== undefined && commentedLines.oldSet.has(line.oldLine))
            || (line.newLine !== undefined && commentedLines.newSet.has(line.newLine));
          const tokens = highlightedByRow?.[absIdx];
          const rowBg = selected
            ? theme.badgeBg
            : line.kind === "addition"
              ? (tokens ? theme.diffAddBg : undefined)
              : line.kind === "deletion"
                ? (tokens ? theme.diffRemoveBg : undefined)
                : (tokens && line.kind === "context" ? theme.codeBg : undefined);
          return (
            <Box key={absIdx} width={Math.max(1, paneWidth - (split ? 1 : 0))} backgroundColor={rowBg}>
              <Text wrap="truncate-end">
                <Text color={selected ? theme.primary : hasComment ? theme.accent : theme.dim}>
                  {selected ? "❯" : hasComment ? "○" : " "} {String(line.oldLine ?? "").padStart(digits)} {String(line.newLine ?? "").padStart(digits)} │{" "}
                </Text>
                {renderDiffCodeContent(line, tokens, theme)}
              </Text>
            </Box>
          );
        })}
      </Box>
    );
  };

  const modeHint = mode === "git"
    ? `Git diff (read-only) · g session${queuedComments.length ? " · m comments · Shift+S send" : ""}`
    : record?.overlapped
      ? `Overlapping conversations · Accept/Reject/Undo disabled${queuedComments.length ? " · m comments · Shift+S send" : ""}`
      : locked()
        ? `Agent working · Accept/Reject/Undo disabled${queuedComments.length ? " · m comments · Shift+S send" : ""}`
        : `a accept · r reject · u undo · Shift+A/R all · g git${queuedComments.length ? " · m comments · Shift+S send" : ""}`;

  const keyHint = commenting
    ? "Enter batch comment · Esc cancel"
    : managingComments
      ? "↑/↓ select · Enter/e edit · d/Backspace remove · Shift+S send · Esc back"
      : pendingClose
        ? "S send & close · K keep & close · D discard & close · Esc cancel"
        : diffFocused
          ? (width < 92 ? "↑/↓ line · n/p · c · y · ← files · →/Esc chat" : showSideBySide ? "↑/↓ line · o/h/l side · n/p hunk · c/Enter comment · y copy · s unified · ← files · →/Esc chat" : "↑/↓ line · n/p hunk · c/Enter comment · y copy · s split · ← files · →/Esc chat")
          : (width < 84 ? "↑/↓ file · Enter/Tab diff · n/p · c · g · →/Esc chat" : "↑/↓ file · Enter/Tab diff · n/p hunk · c comment · y copy · s split · g mode · →/Esc chat");

  return (
    <Box flexDirection="column" paddingX={1} width={width} height={Math.max(8, height)} overflowY="hidden">
      <Box flexDirection="row" justifyContent="space-between" gap={1} width={Math.max(1, width - 2)}>
        <Box flexDirection="row" gap={1} flexShrink={1}>
          <Text bold color={theme.primary} wrap="truncate-end">Review</Text>
          <Text color={mode === "session" ? theme.primary : theme.muted} bold={mode === "session"}>{mode === "session" ? "[Session]" : "Session"}</Text>
          <Text color={mode === "git" ? theme.primary : theme.muted} bold={mode === "git"}>{mode === "git" ? "[Git]" : "Git"}</Text>
        </Box>
        <Box flexShrink={0} flexDirection="row" gap={1}>
          {queuedComments.length > 0 ? <StatusBadge label={`${queuedComments.length} queued`} tone="accent" /> : null}
          <Text color={theme.muted}>Esc Back</Text>
        </Box>
      </Box>
      <Text color={!isGitMode && record?.overlapped ? theme.warning : theme.muted} wrap="truncate-end">{summaryText()}</Text>
      <Box flexDirection="row" height={patchRows + 1} flexShrink={0}>
        {split || !diffFocused ? (
          <Box flexDirection="column" width={split ? sidebarWidth : Math.max(1, width - 2)} flexShrink={0} paddingRight={split ? 1 : 0} overflowY="hidden"
            borderStyle={split ? "single" : undefined} borderTop={false} borderBottom={false} borderLeft={false} borderColor={diffFocused ? theme.border : theme.primary}>
            <Text bold color={diffFocused ? theme.muted : theme.primary}>Files</Text>
            {files.slice(start, start + patchRows).map((entry, index) => {
              const absIdx = start + index;
              const selected = absIdx === fileIndex;
              const label = labels[absIdx] ?? entry.path;
              const count = commentCountsByPath.get(entry.path) ?? 0;
              const suffix = `${entry.accepted ? " ✓" : ""}${count ? ` (${count})` : ""}`;
              return (
                <Text key={entry.path} bold={selected} color={statusColors[entry.status]} backgroundColor={!diffFocused && selected ? theme.badgeBg : undefined} wrap="truncate-middle">
                  {selected ? "❯" : " "} {label}{suffix}
                </Text>
              );
            })}
          </Box>
        ) : null}
        {split || diffFocused ? renderDiffPane() : null}
      </Box>
      {commenting ? (
        <Box flexDirection="column" height={3}>
          <Text color={theme.accent} wrap="truncate-end">
            {commentTarget.editingId ? "Edit queued comment" : "Batch comment"} · {commentTarget.label.replace(/^Review comment for (?:conversation|git diff), /, "")}{commentTarget.snippet === undefined ? "" : ` · ${commentTarget.snippet}`}
          </Text>
          <Composer key={commentTarget.editingId ?? "new"} cursorRef={commentCursorRef} value={comment} onChange={setComment} onSubmit={text => { saveComment(text); }} history={[]} disabled={busy}
            shellMode={false} placeholder="Add review comment (batched until Shift+S)" onComplete={() => {}} width={width - 2} maxRows={2} />
        </Box>
      ) : null}
      {managingComments ? (
        <Box flexDirection="column" height={commentManagerRows} overflowY="hidden">
          <Text bold color={theme.accent}>Queued comments ({queuedComments.length})</Text>
          {queuedComments.slice(Math.max(0, commentCursor - (commentManagerRows - 2)), Math.max(0, commentCursor - (commentManagerRows - 2)) + commentManagerRows - 1).map((entry, idx) => {
            const absIdx = Math.max(0, commentCursor - (commentManagerRows - 2)) + idx;
            const selected = absIdx === commentCursor;
            const anchorStatus = file && entry.source === file.source && entry.path === file.path && rows.length
              ? validateCommentAnchor(entry, rows)
              : "valid";
            return (
              <Text key={entry.id} backgroundColor={selected ? theme.badgeBg : undefined} wrap="truncate-end">
                <Text color={selected ? theme.primary : theme.dim}>{selected ? "❯ " : "  "}</Text>
                {anchorStatus === "stale" ? <Text color={theme.warning}>[stale] </Text> : null}
                <Text color={theme.muted}>{entry.path ? `${entry.path}${entry.newLine !== undefined ? `:${entry.newLine}` : entry.oldLine !== undefined ? `:old ${entry.oldLine}` : ""}` : "General"} — </Text>
                <Text>{entry.text.replace(/\s+/g, " ")}</Text>
              </Text>
            );
          })}
        </Box>
      ) : null}
      {pendingClose ? (
        <Text color={theme.warning} wrap="truncate-end">{queuedComments.length} unsent review comment{queuedComments.length === 1 ? "" : "s"} · S send & close · K keep & close · D discard & close · Esc/C cancel</Text>
      ) : confirmation ? (
        <Text color={theme.warning}>{confirmation === "accepted" ? "Accept" : "Reject"} all {files.length} files in this conversation? Y confirm · N/Esc cancel</Text>
      ) : error ? (
        <Text color={theme.error} wrap="truncate-end">{error}</Text>
      ) : captureWarning ? (
        <Text color={theme.warning} wrap="truncate-end">{captureWarning}</Text>
      ) : (
        <Text color={theme.muted} wrap="truncate-end">{busy ? "Saving…" : notice || modeHint}</Text>
      )}
      <Text color={theme.muted} wrap="truncate-end">{keyHint}</Text>
    </Box>
  );
}
