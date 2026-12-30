import { ColorSchemeContext, useTheme } from "../shared/colors.js";
import { StatusBadge } from "../ui/primitives/StatusBadge.js";
import { useContext, useEffect, useRef, useState, type MutableRefObject } from "react";
import { Box, Text, usePaste, useStdout } from "ink";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import {
  deleteDraftRange, deleteWordBackward, deleteWordForward, displayPastedBlocks,
  insertDraftText, insertPastedBlock, isAltBackspaceKey, isAltDeleteKey,
  isNewlineKey, isSteerShortcut, skipPastedBlock, syncImageBlocksFromText, verticalCursor,
  type PastedBlock,
} from "./composer-editing.js";
import { type ImageAttachment } from "../shared/attachments.js";
import {
  commandRanges, composerInputWidth, inputColumns, markdownDraftRanges, paceGradient, visibleInputRows,
} from "./composer-display.js";

export {
  deleteDraftRange, deleteWordBackward, deleteWordForward, displayPastedBlocks,
  insertDraftText, insertPastedBlock, isAltBackspaceKey, isAltDeleteKey,
  isNewlineKey, isSteerShortcut, skipPastedBlock, verticalCursor,
  type PastedBlock,
} from "./composer-editing.js";
export {
  commandRanges, commandToken, composerInputWidth, inputColumns, markdownDraftRanges, paceGradient, visibleInputRows,
} from "./composer-display.js";

export type PromptHistoryItem = string | { text: string; attachments?: ImageAttachment[] };

type Props = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string, options?: { steer?: boolean }) => void;
  onImagePaste?: () => Promise<ImageAttachment | string | undefined>;
  attachments?: readonly ImageAttachment[];
  onAttachmentsRemoved?: (removedIds: readonly string[]) => void;
  onHistoryAttachments?: (attachments: ImageAttachment[]) => void;
  onFocusAttachments?: () => boolean;
  history: readonly PromptHistoryItem[];
  disabled: boolean;
  acceptInput?: () => boolean;
  shellMode: boolean;
  registeredCommands?: readonly string[];
  placeholder: string;
  completion?: string;
  completionStart?: number;
  onComplete: () => void;
  onAutoLaunchToggle?: () => void;
  onHistory?: (direction: "up" | "down") => boolean;
  onMoveDown?: () => boolean;
  onMoveRight?: () => boolean;
  onMoveLeft?: () => void;
  onDeleteQueued?: () => boolean;
  width?: number;
  maxRows?: number;
  multiline?: boolean;
  cursorRef?: MutableRefObject<number>;
};

