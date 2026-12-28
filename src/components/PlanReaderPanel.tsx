import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { StatusBadge } from "../ui/primitives/index.js";
import { copyTextToClipboard, type ClipboardResult } from "../core/system/clipboard.js";
import { useTheme, type ThemePalette } from "../shared/colors.js";
import type { SessionKind } from "../shared/types.js";
import { Composer } from "./Composer.js";
import {
  formatPlanComment,
  parsePlanDocument,
  type FileChangeAction,
  type PlanCalloutKind,
  type PlanRow,
} from "./plan-rows.js";

function accentColor(theme: ThemePalette, accent?: PlanCalloutKind): string | undefined {
  if (!accent) return undefined;
  if (accent === "review" || accent === "important") return theme.primary;
  if (accent === "caution") return theme.error;
  if (accent === "warning" || accent === "decision") return theme.warning;
  if (accent === "tip") return theme.success;
  return theme.accent;
}

function actionColor(theme: ThemePalette, action?: FileChangeAction): string | undefined {
  if (action === "NEW") return theme.success;
  if (action === "DELETE") return theme.error;
  return theme.primary;
}

export function PlanReaderPanel({
  filePath, fallbackContent, sessionKind, active = false, width, height,
  onClose, onComment, onExecute, onVerify, onOpenExternal, onCopy,
}: {
  filePath?: string;
  fallbackContent?: string;
  sessionKind?: SessionKind;
  active?: boolean;
  width: number;
  height: number;
  onClose: () => void;
  onComment: (text: string) => Promise<void>;
  onExecute: () => void;
  onVerify: () => void;
  onOpenExternal?: (path: string) => Promise<void>;
  onCopy?: (text: string) => Promise<ClipboardResult>;
}) {
  const theme = useTheme(sessionKind);
  const [content, setContent] = useState<string | undefined>(fallbackContent);
  const [missingFile, setMissingFile] = useState(false);
  const [readIssue, setReadIssue] = useState<"missing" | "error">();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [sectionIndex, setSectionIndex] = useState(0);
  const [rowIndex, setRowIndex] = useState(0);
  const [offset, setOffset] = useState(0);
  const [bodyFocused, setBodyFocused] = useState(false);
  const [commentTarget, setCommentTarget] = useState<{ section: string; quote: string }>();
  const [comment, setComment] = useState("");
  const sending = useRef(false);

  const commenting = !!commentTarget;
  const sidebarWidth = width >= 64 ? Math.max(18, Math.min(30, Math.floor((width - 2) * 0.24))) : 0;
  const bodyColWidth = Math.max(20, width - 2 - sidebarWidth - (sidebarWidth ? 3 : 2));
  const bodyRows = Math.max(1, height - 7 - (commenting ? 3 : 0));

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (!filePath) {
        if (current) setContent(fallbackContent);
        return;
      }
      try {
        const text = await readFile(filePath, "utf8");
        if (current) {
          setContent(previous => (previous === text ? previous : text));
          setMissingFile(false);
          setReadIssue(undefined);
          setError(undefined);
        }
      } catch (err) {
        if (current) {
          const isMissing = (err as NodeJS.ErrnoException).code === "ENOENT";
          if (fallbackContent) {
            setContent(fallbackContent);
            setMissingFile(true);
            setReadIssue(isMissing ? "missing" : "error");
            setError(isMissing ? undefined : `Could not refresh plan: ${String(err)}`);
          } else {
            setMissingFile(isMissing);
            setReadIssue(isMissing ? "missing" : "error");
            setError(isMissing ? "Plan file missing on disk." : `Could not read plan: ${String(err)}`);
          }
        }
      } finally {
        if (current && active) timer = setTimeout(() => { void load(); }, 2000);
      }
    };
    void load();
    return () => { current = false; clearTimeout(timer); };
  }, [filePath, fallbackContent, active]);

  const parsed = useMemo(() => parsePlanDocument(content ?? "", bodyColWidth), [content, bodyColWidth]);
  const selectableRows = useMemo(
    () => parsed.rows.flatMap((row, index) => (row.kind !== "blank" && row.kind !== "rule" ? [index] : [])),
    [parsed.rows],
  );
  const taskCounts = useMemo(() => {
    const tasks = parsed.rows.filter(row => row.kind === "task" && !row.continuation);
    return { done: tasks.filter(row => row.checked).length, total: tasks.length };
  }, [parsed.rows]);
  const effectiveBodyFocused = bodyFocused || sidebarWidth === 0 || !parsed.sections.length;

  useEffect(() => {
    if (content !== undefined && (!parsed.sections.length || sidebarWidth === 0)) setBodyFocused(true);
    setSectionIndex(index => Math.max(0, Math.min(index, Math.max(0, parsed.sections.length - 1))));
    setRowIndex(index => Math.max(0, Math.min(index, Math.max(0, parsed.rows.length - 1))));
    setOffset(value => Math.max(0, Math.min(value, Math.max(0, parsed.rows.length - bodyRows))));
  }, [content, parsed.rows.length, parsed.sections.length, bodyRows, sidebarWidth]);

  const syncSectionForRow = (index: number) => {
    let activeSection = 0;
    for (let i = 0; i < parsed.sections.length; i++) {
      if (parsed.sections[i]!.rowIndex <= index) activeSection = i;
      else break;
    }
    setSectionIndex(activeSection);
  };

  const selectRow = (index: number) => {
    const clamped = Math.max(0, Math.min(parsed.rows.length - 1, index));
    setRowIndex(clamped);
    syncSectionForRow(clamped);
    setOffset(value => (clamped < value ? clamped : clamped >= value + bodyRows ? Math.max(0, clamped - bodyRows + 1) : value));
  };

  const jumpToSection = (index: number) => {
    if (!parsed.sections.length) return;
    const clamped = (index + parsed.sections.length) % parsed.sections.length;
    setSectionIndex(clamped);
    const targetRow = parsed.sections[clamped]!.rowIndex;
    setRowIndex(targetRow);
    setOffset(Math.max(0, Math.min(Math.max(0, parsed.rows.length - bodyRows), targetRow)));
  };

  const focusBody = () => {
    if (!parsed.rows.length) return;
    setBodyFocused(true);
    const visible = rowIndex >= offset && rowIndex < offset + bodyRows && parsed.rows[rowIndex]?.kind !== "blank"
      ? rowIndex
      : selectableRows.find(index => index >= offset) ?? selectableRows.at(-1) ?? 0;
    selectRow(visible);
  };

  const startComment = () => {
    setError(undefined);
    if (!parsed.rows.length) return;
    if (!effectiveBodyFocused && sidebarWidth > 0) {
      focusBody();
      setNotice("Select a line with ↑/↓, then press c or Enter to comment.");
      return;
    }
    const row = parsed.rows[rowIndex];
    const quote = row?.quote?.trim();
    if (!row || !quote) {
      setNotice("Move to a content line to add a comment.");
      return;
    }
    setCommentTarget({ section: row.section, quote });
  };

  const sendComment = async (text: string) => {
    if (sending.current || !text.trim() || !commentTarget) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const label = filePath ? basename(filePath) : undefined;
      await onComment(formatPlanComment(commentTarget.section, commentTarget.quote, text, label));
      setComment("");
      setCommentTarget(undefined);
      setNotice("Revision comment sent to agent.");
    } catch (err) {
      setError(String(err));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const copySelection = async () => {
    const text = effectiveBodyFocused && parsed.rows[rowIndex]?.quote?.trim()
      ? parsed.rows[rowIndex]!.quote!.trim()
      : (content ?? "").trim();
    if (!text) { setNotice("Nothing to copy."); return; }
    try {
      const result = await (onCopy ? onCopy(text) : copyTextToClipboard(text));
      if (result.ok) setNotice(effectiveBodyFocused ? "Copied selected line." : "Copied plan Markdown.");
      else setError(result.reason ?? "Clipboard unavailable.");
    } catch (err) {
      setError(`Could not copy plan: ${String(err)}`);
    }
  };

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (sending.current) return false;
    if (commenting) {
      if (key.escape) { setCommentTarget(undefined); return true; }
      return false;
    }
    if (key.rightArrow || matchesKeybinding("manager.close", input, key)) {
      onClose();
      return true;
    }
    if (effectiveBodyFocused && sidebarWidth > 0 && parsed.sections.length > 0 && (key.leftArrow || key.tab)) {
      setBodyFocused(false);
      return true;
    }
    if (!effectiveBodyFocused && sidebarWidth > 0 && parsed.sections.length > 0 && key.tab) {
      focusBody();
      return true;
    }
    if (!effectiveBodyFocused && (key.return || input === " ")) {
      focusBody();
      return true;
    }
    if (effectiveBodyFocused && key.return) {
      startComment();
      return true;
    }
    if (key.upArrow || key.downArrow || key.pageDown || key.pageUp || (effectiveBodyFocused && input === " ")) {
      const page = key.pageDown || key.pageUp || input === " ";
      const direction = key.upArrow || key.pageUp ? -1 : 1;
      if (effectiveBodyFocused && selectableRows.length) {
        const position = Math.max(0, selectableRows.indexOf(rowIndex));
        const step = page ? Math.max(1, bodyRows - 1) : 1;
        const next = Math.max(0, Math.min(selectableRows.length - 1, position + direction * step));
        selectRow(selectableRows[next]!);
      } else if (page || !parsed.sections.length) {
        setOffset(value => Math.max(0, Math.min(Math.max(0, parsed.rows.length - bodyRows), value + direction * Math.max(1, bodyRows - 1))));
      } else {
        jumpToSection(sectionIndex + direction);
      }
      return true;
    }
    if (key.ctrl || key.meta) return false;
    if (matchesKeybinding("manager.comment", input, key)) { startComment(); return true; }
    if (input === "y") { void copySelection(); return true; }
    if (matchesKeybinding("manager.planExecute", input, key)) {
      if (missingFile && !content) { setError("Cannot execute: plan file is missing on disk."); return true; }
      onClose(); onExecute(); return true;
    }
    if (matchesKeybinding("manager.planVerify", input, key)) {
      if (missingFile && !content) { setError("Cannot verify: plan file is missing on disk."); return true; }
      onClose(); onVerify(); return true;
    }
    if (input.toLowerCase() === "o" && filePath && onOpenExternal && !(readIssue === "missing" && !content)) {
      void onOpenExternal(filePath)
        .then(() => setNotice(`Opened ${basename(filePath)} externally.`))
        .catch(err => setError(`Could not open externally: ${String(err)}`));
      return true;
    }
    return false;
  }, { scope: commenting ? "composer" : "manager", priority: 60 });

  const renderRow = (row: PlanRow, index: number) => {
    const selected = effectiveBodyFocused && index === rowIndex;
    const marker = selected ? "❯ " : "  ";
    const bg = selected ? theme.badgeBg : undefined;

    if (row.kind === "blank") return <Text key={index}> </Text>;
    if (row.kind === "rule") {
      return <Text key={index} color={theme.dim} wrap="truncate-end">  {"─".repeat(Math.max(4, Math.min(48, bodyColWidth)))}</Text>;
    }
    if (row.kind === "code-fence") {
      return <Text key={index} backgroundColor={bg} color={theme.dim} wrap="truncate-end">{marker}── {row.text} ──</Text>;
    }
    if (row.kind === "file-change") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text bold color={actionColor(theme, row.action)}>[{row.action}]</Text>
          <Text bold> {row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "h1" || row.kind === "h2") {
      const headingColor = accentColor(theme, row.accent) ?? theme.primary;
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text bold color={headingColor}>{row.kind === "h1" ? `◈ ${row.text}` : row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "h3" || row.kind === "h4") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text bold color={row.kind === "h3" ? theme.secondary : theme.accent}>{row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "callout-label") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text bold color={accentColor(theme, row.accent)}>▎ {row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "callout") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text color={accentColor(theme, row.accent)}>{row.prefix}</Text>
          <Text>{row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "task") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text color={row.checked ? theme.success : theme.primary}>{row.prefix}</Text>
          <Text color={row.checked ? theme.muted : undefined}>{row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "code") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text color={theme.muted}>  {row.text}</Text>
        </Text>
      );
    }
    if (row.kind === "quote") {
      return (
        <Text key={index} backgroundColor={bg} wrap="truncate-end">
          <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
          <Text color={theme.dim}>{row.prefix}</Text>
          <Text color={theme.muted}>{row.text}</Text>
        </Text>
      );
    }
    return (
      <Text key={index} backgroundColor={bg} wrap="truncate-end">
        <Text color={selected ? theme.primary : theme.dim}>{marker}</Text>
        {row.prefix ? <Text color={theme.primary}>{row.prefix}</Text> : null}
        <Text>{row.text}</Text>
      </Text>
    );
  };

  const tocStart = Math.max(0, Math.min(sectionIndex - Math.floor(bodyRows / 2), Math.max(0, parsed.sections.length - bodyRows)));
  const fileLabel = filePath ? basename(filePath) : "Unsaved plan";
  const lineCount = content ? content.split("\n").length : 0;
  const scrollStatus = parsed.rows.length > bodyRows
    ? ` · ${offset + 1}–${Math.min(parsed.rows.length, offset + bodyRows)}/${parsed.rows.length}`
    : "";

  return (
    <Box flexDirection="column" paddingX={1} width={width} height={Math.max(8, height)} overflowY="hidden">
      <Box flexDirection="row" justifyContent="space-between" gap={1} width={Math.max(1, width - 2)}>
        <Text bold color={theme.primary} wrap="truncate-end">◈ Plan reader · {parsed.title}</Text>
        <Box flexShrink={0} flexDirection="row">
          {readIssue && content ? <><StatusBadge label="snapshot" tone="warning" /><Text>{"  "}</Text></> : null}
          {active ? <><StatusBadge label="live" tone="success" /><Text>{"  "}</Text></> : null}
          <Text color={theme.muted}>Esc Back</Text>
        </Box>
      </Box>
      <Text color={theme.muted} wrap="truncate-end">
        {width < 60
          ? `${fileLabel}${taskCounts.total > 0 ? ` · ${taskCounts.done}/${taskCounts.total} tasks` : ` · ${lineCount}L`}${readIssue === "missing" && content ? " · missing" : readIssue === "error" && content ? " · read err" : ""}${scrollStatus}`
          : `${fileLabel} · ${lineCount} lines · ${parsed.sections.length} sections${taskCounts.total > 0 ? ` · ${taskCounts.done}/${taskCounts.total} tasks` : ""}${readIssue === "missing" && content ? " · file missing on disk" : readIssue === "error" && content ? " · read error" : ""}${scrollStatus}`}
      </Text>
      <Box flexDirection="row" height={bodyRows + 1} flexShrink={0}>
        {sidebarWidth > 0 ? (
          <Box
            flexDirection="column"
            width={sidebarWidth}
            flexShrink={0}
            paddingRight={1}
            overflowY="hidden"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderLeft={false}
            borderColor={effectiveBodyFocused ? theme.border : theme.primary}
          >
            <Text bold color={effectiveBodyFocused ? theme.muted : theme.primary}>Sections</Text>
            {parsed.sections.slice(tocStart, tocStart + bodyRows).map((sec, idx) => {
              const absolute = tocStart + idx;
              const isSelected = absolute === sectionIndex;
              const indent = sec.level === 3 ? "  " : "";
              return (
                <Text
                  key={`${sec.rowIndex}-${sec.label}`}
                  bold={isSelected || sec.level <= 2}
                  color={accentColor(theme, sec.accent) ?? (sec.level === 3 ? theme.muted : undefined)}
                  backgroundColor={!effectiveBodyFocused && isSelected ? theme.badgeBg : undefined}
                  wrap="truncate-end"
                >
                  {isSelected ? "❯" : " "} {indent}{sec.label}
                </Text>
              );
            })}
          </Box>
        ) : null}
        <Box flexDirection="column" width={Math.max(1, width - 2 - sidebarWidth)} flexShrink={0} paddingLeft={sidebarWidth ? 1 : 0} overflowY="hidden">
          <Text bold color={effectiveBodyFocused ? theme.primary : theme.muted} wrap="truncate-end">
            {parsed.rows[rowIndex]?.section || "Plan"}
          </Text>
          {parsed.rows.length
            ? parsed.rows.slice(offset, offset + bodyRows).map((row, idx) => renderRow(row, offset + idx))
            : <Text color={theme.muted}>{error ? " " : "Empty plan."}</Text>}
        </Box>
      </Box>
      {commenting ? (
        <Box flexDirection="column" height={3}>
          <Text color={theme.accent} wrap="truncate-end">
            Comment [{commentTarget.section}] · {commentTarget.quote}
          </Text>
          <Composer
            value={comment}
            onChange={setComment}
            onSubmit={text => { void sendComment(text); }}
            history={[]}
            disabled={busy}
            shellMode={false}
            placeholder="Write requested plan change"
            onComplete={() => {}}
            width={width - 2}
            maxRows={2}
          />
        </Box>
      ) : null}
      {error ? <Text color={theme.error} wrap="truncate-end">{error}</Text>
        : <Text color={theme.muted} wrap="truncate-end">{busy ? "Sending…" : notice || " "}</Text>}
      <Text color={theme.muted} wrap="truncate-end">
        {commenting
          ? "Enter send · Esc back · Shift+Enter newline"
          : effectiveBodyFocused
            ? `↑/↓ line · c/Enter comment · y copy · ${sidebarWidth && parsed.sections.length ? "←/Tab sections · " : ""}e execute · v verify${filePath && onOpenExternal && !(readIssue === "missing" && !content) ? " · o open" : ""} · →/Esc chat`
            : `↑/↓ section · Enter/Tab read · c comment · y copy · e execute · v verify${filePath && onOpenExternal && !(readIssue === "missing" && !content) ? " · o open" : ""} · →/Esc chat`}
      </Text>
    </Box>
  );
}
