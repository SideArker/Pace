import { describe, expect, it } from "vitest";
import { ActiveActivityIndex } from "../src/components/active-activity-index.js";
import type { Line } from "../src/components/Transcript.js";

describe("ActiveActivityIndex", () => {
  it("updates live activity state from the changed suffix only", () => {
    const index = new ActiveActivityIndex();
    const rows: Line[] = Array.from({ length: 10_000 }, (_, id) => ({ id, role: "codex", text: `row ${id}` }));
    expect(index.update(rows, 1)).toEqual({ hasActivity: false, hasThinking: false });
    expect(index.processedLineCount).toBe(10_000);

    const appended = [...rows, {
      id: rows.length, role: "activity" as const, text: "Thinking",
      activity: { category: "thinking" as const, completed: false },
    }];
    expect(index.update(appended, 2, rows.length)).toEqual({ hasActivity: true, hasThinking: true });
    expect(index.processedLineCount).toBe(10_001);

    const completedAndAppended = [...appended, { id: appended.length, role: "codex" as const, text: "Done" }];
    completedAndAppended[completedAndAppended.length - 2] = {
      ...completedAndAppended.at(-2)!, activity: { category: "thinking", completed: true },
    };
    // A later append can report a changedFrom after the earlier activity update in the same batch.
    expect(index.update(completedAndAppended, 3, completedAndAppended.length - 1)).toEqual({ hasActivity: false, hasThinking: false });
    expect(index.processedLineCount).toBe(10_003);
  });

  it("reuses the cached result when the transcript revision is unchanged", () => {
    const index = new ActiveActivityIndex();
    const rows: Line[] = [{ id: 1, role: "activity", text: "Thinking", activity: { category: "thinking", completed: false } }];
    expect(index.update(rows, 1)).toEqual({ hasActivity: true, hasThinking: true });
    expect(index.update(rows, 1, 0)).toEqual({ hasActivity: true, hasThinking: true });
    expect(index.processedLineCount).toBe(1);
  });
});
