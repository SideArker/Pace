import { useState } from "react";
import { Box, Text } from "ink";
import { useTheme } from "../theme/tokens.js";
import { useFocusScope, useScopedInput } from "../input/focus.js";
import { Dialog } from "./Dialog.js";

/** Confirmation card defaulting safely to Cancel; closing/Esc never confirms. */
export function ConfirmDialog({
  title,
  message,
  warning,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "warning",
  width,
  isActive = true,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  warning?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "focus" | "warning" | "error";
  width?: number;
  isActive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const theme = useTheme();
  const [selected, setSelected] = useState<"cancel" | "confirm">("cancel");
  const cardWidth = width !== undefined ? Math.min(width, 64) : undefined;
  const confirmBg = tone === "error" || tone === "warning" ? theme.error : theme.primary;
  const confirmFg = theme.panel ?? theme.background;

  useFocusScope("modal", isActive);
  useScopedInput((input, key) => {
    if (!isActive) return false;
    if (key.escape || (key.ctrl && input === "c")) {
      onCancel();
      return true;
    }
    if (key.leftArrow || key.rightArrow || key.upArrow || key.downArrow || key.tab) {
      setSelected(prev => (prev === "cancel" ? "confirm" : "cancel"));
      return true;
    }
    if (key.return) {
      if (selected === "confirm") onConfirm();
      else onCancel();
      return true;
    }
    return true;
  }, { scope: "modal", isActive, trap: true });

  return (
    <Dialog
      title={title}
      tone={tone}
      width={cardWidth}
      showClose
      divider={cardWidth !== undefined}
      footer="←/→ Navigate · Enter Select · Esc Cancel"
    >
      <Box flexDirection="column" paddingY={1} gap={1}>
        <Text wrap="wrap">{message}</Text>
        {warning ? <Text color={theme.warning} wrap="wrap">{warning}</Text> : null}
        <Box flexDirection="row" gap={2}>
          <Box
            borderStyle="round"
            borderColor={selected === "cancel" ? theme.borderFocus : theme.border}
            paddingX={2}
          >
            <Text color={selected === "cancel" ? theme.foreground : theme.muted} bold={selected === "cancel"}>
              {cancelLabel}
            </Text>
          </Box>
          <Box
            borderStyle="round"
            borderColor={selected === "confirm" ? confirmBg : theme.border}
            paddingX={2}
          >
            <Text
              backgroundColor={selected === "confirm" ? confirmBg : undefined}
              color={selected === "confirm" ? confirmFg : theme.muted}
              bold={selected === "confirm"}
            >
              {` ${confirmLabel} `}
            </Text>
          </Box>
        </Box>
      </Box>
    </Dialog>
  );
}
