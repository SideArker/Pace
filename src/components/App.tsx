import type { UiMode } from "../shared/types.js";
import { ColorSchemeContext } from "../shared/colors.js";
import { FocusProvider } from "../ui/input/index.js";
import { supportsAnimation } from "../shared/colors.js";
import { useStdout } from "ink";
import { interactiveInkOptions } from "../entrypoints/terminal-options.js";
import { AnimationTickProvider } from "./animation-tick.js";
import { AppView } from "./app/AppView.js";
import { useAppController } from "./app/useAppController.js";

export { commands, isRegisteredCommand, commandArguments, skillArguments, normalizeNewCommand } from "./app/commands.js";

function AppRoot({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  const model = useAppController(onClear, mode);
  const { stdout } = useStdout();
  const animate = supportsAnimation(stdout, process.env, model.config?.colorScheme);
  const active = model.runningIds.length > 0 || model.shellJobs > 0 || model.processes.length > 0 || model.hasActiveThinking;
  const activeFrameMs = Math.max(16, Math.round(1000 / interactiveInkOptions.maxFps));
  const intervalMs = !active ? 0 : !animate ? 1000 : model.hasActiveThinking ? 100 : model.questionAnsweredAt.current.size === 0 ? activeFrameMs : 1000;
  return <ColorSchemeContext value={model.config?.colorScheme ?? "default"}>
    <AnimationTickProvider intervalMs={intervalMs}><AppView model={model} /></AnimationTickProvider>
  </ColorSchemeContext>;
}

export default function App({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  return <FocusProvider><AppRoot onClear={onClear} mode={mode} /></FocusProvider>;
}
