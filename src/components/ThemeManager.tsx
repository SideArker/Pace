import { useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { computeManagerShellLayout, ManagerShell } from "../ui/layouts/ManagerShell.js";
import { ThemePreview } from "./ThemePreview.js";

function ThemeSwatchList({
  selectedIndex,
  activeScheme,
  width,
  maxRows,
}: {
  selectedIndex: number;
  activeScheme: ColorScheme;
  width: number;
  maxRows: number;
}) {
  const safeRows = Math.max(1, maxRows);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(safeRows / 2), Math.max(0, COLOR_SCHEMES.length - safeRows)));
  const visible = COLOR_SCHEMES.slice(start, start + safeRows);
  const selectedTheme = getTheme(undefined, COLOR_SCHEMES[selectedIndex] ?? activeScheme);
  return (
    <Box flexDirection="column" width={Math.max(1, width)}>
      {visible.map((name, offset) => {
        const idx = start + offset;
        const selected = idx === selectedIndex;
        const itemTheme = getTheme(undefined, name);
        const label = name[0]!.toUpperCase() + name.slice(1);
        const check = name === activeScheme ? " ✓" : "";
        return (
          <Box
            key={name}
            flexDirection="row"
            justifyContent="space-between"
            width={Math.max(1, width)}
            backgroundColor={selected ? selectedTheme.badgeBg : undefined}
          >
            <Text color={selected ? selectedTheme.foreground : undefined} bold={selected} wrap="truncate-end">
              {selected ? "❯ " : "  "}{label}{check}
            </Text>
            <Box flexShrink={0}>
              <Text>
                <Text color={itemTheme.primary}>●</Text>
                <Text color={itemTheme.secondary}>●</Text>
                <Text color={itemTheme.accent}>●</Text>
              </Text>
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}

export function ThemeManager({ scheme, width, height, onSave, onClose }: {
  scheme: ColorScheme; width: number; height: number;
  onSave: (scheme: ColorScheme) => Promise<void>; onClose: () => void;
}) {
  const [index, setIndex] = useState(Math.max(0, COLOR_SCHEMES.indexOf(scheme)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const selected = COLOR_SCHEMES[index]!;
  const theme = getTheme(undefined, selected);
  const layout = computeManagerShellLayout(width, height, { navRatio: 0.28, hasActions: Boolean(error || saving) });

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (pending.current) return false;
    if (matchesKeybinding("manager.close", input, key)) { onClose(); return true; }
    if (key.upArrow || key.downArrow || key.tab) {
      const direction = key.upArrow || (key.tab && key.shift) ? -1 : 1;
      setIndex(value => (value + direction + COLOR_SCHEMES.length) % COLOR_SCHEMES.length);
      setError(undefined);
      return true;
    }
    if (key.return) {
      pending.current = true; setSaving(true); setError(undefined);
      void onSave(selected).catch(failure => {
        setError(`Could not save color scheme: ${String(failure)}`);
      }).finally(() => { pending.current = false; setSaving(false); });
      return true;
    }
    return false;
  }, { scope: "manager" });

  return (
    <ColorSchemeContext value={selected}>
      <ManagerShell
        title="Settings"
        breadcrumb="Themes"
        backLabel="Esc Back"
        width={width}
        height={height}
        navTitle="THEME"
        nav={
          layout.split ? (
            <ThemeSwatchList
              selectedIndex={index}
              activeScheme={scheme}
              width={layout.navWidth - 1}
              maxRows={layout.bodyHeight - 1}
            />
          ) : layout.bodyHeight >= 11 ? (
            <Box flexDirection="column" width={layout.contentWidth}>
              <ThemeSwatchList
                selectedIndex={index}
                activeScheme={scheme}
                width={layout.contentWidth}
                maxRows={Math.max(1, Math.min(5, Math.floor((layout.bodyHeight - 1) / 2)))}
              />
              <Box marginTop={1} flexShrink={1} overflowY="hidden">
                <ThemePreview scheme={selected} width={layout.contentWidth} compact />
              </Box>
            </Box>
          ) : (
            <ThemeSwatchList
              selectedIndex={index}
              activeScheme={scheme}
              width={layout.contentWidth}
              maxRows={Math.max(1, layout.bodyHeight - 1)}
            />
          )
        }
        detail={
          <ThemePreview
            scheme={selected}
            width={Math.max(12, layout.detailWidth)}
            height={layout.bodyHeight}
            compact={layout.compact || height < 24}
          />
        }
        pane="nav"
        focusPane="nav"
        error={error}
        actions={saving ? <Text color={theme.warning}>Saving…</Text> : undefined}
        footer={width < 50 ? "↑/↓/Tab · Enter save · Esc cancel" : "↑/↓/Tab preview · Enter save · Esc cancel"}
      />
    </ColorSchemeContext>
  );
}
