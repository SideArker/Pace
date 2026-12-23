import type { Line } from "./Transcript.js";

/** Only immutable rows enter Ink Static; pending tools remain redrawable. Consecutive completed activities group before committing. */
export class TranscriptHistory {
  private readonly printed = new Map<number, Line>();
  private history: Line[][] = [];
  private nextIndex = 0;
  private scannedLineCount = 0;

  get processedLineCount(): number {
    return this.scannedLineCount;
  }

  update(lines: Line[], _expanded = false, changedFrom = 0): { history: Line[][]; live: Line[]; liveChangedFrom: number } {
    const live: Line[] = [];
    const ready: Line[] = [];
    let blocked = false;
    let firstPendingIndex: number | undefined;
    let liveChangedFrom: number | undefined;

    if (lines.length < this.nextIndex) this.nextIndex = 0;
    for (let index = this.nextIndex; index < lines.length; index += 1) {
      const line = lines[index]!;
      this.scannedLineCount += 1;
      if (line.durability === "transient") continue;
      const previous = this.printed.get(line.id);
      if (line.streaming) blocked = true;
      if ((line.activity && !line.activity.completed) || (blocked && !previous)) {
        firstPendingIndex ??= index;
        if (index >= changedFrom && liveChangedFrom === undefined) liveChangedFrom = live.length;
        live.push(line);
        continue;
      }
      if (!previous) {
        ready.push(line);
      }
    }
    this.nextIndex = firstPendingIndex ?? lines.length;

    // Group consecutive completed activity lines together into one Static entry,
    // while keeping non-activity lines as individual immutable Static entries.
    let pendingGroup: Line[] = [];
    const additions: Line[][] = [];
    const flushGroup = () => {
      if (!pendingGroup.length) return;
      additions.push(pendingGroup);
      pendingGroup = [];
    };

    for (const line of ready) {
      // Never commit mutable rows to Static: already printed output cannot be updated.
      this.printed.set(line.id, line);
      if (line.role === "activity" && line.activity) {
        pendingGroup.push(line);
      } else {
        flushGroup();
        additions.push([line]);
      }
    }
    flushGroup();
    if (additions.length) this.history = [...this.history, ...additions];

    return { history: this.history, live, liveChangedFrom: liveChangedFrom ?? live.length };
  }
}
