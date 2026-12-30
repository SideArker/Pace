import { modelLabel } from "../shared/agents.js";
import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import { formatAttachmentSummary } from "../shared/attachments.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import type { Route, TurnSummary } from "../shared/types.js";
import { menuWindow } from "./conversation-menu-utils.js";
import type { ApprovalMenuItem } from "./approval-menu.js";

export { ConversationPicker } from "./ConversationPicker.js";
export { CommandMenu } from "./CommandMenu.js";
export { resolveRepoTitle, sortConversations, sectionConversations, menuWindow, truncateWithEllipsis, type ConversationChoice } from "./conversation-menu-utils.js";

export function measureApprovalModeMenuRows(itemCount: number, summaryCount: number, maxHeight = 10): number {
  const visibleSummary = maxHeight >= 7 ? Math.min(summaryCount, Math.min(3, Math.max(0, maxHeight - 6))) : 0;
  const chrome = 4 + visibleSummary;
  const maxVisible = Math.max(1, maxHeight - (itemCount > Math.max(1, maxHeight - chrome) ? chrome + 1 : chrome));
  const shown = Math.min(itemCount, maxVisible);
  const pager = itemCount > shown ? 1 : 0;
  return Math.min(maxHeight, chrome + shown + pager);
}

export function ApprovalModeMenu({ selectedIndex, items, title, summaryLines = [], width = 72, maxHeight = 10 }: { selectedIndex: number; items: readonly ApprovalMenuItem[]; title: string; summaryLines?: readonly string[]; width?: number; maxHeight?: number }) {
  const theme = useTheme();
  const visibleSummary = maxHeight >= 7 ? summaryLines.slice(0, Math.min(3, Math.max(0, maxHeight - 6))) : [];
  const chrome = 4 + visibleSummary.length;
  const maxVisible = Math.max(1, maxHeight - (items.length > Math.max(1, maxHeight - chrome) ? chrome + 1 : chrome));
  const { start, end } = menuWindow(items.length, selectedIndex, maxVisible);
  return (
    <Dialog
      title={title}
      tone="warning"
      width={width}
      maxHeight={maxHeight}
      showClose
      footer="↑/↓ select · Enter choose · Esc back"
    >
      {visibleSummary.map((line, index) => (
        <Text key={index} color={theme.muted} wrap="truncate">{line}</Text>
      ))}
      {items.slice(start, end).map((item, offset) => {
        const index = start + offset;
        const selected = index === selectedIndex;
        return <Box key={item.key} gap={1}>
          <Text color={selected ? theme.secondary : theme.dim}>{selected ? "▶" : " "}</Text>
          <Text color={selected ? theme.primary : theme.muted} bold={selected} wrap="truncate">{item.label}{item.selected ? " · current" : ""}</Text>
          {item.detail ? <Text color={theme.dim} wrap="truncate">{item.detail}</Text> : null}
        </Box>;
      })}
      {items.length > end - start ? <Text color={theme.dim}>{start + 1}–{end} of {items.length}</Text> : null}
    </Dialog>
  );
}

export function ManualRouteMenu({
  routes,
  selectedIndex,
  currentRoute,
}: {
  routes: Route[];
  selectedIndex: number;
  currentRoute: Route;
}) {
  const theme = useTheme();
  const isCurrent = (route: Route) =>
    route.model === currentRoute.model && route.effort === currentRoute.effort;
  const { start, end } = menuWindow(routes.length, selectedIndex);

  return (
    <Dialog
      title="Manual Route"
      tone="focus"
      showClose
      footer="↑/↓ select · Enter save · Esc close"
    >
      {routes.slice(start, end).map((route, offset) => {
        const index = start + offset;
        const selected = index === selectedIndex;
        const current = isCurrent(route);
        return (
          <Box key={`${route.model}-${route.effort}`} gap={1}>
            <Text color={selected ? theme.primary : theme.dim}>{selected ? "▶" : " "}</Text>
            <Text color={current ? theme.secondary : theme.dim}>{current ? "●" : "○"}</Text>
            <Text color={selected ? undefined : theme.muted}>
              {modelLabel(route)}
              {current ? " (current)" : ""}
            </Text>
          </Box>
        );
      })}
      {routes.length > 5 ? (
        <Text color={theme.dim}>
          {start + 1}–{end} of {routes.length}
        </Text>
      ) : null}
    </Dialog>
  );
}

