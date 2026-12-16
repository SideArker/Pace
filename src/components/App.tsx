import { ColorSchemeContext } from "../shared/colors.js";
import { FocusProvider } from "../ui/input/index.js";
import { AppView } from "./app/AppView.js";
import { useAppController } from "./app/useAppController.js";

export { commands, isRegisteredCommand, commandArguments, skillArguments, normalizeNewCommand } from "./app/commands.js";

function AppRoot({ onClear }: { onClear: () => void }) {
  const model = useAppController(onClear);
  return <ColorSchemeContext value={model.config?.colorScheme ?? "default"}><AppView model={model} /></ColorSchemeContext>;
}

export default function App({ onClear }: { onClear: () => void }) {
  return <FocusProvider><AppRoot onClear={onClear} /></FocusProvider>;
}
