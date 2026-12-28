import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import stringWidth from "string-width";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { StatusBadge } from "../ui/primitives/index.js";
import { FileEdits, fileTurnActive, type ConversationEdits, type ConversationFileEdit } from "../core/file-edits.js";
import { reviewFileHistory, undoFileReview } from "../core/file-history.js";
import { copyTextToClipboard, type ClipboardResult } from "../core/system/clipboard.js";
import type { PaceStore } from "../core/sessions.js";
import type { Session } from "../shared/types.js";
import { useTheme } from "../shared/colors.js";
import { Composer } from "./Composer.js";
import { cleanCodeFromDiffRows, diffStats, hunkRowIndexes, parseDiffRows, sideBySideHunkIndexes, toSideBySideRows, type DiffRow } from "./diff-rows.js";
export { parseDiffRows } from "./diff-rows.js";

type Decision = "accepted" | "rejected";
type CommentEntry = { label: string; snippet?: string; text: string };

function status(edit: ConversationFileEdit) {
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

export function FileDiffPanel({ store, session, width, height, onClose, onChange, isActive, onComment, onBusyChange, onCopy }: {
  store: PaceStore; session: Session; width: number; height: number;
  onClose: () => void; onChange: (session: Session) => void;
  isActive: () => boolean; onComment: (text: string) => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  onCopy?: (text: string) => Promise<ClipboardResult>;
}) {
  const theme = useTheme(session.kind);
  const statusColors = { Created: theme.success, Deleted: theme.error, Moved: theme.primary, Modified: theme.warning };
  const snapshotIds = JSON.stringify(session.turns.map(turn => turn.fileEdits).filter(id => id && id !== "none"));
  const [record, setRecord] = useState<ConversationEdits>();
  const [fileIndex, setFileIndex] = useState(0);
  const [loadedPatch, setLoadedPatch] = useState<{ key: string; rows: DiffRow[] }>();
  const [offset, setOffset] = useState(0);
  const [lineIndex, setLineIndex] = useState(0);
  const [diffFocused, setDiffFocused] = useState(false);
  const [viewMode, setViewMode] = useState<"unified" | "side-by-side">("unified");
  const [sbsRowIndex, setSbsRowIndex] = useState(0);
  const [sbsSide, setSbsSide] = useState<"left" | "right">("right");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Decision>();
  const [pendingClose, setPendingClose] = useState(false);
  const [commentTarget, setCommentTarget] = useState<{ label: string; snippet?: string; queueMode?: boolean }>();
  const [queuedComments, setQueuedComments] = useState<CommentEntry[]>([]);
  const commenting = !!commentTarget;
  const [comment, setComment] = useState("");
  const [notice, setNotice] = useState("");
  const changing = useRef(false);
  const selectedPath = useRef<string | undefined>(undefined);
  const edits = useMemo(() => new FileEdits(store, session), [store, session.projectPath, session.id]);
  const file = record?.changes[fileIndex];
  selectedPath.current = file?.path;
  const patchKey = JSON.stringify(file && [file.path, file.previousPath, file.before, file.after]) ?? "";
  const rows = loadedPatch?.key === patchKey ? loadedPatch.rows : [];
  const stats = useMemo(() => diffStats(rows), [rows]);
  const hunks = useMemo(() => hunkRowIndexes(rows), [rows]);
  const sideBySideRows = useMemo(() => toSideBySideRows(rows), [rows]);
  const sbsHunks = useMemo(() => sideBySideHunkIndexes(sideBySideRows), [sideBySideRows]);
  const sbsPairRows = useMemo(() => sideBySideRows.flatMap((entry, index) => entry.kind === "pair" && (entry.left || entry.right) ? [index] : []), [sideBySideRows]);
  const numberedRows = useMemo(() => rows.flatMap((row, index) => row.oldLine !== undefined || row.newLine !== undefined ? [index] : []), [rows]);
  const digits = Math.max(3, String(rows.reduce((max, row) => Math.max(max, row.oldLine ?? 0, row.newLine ?? 0), 0)).length);
  const patchRows = Math.max(1, height - 10 - (commenting ? 3 : 0));
  const split = width >= 50;
  const sidebarWidth = split ? Math.max(1, Math.floor((width - 2) * 0.18)) : 0;
  const detailWidth = Math.max(1, width - 2 - sidebarWidth);
  const canSideBySide = detailWidth >= 72;
  const showSideBySide = viewMode === "side-by-side" && canSideBySide;
  const active = isActive() || fileTurnActive(session.projectPath);
  const locked = () => isActive() || fileTurnActive(session.projectPath) || !!record?.overlapped;
  const captureWarning = record && !record.changes.length && snapshotIds === "[]" && !active
    ? session.turns.flatMap(turn => turn.systemMessages ?? []).filter(message => message.startsWith("File undo unavailable:")).at(-1)
    : undefined;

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
    setError(undefined); setConfirmation(undefined);
  }, [edits, snapshotIds, revision]);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const value = await edits.conversation(session);
        if (current) {
          setRecord(previous => JSON.stringify(previous) === JSON.stringify(value) ? previous : value);
          const selectedIndex = value.changes.findIndex(edit => edit.path === selectedPath.current);
          setFileIndex(index => selectedIndex >= 0 ? selectedIndex : Math.max(0, Math.min(index, value.changes.length - 1)));
        }
      } catch (error) { if (current) setError(String(error)); }
      finally { if (current && active) timer = setTimeout(() => { void refresh(); }, 2000); }
    };
    void refresh();
    return () => { current = false; clearTimeout(timer); };
  }, [edits, snapshotIds, revision, active]);
  useEffect(() => {
    let current = true;
    setOffset(0);
    if (file) void edits.diff(file).then(value => {
      if (!current) return;
      const nextRows = parseDiffRows(value);
      setLoadedPatch({ key: patchKey, rows: nextRows });
      const changed = nextRows.findIndex(item => item.kind === "addition" || item.kind === "deletion");
      const initialLine = Math.max(0, changed >= 0 ? changed : nextRows.findIndex(item => item.oldLine !== undefined || item.newLine !== undefined));
      setLineIndex(initialLine);
      const sbs = toSideBySideRows(nextRows);
      const targetRow = nextRows[initialLine];
      const sbsIdx = targetRow ? sbs.findIndex(entry => entry.kind === "pair" && (entry.left === targetRow || entry.right === targetRow)) : -1;
      setSbsRowIndex(Math.max(0, sbsIdx >= 0 ? sbsIdx : sbs.findIndex(entry => entry.kind === "pair")));
      setSbsSide(sbsIdx >= 0 && sbs[sbsIdx]?.left === targetRow ? "left" : "right");
    }).catch(error => { if (current) setError(String(error)); });
    return () => { current = false; };
  }, [edits, patchKey]);

  const change = async (decision: Decision | "undo", wholeConversation = false) => {
    if (changing.current) return;
    if (locked()) { setError(record?.overlapped ? "Overlapping conversations: browsing and comments only." : "Wait for running work in this project before reviewing files."); setConfirmation(undefined); return; }
    if (decision === "undo" ? !session.lastFileReview : !file) return;
    changing.current = true; setBusy(true); onBusyChange?.(true); setError(undefined); setConfirmation(undefined);
    try {
      if (decision === "undo") await undoFileReview(store, session);
      else await reviewFileHistory(store, session, decision, wholeConversation ? undefined : file!.path);
      onChange(session);
      setDiffFocused(false);
      setNotice(decision === "undo" ? "Last review decision undone." : `${wholeConversation ? "Conversation changes" : file!.path} ${decision}.`);
      setRevision(value => value + 1);
    } catch (error) { setError(String(error)); }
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
          setNotice(text === "" ? `Copied empty line${sideLabel}.` : `Copied selected diff line${sideLabel} without gutters.`);
        } else {
          setNotice("Copied diff hunk lines (new/context) without gutters.");
        }
      } else {
        setError(result.reason ?? "Clipboard unavailable.");
      }
    } catch (err) {
      setError(`Could not copy code: ${String(err)}`);
    }
  };
  const startComment = (queueMode = false) => {
    setError(undefined);
    if (file && loadedPatch?.key !== patchKey) { setNotice("Wait for the diff to load."); return; }
    if (file && numberedRows.length && !diffFocused) {
      focusDiff(); setNotice("Select a line with ↑/↓, then c or Enter to comment."); return;
    }
    const selected = diffFocused ? activeSelection.row : undefined;
    const numbered = selected && (selected.oldLine !== undefined || selected.newLine !== undefined);
    const includeOld = numbered && selected.oldLine !== undefined && (!showSideBySide || activeSelection.side === "left");
    const includeNew = numbered && selected.newLine !== undefined && (!showSideBySide || activeSelection.side === "right");
    const label = file ? `Review comment for conversation, file ${file.path}${file.previousPath ? `, moved from ${file.previousPath}` : ""}${includeOld ? `, old line ${selected.oldLine}` : ""}${includeNew ? `, new line ${selected.newLine}` : ""}` : "Review comment";
    setCommentTarget({ label, snippet: numbered ? selected.text : undefined, queueMode });
    setError(undefined);
  };
  const formatCommentEntry = (entry: CommentEntry) =>
    `${entry.label}:\n${entry.snippet === undefined ? "" : `Code: ${entry.snippet}\n\n`}${entry.text}`;
  const sendComment = async (text: string) => {
    if (changing.current || !text.trim() || !commentTarget) return;
    const trimmed = text.trim();
    if (commentTarget.queueMode) {
      setQueuedComments(prev => [...prev, { label: commentTarget.label, snippet: commentTarget.snippet, text: trimmed }]);
      setComment("");
      setCommentTarget(undefined);
      setNotice(`Queued comment (${queuedComments.length + 1} total). Press Shift+S to send all.`);
      return;
    }
    changing.current = true; setBusy(true); setError(undefined);
    try {
      await onComment(formatCommentEntry({ label: commentTarget.label, snippet: commentTarget.snippet, text: trimmed }));
      setComment(""); setCommentTarget(undefined); setNotice("Comment sent to the agent.");
    } catch (error) { setError(String(error)); }
    finally { changing.current = false; setBusy(false); }
  };
  const sendQueuedComments = async (): Promise<boolean> => {
    if (changing.current || !queuedComments.length) return false;
    changing.current = true; setBusy(true); setError(undefined);
    try {
      const payload = queuedComments.length === 1
        ? formatCommentEntry(queuedComments[0]!)
        : queuedComments.map((entry, idx) => `${idx + 1}. ${formatCommentEntry(entry)}`).join("\n\n");
      await onComment(payload);
      setQueuedComments([]);
      setNotice(`Sent ${queuedComments.length} review comment${queuedComments.length === 1 ? "" : "s"}.`);
      return true;
    } catch (error) { setError(String(error)); return false; }
    finally { changing.current = false; setBusy(false); }
  };
  const requestClose = () => {
    if (queuedComments.length > 0) {
      setConfirmation(undefined);
      setPendingClose(true);
      return;
    }
    onClose();
  };
  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (changing.current) return false;
    if (commenting) {
      if (key.escape) { setCommentTarget(undefined); return true; }
      return false;
    }
    if (pendingClose) {
      const lower = input.toLowerCase();
      if (key.escape || lower === "c" || lower === "n") {
        setPendingClose(false);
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
    if (diffFocused && key.return) { startComment(false); return true; }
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
        const count = record?.changes.length ?? 0;
        if (count) setFileIndex(value => (value + direction + count) % count);
      }
      return true;
    }
    if (key.ctrl || key.meta) return false;
    if (showSideBySide && diffFocused && input === "o") { toggleSbsSide(); return true; }
    if (showSideBySide && diffFocused && input === "h") { toggleSbsSide("left"); return true; }
    if (showSideBySide && diffFocused && input === "l") { toggleSbsSide("right"); return true; }
    if (input === "C") { startComment(true); return true; }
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
    if (matchesKeybinding("manager.comment", input, key)) { startComment(false); return true; }
    if (matchesKeybinding("manager.diffUndo", input, key)) { void change("undo"); return true; }
    if (matchesKeybinding("manager.diffAcceptAll", input, key)) {
      if (file && !locked()) setConfirmation("accepted");
      else void change("accepted");
      return true;
    }
    if (matchesKeybinding("manager.diffRejectAll", input, key)) {
      if (file && !locked()) setConfirmation("rejected");
      else void change("rejected");
      return true;
    }
    if (matchesKeybinding("manager.diffAccept", input, key)) { void change("accepted"); return true; }
    if (matchesKeybinding("manager.diffReject", input, key)) { void change("rejected"); return true; }
    return false;
  }, { scope: commenting ? "composer" : "manager", priority: 60 });

  const start = Math.max(0, Math.min(fileIndex - Math.floor(patchRows / 2), (record?.changes.length ?? 0) - patchRows));
  const row = activeSelection.row;
  const halfCol = Math.max(8, Math.floor((detailWidth - 4) / 2));
  const sbsDigits = Math.max(2, digits);

  const renderDiffPane = () => {
    const paneWidth = split ? detailWidth : Math.max(1, width - 2);
    if (showSideBySide) {
      return (
        <Box flexDirection="column" width={paneWidth} flexShrink={0} paddingLeft={split ? 1 : 0} overflowY="hidden">
          <Text bold color={diffFocused ? theme.primary : theme.muted} wrap="truncate-end">
            Side-by-side Diff · {file ? `Hunk ${activeHunkPosition || 0}/${hunks.length}` : ""}{diffFocused ? ` · ${activeSelection.side === "left" ? "old side" : "new side"}` : ""}
          </Text>
          {sideBySideRows.slice(offset, offset + patchRows).map((entry, idx) => {
            const absIdx = offset + idx;
            if (entry.kind === "hunk" || entry.kind === "meta") {
              return (
                <Text key={absIdx} color={entry.kind === "hunk" ? theme.accent : theme.muted} wrap="truncate-end">
                  {entry.text || " "}
                </Text>
              );
            }
            const leftSelected = diffFocused && absIdx === sbsRowIndex && activeSelection.side === "left";
            const rightSelected = diffFocused && absIdx === sbsRowIndex && activeSelection.side === "right";
            const leftText = entry.left
              ? fitText(`${leftSelected ? "❯" : " "}${String(entry.left.oldLine ?? "").padStart(sbsDigits)} ${entry.left.text}`, halfCol)
              : "";
            const rightText = entry.right
              ? fitText(`${rightSelected ? "❯" : " "}${String(entry.right.newLine ?? "").padStart(sbsDigits)} ${entry.right.text}`, halfCol)
              : "";
            return (
              <Text key={absIdx} wrap="truncate-end">
                <Text backgroundColor={leftSelected ? theme.badgeBg : undefined} color={entry.left?.kind === "deletion" ? theme.error : leftSelected ? theme.primary : undefined}>{padDisplay(leftText, halfCol)}</Text>
                <Text color={theme.border}> │ </Text>
                <Text backgroundColor={rightSelected ? theme.badgeBg : undefined} color={entry.right?.kind === "addition" ? theme.success : rightSelected ? theme.primary : undefined}>{rightText}</Text>
              </Text>
            );
          })}
        </Box>
      );
    }
    return (
      <Box flexDirection="column" width={paneWidth} flexShrink={0} paddingLeft={split ? 1 : 0} overflowY="hidden">
        <Text bold color={diffFocused ? theme.primary : theme.muted}>  {"Old".padStart(digits)} {"New".padStart(digits)} │ Diff</Text>
        {rows.slice(offset, offset + patchRows).map((line, index) => {
          const selected = diffFocused && offset + index === lineIndex;
          return <Text key={offset + index} backgroundColor={selected ? theme.badgeBg : undefined} wrap="truncate-end">
            <Text color={selected ? theme.primary : theme.dim}>{selected ? "❯" : " "} {String(line.oldLine ?? "").padStart(digits)} {String(line.newLine ?? "").padStart(digits)} │ </Text>
            <Text color={line.kind === "addition" ? theme.success : line.kind === "deletion" ? theme.error : line.kind === "hunk" ? theme.accent : line.kind === "meta" ? theme.muted : undefined}>{line.text || " "}</Text>
          </Text>;
        })}
      </Box>
    );
  };

  return <Box flexDirection="column" paddingX={1} width={width} height={Math.max(8, height)} overflowY="hidden">
    <Box flexDirection="row" justifyContent="space-between" gap={1} width={Math.max(1, width - 2)}>
      <Text bold color={theme.primary} wrap="truncate-end">File review · Conversation changes</Text>
      <Box flexShrink={0} flexDirection="row">
        {queuedComments.length > 0 ? <><StatusBadge label={`${queuedComments.length} queued`} tone="accent" /><Text>{"  "}</Text></> : null}
        <Text color={theme.muted}>Esc Back</Text>
      </Box>
    </Box>
    <Text color={record?.overlapped ? theme.warning : theme.muted} wrap="truncate-end">{!record ? "Loading conversation changes…" : record.overlapped ? "Workspace changes · overlapping conversations; attribution unavailable." : record.changes.length ? "All file changes in this conversation so far." : snapshotIds === "[]" && !active ? "No saved file edits. Run a new agent turn to record changes." : "No file changes in this conversation."}</Text>
    <Text color={theme.muted} wrap="truncate-end">{file ? <>{fileIndex + 1}/{record!.changes.length} files · {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path} · <Text color={statusColors[status(file)]}>{status(file)}</Text>{rows.length ? <> · <Text color={theme.success}>+{stats.added}</Text> <Text color={theme.error}>-{stats.removed}</Text></> : null}{hunks.length ? ` · Hunk ${activeHunkPosition}/${hunks.length}` : ""}{diffFocused && row ? ` · ${showSideBySide ? (activeSelection.side === "left" ? (row.oldLine !== undefined ? `old ${row.oldLine}` : "old") : (row.newLine !== undefined ? `new ${row.newLine}` : "new")) : `${row.oldLine === undefined ? "" : `old ${row.oldLine}`}${row.oldLine !== undefined && row.newLine !== undefined ? " / " : ""}${row.newLine === undefined ? "" : `new ${row.newLine}`}`}` : ""}</> : !record && !error ? "Loading…" : " "}</Text>
    <Box flexDirection="row" height={patchRows + 1} flexShrink={0}>
      {split || !diffFocused ? (
        <Box flexDirection="column" width={split ? sidebarWidth : Math.max(1, width - 2)} flexShrink={0} paddingRight={split ? 1 : 0} overflowY="hidden"
          borderStyle={split ? "single" : undefined} borderTop={false} borderBottom={false} borderLeft={false} borderColor={diffFocused ? theme.border : theme.primary}>
          <Text bold color={diffFocused ? theme.muted : theme.primary}>Files</Text>
          {record?.changes.slice(start, start + patchRows).map((edit, index) => <Text key={edit.path} bold={start + index === fileIndex}
            color={statusColors[status(edit)]} backgroundColor={!diffFocused && start + index === fileIndex ? theme.badgeBg : undefined} wrap="truncate-middle">
            {start + index === fileIndex ? "❯" : " "} {edit.path}
          </Text>)}
        </Box>
      ) : null}
      {split || diffFocused ? renderDiffPane() : null}
    </Box>
    {commenting ? <Box flexDirection="column" height={3}>
      <Text color={theme.accent} wrap="truncate-end">{commentTarget.queueMode ? "Queue comment" : "Comment to agent"} · {commentTarget.label.replace("Review comment for conversation, ", "")}{commentTarget.snippet === undefined ? "" : ` · ${commentTarget.snippet}`}</Text>
      <Composer value={comment} onChange={setComment} onSubmit={text => { void sendComment(text); }} history={[]} disabled={busy}
        shellMode={false} placeholder={commentTarget.queueMode ? "Queue comment on this line" : "Comment on this line"} onComplete={() => {}} width={width - 2} maxRows={2} />
    </Box> : null}
    {pendingClose ? <Text color={theme.warning} wrap="truncate-end">{queuedComments.length} unsent review comment{queuedComments.length === 1 ? "" : "s"} · S send & close · D discard & close · Esc/C cancel</Text>
      : confirmation ? <Text color={theme.warning}>{confirmation === "accepted" ? "Accept" : "Reject"} all {record?.changes.length} files in this conversation? Y confirm · N/Esc cancel</Text>
      : error ? <Text color={theme.error} wrap="truncate-end">{error}</Text> : captureWarning ? <Text color={theme.warning} wrap="truncate-end">{captureWarning}</Text> : <Text color={theme.muted} wrap="truncate-end">{busy ? "Saving…" : notice || " "}</Text>}
    <Text color={theme.muted} wrap="truncate-end">{commenting ? "Enter send · Esc back · Shift+Enter newline" : pendingClose ? "Choose S to send, D to discard, or Esc to keep reviewing" : record?.overlapped ? `Overlapping conversations · Accept/Reject/Undo disabled${queuedComments.length ? " · Shift+S send queued" : ""}` : locked() ? `Agent working · Accept/Reject/Undo disabled${queuedComments.length ? " · Shift+S send queued" : ""}` : `a accept file · r reject file · u undo · Shift+A/R all${queuedComments.length ? " · Shift+S send queued" : ""}`}</Text>
    <Text color={theme.muted} wrap="truncate-end">{
      diffFocused
        ? (width < 92 ? "↑/↓ line · n/p · c · y · ← files · →/Esc chat" : showSideBySide ? "↑/↓ line · o/h/l side · n/p hunk · c/Enter comment · C queue · y copy · s unified · ← files · →/Esc chat" : "↑/↓ line · n/p hunk · c/Enter comment · C queue · y copy · s split · ← files · Tab switch · →/Esc chat")
        : (width < 84 ? "↑/↓ file · Enter/Tab diff · n/p · c · y · →/Esc chat" : "↑/↓ file · Enter/Tab diff · n/p hunk · c comment · y copy · s split · →/Esc chat")
    }</Text>
    <Text wrap="truncate-end"><Text color={statusColors.Created}>Created</Text> · <Text color={statusColors.Deleted}>Deleted</Text> · <Text color={statusColors.Moved}>Moved</Text> · <Text color={statusColors.Modified}>Modified</Text><Text color={theme.muted}> · PgUp/PgDn scroll</Text></Text>
  </Box>;
}
