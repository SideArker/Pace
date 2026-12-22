import React from "react";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { acpContentText, acpToolDetail } from "../src/integrations/acp-content.js";
import { ActiveActivityIndex } from "../src/components/active-activity-index.js";
import { Transcript } from "../src/components/Transcript.js";
import { TranscriptHistory } from "../src/components/transcript-history.js";
import {
  buildViewportSlice,
  measureTranscriptBlock,
  projectTranscript,
  searchTranscriptBlocks,
  TranscriptProjectionCache,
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

    const blocks = projectTranscript(lines);
    expect(blocks.map(b => b.kind)).toEqual(["entry", "entry", "activity-group", "activity-group"]);
    expect(blocks[1]?.kind === "entry" ? blocks[1].line.text : "").toBe("Inspection finished.");

    const firstGroup = blocks[2]!;
    if (firstGroup.kind !== "activity-group") throw new Error("Expected activity group");
    expect(firstGroup.hiddenCount).toBe(2);
    expect(firstGroup.items.map(i => i.line.text)).toEqual([
      "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "src/g.ts", "src/h.ts", "src/i.ts", "src/running.ts",
    ]);
    expect(firstGroup.hiddenItems.map(i => i.line.text)).toEqual(["src/a.ts", "src/c.ts"]);
    expect(firstGroup.visibleItems.map(i => i.line.text)).toEqual([
      "src/running.ts",
      "src/i.ts",
      "src/h.ts",
      "src/g.ts",
      "src/f.ts",
      "src/e.ts",
      "src/d.ts",
      "src/b.ts",
    ]);
    expect(firstGroup.afterMessage).toBe(true);
    expect(measureTranscriptBlock(firstGroup, 100, { livePreview: true, activitySpacingRows: 2 }))
      .toBe(measureTranscriptBlock(firstGroup, 100, { livePreview: true, activitySpacingRows: 1 }) + 1);

    const expandedBlocks = projectTranscript(lines, { expandedGroupKeys: new Set([firstGroup.key]) });
    const expandedGroup = expandedBlocks[2]!;
    if (expandedGroup.kind !== "activity-group") throw new Error("Expected activity group");
    expect(expandedGroup.hiddenCount).toBe(0);
    expect(expandedGroup.visibleItems.map(i => i.line.text)).toEqual(firstGroup.items.map(i => i.line.text));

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
    expect(rendered.indexOf("Inspection finished.")).toBeLessThan(rendered.indexOf("src/running.ts"));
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
});
