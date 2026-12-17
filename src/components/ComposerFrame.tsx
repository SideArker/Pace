import React from "react";
import { Box, Text } from "ink";
import { contextPercent, measuredContext } from "../core/context.js";
import type { ApprovalMode, Session } from "../shared/types.js";
import { useTheme } from "../shared/colors.js";
import { keybindingLabel } from "../ui/input/index.js";
import { ThemedRule } from "./ThemedRule.js";

import { terminalLayout } from "./layout.js";

export function contextLabel(session: Session | undefined): string {
  const percent = session && contextPercent(measuredContext(session));
  const gauge = percent === undefined ? "○" : ["○", "◔", "◑", "◕", "●"][Math.min(4, Math.ceil(percent / 25))];
  return `${gauge} Context ${percent === undefined ? "?" : `${percent}%`}`;
}

export function ComposerFrame({ children, width, session, shellMode, shellCwd, approvalMode = "request-approval", memoryEnabled = false, memoryUnavailable = false, compact = false, editingQueueLabel }: {
  children: React.ReactNode;
  width: number;
  session?: Session;
  shellMode: boolean;
  shellCwd?: string;
  approvalMode?: ApprovalMode;
  memoryEnabled?: boolean;
  memoryUnavailable?: boolean;
  compact?: boolean;
  editingQueueLabel?: string;
}) {
  const theme = useTheme(session?.kind);
  const isPlanning = session?.kind === "planning";
  const ruleWidth = Math.max(1, width - 4);
  const mode = shellMode ? "bash" : session?.routingMode === "manual" ? "manual" : "auto";
  const approval = approvalMode === "full-access" ? "Full Access" : approvalMode === "limited" ? "Limited" : "Request Approval";
  const layout = terminalLayout(width);
  const wide = layout.wideComposer;
  const hints = (
    <Box flexDirection={wide ? "row" : "column"} justifyContent={wide ? "space-between" : "flex-start"} width={wide ? undefined : "100%"} flexGrow={wide ? 1 : 0} flexShrink={1}>
      <Text color={isPlanning ? theme.accent : theme.dim} wrap="truncate">
        {shellMode ? `cwd: ${shellCwd ?? session?.projectPath ?? ""}` : layout.narrow ? (isPlanning ? `/execute · /verify · Alt+P · ${keybindingLabel("help.toggle")}` : `/ commands · ← review · ${keybindingLabel("help.toggle")} help`) : isPlanning ? "/execute to run plan · /verify to review · Shift+Enter newline" : "/ for commands · ← at start: review · Shift+Enter newline"}
      </Text>
      {width >= 72 ? <Text color={theme.dim} wrap="truncate">{isPlanning ? (width >= 96 || !wide ? `Alt+P/Ctrl+P toggle plan · ${keybindingLabel("help.toggle")} help` : "Alt+P/Ctrl+P toggle plan") : (width >= 96 || !wide ? `! for shell · ${keybindingLabel("help.toggle")} help` : "! for shell")}</Text> : null}
    </Box>
  );
  const metaPrefix = `${isPlanning ? "◈ PLANNING · " : ""}${contextLabel(session)} · ${mode}`;
  return (
    <Box flexDirection="column" width="100%" marginTop={compact ? 0 : 1} flexShrink={0}>
      <ThemedRule width={ruleWidth} />
      {children}
      {editingQueueLabel ? <Text color={theme.warning} bold wrap="truncate">{editingQueueLabel}</Text> : null}
      {compact ? (
        <Box justifyContent="space-between" width="100%" gap={1}>
          <Box flexShrink={1}>
            <Text color={theme.muted} wrap="truncate">{`${isPlanning ? "◈ PLAN · " : ""}${mode} · `}</Text>
            <Text color={approvalMode === "full-access" ? theme.warning : theme.muted} bold={approvalMode === "full-access"} wrap="truncate">{approval}</Text>
          </Box>
          <Box flexShrink={0}><Text color={theme.dim}>{`${keybindingLabel("help.toggle")} help`}</Text></Box>
        </Box>
      ) : (
        <>
          <ThemedRule width={ruleWidth} />
          <Box flexDirection={wide ? "row" : "column"} justifyContent="space-between" gap={wide ? 2 : 0} width="100%">
            {hints}
            {layout.narrow ? <Box flexDirection="column"><Text color={theme.muted} wrap="truncate">{metaPrefix}</Text><Box><Text color={theme.muted}>{"Approval: "}</Text><Text color={approvalMode === "full-access" ? theme.warning : theme.muted} bold={approvalMode === "full-access"}>{approval}</Text></Box></Box>
              : <Box flexShrink={0}><Text color={theme.muted} wrap="truncate">{`${metaPrefix} · `}</Text><Text color={approvalMode === "full-access" ? theme.warning : theme.muted} bold={approvalMode === "full-access"} wrap="truncate">{approval}</Text></Box>}
          </Box>
          {memoryEnabled ? <Text color={memoryUnavailable ? theme.warning : theme.secondary} wrap="truncate">Memory Enabled{memoryUnavailable ? ' · connection/configuration unavailable' : ''}</Text> : null}
        </>
      )}
    </Box>
  );
}
