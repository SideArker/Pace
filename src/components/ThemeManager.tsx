import { useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme, type ColorScheme } from "../shared/colors.js";
import { computeManagerShellLayout, ManagerList, ManagerShell, type ManagerNavItem } from "../ui/layouts/ManagerShell.js";
import { ThemePreview } from "./ThemePreview.js";

const descriptions: Record<ColorScheme, string> = {
  default: "Sky, mint and indigo",
  ocean: "Cyan, blue and violet",
  warm: "Peach, gold and pink",
  forest: "Green, lime and teal",
  rose: "Rose, pink and magenta",
  violet: "Violet and lavender",
  amber: "Gold, cream and orange",
  slate: "Silver, gray and blue",
  christmas: "Candy cane red and snow white",
  mono: "Terminal foreground",
};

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

  const navItems: ManagerNavItem[] = COLOR_SCHEMES.map(name => ({
    id: name,
    label: name,
    subtitle: layout.compact ? undefined : descriptions[name],
    badge: name === scheme ? "✓" : undefined,
    badgeTone: "success",
  }));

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
            <ManagerList
              items={navItems}
              selectedIndex={index}
              width={layout.navWidth - 1}
              maxRows={layout.bodyHeight - 1}
              focused
            />
          ) : layout.bodyHeight >= 11 ? (
            <Box flexDirection="column" width={layout.contentWidth}>
              <ManagerList
                items={navItems}
                selectedIndex={index}
                width={layout.contentWidth}
                maxRows={Math.max(1, Math.min(4, Math.floor((layout.bodyHeight - 1) / 2)))}
                focused
              />
              <Box marginTop={1} flexShrink={1} overflowY="hidden">
                <ThemePreview scheme={selected} width={layout.contentWidth} compact />
              </Box>
            </Box>
          ) : (
            <ManagerList
              items={navItems}
              selectedIndex={index}
              width={layout.contentWidth}
              maxRows={Math.max(1, layout.bodyHeight - 1)}
              focused
            />
          )
        }
        detail={
          <ThemePreview
            scheme={selected}
            width={Math.max(12, layout.detailWidth)}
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
