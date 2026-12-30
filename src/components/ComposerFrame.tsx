import React from "react";
import { Box, Text } from "ink";
import { contextPercent, measuredContext } from "../core/context.js";
import { modelLabel } from "../shared/agents.js";
import type { ApprovalMode, ManualWorkflow, Route, Session } from "../shared/types.js";
import { useTheme } from "../shared/colors.js";
import { keybindingLabel } from "../ui/input/index.js";
import { ThemedRule } from "./ThemedRule.js";

import { terminalLayout } from "./layout.js";

export function contextLabel(session: Session | undefined): string {
  const percent = session && contextPercent(measuredContext(session));
  const gauge = percent === undefined ? "○" : ["○", "◔", "◑", "◕", "●"][Math.min(4, Math.ceil(percent / 25))];
  return `${gauge} Context ${percent === undefined ? "?" : `${percent}%`}`;
}

export function routingModeLabel(
  session: Pick<Session, "routingMode" | "route" | "manualWorkflow"> | undefined,
  shellMode = false,
): string {
  if (shellMode) return "Bash";
  if (session?.routingMode !== "manual") return "Auto";
  const wfFinal = session.manualWorkflow?.routes?.final;
  if (wfFinal === "vex" || (wfFinal && typeof wfFinal === "object" && wfFinal.selection === "vex")) {
    return "Auto";
  }
  const route = wfFinal && typeof wfFinal === "object" ? wfFinal : session.route;
  return modelLabel(route);
}

export function composerStatusHint({
  width,
  shellMode,
  shellCwd,
  projectPath,
  isPlanning,
  transcriptFocused,
  transcriptScrolled,
}: {
  width: number;
  shellMode: boolean;
  shellCwd?: string;
  projectPath?: string;
  isPlanning: boolean;
  transcriptFocused?: boolean;
  transcriptScrolled?: boolean;
}): string {
  const helpHint = `${keybindingLabel("help.toggle")} Help`;
  if (transcriptFocused) return width >= 72 ? `↑↓ Select · Enter Toggle · Esc Back · ${helpHint}` : `Esc Back · ${helpHint}`;
  if (transcriptScrolled) return width >= 64 ? `↑ Scrolled · End Latest · ${helpHint}` : `↑ Scrolled · ${helpHint}`;
  if (shellMode) return `cwd: ${shellCwd ?? projectPath ?? ""} · ${helpHint}`;
  if (isPlanning && width >= 68) return `/execute · /verify · ${helpHint}`;
  if (width >= 76) return `${keybindingLabel("context.inspect")} Context · ${helpHint}`;
  return helpHint;
}

