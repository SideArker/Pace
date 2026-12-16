import React from "react";
import { renderToString, Text } from "ink";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { COLOR_SCHEMES, ColorSchemeContext, colorCapability, getTheme } from "../src/ui/theme/tokens.js";
import { Dialog, Divider, KeyHint, KeyHintRow, Panel, StatusBadge } from "../src/ui/primitives/index.js";

describe("semantic theme tokens and shared primitives", () => {
  it("exposes semantic tokens across all 10 schemes while keeping mono undefined and planning accent-scoped", () => {
    for (const scheme of COLOR_SCHEMES) {
      const normal = getTheme("normal", scheme);
      const planning = getTheme("planning", scheme);
      if (scheme === "mono") {
        expect(Object.values(normal).every(v => v === undefined)).toBe(true);
        expect(Object.values(planning).every(v => v === undefined)).toBe(true);
      } else {
        expect(normal.focus).toBeTruthy();
        expect(normal.borderFocus).toBeTruthy();
        expect(normal.diffAdd).toBe(normal.success);
        expect(normal.diffRemove).toBe(normal.error);
        expect(normal.user).toBeTruthy();
        expect(normal.agent).toBeTruthy();
        // Planning retains user's scheme surface/border/status and overrides accent/focus/badge.
        expect(planning.border).toBe(normal.border);
        expect(planning.panel).toBe(normal.panel);
        expect(planning.accent).not.toBe(normal.accent);
        expect(planning.primary).not.toBe(normal.primary);
      }
    }
  });

  it("detects terminal color capabilities and mono fallbacks", () => {
    expect(colorCapability({ isTTY: false }, {})).toBe("mono");
    expect(colorCapability({ isTTY: true }, { NO_COLOR: "1", COLORTERM: "truecolor" })).toBe("mono");
    expect(colorCapability({ isTTY: true }, { TERM: "dumb" })).toBe("mono");
    expect(colorCapability({ isTTY: true }, { COLORTERM: "truecolor" })).toBe("truecolor");
    expect(colorCapability({ isTTY: true }, { TERM: "xterm-256color" })).toBe("256");
    expect(colorCapability({ isTTY: true, getColorDepth: () => 24 }, {})).toBe("truecolor");
  });

  it.each([40, 80])("renders Panel, Dialog, Divider, StatusBadge, and KeyHintRow within %i columns", width => {
    const out = stripVTControlCharacters(renderToString(
      <ColorSchemeContext value="violet">
        <Panel width={width} height={14} title="Theme & Primitives" badge={<StatusBadge label="READY" tone="success" />} focused footer={<KeyHintRow items={[{ keys: "F1", label: "Help" }, { keys: "Esc", label: "Close" }]} />}>
          <Divider width={width - 2} label="Details" />
          <Dialog title="Confirm" tone="warning" width={width - 2} footer={<KeyHint keys="Enter" label="Proceed" active />}>
            <Text>Check semantic border and focus.</Text>
          </Dialog>
        </Panel>
      </ColorSchemeContext>,
      { columns: width },
    ));
    expect(out).toContain("Theme & Primitives");
    expect(out).toContain("READY");
    expect(out).toContain("Details");
    expect(out).toContain("Confirm");
    expect(out).toContain("F1");
    expect(out).toContain("Help");
    for (const line of out.trimEnd().split("\n")) {
      expect(stringWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});
