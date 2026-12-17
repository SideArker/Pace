import type { UiMode } from "../shared/types.js";
import { ColorSchemeContext } from "../shared/colors.js";
import { FocusProvider } from "../ui/input/index.js";
import { AppView } from "./app/AppView.js";
import { useAppController } from "./app/useAppController.js";

export { commands, isRegisteredCommand, commandArguments, skillArguments, normalizeNewCommand } from "./app/commands.js";

function AppRoot({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  const model = useAppController(onClear, mode);
  return <ColorSchemeContext value={model.config?.colorScheme ?? "default"}><AppView model={model} /></ColorSchemeContext>;
}

export default function App({ onClear, mode = "inline" }: { onClear: () => void; mode?: UiMode }) {
  return <FocusProvider><AppRoot onClear={onClear} mode={mode} /></FocusProvider>;
}
