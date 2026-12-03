import type { Line } from './Transcript.js';

/** An append-only projection for Ink Static, reset when the chat is redrawn.
 * Running tools must not hold subsequent messages outside terminal scrollback.
 * A tool finishing after its start was printed appends its completion; messages
 * stream in the live area and enter scrollback once their text is complete.
 */
export class TranscriptHistory {
  private readonly printed = new Map<number, Line>();
  private readonly history: Line[][] = [];

  update(lines: Line[], expanded = false): { history: Line[][]; live: Line[] } {
    const live: Line[] = [];
    for (const [index, line] of lines.entries()) {
      const previous = this.printed.get(line.id);
      if (line.streaming) { live.push(line); continue; }
      if (!previous && line.activity && !line.activity.completed && index === lines.length - 1 && !expanded) {
        live.push(line);
        continue;
      }
      if (!previous || previous.activity && !previous.activity.completed && line.activity?.completed) {
        // Never mutate an item already consumed by Static. Later completions
        // are separate display updates of the same retained activity.
        this.history.push([line]);
        this.printed.set(line.id, line);
      }
    }
    return { history: this.history, live };
  }
}