export const ComposerFrame = React.memo(function ComposerFrame({
  children,
  width,
  session,
  shellMode,
  shellCwd,
  approvalMode = "request-approval",
  approvalLabel,
  approvalTone,
  memoryEnabled = false,
  memoryUnavailable = false,
  compact = false,
  editingQueueLabel,
  transcriptFocused = false,
  transcriptScrolled = false,
  contextOpen = false,
  routingOverride,
}: {
  children: React.ReactNode;
  width: number;
  session?: Session;
  shellMode: boolean;
  shellCwd?: string;
  approvalMode?: ApprovalMode;
  approvalLabel?: string;
  approvalTone?: "muted" | "warning";
  memoryEnabled?: boolean;
  memoryUnavailable?: boolean;
  compact?: boolean;
  editingQueueLabel?: string;
  transcriptFocused?: boolean;
  transcriptScrolled?: boolean;
  contextOpen?: boolean;
  routingOverride?: { routingMode: Session["routingMode"]; route: Route; manualWorkflow?: ManualWorkflow };
}) {
  const theme = useTheme(session?.kind);
  const isPlanning = session?.kind === "planning";
  const ruleWidth = Math.max(1, width - 4);
  const mode = routingModeLabel(routingOverride ?? session, shellMode);
  const approval = shellMode
    ? approvalMode === "full-access" ? "Full Access" : approvalMode === "limited" ? "Limited" : "Request Approval"
    : approvalLabel ?? (approvalMode === "full-access" ? "Full Access" : approvalMode === "limited" ? "Limited" : "Request Approval");
  const fullAccess = shellMode
    ? approvalMode === "full-access"
    : approvalTone !== undefined
      ? approvalTone === "warning"
      : approvalLabel
        ? /^Full access$/i.test(approval) || /\((?:override unavailable|unverified|requested |.*unsupported)\)$/i.test(approval)
        : approval.toLowerCase().includes("full access");
  const layout = terminalLayout(width);
  const ctxPercent = session && contextPercent(measuredContext(session));
  const ctxColor = ctxPercent !== undefined && ctxPercent >= 90
    ? theme.error
    : ctxPercent !== undefined && ctxPercent >= 75
      ? theme.warning
      : contextOpen
        ? theme.focus
        : theme.muted;
  const ctxText = contextLabel(session);
  const metaPrefix = `${isPlanning ? "◈ PLANNING · " : ""}${mode} · ${ctxText}`;
  const rightHint = composerStatusHint({
    width,
    shellMode,
    shellCwd,
    projectPath: session?.projectPath,
    isPlanning,
    transcriptFocused,
    transcriptScrolled,
  });
  return (
    <Box flexDirection="column" width="100%" marginTop={compact ? 0 : 1} flexShrink={0}>
      <ThemedRule width={ruleWidth} />
      {children}
      {editingQueueLabel ? <Text color={theme.warning} bold wrap="truncate">{editingQueueLabel}</Text> : null}
      {compact ? (
        <Box justifyContent="space-between" width="100%" gap={1}>
          <Box flexShrink={1}>
            <Text color={theme.muted} wrap="truncate">{`${isPlanning ? "◈ PLAN · " : ""}${mode} · `}</Text>
            <Text color={ctxColor} bold={contextOpen} wrap="truncate">{ctxText}</Text>
            <Text color={theme.muted}> · </Text>
            <Text color={fullAccess ? theme.warning : theme.muted} bold={fullAccess} wrap="truncate">{approval}</Text>
          </Box>
          <Box flexShrink={0}><Text color={theme.dim}>{`${keybindingLabel("help.toggle")} Help`}</Text></Box>
        </Box>
      ) : (
        <>
          <ThemedRule width={ruleWidth} />
          <Box flexDirection={layout.narrow ? "column" : "row"} justifyContent="space-between" gap={layout.narrow ? 0 : 2} width="100%">
            {layout.narrow ? (
              <>
                <Text wrap="truncate">
                  <Text color={theme.muted}>{`${isPlanning ? "◈ PLANNING · " : ""}${mode} · `}</Text>
                  <Text color={ctxColor} bold={contextOpen}>{ctxText}</Text>
                </Text>
                <Box justifyContent="space-between" width="100%" gap={1}>
                <Text color={fullAccess ? theme.warning : theme.muted} bold={fullAccess} wrap="truncate">{approval}</Text>
                  <Text color={theme.dim} wrap="truncate">{rightHint}</Text>
                </Box>
              </>
            ) : (
              <>
                <Box flexShrink={1}>
                  <Text color={theme.muted} wrap="truncate">{`${isPlanning ? "◈ PLANNING · " : ""}${mode} · `}</Text>
                  <Text color={ctxColor} bold={contextOpen} wrap="truncate">{ctxText}</Text>
                  <Text color={theme.muted} wrap="truncate"> · </Text>
                  <Text color={fullAccess ? theme.warning : theme.muted} bold={fullAccess} wrap="truncate">{approval}</Text>
                </Box>
                <Box flexShrink={0}>
                  <Text color={isPlanning || transcriptFocused ? theme.accent : transcriptScrolled ? theme.warning : theme.dim} wrap="truncate">{rightHint}</Text>
                </Box>
              </>
            )}
          </Box>
          {memoryEnabled ? <Text color={memoryUnavailable ? theme.warning : theme.secondary} wrap="truncate">Memory Enabled{memoryUnavailable ? ' · connection/configuration unavailable' : ''}</Text> : null}
        </>
      )}
    </Box>
  );
});
