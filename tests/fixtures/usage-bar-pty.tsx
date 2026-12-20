import React, { useEffect } from "react";
import { Box, Text, render, useInput, useStdout } from "ink";
import { UsageBar, resolveUsageLayout } from "../../src/components/UsageBar.js";
import type { AgentUsage } from "../../src/integrations/usage.js";

const windows = [5, 60, 120, 300, 480, 720, 1440, 10080, 43200].map((windowDurationMins, index) => ({
  usedPercent: (index + 1) * 7,
  windowDurationMins,
}));
const providers: AgentUsage[] = [{ agent: "codex", limits: { windows } }];
let instance: ReturnType<typeof render> | undefined;

function Probe() {
  const { stdout } = useStdout();
  useInput((input, key) => {
    if (!key.ctrl || input !== "c") return;
    instance?.unmount();
    setTimeout(() => process.exit(0), 80);
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      const layout = resolveUsageLayout(providers, { width: 58, height: 36, display: { mode: "smart" } });
      process.stdout.write(`USAGE_FIXTURE_RESULT=${JSON.stringify({ selected: layout.selected.bars.length, height: 36 })}\n`);
    }, 350);
    return () => clearTimeout(timer);
  }, []);

  const rows = stdout.rows ?? 42;
  return (
    <Box flexDirection="column" width={stdout.columns ?? 120} height={rows - 1} overflowY="hidden">
      <Text>P06_USAGE_DOCK_PTY</Text>
      <Box flexDirection="row" width={stdout.columns ?? 120} height={rows - 2} gap={1}>
        <Box flexDirection="column" width={58} height={rows - 2} justifyContent="space-between">
          <Text>TRANSCRIPT_AREA</Text>
          <Text>FIXED_COMPOSER</Text>
        </Box>
        <Box flexDirection="column" width={58} height={rows - 2}>
          <Text>RIGHT_DOCK_USAGE</Text>
          <UsageBar providers={providers} width={58} height={36} display={{ mode: "smart" }} />
        </Box>
      </Box>
    </Box>
  );
}

instance = render(<Probe />, { alternateScreen: true, exitOnCtrlC: false, patchConsole: false, maxFps: 25 });
