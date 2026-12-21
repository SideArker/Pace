import type { Line } from "./Transcript.js";

export interface ActiveActivitySummary {
  hasActivity: boolean;
  hasThinking: boolean;
}

type ActivityFlags = { active: boolean; thinking: boolean };

/** Incrementally tracks live activity rows as transcript updates identify their changed suffix. */
export class ActiveActivityIndex {
  private revision = -1;
  private lines?: Line[];
  private flags: ActivityFlags[] = [];
  private readonly activeIndexes = new Set<number>();
  private activityCount = 0;
  private thinkingCount = 0;
  private visitedLineCount = 0;

  get processedLineCount(): number {
    return this.visitedLineCount;
  }

  update(lines: Line[], revision: number, changedFrom = 0): ActiveActivitySummary {
    if (revision === this.revision && lines === this.lines) {
      return { hasActivity: this.activityCount > 0, hasThinking: this.thinkingCount > 0 };
    }

    const start = this.revision < 0 ? 0 : Math.min(Math.max(0, changedFrom), this.flags.length, lines.length);
    for (const index of this.activeIndexes) {
      if (index >= start) continue;
      this.visitedLineCount += 1;
      const previous = this.flags[index]!;
      const activity = lines[index]?.activity;
      const active = !!activity && !activity.completed;
      const thinking = active && activity.category === "thinking";
      if (previous.active !== active) this.activityCount += active ? 1 : -1;
      if (previous.thinking !== thinking) this.thinkingCount += thinking ? 1 : -1;
      this.flags[index] = { active, thinking };
      if (!active) this.activeIndexes.delete(index);
    }
    for (let index = start; index < this.flags.length; index += 1) {
      this.visitedLineCount += 1;
      const previous = this.flags[index]!;
      if (previous.active) this.activityCount -= 1;
      if (previous.thinking) this.thinkingCount -= 1;
      this.activeIndexes.delete(index);
    }
    this.flags.length = start;

    for (let index = start; index < lines.length; index += 1) {
      const activity = lines[index]!.activity;
      const active = !!activity && !activity.completed;
      const thinking = active && activity.category === "thinking";
      this.flags.push({ active, thinking });
      if (active) this.activityCount += 1;
      if (thinking) this.thinkingCount += 1;
      if (active) this.activeIndexes.add(index);
      this.visitedLineCount += 1;
    }

    this.lines = lines;
    this.revision = revision;
    return { hasActivity: this.activityCount > 0, hasThinking: this.thinkingCount > 0 };
  }
}
