import { readFile } from "node:fs/promises";
import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  imageDisplayLabel,
  imageExtensionFromBytes,
  type ImageAttachment,
} from "../../shared/attachments.js";
import { formatArtifactSize } from "../../core/system/artifacts.js";
import {
  allocateGraphicsImageId,
  detectTerminalGraphics,
  encodeIterm2Image,
  encodeKittyDelete,
  encodeKittyImage,
  releaseGraphicsImageId,
  selectImageRenderProtocol,
  wrapPositionedGraphic,
  type TerminalGraphicsProtocol,
} from "../../integrations/terminal-graphics.js";
import { useTheme } from "../theme/tokens.js";
import { useFocusScope, useScopedInput } from "../input/index.js";
import { Dialog } from "../primitives/Dialog.js";
import { AttachmentChip, AttachmentChipRow } from "./AttachmentChip.js";

/**
 * Capability-aware inline graphic placement. Emits raw graphics escapes strictly when a verified
 * terminal protocol supports the image MIME type and absolute screen coordinates are known.
 * Cleans up emitted Kitty placements on unmount, resize, attachment change, or overlay switch.
 */
export function TerminalImageGraphic({
  attachment,
  cols,
  rows,
  row,
  col,
  previewMode = "auto",
  active = true,
}: {
  attachment: ImageAttachment;
  cols: number;
  rows: number;
  row?: number;
  col?: number;
  previewMode?: "auto" | "text";
  active?: boolean;
}) {
  const { stdout } = useStdout();
  const support = detectTerminalGraphics({ isTTY: Boolean(stdout?.isTTY), mode: previewMode });
  const protocol: TerminalGraphicsProtocol = selectImageRenderProtocol(support, attachment.mimeType);

  useEffect(() => {
    if (!active || protocol === "none" || row === undefined || col === undefined || attachment.missing) {
      return;
    }
    let cancelled = false;
    let kittyId: number | undefined;
    let emitted = false;

    const clearPlacement = () => {
      if (!emitted) return;
      emitted = false;
      if (protocol === "kitty" && kittyId !== undefined) {
        releaseGraphicsImageId(kittyId);
        stdout.write(encodeKittyDelete(kittyId));
        kittyId = undefined;
      } else if (protocol === "iterm2") {
        // Overwrite placed cells with spaces on cleanup so stale pixels do not linger after resize/close.
        const blank = " ".repeat(Math.max(1, cols));
        let clear = "\u001b7";
        for (let r = 0; r < rows; r += 1) clear += `\u001b[${Math.max(1, row + r)};${Math.max(1, col)}H${blank}`;
        clear += "\u001b8";
        stdout.write(clear);
      }
    };

    void (async () => {
      try {
        const bytes = await readFile(attachment.path);
        if (cancelled || !bytes.length || bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) return;
        const ext = imageExtensionFromBytes(bytes);
        if (!ext) return;
        if (protocol === "kitty" && ext !== "png") return;
        if (protocol === "kitty") {
          kittyId = allocateGraphicsImageId();
          const seq = encodeKittyImage(bytes, { id: kittyId, cols, rows });
          stdout.write(wrapPositionedGraphic(seq, row, col));
          emitted = true;
        } else {
          const seq = encodeIterm2Image(bytes, { cols, rows });
          stdout.write(wrapPositionedGraphic(seq, row, col));
          emitted = true;
        }
      } catch {
        // File vanished or unreadable: text fallback label stays visible cleanly.
      }
    })();

    const onResize = () => { clearPlacement(); };
    stdout.on?.("resize", onResize);
    return () => {
      cancelled = true;
      stdout.off?.("resize", onResize);
      clearPlacement();
    };
  }, [active, protocol, attachment.id, attachment.path, attachment.missing, cols, rows, row, col, stdout]);

  return null;
}

export function computeAttachmentStripRows(options: {
  count: number;
  terminalHeight: number;
  isFullscreen: boolean;
  previewMode?: "auto" | "text";
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  hasGraphicsPosition?: boolean;
}): { rows: number; showThumbnails: boolean; thumbRows: number } {
  if (!options.count) return { rows: 0, showThumbnails: false, thumbRows: 0 };
  if (!options.isFullscreen || !options.hasGraphicsPosition || options.terminalHeight < 16) {
    return { rows: 1, showThumbnails: false, thumbRows: 0 };
  }
  const support = detectTerminalGraphics({
    env: options.env,
    isTTY: options.isTTY,
    mode: options.previewMode,
  });
  if (support.protocol === "none") {
    return { rows: 1, showThumbnails: false, thumbRows: 0 };
  }
  const thumbRows = options.terminalHeight >= 24 ? 3 : 2;
  return { rows: thumbRows + 1, showThumbnails: true, thumbRows };
}

