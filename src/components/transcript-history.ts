import type { Line } from './Transcript.js';

/** Only immutable rows enter Ink Static; pending tools remain redrawable. */
export class TranscriptHistory {
  private readonly printed = new Map<number, Line>();
  private readonly history: Line[][] = [];

  update(lines: Line[], expanded = false): { history: Line[][]; live: Line[] } {
    const live: Line[] = [];
    let blocked = false;
    for (const line of lines) {
      const previous = this.printed.get(line.id);
      if (line.streaming) blocked = true;
      if (line.activity && !line.activity.completed || blocked && !previous) {
        live.push(line);
        continue;
      }
      if (!previous) {
        // Never commit mutable rows to Static: already printed output cannot be updated.
        this.history.push([line]);
        this.printed.set(line.id, line);
      }
    }
    return { history: this.history, live };
  }
}