export function Composer({ value, onChange, onSubmit, onImagePaste, attachments, onAttachmentsRemoved, onHistoryAttachments, onFocusAttachments, history, disabled, acceptInput, shellMode, registeredCommands = [], placeholder, completion, completionStart, onComplete, onAutoLaunchToggle, onHistory, onMoveDown, onMoveRight, onMoveLeft, onDeleteQueued, width, maxRows = 4, multiline = false, cursorRef }: Props) {
  const theme = useTheme();
  const scheme = useContext(ColorSchemeContext);
  const { stdout } = useStdout();
  const [terminalWidth, setTerminalWidth] = useState(width ?? stdout?.columns ?? 80);

  useEffect(() => {
    if (width !== undefined) {
      setTerminalWidth(width);
      return;
    }
    const stream = stdout ?? process.stdout;
    if (!stream) return;
    const onResize = () => setTerminalWidth(stream.columns ?? 80);
    stream.on?.("resize", onResize);
    process.stdout?.on?.("resize", onResize);
    return () => {
      stream.off?.("resize", onResize);
      process.stdout?.off?.("resize", onResize);
    };
  }, [width, stdout]);
  const [cursor, setCursor] = useState(cursorRef ? Math.min(cursorRef.current, value.length) : multiline ? value.length : 0);
  useEffect(() => {
    if (cursorRef) cursorRef.current = cursor;
  }, [cursorRef, cursor]);
  const [pastedBlocks, setPastedBlocks] = useState<PastedBlock[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>();
  const [savedDraft, setSavedDraft] = useState("");
  const savedAttachmentsRef = useRef<ImageAttachment[]>([]);
  const previousValue = useRef(value);
  const expectedValue = useRef(value);
  useEffect(() => {
    if (!value && !attachments?.length) {
      setCursor(0);
      setHistoryIndex(undefined);
    } else if (!previousValue.current && value) {
      setCursor(value.length);
    }
    if (value !== expectedValue.current) {
      setPastedBlocks(attachments?.length ? syncImageBlocksFromText(value, attachments, []) : []);
    } else if (attachments !== undefined) {
      setPastedBlocks(prev => syncImageBlocksFromText(value, attachments, prev));
    }
    previousValue.current = value;
    expectedValue.current = value;
  }, [value, attachments]);
  const changeDraft = (next: { value: string; cursor: number; blocks: PastedBlock[] }) => {
    expectedValue.current = next.value;
    onChange(next.value);
    setCursor(next.cursor);
    setPastedBlocks(next.blocks);
    setHistoryIndex(undefined);
    savedAttachmentsRef.current = [];
  };
  const draftStateRef = useRef({ value, cursor, pastedBlocks });
  draftStateRef.current = { value, cursor, pastedBlocks };
  const changeDraftLatest = useRef(changeDraft);
  changeDraftLatest.current = changeDraft;
  const insert = (text: string) => {
    changeDraft(insertDraftText(value, cursor, text, pastedBlocks));
  };
  const insertLatest = useRef(insert);
  insertLatest.current = insert;
  const active = useRef(true);
  useEffect(() => () => { active.current = false; }, []);
  const modalTrapped = useIsModalTrapped();
  useFocusScope("composer", !disabled);
  usePaste((text) => {
    if (acceptInput?.() === false) return;
    if (!disabled && text) changeDraft(insertPastedBlock(value, cursor, text.replace(/\r\n?/g, "\n"), pastedBlocks));
  }, { isActive: !disabled && !modalTrapped });
  useScopedInput((input, key) => {
    if (acceptInput?.() === false) return false;
    if (matchesKeybinding("composer.clearDraft", input, key)) {
      if (value || (!shellMode && attachments?.length)) {
        if (!shellMode && attachments?.length && onAttachmentsRemoved) {
          onAttachmentsRemoved(attachments.map(att => att.id));
        }
        expectedValue.current = "";
        onChange("");
        setCursor(0);
        setPastedBlocks([]);
        setHistoryIndex(undefined);
        savedAttachmentsRef.current = [];
        return true;
      }
      return false;
    }
    if (!shellMode && attachments?.length && onFocusAttachments && matchesKeybinding("composer.focusAttachments", input, key)) {
      return onFocusAttachments();
    }
    if (!shellMode && onImagePaste && matchesKeybinding("composer.pasteImage", input, key)) {
      void onImagePaste().then(pasted => {
        if (!active.current || !pasted) return;
        const current = draftStateRef.current;
        if (typeof pasted !== "string") {
          setHistoryIndex(undefined);
          savedAttachmentsRef.current = [];
          return;
        }
        if (pasted.startsWith("[Pace image: ")) {
          insertLatest.current(`${current.value ? " " : ""}${pasted} `);
        } else {
          changeDraftLatest.current(insertPastedBlock(current.value, current.cursor, pasted.replace(/\r\n?/g, "\n"), current.pastedBlocks));
        }
      });
      return true;
    }
    if (matchesKeybinding("composer.autoLaunchSkill", input, key)) {
      onAutoLaunchToggle?.();
      return true;
    }
    if (matchesKeybinding("composer.steer", input, key) || isSteerShortcut(input, key)) {
      if (multiline) return true;
      if (value.trim()) {
        onSubmit(value, { steer: true });
        setCursor(0);
        setPastedBlocks([]);
        setHistoryIndex(undefined);
        savedAttachmentsRef.current = [];
        return true;
      }
      return false;
    }
    if (matchesKeybinding("composer.newline", input, key) || isNewlineKey(input, key)) {
      insert("\n");
      return true;
    }
    if (key.upArrow || key.downArrow) {
      const nextCursor = verticalCursor(value, cursor, key.upArrow ? "up" : "down");
      if (nextCursor !== undefined) { setCursor(skipPastedBlock(nextCursor, key.upArrow ? "left" : "right", pastedBlocks)); return true; }
      if (onHistory?.(key.upArrow ? "up" : "down")) return true;
      if (key.downArrow && historyIndex === undefined && onMoveDown?.()) return true;
      if (!history.length) return false;
      const next = key.upArrow ? Math.min((historyIndex ?? history.length) - 1, history.length - 1) : Math.min((historyIndex ?? history.length) + 1, history.length);
      if (next < 0) return false;
      if (historyIndex === undefined) {
        setSavedDraft(value);
        savedAttachmentsRef.current = (attachments ?? []).map(att => ({ ...att }));
      }
      const entry = next === history.length ? undefined : history[next]!;
      const restoringDraft = entry === undefined;
      const recalled = restoringDraft ? savedDraft : (typeof entry === "string" ? entry : entry.text);
      const nextAttachments = restoringDraft
        ? savedAttachmentsRef.current.map(att => ({ ...att }))
        : (typeof entry === "string" ? [] : (entry.attachments?.map(att => ({ ...att })) ?? []));
      if (restoringDraft) savedAttachmentsRef.current = [];
      onHistoryAttachments?.(nextAttachments);
      expectedValue.current = recalled;
      onChange(recalled);
      setCursor(recalled.length);
      setPastedBlocks(nextAttachments.length ? syncImageBlocksFromText(recalled, nextAttachments, []) : []);
      setHistoryIndex(restoringDraft ? undefined : next);
      return true;
    }
    if (matchesKeybinding("composer.complete", input, key)) {
      if (multiline) insert("  ");
      else if (completion && completionStart !== undefined) { onComplete(); setCursor(completionStart + completion.length); }
      return true;
    }
    if (matchesKeybinding("composer.submit", input, key)) {
      if (multiline) { insert("\n"); return true; }
      if (completion && completionStart === 0 && value.trim() !== completion.trimEnd() && (value.startsWith("/") || value.startsWith("@"))) {
        onComplete();
        setCursor(completion.length);
        return true;
      }
      if (value.trim() || (!shellMode && attachments?.length)) onSubmit(value);
      setCursor(0);
      setPastedBlocks([]);
      setHistoryIndex(undefined);
      savedAttachmentsRef.current = [];
      return true;
    }
    if (matchesKeybinding("composer.openReview", input, key)) {
      if (cursor === 0) onMoveLeft?.();
      else setCursor(skipPastedBlock(cursor - 1, "left", pastedBlocks));
      return true;
    }
    if (matchesKeybinding("composer.focusQueue", input, key)) {
      if (!value) {
        if (onMoveRight?.()) return true;
      }
      setCursor(skipPastedBlock(Math.min(value.length, cursor + 1), "right", pastedBlocks));
      return true;
    }
    if (key.home) { setCursor(skipPastedBlock(value.lastIndexOf("\n", cursor - 1) + 1, "left", pastedBlocks)); return true; }
    if (key.end) { const end = value.indexOf("\n", cursor); setCursor(skipPastedBlock(end < 0 ? value.length : end, "right", pastedBlocks)); return true; }
    if (matchesKeybinding("composer.deleteQueued", input, key) || isAltDeleteKey(input, key)) {
      if (!value) {
        if (onDeleteQueued?.()) return true;
      }
      if (cursor < value.length) {
        const next = deleteWordForward(value, cursor);
        changeDraft(deleteDraftRange(value, cursor, cursor + value.length - next.value.length, pastedBlocks));
      } else if (cursor > 0) {
        const next = deleteWordBackward(value, cursor);
        changeDraft(deleteDraftRange(value, next.cursor, cursor, pastedBlocks));
      }
      return true;
    }
    if (isAltBackspaceKey(input, key)) {
      if (cursor > 0) {
        const next = deleteWordBackward(value, cursor);
        changeDraft(deleteDraftRange(value, next.cursor, cursor, pastedBlocks));
      }
      return true;
    }
    if (key.backspace || key.delete) {
      if (key.backspace && cursor > 0) changeDraft(deleteDraftRange(value, cursor - 1, cursor, pastedBlocks));
      if (key.delete && cursor < value.length) changeDraft(deleteDraftRange(value, cursor, cursor + 1, pastedBlocks));
      return true;
    }
    if (!key.escape && !key.ctrl && !key.meta && !key.f1 && !key.f6 && !key.fn && input) {
      insert(input);
      return true;
    }
    return false;
  }, { isActive: !disabled, scope: "composer" });
  const display = displayPastedBlocks(value, cursor, pastedBlocks);
  const prefix = completionStart === undefined ? "" : value.slice(completionStart);
  const hasGhost = !!(completion && prefix && completion.startsWith(prefix) && cursor === value.length);
  const ghostText = hasGhost ? completion.slice(prefix.length) : "";
  const inputWidth = composerInputWidth(terminalWidth, shellMode);
  const visibleRows = visibleInputRows(display.value, display.cursor, inputWidth, maxRows);
  const sliceStart = visibleRows[0]?.start ?? 0;
  const sliceEnd = visibleRows.at(-1)?.end ?? display.value.length;
  const visibleText = display.value.slice(sliceStart, sliceEnd);
  const ranges = shellMode ? [] : commandRanges(visibleText, registeredCommands).map(range => ({ start: range.start + sliceStart, end: range.end + sliceStart }));
  const markdownRanges = shellMode ? [] : markdownDraftRanges(visibleText).map(range => ({ ...range, start: range.start + sliceStart, end: range.end + sliceStart }));
  const styleAt = (index: number) => markdownRanges.find(range => index >= range.start && index < range.end)?.style;
  const isMarker = (index: number) => display.markers.some(marker => index >= marker.start && index < marker.end);
  const isCommand = (index: number) => shellMode || display.value.startsWith("!") || ranges.some(range => index >= range.start && index < range.end);
  const columns = inputColumns(visibleText, terminalWidth, shellMode);
  const colorAt = (index: number) => isMarker(index) ? theme.accent : isCommand(index) ? theme.primary : theme.primary && theme.secondary && theme.accent ? paceGradient(columns[Math.max(0, Math.min(columns.length - 1, index - sliceStart))]!, terminalWidth, scheme === "default" ? undefined : [theme.secondary, theme.accent, theme.primary]) : undefined;
  const renderText = (text: string, start: number) => {
    let position = start;
    // Keep styled spans grouped within each visible row.
    return text
      .split(/(\s+)/)
      .filter((part) => part.length > 0)
      .flatMap((part) => {
        const begin = position;
        position += part.length;
        const cuts = [begin, position, ...markdownRanges.flatMap(range => [range.start, range.end]).filter(index => index > begin && index < position)].sort((a, b) => a - b);
        return cuts.slice(0, -1).map((index, offset) => {
          const style = styleAt(index);
          return <Text key={index} color={style === "code" || style === "quote" ? theme.warning : colorAt(index)} bold={isCommand(index) || style === "bold"} italic={style === "italic"} dimColor={style === "strike"} backgroundColor={style === "code" ? theme.codeBg : undefined}>{part.slice(index - begin, cuts[offset + 1]! - begin)}</Text>;
        });
      });
  };

  return (
    <Box flexDirection="column" width="100%">
      <Box width="100%">
        {shellMode ? (
          <Box marginRight={1}>
            <StatusBadge label="BASH" tone="warning" pill />
            <Text color={theme.warning} bold> !</Text>
          </Box>
        ) : (
          <Box marginRight={1}>
            <Text color={theme.secondary} bold>❯</Text>
          </Box>
        )}
        <Box flexGrow={1} flexShrink={1} minWidth={1} flexDirection="column">
          {visibleRows.map(({ start, end }) => {
            const hasCursor = display.cursor >= start && (display.cursor < end || (display.cursor === end && (display.value[display.cursor] === "\n" || display.cursor === display.value.length)));
            const before = display.value.slice(start, hasCursor ? display.cursor : end);
            const at = display.value[display.cursor] && display.cursor < end ? display.value[display.cursor]! : " ";
            const after = hasCursor ? display.value.slice(display.cursor + (display.cursor < end ? 1 : 0), end) : "";
            const isEmptyLine = !hasCursor && before.length === 0 && after.length === 0;
            return <Text key={start} wrap="truncate">
              {isEmptyLine ? " " : null}
              {display.value ? renderText(before, start) : null}
              {hasCursor ? <Text inverse color={display.value ? colorAt(display.cursor) : theme.dim}>
                {display.value ? <Text bold={isCommand(display.cursor) || styleAt(display.cursor) === "bold"} italic={styleAt(display.cursor) === "italic"} dimColor={styleAt(display.cursor) === "strike"}>{at}</Text> : placeholder[0] ?? " "}
              </Text> : null}
              {display.value ? renderText(after, hasCursor ? display.cursor + (display.cursor < end ? 1 : 0) : end) : <Text color={theme.dim}>{placeholder.slice(1)}</Text>}
              {hasCursor && hasGhost ? <Text color={theme.dim} italic>{ghostText}<Text color={theme.border} dimColor> (Tab)</Text></Text> : null}
            </Text>;
          })}
        </Box>
      </Box>
    </Box>
  );
}