/**
 * Compact image attachment strip rendered directly above the composer input.
 * Shows bounded inline thumbnails by default on verified graphics-capable fullscreen terminals,
 * and clean compact `[Image #N · W×H]` text chips everywhere else.
 */
export function AttachmentStrip({
  attachments,
  width,
  terminalHeight,
  isFullscreen,
  previewMode = "auto",
  focused = false,
  selectedIndex = 0,
  graphicOriginRow,
  graphicOriginCol,
  active = true,
  onSelectIndex,
  onPreview,
  onOpenExternal,
  onRemove,
  onBlur,
}: {
  attachments: readonly ImageAttachment[];
  width: number;
  terminalHeight: number;
  isFullscreen: boolean;
  previewMode?: "auto" | "text";
  focused?: boolean;
  selectedIndex?: number;
  /** 1-based terminal row/col where thumbnail row begins (fullscreen only). */
  graphicOriginRow?: number;
  graphicOriginCol?: number;
  active?: boolean;
  onSelectIndex?: (index: number) => void;
  onPreview?: (attachment: ImageAttachment) => void;
  onOpenExternal?: (attachment: ImageAttachment) => void;
  onRemove?: (attachment: ImageAttachment) => void;
  onBlur?: () => void;
}) {
  const theme = useTheme();
  const { stdout } = useStdout();
  useScopedInput((input, key) => {
    if (!focused || !attachments.length) return false;
    const clamped = Math.max(0, Math.min(selectedIndex, attachments.length - 1));
    const current = attachments[clamped]!;
    if (key.escape || key.downArrow) { onBlur?.(); return true; }
    if (key.leftArrow) { onSelectIndex?.((clamped - 1 + attachments.length) % attachments.length); return true; }
    if (key.rightArrow) { onSelectIndex?.((clamped + 1) % attachments.length); return true; }
    if (key.return || input === " ") { onPreview?.(current); return true; }
    if (key.delete || key.backspace || input.toLowerCase() === "d") { onRemove?.(current); return true; }
    if (input.toLowerCase() === "o") { onOpenExternal?.(current); return true; }
    return true;
  }, { scope: "composer", priority: 46, isActive: focused && attachments.length > 0 });
  if (!attachments.length) return null;

  const hasGraphicsPosition = graphicOriginRow !== undefined && graphicOriginCol !== undefined;
  const layout = computeAttachmentStripRows({
    count: attachments.length,
    terminalHeight,
    isFullscreen,
    previewMode,
    isTTY: Boolean(stdout?.isTTY),
    hasGraphicsPosition,
  });
  const thumbCols = 8;
  const gapCols = 2;
  const maxThumbs = Math.max(1, Math.floor((Math.max(10, width - 2) + gapCols) / (thumbCols + gapCols)));
  const shown = layout.showThumbnails ? attachments.slice(0, maxThumbs) : attachments;
  const overflowCount = Math.max(0, attachments.length - shown.length);
  const support = detectTerminalGraphics({ isTTY: Boolean(stdout?.isTTY), mode: previewMode });

  const hint = focused
    ? (width >= 68 ? "←/→ select · Enter preview · o open · d remove · Esc back" : "←/→ · Enter · d · Esc")
    : (width >= 60 ? "Alt+I attachments" : "Alt+I");

  if (!layout.showThumbnails) {
    return (
      <AttachmentChipRow
        attachments={attachments}
        focusedIndex={focused ? selectedIndex : undefined}
        compact={width < 52}
        hint={hint}
        width={width}
      />
    );
  }

  return (
    <Box flexDirection="column" width={width} height={layout.rows} flexShrink={0} overflowY="hidden">
      <Box flexDirection="row" height={layout.thumbRows} width={width}>
        {shown.map((att, idx) => {
          const itemProtocol = selectImageRenderProtocol(support, att.mimeType);
          const colPos = graphicOriginCol! + idx * (thumbCols + gapCols);
          const isSelected = focused && idx === selectedIndex;
          return (
            <Box key={att.id} width={thumbCols} height={layout.thumbRows} marginRight={idx < shown.length - 1 ? gapCols : 0} flexShrink={0}>
              {itemProtocol !== "none" && !att.missing ? (
                <>
                  <Text color={isSelected ? theme.focus : theme.dim}>{" ".repeat(thumbCols)}</Text>
                  <TerminalImageGraphic
                    attachment={att}
                    cols={thumbCols}
                    rows={layout.thumbRows}
                    row={graphicOriginRow}
                    col={colPos}
                    previewMode={previewMode}
                    active={active}
                  />
                </>
              ) : (
                <Text color={att.missing ? theme.error : isSelected ? theme.focus : theme.muted} wrap="truncate-end">
                  {att.missing ? "missing" : `IMG #${att.number}`}
                </Text>
              )}
            </Box>
          );
        })}
      </Box>
      <Box flexDirection="row" gap={1} height={1} width={width} overflowX="hidden">
        {shown.map((att, idx) => (
          <AttachmentChip key={att.id} attachment={att} focused={focused && idx === selectedIndex} compact />
        ))}
        {overflowCount > 0 ? <Text color={theme.muted}>+{overflowCount} more</Text> : null}
        <Text color={theme.dim} wrap="truncate-end">{hint}</Text>
      </Box>
    </Box>
  );
}

