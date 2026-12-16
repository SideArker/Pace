import { useTheme } from "../shared/colors.js";
import { Box, Text } from "ink";
import type { Progress } from "../core/agent.js";
import { Dialog } from "../ui/primitives/Dialog.js";
import { displayCommand } from "./shell-runner.js";

export function ApprovalPanel({ approval }: { approval: Extract<Progress, { kind: "approval" }> }) {
  const theme = useTheme();
  const footer = approval.options
    ? "Choose a numbered option · N cancel request · Esc twice cancel turn"
    : "Y approve once · N decline · Esc twice to cancel turn";
  return (
    <Dialog title="Approval required" tone="warning" footer={<Text color={theme.warning}>{footer}</Text>}>
      <Text>{displayCommand(approval.command)}</Text>
      {approval.cwd ? <Text dimColor>in {approval.cwd}</Text> : null}
      {approval.reason ? <Text dimColor>{approval.reason}</Text> : null}
      {approval.options ? (
        <Box flexDirection="column">
          {approval.options.map((option, index) => (
            <Text key={option.optionId}>{index + 1} {option.name} · {option.kind}</Text>
          ))}
        </Box>
      ) : null}
    </Dialog>
  );
}
