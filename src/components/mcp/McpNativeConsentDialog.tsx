import { useEffect, useRef, useState } from "react";
import { Box, Text, useStdin } from "ink";
import type { NativeMcpChangePlan } from "../../core/mcp/index.js";
import { useTheme } from "../../shared/colors.js";
import { Dialog } from "../../ui/primitives/Dialog.js";
import {
  parseSgrMouseEvents,
  SGR_MOUSE_ANY_RE,
  stripSgrMouseSequences,
  useFocusScope,
  useScopedInput,
} from "../../ui/input/index.js";

const ACTIONS = ["Cancel", "Apply change"] as const;

export function estimateNativeConsentDialogHeight(
  plans: readonly NativeMcpChangePlan[],
  dialogWidth: number,
): number {
  const innerWidth = Math.max(12, dialogWidth - 4);
  let bodyLines = 0;
  for (const plan of plans) {
    bodyLines += 1; // Agent + summary
    bodyLines += Math.max(1, Math.ceil((`File: ${plan.targetPath}`).length / innerWidth));
    for (const ch of plan.changes) {
      bodyLines += Math.max(1, Math.ceil((`• ${ch}`).length / innerWidth));
    }
    if (plan.affectsWholePlugin) bodyLines += 1;
    if (plan.restartRequired) bodyLines += 1;
    bodyLines += 1; // spacer
  }
  // border(2) + title(1) + body + actions(2) + footer(1)
  return 2 + 1 + bodyLines + ACTIONS.length + 1;
}

export function McpNativeConsentDialog({
  plans,
  width,
  originCol,
  originRow,
  onApprove,
  onDeny,
}: {
  plans: readonly NativeMcpChangePlan[];
  width?: number;
  originCol?: number;
  originRow?: number;
  onApprove: (plans: readonly NativeMcpChangePlan[]) => void;
  onDeny: () => void;
}) {
  const theme = useTheme();
  // Default focus to Cancel so an accidental Enter never mutates native agent configs.
  const [cursor, setCursor] = useState(0);
  const stdinContext = useStdin() as {
    internal_eventEmitter?: {
      on?: (event: string, listener: (data: unknown) => void) => void;
      off?: (event: string, listener: (data: unknown) => void) => void;
      removeListener?: (event: string, listener: (data: unknown) => void) => void;
    };
  };
  const internal_eventEmitter = stdinContext.internal_eventEmitter;

  const activate = (idx: number) => {
    if (ACTIONS[idx] === "Apply change") onApprove(plans);
    else onDeny();
  };

  const mouseHandlerRef = useRef<(data: unknown) => void>(() => {});
  mouseHandlerRef.current = data => {
    if (originCol === undefined || originRow === undefined || width === undefined) return;
    if (typeof data !== "string" || !SGR_MOUSE_ANY_RE.test(data)) return;
    const estHeight = estimateNativeConsentDialogHeight(plans, width);
    const firstActionRow = originRow + estHeight - 2 - ACTIONS.length;
    for (const event of parseSgrMouseEvents(data)) {
      if (event.kind !== "press" || event.button !== "left") continue;
      if (event.col < originCol || event.col >= originCol + width) continue;
      if (event.row >= firstActionRow && event.row < firstActionRow + ACTIONS.length) {
        const idx = event.row - firstActionRow;
        setCursor(idx);
        activate(idx);
      }
    }
  };

  useEffect(() => {
    if (!internal_eventEmitter?.on) return;
    const listener = (data: unknown) => mouseHandlerRef.current(data);
    internal_eventEmitter.on("input", listener);
    return () => {
      if (internal_eventEmitter.off) internal_eventEmitter.off("input", listener);
      else internal_eventEmitter.removeListener?.("input", listener);
    };
  }, [internal_eventEmitter]);

  useFocusScope("modal", true);
  useScopedInput((rawInput, key) => {
    const input = SGR_MOUSE_ANY_RE.test(rawInput) ? stripSgrMouseSequences(rawInput) : rawInput;
    if (SGR_MOUSE_ANY_RE.test(rawInput) && !input) return true;
    if (key.ctrl && input.toLowerCase() === "c") return false;
    if (key.escape) {
      onDeny();
      return true;
    }
    if (key.upArrow || key.downArrow || key.tab) {
      setCursor(prev => (prev + 1) % ACTIONS.length);
      return true;
    }
    if (key.return || input === " ") {
      activate(cursor);
      return true;
    }
    return true;
  }, { scope: "modal", priority: 110 });

  const title = plans.length > 1 ? `Confirm native changes (${plans.length})` : "Confirm native change";
  const applyLabel = plans.length > 1 ? "Apply changes" : "Apply change";

  return (
    <Dialog
      title={title}
      tone="warning"
      width={width}
      footer="↑/↓ select · Enter confirm · Esc cancel"
    >
      <Box flexDirection="column" gap={1}>
        {plans.map((plan, idx) => (
          <Box key={`${plan.agent}:${plan.serverName}:${idx}`} flexDirection="column">
            <Text color={theme.foreground} bold wrap="truncate-end">
              {plan.agentDisplayName} · {plan.summary}
            </Text>
            <Text color={theme.muted} wrap="wrap">
              File: {plan.targetPath}
            </Text>
            {plan.changes.map((line, ci) => (
              <Text key={ci} color={theme.foreground} wrap="wrap">
                • {line}
              </Text>
            ))}
            {plan.affectsWholePlugin ? (
              <Text color={theme.warning} wrap="wrap">
                Warning: affects the entire plugin and its skills.
              </Text>
            ) : null}
            {plan.restartRequired ? (
              <Text color={theme.dim} wrap="wrap">
                Restart active {plan.agentDisplayName} sessions to apply.
              </Text>
            ) : null}
          </Box>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {ACTIONS.map((action, idx) => {
          const focused = idx === cursor;
          const label = idx === 1 ? applyLabel : action;
          return (
            <Text key={action} color={focused ? (idx === 1 ? theme.warning : theme.primary) : theme.foreground} bold={focused}>
              {focused ? "› " : "  "}{label}
            </Text>
          );
        })}
      </Box>
    </Dialog>
  );
}