export function ManualWorkflowMenu({ title, options, selectedIndex }: {
  title: string;
  options: string[];
  selectedIndex: number;
}) {
  const theme = useTheme();
  const { start, end } = menuWindow(options.length, selectedIndex);
  return (
    <Dialog title={title} tone="focus" showClose footer="↑/↓ select · Enter next · Esc close">
      {options.slice(start, end).map((option, offset) => <Box key={start + offset} gap={1}>
        <Text color={start + offset === selectedIndex ? theme.primary : theme.dim}>{start + offset === selectedIndex ? "▶" : " "}</Text>
        <Text color={start + offset === selectedIndex ? undefined : theme.muted}>{option}</Text>
      </Box>)}
      {options.length > 5 ? <Text color={theme.dim}>{start + 1}–{end} of {options.length}</Text> : null}
    </Dialog>
  );
}

export function ConvoMenu({
  turns,
  selectedIndex,
}: {
  turns: TurnSummary[];
  selectedIndex: number;
}) {
  const theme = useTheme();
  const { start, end } = menuWindow(turns.length, selectedIndex);
  return (
    <Dialog
      title={`◈ Conversation Turns (${turns.length} message${turns.length === 1 ? "" : "s"})`}
      tone="focus"
      showClose
      footer="↑/↓ select · Enter edit from here · Backspace/d delete · Esc close"
    >
      {turns.slice(start, end).map((turn, offset) => {
        const index = start + offset;
        const selected = index === selectedIndex;
        const cleanPrompt = turn.prompt.replace(/\s+/g, " ").trim();
        const attSummary = formatAttachmentSummary(turn.attachments);
        const label = [cleanPrompt, attSummary && !cleanPrompt.includes(attSummary) ? attSummary : ""].filter(Boolean).join(" ");
        const shortPrompt = label.length > 40 ? `${label.slice(0, 37)}…` : label;
        const model = turn.route?.model ?? "auto";
        return (
          <Box key={index} gap={1}>
            <Text color={selected ? theme.secondary : theme.dim} bold={selected}>
              {selected ? "▶" : " "}
            </Text>
            <Text color={selected ? theme.primary : theme.muted} bold={selected}>
              #{index + 1}
            </Text>
            <Text color={theme.dim}>{turn.at.slice(11, 16)}</Text>
            <Text color={selected ? undefined : theme.muted} bold={selected}>
              {shortPrompt}
            </Text>
            <Text color={theme.dim}>({model})</Text>
          </Box>
        );
      })}
      {turns.length > 5 ? <Text color={theme.dim}>{start + 1}–{end} of {turns.length}</Text> : null}
    </Dialog>
  );
}

export function QueueMenu({
  prompts,
  selectedIndex,
}: {
  prompts: readonly string[];
  selectedIndex: number;
}) {
  const theme = useTheme();
  const { start, end } = menuWindow(prompts.length, selectedIndex);
  return (
    <Dialog
      title={`Queued messages (${prompts.length})`}
      tone="warning"
      showClose
      footer={
        <Box flexDirection="column">
          <Text color={theme.dim}>↑/↓ select · Shift+↑/↓ or K/J reorder · S steer now (Alt+M)</Text>
          <Text color={theme.dim}>e / → edit in composer · Alt+Del/Backspace/d delete · Esc close</Text>
        </Box>
      }
    >
      {prompts.slice(start, end).map((prompt, offset) => {
        const index = start + offset;
        const selected = index === selectedIndex;
        const cleanPrompt = prompt.replace(/\s+/g, " ").trim();
        const shortPrompt = cleanPrompt.length > 50 ? `${cleanPrompt.slice(0, 47)}…` : cleanPrompt;
        return (
          <Box key={index} gap={1}>
            <Text color={selected ? theme.secondary : theme.dim} bold={selected}>
              {selected ? "▶" : " "}
            </Text>
            <Text color={selected ? theme.primary : theme.muted} bold={selected}>
              #{index + 1}
            </Text>
            <Text color={selected ? undefined : theme.muted} bold={selected}>
              {shortPrompt}
            </Text>
          </Box>
        );
      })}
      {prompts.length > 5 ? <Text color={theme.dim}>{start + 1}–{end} of {prompts.length}</Text> : null}
    </Dialog>
  );
}