/** Keyboard-accessible larger preview modal for a single image attachment. */
export function ImagePreviewModal({
  attachment,
  width,
  height,
  previewMode = "auto",
  onClose,
  onRemove,
  onOpenExternal,
}: {
  attachment: ImageAttachment;
  width: number;
  height: number;
  previewMode?: "auto" | "text";
  onClose: () => void;
  onRemove: () => void;
  onOpenExternal?: (path: string) => Promise<void>;
}) {
  const theme = useTheme();
  const { stdout } = useStdout();
  const [error, setError] = useState<string>();
  const support = detectTerminalGraphics({ isTTY: Boolean(stdout?.isTTY), mode: previewMode });
  const itemProtocol = selectImageRenderProtocol(support, attachment.mimeType);
  const canGraphic = itemProtocol !== "none" && !attachment.missing && Boolean(stdout?.isTTY) && height >= 14 && width >= 40;
  const dialogWidth = Math.max(34, Math.min(width - 4, 72));
  const previewRows = canGraphic ? Math.max(4, Math.min(10, height - 10)) : 0;
  const previewCols = Math.max(12, Math.min(dialogWidth - 6, 48));
  const dialogHeight = canGraphic ? previewRows + 7 : 8;
  const graphicRow = Math.max(2, Math.floor((height - dialogHeight) / 2) + 4);
  const graphicCol = Math.max(3, Math.floor((width - dialogWidth) / 2) + 3);

  useFocusScope("modal");
  useScopedInput((input, key) => {
    if (key.escape || key.return || input === " ") { onClose(); return true; }
    if (key.delete || key.backspace || input.toLowerCase() === "d") { onRemove(); return true; }
    if (input.toLowerCase() === "o" && onOpenExternal && !attachment.missing) {
      void onOpenExternal(attachment.path)
        .then(() => setError(undefined))
        .catch(err => setError(`Could not open externally: ${String(err)}`));
      return true;
    }
    return true;
  }, { scope: "modal", trap: true, priority: 105 });

  return (
    <Box width={width} height={height} alignItems="center" justifyContent="center">
      <Dialog
        title={`Image #${attachment.number}`}
        width={dialogWidth}
        footer={attachment.missing
          ? "d remove · Esc close"
          : `${onOpenExternal ? "o open externally · " : ""}d remove · Esc/Enter close`}
      >
        <Text color={attachment.missing ? theme.error : theme.muted} wrap="truncate-end">
          {imageDisplayLabel(attachment)} · {attachment.mimeType}{attachment.sizeBytes !== undefined ? ` · ${formatArtifactSize(attachment.sizeBytes)}` : ""}
        </Text>
        {canGraphic ? (
          <Box height={previewRows} width={previewCols} marginTop={1} flexShrink={0}>
            <TerminalImageGraphic
              attachment={attachment}
              cols={previewCols}
              rows={previewRows}
              row={graphicRow}
              col={graphicCol}
              previewMode={previewMode}
              active
            />
          </Box>
        ) : (
          <Text color={theme.dim} wrap="truncate-end">
            {attachment.missing
              ? "Image file is missing on disk."
              : support.protocol === "none"
                ? (support.reason ?? "Inline terminal graphics unavailable; press o to open externally.")
                : `Inline preview unsupported for ${attachment.mimeType} in this terminal; press o to open externally.`}
          </Text>
        )}
        {error ? <Text color={theme.error} wrap="truncate-end">{error}</Text> : null}
      </Dialog>
    </Box>
  );
}
