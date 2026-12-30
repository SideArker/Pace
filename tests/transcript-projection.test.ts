import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { acpContentText, acpToolDetail } from "../src/integrations/acp-content.js";
import { ActiveActivityIndex } from "../src/components/active-activity-index.js";
import { truncateActivityPayload } from "../src/components/shell-runner.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { newSession } from "../src/core/sessions.js";
import { Transcript, TranscriptBlocksView } from "../src/components/Transcript.js";
import { TranscriptHistory } from "../src/components/transcript-history.js";
import { countWrappedDisplayText, wrapDisplayText, wrapDisplayTextWindow } from "../src/components/display-wrap.js";
import {
  buildViewportSlice,
  activityGroupTargetRowOffset,
  formatActivityTitle,
  measureTranscriptBlock,
  measureProjectedActivityItem,
  nextExpansionLevel,
  parseResolvedQuestion,
  projectTranscript,
  searchTranscriptBlocks,
  TranscriptExpandableTargetCache,
  TranscriptProjectionCache,
  TranscriptSearchIndex,
  TranscriptViewportCache,
  type TranscriptLine,
} from "../src/ui/features/transcript-projection.js";

function activity(id: number, label: string, overrides: Partial<NonNullable<TranscriptLine["activity"]>> = {}, extra: Partial<TranscriptLine> = {}): TranscriptLine {
  return {
    id,
    role: "activity",
    sourceId: `tool-${id}`,
    text: label,
    spaceBefore: false,
    activity: { category: "tool", toolKind: "read", completed: true, outcome: "success", ...overrides },
    ...extra,
  };
}

