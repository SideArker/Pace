import type { Line } from "./Transcript.js";

/** Only immutable rows enter Ink Static; pending tools remain redrawable. Consecutive completed activities group before committing. */
export class TranscriptHistory {
  private readonly printed = new Map<number, Line>();
  private readonly history: Line[][] = [];

  update(lines: Line[], _expanded = false): { history: Line[][]; live: Line[] } {
    const live: Line[] = [];
    const ready: Line[] = [];
    let blocked = false;

    for (const line of lines) {
      if (line.durability === "transient") continue;
      const previous = this.printed.get(line.id);
      if (line.streaming) blocked = true;
      if ((line.activity && !line.activity.completed) || (blocked && !previous)) {
        live.push(line);
        continue;
      }
      if (!previous) {
        ready.push(line);
      }
    }

    // Group consecutive completed activity lines together into one Static entry,
    // while keeping non-activity lines as individual immutable Static entries.
    let pendingGroup: Line[] = [];
    const flushGroup = () => {
      if (!pendingGroup.length) return;
      this.history.push(pendingGroup);
      pendingGroup = [];
    };

    for (const line of ready) {
      // Never commit mutable rows to Static: already printed output cannot be updated.
      this.printed.set(line.id, line);
      if (line.role === "activity" && line.activity) {
        pendingGroup.push(line);
      } else {
        flushGroup();
        this.history.push([line]);
      }
    }
    flushGroup();

    return { history: this.history, live };
  }
}
