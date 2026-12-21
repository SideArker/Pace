import type { UiMode } from "../shared/types.js";
import { ColorSchemeContext } from "../shared/colors.js";
import { FocusProvider } from "../ui/input/index.js";
import { supportsAnimation } from "../shared/colors.js";
import { useStdout } from "ink";
import { AnimationTickProvider } from "./animation-tick.js";
import { AppView } from "./app/AppView.js";
import { useAppController } from "./app/useAppController.js";

export { commands, isRegisteredCommand, commandArguments, skillArguments, normalizeNewCommand } from "./app/commands.js";

function AppRoot({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  const model = useAppController(onClear, mode);
  const { stdout } = useStdout();
  const animate = supportsAnimation(stdout, process.env, model.config?.colorScheme);
  const activeThinking = model.lines.some(line => line.activity?.category === "thinking" && !line.activity.completed);
  const active = model.runningIds.length > 0 || !!model.shellJobs || model.processes.length > 0 || activeThinking;
  const intervalMs = !active ? 0 : activeThinking ? 100 : animate && model.questionAnsweredAt.current.size === 0 ? 40 : 1000;
  return <ColorSchemeContext value={model.config?.colorScheme ?? "default"}>
    <AnimationTickProvider intervalMs={intervalMs}><AppView model={model} /></AnimationTickProvider>
  </ColorSchemeContext>;
}

export default function App({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  return <FocusProvider><AppRoot onClear={onClear} mode={mode} /></FocusProvider>;
}
