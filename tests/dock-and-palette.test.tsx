import React from "react";
import { stripVTControlCharacters } from "node:util";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import {
  ConversationPicker,
  estimateConversationPickerRows,
  MAX_DOCK_CONVERSATIONS,
} from "../src/components/ConversationPicker.js";
import { resolveConversationSelectionIndex, type ConversationChoice } from "../src/components/conversation-menu-utils.js";
import { CommandMenu, MAX_COMMAND_MENU_RESULTS, measureCommandMenuLayout } from "../src/components/CommandMenu.js";

function makeChoices(count: number): ConversationChoice[] {
  return Array.from({ length: count }, (_, i) => {
    const repo = Math.floor(i / 140);
    return {
      id: `conv-${String(i).padStart(4, "0")}`,
      title: `Conversation ${i}`,
      prompt: `Prompt ${i}`,
      projectPath: `/repos/project-${repo}`,
      section: i < 2 ? "pace" : "saved",
      sectionTitle: i < 2 ? "This pace" : `project-${repo}`,
      sectionKey: i < 2 ? "pace" : `/repos/project-${repo}`,
      state: i === 0 ? "running" : "ready",
      updatedAt: new Date(1_700_000_000_000 - i * 1000).toISOString(),
    };
  });
}

describe("conversations dock and command palette caps", () => {
  it("caps dock to 10 visible conversations at 527+ items, adapts down, preserves search/deep selection, and keeps exact row parity", () => {
    const choices = makeChoices(550);
    expect(MAX_DOCK_CONVERSATIONS).toBe(10);

    const roomyRows = estimateConversationPickerRows({
      choices,
      activeId: choices[0]!.id,
      focused: true,
      selectedIndex: 300,
      maxHeight: 24,
    });
    const roomyText = stripVTControlCharacters(renderToString(
      <ConversationPicker
        choices={choices}
        activeId={choices[0]!.id}
        focused
        selectedIndex={300}
        width={60}
        maxHeight={24}
      />,
      { columns: 60 },
    ));
    const roomyLines = roomyText.trimEnd().split("\n");
    expect(roomyLines).toHaveLength(roomyRows);
    expect(roomyText).toContain("Showing 10 of 550");
    expect(roomyText).toContain("Conversation 300");

    // Smaller terminal adapts downward cleanly
    const tightText = stripVTControlCharacters(renderToString(
      <ConversationPicker
        choices={choices}
        activeId={choices[0]!.id}
        focused
        selectedIndex={300}
        width={60}
        maxHeight={8}
      />,
      { columns: 60 },
    ));
    expect(tightText.trimEnd().split("\n").length).toBeLessThanOrEqual(8);
    expect(tightText).toContain("Conversation 300");

    // Search accesses deep entries beyond visible window
    const searched = stripVTControlCharacters(renderToString(
      <ConversationPicker
        choices={choices}
        activeId={choices[0]!.id}
        focused
        selectedIndex={0}
        searchQuery="Conversation 548"
        width={60}
        maxHeight={12}
      />,
      { columns: 60 },
    ));
    expect(searched).toContain("Conversation 548");
    expect(searched).not.toContain("Showing 10 of 550");
  });

  it("keeps selection stable by ID across background reordering and evaluates large lists quickly", () => {
    const original = makeChoices(1200);
    const trackedId = original[7]!.id;
    const reordered = [original[7]!, ...original.filter(item => item.id !== trackedId)];
    expect(resolveConversationSelectionIndex(reordered, trackedId, 7)).toBe(0);

    const start = performance.now();
    for (let i = 0; i < 20; i++) {
      estimateConversationPickerRows({ choices: original, maxHeight: 16, focused: true, selectedIndex: i * 10 });
    }
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("preserves approved 8-result CommandMenu cap with exact measureCommandMenuLayout parity at 210+ entries", () => {
    expect(MAX_COMMAND_MENU_RESULTS).toBe(8);
    const commands = Array.from({ length: 210 }, (_, i) => (i < 10 ? `/cmd-${i}` : `/@skill-${i}`));
    const skills = new Set(commands.slice(10));
    const descriptions = Object.fromEntries(commands.map(cmd => [cmd, `Description for ${cmd}`]));

    const layout = measureCommandMenuLayout({ matches: commands, selectedIndex: 8, maxHeight: 20, skillNames: skills });
    expect(layout.end - layout.start).toBe(8);
    const text = stripVTControlCharacters(renderToString(
      <CommandMenu
        matches={commands}
        descriptions={descriptions}
        selectedIndex={8}
        width={80}
        maxHeight={20}
        skillNames={skills}
      />,
      { columns: 80 },
    ));
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(layout.rows);
    expect(text).toContain("of 210");
  });
});