describe("shared transcript projection", () => {
  it("counts and windows wrapped Unicode rows without materializing the full display", () => {
    const samples = [
      "",
      "a\nb\n",
      "wide 👩🏽‍💻 and 漢字",
      "e\u0301 decomposed accents",
      "one   two\tthree",
      "ordinary ASCII words and repeated spacing",
      "a".repeat(513),
    ];
    for (const sample of samples) {
      for (const width of [1, 2, 5, 17]) {
        const rows = wrapDisplayText(sample, width, { allowOverflow: true });
        expect(countWrappedDisplayText(sample, width)).toBe(rows.length);
        for (let offset = 0; offset < rows.length + 2; offset += 1) {
          expect(wrapDisplayTextWindow(sample, width, offset, 3)).toEqual(rows.slice(offset, offset + 3));
        }
        const owner = {};
        expect(countWrappedDisplayText(sample, width, owner)).toBe(rows.length);
        for (let offset = 0; offset < rows.length + 2; offset += 1) {
          expect(wrapDisplayTextWindow(sample, width, offset, 3, owner)).toEqual(rows.slice(offset, offset + 3));
        }
      }
    }
  });

  it("uses sparse wrap checkpoints inside one very long physical line", () => {
    const source = `${"a".repeat(2_000)} 👩🏽‍💻 ${"漢字".repeat(2_000)}`;
    const owner = {};
    const fullRows = wrapDisplayText(source, 20, { allowOverflow: true });
    expect(countWrappedDisplayText(source, 20, owner)).toBe(fullRows.length);
    for (const offset of [0, 62, 63, 64, 127, 128, fullRows.length - 4]) {
      expect(wrapDisplayTextWindow(source, 20, offset, 3, owner)).toEqual(fullRows.slice(offset, offset + 3));
    }
  });

  it("renders only the visible rows of a long transcript message", () => {
    const text = Array.from({ length: 500 }, (_, index) => `row-${String(index).padStart(3, "0")} 東京 👩🏽‍💻`).join("\n");
    const blocks = projectTranscript([{ id: 1, role: "codex", text, spaceBefore: false }]);
    const slice = buildViewportSlice(blocks, 40, 12, { autoFollow: false, anchorBlockKey: blocks[0]!.key, anchorLineOffset: 200 });
    const rowWindows = new Map(slice.blocks.map(item => [item.block.key, {
      offset: item.rowOffset ?? 0,
      rows: item.visibleRows ?? item.rowCount,
      totalRows: item.rowCount,
      activityItems: item.visibleActivityItems,
      activityToggleVisible: item.activityToggleVisible,
    }]));
    const rendered = renderToString(React.createElement(TranscriptBlocksView, {
      blocks: slice.blocks.map(item => item.block),
      outputsExpanded: false,
      detailsExpanded: false,
      width: 40,
      rowWindows,
    }), { columns: 40 });
    expect(rendered).toContain("row-200");
    expect(rendered).toContain("row-211");
    expect(rendered).not.toContain("row-199");
    expect(rendered).not.toContain("row-212");
  });

  it("keeps the inline renderer to the newest physical rows of a huge message", () => {
    const text = Array.from({ length: 500 }, (_, index) => `inline-${String(index).padStart(3, "0")}`).join("\n");
    const rendered = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "codex", text, spaceBefore: false }],
      outputsExpanded: false,
      detailsExpanded: false,
      width: 40,
      maxRows: 12,
    }), { columns: 40 });
    expect(rendered).toContain("inline-488");
    expect(rendered).toContain("inline-499");
    expect(rendered).not.toContain("inline-487");
  });

  it("renders bounded windows for huge plan and info entries", () => {
    const planText = Array.from({ length: 500 }, (_, index) => `plan-${String(index).padStart(3, "0")}`).join("\n");
    const infoText = Array.from({ length: 500 }, (_, index) => `info-${String(index).padStart(3, "0")}`).join("\n");
    const cases = [
      { id: 1, role: "plan" as const, text: planText, spaceBefore: false },
      { id: 2, role: "info" as const, text: infoText, spaceBefore: false },
    ];
    for (const line of cases) {
      const blocks = projectTranscript([line]);
      const slice = buildViewportSlice(blocks, 40, 12, {
        autoFollow: false,
        anchorBlockKey: blocks[0]!.key,
        anchorLineOffset: 200,
      }, { outputsExpanded: line.role === "plan" });
      const rowWindows = new Map(slice.blocks.map(item => [item.block.key, {
        offset: item.rowOffset ?? 0,
        rows: item.visibleRows ?? item.rowCount,
        totalRows: item.rowCount,
      }]));
      const rendered = renderToString(React.createElement(TranscriptBlocksView, {
        blocks: slice.blocks.map(item => item.block),
        outputsExpanded: line.role === "plan",
        detailsExpanded: false,
        width: 40,
        rowWindows,
      }), { columns: 40 });
      const prefix = line.role === "plan" ? "plan" : "info";
      const firstVisible = line.role === "plan" ? 199 : 200;
      expect(rendered).toContain(`${prefix}-${String(firstVisible).padStart(3, "0")}`);
      expect(rendered).toContain(`${prefix}-${String(firstVisible + 11).padStart(3, "0")}`);
      expect(rendered).not.toContain(`${prefix}-${String(firstVisible - 1).padStart(3, "0")}`);
      expect(rendered).not.toContain(`${prefix}-${String(firstVisible + 12).padStart(3, "0")}`);
    }
  });

  it("renders only the visible rows of an expanded activity detail", () => {
    const detail = Array.from({ length: 500 }, (_, index) => `detail-${String(index).padStart(3, "0")}`).join("\n");
    const lines = [
      { id: 1, role: "you" as const, text: "Inspect", spaceBefore: false },
      activity(2, "large output", { detail }),
      { id: 3, role: "codex" as const, text: "Done", spaceBefore: false },
    ];
    const blocks = projectTranscript(lines);
    const group = blocks.find(block => block.kind === "activity-group")!;
    expect(group.kind === "activity-group" ? group.visibleItems.map(item => [item.key, !!item.line.activity?.detail]) : []).toEqual([["src:tool-2", true]]);
    const slice = buildViewportSlice(blocks, 40, 12, {
      autoFollow: false,
      anchorBlockKey: group.key,
      anchorLineOffset: 50,
    }, { expandedActionKeys: new Set(["src:tool-2"]) });
    expect(slice.blocks.map(item => [item.block.kind, item.rowOffset, item.visibleRows, item.rowCount])).toEqual([["activity-group", 50, 12, 501]]);
    const rowWindows = new Map(slice.blocks.map(item => [item.block.key, {
      offset: item.rowOffset ?? 0,
      rows: item.visibleRows ?? item.rowCount,
      totalRows: item.rowCount,
      activityItems: item.visibleActivityItems,
      activityToggleVisible: item.activityToggleVisible,
    }]));
    const rendered = renderToString(React.createElement(TranscriptBlocksView, {
      blocks: slice.blocks.map(item => item.block),
      outputsExpanded: false,
      detailsExpanded: false,
      width: 40,
      expandedActionKeys: new Set(["src:tool-2"]),
      rowWindows,
    }), { columns: 40 });
    expect(rendered).toContain("detail-049");
    expect(rendered).toContain("detail-060");
    expect(rendered).not.toContain("detail-048");
    expect(rendered).not.toContain("detail-061");
  });

  it("keeps expanded Bash output row-bounded when scrolling a large activity item", () => {
    const output = Array.from({ length: 500 }, (_, index) => `bash-output-${String(index).padStart(3, "0")}`).join("\n");
    const lines = [
      { id: 1, role: "codex" as const, text: "Running Bash", spaceBefore: false },
      activity(2, "Bash: echo output", { category: "command", detail: output }, { sourceId: "shell-2" }),
    ];
    const blocks = projectTranscript(lines);
    const group = blocks.find(block => block.kind === "activity-group");
    if (!group || group.kind !== "activity-group") throw new Error("Expected activity group");
    const expandedKeys = new Set([group.visibleItems[0]!.key]);
    const slice = buildViewportSlice(blocks, 40, 12, {
      autoFollow: false,
      anchorBlockKey: group.key,
      anchorLineOffset: 100,
    }, { livePreview: true, expandedActionKeys: expandedKeys });
    const itemWindow = slice.blocks[0]?.visibleActivityItems?.[0];
    expect(itemWindow).toBeDefined();
    const firstOutputRow = Math.max(0, itemWindow!.offset - 1);
    const rowWindows = new Map(slice.blocks.map(item => [item.block.key, {
      offset: item.rowOffset ?? 0,
      rows: item.visibleRows ?? item.rowCount,
      totalRows: item.rowCount,
      activityItems: item.visibleActivityItems,
      activityToggleVisible: item.activityToggleVisible,
    }]));
    const rendered = renderToString(React.createElement(TranscriptBlocksView, {
      blocks: slice.blocks.map(item => item.block),
      outputsExpanded: false,
      detailsExpanded: false,
      width: 40,
      expandedActionKeys: expandedKeys,
      livePreview: true,
      rowWindows,
    }), { columns: 40 });

    expect(rendered).toContain(`bash-output-${String(firstOutputRow).padStart(3, "0")}`);
    expect(rendered).toContain(`bash-output-${String(firstOutputRow + 11).padStart(3, "0")}`);
    expect(rendered).not.toContain(`bash-output-${String(firstOutputRow - 1).padStart(3, "0")}`);
    expect(rendered).not.toContain(`bash-output-${String(firstOutputRow + 12).padStart(3, "0")}`);
  });

  it("selects and renders a viewport window from a huge expanded activity group without walking its items again", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "codex", text: "Inspecting", spaceBefore: false },
      ...Array.from({ length: 2_000 }, (_, index) => activity(index + 2, `tool-${index}`, {
        detail: Array.from({ length: 5 }, (_, row) => `detail-${index}-${row}`).join("\n"),
      })),
    ];
    const group = projectTranscript(lines, { expandAllGroups: true }).find(block => block.kind === "activity-group");
    if (!group || group.kind !== "activity-group") throw new Error("Expected expanded activity group");
    const blocks = [group];
    const expandedActionKeys = new Set([group.visibleItems.at(-1)!.key]);
    const cache = new TranscriptViewportCache();
    const first = buildViewportSlice(blocks, 40, 12, {
      autoFollow: false,
      anchorBlockKey: group.key,
      anchorLineOffset: 1_990,
    }, { livePreview: true, expandedActionKeys }, cache, 1, 0);
    expect(cache.measurementCount).toBe(1);
    expect(first.blocks[0]?.visibleActivityItems?.length).toBeLessThanOrEqual(12);
    expect(first.blocks[0]?.visibleActivityItems?.length).toBeGreaterThan(0);

    const second = buildViewportSlice(blocks, 40, 12, {
      autoFollow: false,
      anchorBlockKey: group.key,
      anchorLineOffset: 2_000,
    }, { livePreview: true, expandedActionKeys }, cache, 1, 0);
    expect(cache.measurementCount).toBe(1);
    const windowedGroup = {
      ...group,
      visibleItems: new Proxy(group.visibleItems, {
        get(target, key, receiver) {
          if (key === Symbol.iterator || key === "map" || key === "flatMap") throw new Error("render walked the whole activity group");
          return Reflect.get(target, key, receiver);
        },
      }),
    };
    const visible = second.blocks[0]!;
    const rendered = renderToString(React.createElement(TranscriptBlocksView, {
      blocks: [windowedGroup],
      outputsExpanded: false,
      detailsExpanded: false,
      width: 40,
      expandedActionKeys,
      rowWindows: new Map([[group.key, {
        offset: visible.rowOffset ?? 0,
        rows: visible.visibleRows ?? visible.rowCount,
        totalRows: visible.rowCount,
        activityItems: visible.visibleActivityItems,
        activityToggleVisible: visible.activityToggleVisible,
      }]]),
    }), { columns: 40 });
    expect(rendered).toContain("detail-1999-0");
    expect(rendered).not.toContain("detail-0-0");
  });

  it("updates expandable keyboard targets from the changed projection tail", () => {
    const blocks = Array.from({ length: 10_000 }, (_, index) => ({
      kind: "entry" as const,
      key: `line-${index}`,
      line: { id: index, role: index === 5_000 ? "plan" as const : "info" as const, text: "row", spaceBefore: false },
    }));
    const cache = new TranscriptExpandableTargetCache();
    expect(cache.get(blocks, 1, 0)).toEqual(["line-5000"]);
    const initialVisits = cache.processedBlockCount;
    blocks[9_999] = { kind: "entry", key: "line-9999", line: { id: 9_999, role: "plan", text: "row", spaceBefore: false } };
    expect(cache.get(blocks, 2, 9_999)).toEqual(["line-5000", "line-9999"]);
    expect(cache.indexOf("line-9999")).toBe(1);
    expect(cache.blockFor("line-9999")).toBe(blocks[9_999]);
    expect(cache.processedBlockCount - initialVisits).toBe(1);
  });

  it("indexes transcript search text once, narrows typed prefixes and refreshes the changed tail", () => {
    const projected = Array.from({ length: 10_000 }, (_, index) => ({
      kind: "entry" as const,
      key: `line-${index}`,
      line: { id: index, role: "info" as const, text: index === 9_999 ? "needle appears here" : `ordinary row ${index}`, spaceBefore: false },
    }));
    const index = new TranscriptSearchIndex();
    expect(index.search(projected, "needle", 1, 0)).toEqual(["line-9999"]);
    expect(index.lastQueryVisitCount).toBe(10_000);
    expect(index.search(projected, "needle appears", 1, 0)).toEqual(["line-9999"]);
    expect(index.lastQueryVisitCount).toBe(1);
    projected[9_999] = {
      kind: "entry",
      key: "line-9999",
      line: { id: 9_999, role: "info", text: "replacement marker", spaceBefore: false },
    };
    expect(index.search(projected, "replacement", 2, 9_999)).toEqual(["line-9999"]);
    expect(index.processedBlockCount).toBe(10_001);
  });

  it("shows 5 latest completed actions plus active, failed, and pending-approval actions and collapses older ones behind +N Actions", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "you", text: "Inspect repo", spaceBefore: false },
      activity(2, "src/a.ts"),
      activity(3, "src/b.ts", { outcome: "failure" }),
      activity(4, "src/c.ts"),
      activity(5, "src/d.ts", {}, { pendingApproval: true }),
      activity(6, "src/e.ts"),
      activity(7, "src/f.ts"),
      activity(8, "src/g.ts"),
      activity(9, "src/h.ts"),
      activity(10, "src/i.ts"),
      activity(11, "src/running.ts", { completed: false, outcome: undefined }),
      { id: 12, role: "codex", text: "Inspection finished.", spaceBefore: false },
      activity(13, "src/after.ts"),
    ];

    const canonicalOrder = lines.map(line => line.text);
    const blocks = projectTranscript(lines);
    expect(blocks.map(b => b.kind)).toEqual(["entry", "activity-group", "entry", "activity-group"]);
    expect(blocks[2]?.kind === "entry" ? blocks[2].line.text : "").toBe("Inspection finished.");

    const firstGroup = blocks[1]!;
    if (firstGroup.kind !== "activity-group") throw new Error("Expected activity group");
    expect(firstGroup.hiddenCount).toBe(2);
    expect(firstGroup.items.map(i => i.line.text)).toEqual([
      "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "src/g.ts", "src/h.ts", "src/i.ts", "src/running.ts",
    ]);
    expect(firstGroup.hiddenItems.map(i => i.line.text)).toEqual(["src/a.ts", "src/c.ts"]);
    expect(firstGroup.visibleItems.map(i => i.line.text)).toEqual([
      "src/b.ts",
      "src/d.ts",
      "src/e.ts",
      "src/f.ts",
      "src/g.ts",
      "src/h.ts",
      "src/i.ts",
      "src/running.ts",
    ]);
    expect(firstGroup.afterMessage).toBe(false);
    // Toggle indicator sits above visible actions in chronological bottom-growing order
    expect(activityGroupTargetRowOffset(firstGroup, firstGroup.key, 100, { expanded: false, livePreview: true }, 2)).toBe(0);
    expect(activityGroupTargetRowOffset(firstGroup, firstGroup.visibleItems[0]!.key, 100, { expanded: false, livePreview: true }, 2)).toBe(1);

    const expandedBlocks = projectTranscript(lines, { expandedGroupKeys: new Set([firstGroup.key]) });
    const expandedGroup = expandedBlocks[1]!;
    if (expandedGroup.kind !== "activity-group") throw new Error("Expected activity group");
    expect(expandedGroup.hiddenCount).toBe(0);
    expect(expandedGroup.visibleItems.map(i => i.line.text)).toEqual(firstGroup.items.map(i => i.line.text));
    expect(lines.map(line => line.text)).toEqual(canonicalOrder);

    const rendered = renderToString(React.createElement(Transcript, {
      lines,
      outputsExpanded: false,
      detailsExpanded: false,
      width: 90,
    }), { columns: 90 });
    expect(rendered).toContain("+2 Actions · Expand");
    expect(rendered).not.toContain("src/a.ts");
    expect(rendered).toContain("src/b.ts");
    expect(rendered).toContain("src/d.ts");
    expect(rendered).toContain("src/running.ts");
    expect(rendered.indexOf("+2 Actions · Expand")).toBeLessThan(rendered.indexOf("src/b.ts"));
    expect(rendered.indexOf("src/b.ts")).toBeLessThan(rendered.indexOf("src/i.ts"));
    expect(rendered.indexOf("src/i.ts")).toBeLessThan(rendered.indexOf("src/running.ts"));
    expect(rendered.indexOf("src/running.ts")).toBeLessThan(rendered.indexOf("Inspection finished."));
  });

  it("preserves activity anchors across interleaved messages, notices and late updates", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "codex", text: "Working", spaceBefore: false, sourceId: "message-1" },
      activity(2, "first", { completed: false }),
      activity(3, "second", { completed: false }),
      { id: 4, role: "codex", text: "Final", spaceBefore: false, sourceId: "message-2" },
      { id: 5, role: "system", text: "Later notice", spaceBefore: false },
      activity(6, "later"),
    ];
    const cache = new TranscriptProjectionCache();
    const options = {};
    const initial = cache.project(lines, options, 0).blocks;
    expect(initial.map(block => block.key)).toEqual(["src:message-1", "group:src:tool-2", "src:message-2", "id:5", "group:src:tool-6"]);
    lines[1] = { ...lines[1]!, activity: { ...lines[1]!.activity!, completed: true } };
    const updated = cache.project(lines, options, 1).blocks;
    expect(updated.map(block => block.key)).toEqual(["src:message-1", "group:src:tool-2", "src:message-2", "id:5", "group:src:tool-6"]);
    expect(updated).toEqual(projectTranscript(lines));
    const group = updated[1]!;
    if (group.kind !== "activity-group") throw new Error("Expected activity group");
    expect(group.visibleItems.map(item => item.line.text)).toEqual(["first", "second"]);
    const expanded = projectTranscript(lines, { expandedGroupKeys: new Set([group.key]) })[1]!;
    if (expanded.kind !== "activity-group") throw new Error("Expected activity group");
    expect(expanded.visibleItems.map(item => item.line.text)).toEqual(["first", "second"]);
  });

  it("keeps an updated action at the same display target and never reverses source event order", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "codex", text: "Working", spaceBefore: false },
      activity(2, "first", { completed: false }, { sourceId: "tool-running" }),
      activity(3, "second", {}, { sourceId: "tool-complete" }),
    ];
    const canonical = lines.map(line => line.sourceId ?? String(line.id));
    const before = projectTranscript(lines).find(block => block.kind === "activity-group");
    if (!before || before.kind !== "activity-group") throw new Error("Expected activity group");
    lines[1] = { ...lines[1]!, text: "first updated", activity: { ...lines[1]!.activity!, completed: true } };
    const after = projectTranscript(lines).find(block => block.kind === "activity-group");
    if (!after || after.kind !== "activity-group") throw new Error("Expected activity group");

    expect(after.visibleItems.map(item => [item.key, item.line.text])).toContainEqual(["src:tool-running", "first updated"]);
    expect(lines.map(line => line.sourceId ?? String(line.id))).toEqual(canonical);
    expect(after.items.map(item => item.line.text)).toEqual(["first updated", "second"]);
  });

  it("excludes transient lines, deduplicates keyed system notices, and preserves legacy question rows", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "info", text: "Color scheme: violet.", spaceBefore: false, durability: "transient" },
      { id: 2, role: "system", text: "MCP skipped", spaceBefore: false, noticeKey: "mcp:skipped" },
      { id: 3, role: "system", text: "MCP skipped", spaceBefore: false, noticeKey: "mcp:skipped" },
      { id: 4, role: "info", text: "Which mode?\nYou: Full access", spaceBefore: false },
    ];
    const blocks = projectTranscript(lines);
    expect(blocks).toHaveLength(2);
    expect(blocks.map(b => b.kind === "entry" ? b.line.text : "")).toEqual([
      "MCP skipped",
      "Which mode?\nYou: Full access",
    ]);
  });

  it("groups consecutive completed activities before Static in inline history without blocking late updates", () => {
    const history = new TranscriptHistory();
    const lines: TranscriptLine[] = [
      { id: 1, role: "you", text: "Check files", spaceBefore: false },
      ...Array.from({ length: 7 }, (_, i) => activity(i + 2, `file-${i}.ts`)),
      { id: 9, role: "codex", text: "All checked.", spaceBefore: false },
    ];
    const result = history.update(lines);
    expect(result.live).toEqual([]);
    expect(result.history).toHaveLength(3);
    expect(result.history[1]).toHaveLength(7);
  });

  it("scans only the uncommitted suffix during a long streamed reply", () => {
    const history = new TranscriptHistory();
    const settled: TranscriptLine[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: i + 1,
      role: i % 2 ? "you" : "codex",
      text: `Earlier message ${i + 1}`,
      spaceBefore: false,
    }));
    history.update(settled);
    const streaming: TranscriptLine = { id: 1_001, role: "codex", text: "A", spaceBefore: false, streaming: true };
    history.update([...settled, streaming]);
    const nextChunk = { ...streaming, text: "A longer streamed reply" };
    const live = history.update([...settled, nextChunk]);
    expect(live.live).toEqual([nextChunk]);
    expect(history.processedLineCount).toBe(1_002);

    const completed = { ...nextChunk, streaming: false };
    history.update([...settled, completed]);
    expect(history.processedLineCount).toBe(1_003);
  });

  it("preserves scroll anchor across resize and supports search matching", () => {
    const lines: TranscriptLine[] = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      role: i % 2 === 0 ? "you" : "codex",
      text: `Message ${i + 1} ${"word ".repeat(12)}MARKER_${i + 1}`,
      spaceBefore: i > 0,
    }));
    const blocks = projectTranscript(lines);
    const initial = buildViewportSlice(blocks, 80, 8, { autoFollow: false, anchorBlockKey: blocks[6]!.key, anchorLineOffset: 0 });
    expect(initial.anchorBlockKey).toBe(blocks[6]!.key);
    const resized = buildViewportSlice(blocks, 48, 10, {
      autoFollow: false,
      anchorBlockKey: initial.anchorBlockKey,
      anchorLineOffset: initial.anchorLineOffset,
    });
    expect(resized.anchorBlockKey).toBe(blocks[6]!.key);
    expect(searchTranscriptBlocks(blocks, "MARKER_12")).toEqual([blocks[11]!.key]);
  });

  it("reuses full-history measurements and visits only blocks intersecting the viewport while scrolling", () => {
    const blocks = projectTranscript(Array.from({ length: 1_000 }, (_, i) => ({
      id: i + 1,
      role: i % 2 === 0 ? "you" as const : "codex" as const,
      text: `Message ${i + 1} ${"word ".repeat(12)}`,
      spaceBefore: i > 0,
    })));
    const cache = new TranscriptViewportCache();
    const options = { livePreview: true };
    const first = buildViewportSlice(blocks, 80, 20, { autoFollow: false, anchorBlockKey: blocks[0]!.key, anchorLineOffset: 0 }, options, cache);
    const initialMeasurements = cache.measurementCount;
    const scrolled = buildViewportSlice(blocks, 80, 20, {
      autoFollow: false,
      anchorBlockKey: first.anchorBlockKey,
      anchorLineOffset: first.anchorLineOffset,
      scrollDelta: 100,
    }, options, cache);
    const uncached = buildViewportSlice(blocks, 80, 20, {
      autoFollow: false,
      anchorBlockKey: first.anchorBlockKey,
      anchorLineOffset: first.anchorLineOffset,
      scrollDelta: 100,
    }, options);

    expect(initialMeasurements).toBe(blocks.length);
    expect(cache.measurementCount).toBe(initialMeasurements);
    expect(scrolled).toEqual(uncached);
    expect(scrolled.blocks.length).toBeLessThan(20);
  });

  it("remeasures only the affected activity group when one action detail expands", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "you", text: "Run tools", spaceBefore: false },
      ...Array.from({ length: 1_000 }, (_, index) => activity(index + 2, `tool-${index}`, {
        detail: `output-${index}`,
      })),
      { id: 1_002, role: "codex", text: "Finished", spaceBefore: false },
    ];
    const blocks = projectTranscript(lines);
    const group = blocks.find(block => block.kind === "activity-group");
    if (!group || group.kind !== "activity-group") throw new Error("Expected activity group");
    const cache = new TranscriptViewportCache();
    const collapsed = new Set<string>();
    buildViewportSlice(blocks, 80, 20, { autoFollow: false, anchorBlockKey: blocks[0]!.key, anchorLineOffset: 0 }, {
      livePreview: true,
      expandedActionKeys: collapsed,
    }, cache, 1, 0);
    const before = cache.measurementCount;
    const targetKey = group.visibleItems[0]!.key;
    const expanded = new Set([targetKey]);
    const actual = buildViewportSlice(blocks, 80, 20, { autoFollow: false, anchorBlockKey: blocks[0]!.key, anchorLineOffset: 0 }, {
      livePreview: true,
      expandedActionKeys: expanded,
    }, cache, 1, 0);
    const expected = buildViewportSlice(blocks, 80, 20, { autoFollow: false, anchorBlockKey: blocks[0]!.key, anchorLineOffset: 0 }, {
      livePreview: true,
      expandedActionKeys: expanded,
    });

    expect(cache.measurementCount - before).toBe(1);
    expect(actual).toEqual(expected);
    expect(cache.activityTarget(targetKey)?.rowCount).toBeGreaterThan(1);
  });

  it("reprojects and remeasures only the changed transcript tail", () => {
    let lines: TranscriptLine[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: i + 1,
      role: i % 2 === 0 ? "you" : "codex",
      text: `Settled message ${i + 1}`,
      spaceBefore: i > 0,
    }));
    lines.push({ id: 1_001, role: "codex", text: "Streaming", spaceBefore: false, streaming: true });
    const projectionCache = new TranscriptProjectionCache();
    const measurementCache = new TranscriptViewportCache();
    const projectionOptions = { includeHeader: true };
    const measurementOptions = { livePreview: true };
    let projection = projectionCache.project(lines, projectionOptions);
    buildViewportSlice(projection.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, measurementOptions, measurementCache, projection.revision, projection.changedBlockIndex);
    const initialMeasurements = measurementCache.measurementCount;
    const initialProjectionWork = projectionCache.processedLineCount;

    lines = [...lines];
    lines[1_000] = { ...lines[1_000]!, text: "A longer streaming answer", streaming: true };
    projection = projectionCache.project(lines, projectionOptions, 1_000);
    buildViewportSlice(projection.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, measurementOptions, measurementCache, projection.revision, projection.changedBlockIndex);

    expect(projectionCache.processedLineCount - initialProjectionWork).toBe(1);
    expect(measurementCache.measurementCount - initialMeasurements).toBe(1);
    expect(projection.blocks).toEqual(projectTranscript(lines, projectionOptions));
  });

  it("appends streamed transcript records after a huge settled block without reprojecting or remeasuring it", () => {
    let lines: TranscriptLine[] = [{
      id: 1,
      role: "codex",
      text: Array.from({ length: 10_000 }, (_, index) => `settled-${index}`).join("\n"),
      spaceBefore: false,
    }];
    const projectionCache = new TranscriptProjectionCache();
    const measurementCache = new TranscriptViewportCache();
    let projection = projectionCache.project(lines, {});
    buildViewportSlice(projection.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, {}, measurementCache, projection.revision, projection.changedBlockIndex);
    const projectedCount = projectionCache.processedLineCount;
    const measuredCount = measurementCache.measurementCount;

    lines = [...lines, { id: 2, role: "codex", text: "New stream", spaceBefore: false, streaming: true }];
    projection = projectionCache.project(lines, {}, 1);
    buildViewportSlice(projection.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, {}, measurementCache, projection.revision, projection.changedBlockIndex);

    expect(projectionCache.processedLineCount - projectedCount).toBe(1);
    expect(measurementCache.measurementCount - measuredCount).toBe(1);
    expect(projection.changedBlockIndex).toBe(1);
    expect(projection.blocks).toEqual(projectTranscript(lines));
  });

  it("keeps keyed notice deduplication correct when an incremental tail replaces a key", () => {
    let lines: TranscriptLine[] = [
      { id: 1, role: "system", text: "first", spaceBefore: false, noticeKey: "first" },
      { id: 2, role: "info", text: "middle", spaceBefore: false },
      { id: 3, role: "system", text: "tail", spaceBefore: false, noticeKey: "tail" },
      { id: 4, role: "info", text: "end", spaceBefore: false },
    ];
    const cache = new TranscriptProjectionCache();
    const options = {};
    let projection = cache.project(lines, options);
    lines = [...lines];
    lines[2] = { ...lines[2]!, text: "replacement", noticeKey: "replacement" };
    projection = cache.project(lines, options, 2);
    expect(projection.blocks.filter(block => block.kind === "entry").map(block => block.kind === "entry" ? block.line.text : "")).toEqual([
      "first", "middle", "replacement", "end",
    ]);
    lines = [...lines, { id: 5, role: "system", text: "tail returns", spaceBefore: false, noticeKey: "tail" }];
    projection = cache.project(lines, options, 4);
    expect(projection.blocks.filter(block => block.kind === "entry").map(block => block.kind === "entry" ? block.line.text : "")).toContain("tail returns");
  });

  it("keeps two 10k-line session update paths incremental across 100 streaming events", () => {
    const sessions = Array.from({ length: 2 }, (_, sessionIndex) => {
      const lines: TranscriptLine[] = Array.from({ length: 10_001 }, (_, index) => ({
        id: sessionIndex * 1_000_000 + index + 1,
        role: index === 10_000 ? "codex" : index % 2 ? "codex" : "you",
        sourceId: index === 10_000 ? `stream-${sessionIndex}` : undefined,
        text: index === 10_000 ? "Streaming response 0" : `Settled message ${index}`,
        spaceBefore: index > 0,
        ...(index === 10_000 ? { streaming: true } : {}),
      }));
      const history = new TranscriptHistory();
      history.update(lines);
      const projection = new TranscriptProjectionCache();
      const projected = projection.project(lines, { includeHeader: true });
      const viewport = new TranscriptViewportCache();
      buildViewportSlice(projected.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, { livePreview: true }, viewport, projected.revision, projected.changedBlockIndex);
      const activity = new ActiveActivityIndex();
      activity.update(lines, 1, 0);
      return { lines, history, projection, viewport, activity, revision: 1 };
    });
    const initial = sessions.map(session => ({
      history: session.history.processedLineCount,
      projection: session.projection.processedLineCount,
      measurement: session.viewport.measurementCount,
      activity: session.activity.processedLineCount,
    }));

    for (let event = 0; event < 100; event += 1) {
      const session = sessions[event % sessions.length]!;
      const changedFrom = session.lines.length - 1;
      const next = [...session.lines];
      next[changedFrom] = { ...next[changedFrom]!, text: `Streaming response ${event + 1}`, streaming: true };
      session.lines = next;
      session.revision += 1;
      session.history.update(next);
      const projected = session.projection.project(next, { includeHeader: true }, changedFrom);
      const slice = buildViewportSlice(projected.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, { livePreview: true }, session.viewport, projected.revision, projected.changedBlockIndex);
      session.activity.update(next, session.revision, changedFrom);
      expect(slice.blocks.length).toBeLessThanOrEqual(20);
    }

    for (const [index, session] of sessions.entries()) {
      expect(session.history.processedLineCount - initial[index]!.history).toBe(50);
      expect(session.projection.processedLineCount - initial[index]!.projection).toBe(50);
      expect(session.viewport.measurementCount - initial[index]!.measurement).toBe(50);
      expect(session.activity.processedLineCount - initial[index]!.activity).toBe(100);
    }
  });

  it("explicitly represents unsupported ACP content and tool-content types without dropping them", () => {
    expect(acpContentText({ type: "future_widget" } as never)).toContain("Unsupported ACP content: future_widget");
    expect(acpToolDetail([{ type: "future_tool_block" } as never])).toContain("Unsupported ACP tool content: future_tool_block");
  });

  it("renders fenced code blocks without a decorative vertical bar while preserving genuine pipe operators", () => {
    const rendered = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "codex", text: "```ts\nconst mask = flags | enabled;\n```", spaceBefore: false }],
      outputsExpanded: false,
      detailsExpanded: false,
      width: 80,
    }), { columns: 80 });
    expect(rendered).toContain("const mask = flags | enabled;");
    expect(rendered).not.toContain("│");
  });

  it("renders resolved questions cleanly, strips recommendation badges/prefixes, suppresses successful ask_question tools, and preserves failures", () => {
    const lines: TranscriptLine[] = [
      { id: 1, role: "you", text: "Start", spaceBefore: false },
      { id: 2, role: "activity", sourceId: "ask-ok", text: "Run ask_question", spaceBefore: false, activity: { category: "tool", completed: true, outcome: "success" } },
      { id: 3, role: "question", text: "What should I do?\nYou: (Recommended) Code review\nFocus on performance", spaceBefore: false },
      { id: 4, role: "codex", text: "Proceeding.", spaceBefore: false },
      { id: 5, role: "you", text: "Second", spaceBefore: false },
      { id: 6, role: "activity", sourceId: "ask-fail", text: "Run ask_question", spaceBefore: false, activity: { category: "tool", completed: true, outcome: "failure" } },
      { id: 7, role: "question", text: "Legacy?\nYou: Fast draft, Deep review · Note: Keep checks", spaceBefore: false },
    ];
    const blocks = projectTranscript(lines);
    const questionBlock = blocks.find(b => b.kind === "entry" && b.line.id === 3);
    expect(questionBlock?.kind === "entry" ? questionBlock.padBefore : 0).toBe(1);
    expect(questionBlock?.kind === "entry" ? questionBlock.padAfter : 0).toBe(1);
    const rendered = renderToString(React.createElement(Transcript, {
      lines,
      outputsExpanded: false,
      detailsExpanded: false,
      width: 80,
    }), { columns: 80 });
    expect(rendered).toContain("? What should I do?");
    expect(rendered).toContain("✓ Code review");
    expect(rendered).toContain("Focus on performance");
    expect(rendered).not.toContain("Clarification:");
    expect(rendered).not.toContain("(Recommended)");
    expect(rendered).not.toContain("Note:");
    // Successful ask_question suppressed; failed ask_question preserved
    expect(rendered.match(/ask_question/g)).toHaveLength(1);
    // Legacy format parsed cleanly on reload
    expect(parseResolvedQuestion("Legacy?\nYou: (recommended) Fast draft · Note: Keep checks")).toEqual({
      question: "Legacy?",
      answer: "Fast draft",
      comment: "Keep checks",
    });

    const session = newSession("/project", "manual");
    session.turns.push({
      prompt: "Ask",
      result: "Done",
      at: new Date().toISOString(),
      publicTranscript: [
        { id: "q1", at: session.createdAt, role: "main", kind: "question", text: "Pick one?\nYou: (Recommended) Adaptive\nUse Ocean" },
      ],
    });
    const reloaded = linesFromSession(JSON.parse(JSON.stringify(session)), 1, text => text).lines;
    const reloadedText = renderToString(React.createElement(Transcript, {
      lines: reloaded,
      outputsExpanded: false,
      detailsExpanded: false,
      width: 80,
    }), { columns: 80 });
    expect(reloadedText).toContain("? Pick one?");
    expect(reloadedText).toContain("✓ Adaptive");
    expect(reloadedText).toContain("Use Ocean");
    expect(reloadedText).not.toContain("Clarification:");
    expect(reloadedText).not.toContain("(Recommended)");
  });

  it("truncates collapsed activity payloads at 30-soft / 50-hard terminal columns with Unicode safety while keeping expanded titles full", () => {
    expect(truncateActivityPayload("git status")).toBe("git status");
    expect(truncateActivityPayload("src/components/QuestionPanel.tsx")).toBe("src/components/QuestionPanel.tsx");
    expect(truncateActivityPayload("a".repeat(50))).toBe("a".repeat(50));
    expect(truncateActivityPayload("a".repeat(51))).toBe(`${"a".repeat(49)}…`);
    expect(truncateActivityPayload("npx vitest run tests/sessions/all transcript-projection.test.ts")).toBe("npx vitest run tests/sessions/all…");
    // No whitespace boundary in [30, 49] -> hard cut at 49 cols + ellipsis (50 cols total)
    expect(truncateActivityPayload("npx vitest run tests/sessions transcript-projection.test.ts")).toBe("npx vitest run tests/sessions transcript-projecti…");
    // CJK wide chars count as 2 columns each (24 * 2 + 1 = 49 <= 50)
    const cjk = truncateActivityPayload("你".repeat(30));
    expect(cjk).toBe(`${"你".repeat(24)}…`);
    // Narrow terminal width trims payload further without counting wrapper text against the 50-col limit
    const narrow = formatActivityTitle({
      id: 1, role: "activity", text: "Ran: git status --short --branch --untracked-files=all --ignored", spaceBefore: false,
      activity: { category: "command", completed: true, outcome: "success" },
    }, 32, false);
    expect(narrow.startsWith("Ran(")).toBe(true);
    expect(narrow.endsWith("…)")).toBe(true);
    expect(narrow.length).toBeLessThanOrEqual(32);
    const full = formatActivityTitle({
      id: 1, role: "activity", text: "Ran: git status --short --branch --untracked-files=all --ignored", spaceBefore: false,
      activity: { category: "command", completed: true, outcome: "success" },
    }, 32, true);
    expect(full).toBe("Ran(git status --short --branch --untracked-files=all --ignored)");
  });

  it("cycles expansion levels 0 -> 1 -> 2 -> 0 while preserving scroll anchoring across expansion and resize", () => {
    expect(nextExpansionLevel(0)).toBe(1);
    expect(nextExpansionLevel(1)).toBe(2);
    expect(nextExpansionLevel(2)).toBe(0);

    const lines: TranscriptLine[] = [
      { id: 1, role: "you", text: "Anchor message", sourceId: "anchor", spaceBefore: false },
      ...Array.from({ length: 8 }, (_, idx) => activity(idx + 2, `src/file-${idx}.ts`, { detail: `detail-line-${idx}` })),
      { id: 10, role: "codex", text: "Done", sourceId: "done", spaceBefore: false },
    ];
    const level0 = projectTranscript(lines, { expandAllGroups: false, outputsExpanded: false });
    const level1 = projectTranscript(lines, { expandAllGroups: true, outputsExpanded: false });
    const level2 = projectTranscript(lines, { expandAllGroups: true, outputsExpanded: true });

    const s0 = buildViewportSlice(level0, 80, 6, { autoFollow: false, anchorBlockKey: "src:anchor", anchorLineOffset: 0 }, { outputsExpanded: false, detailsExpanded: false });
    const s1 = buildViewportSlice(level1, 80, 6, { autoFollow: false, anchorBlockKey: s0.anchorBlockKey, anchorLineOffset: s0.anchorLineOffset }, { outputsExpanded: false, detailsExpanded: false });
    const s2 = buildViewportSlice(level2, 80, 6, { autoFollow: false, anchorBlockKey: s1.anchorBlockKey, anchorLineOffset: s1.anchorLineOffset }, { outputsExpanded: true, detailsExpanded: true });
    const resized = buildViewportSlice(level2, 48, 8, { autoFollow: false, anchorBlockKey: s2.anchorBlockKey, anchorLineOffset: s2.anchorLineOffset }, { outputsExpanded: true, detailsExpanded: true });
    expect(s0.anchorBlockKey).toBe("src:anchor");
    expect(s1.anchorBlockKey).toBe("src:anchor");
    expect(s2.anchorBlockKey).toBe("src:anchor");
    expect(resized.anchorBlockKey).toBe("src:anchor");
    expect(s1.totalRows).toBeGreaterThan(s0.totalRows);
    expect(s2.totalRows).toBeGreaterThan(s1.totalRows);
  });
});
