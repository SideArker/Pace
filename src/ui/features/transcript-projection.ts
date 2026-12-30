import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import type { ImageAttachment, NoticeDurability, SystemNoticeIntent } from "../../shared/types.js";
import { parseArtifactLineFallback, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { acpContentText } from "../../integrations/acp-content.js";
import { countWrappedDisplayText, wrapDisplayText } from "../../components/display-wrap.js";
import { summarizeCommand, truncateActivityPayload } from "../../components/shell-runner.js";
import { markdownRows, trimBlankLines } from "../../components/TranscriptMarkdown.js";
import { measureArtifactCardRows } from "./ArtifactCard.js";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";

export const MAX_VISIBLE_COMPLETED_ACTIONS = 5;

export type TranscriptExpansionLevel = 0 | 1 | 2;

export function nextExpansionLevel(level: TranscriptExpansionLevel): TranscriptExpansionLevel {
  return level === 0 ? 1 : level === 1 ? 2 : 0;
}

export type TranscriptLine = {
  id: number;
  role:
    | "plan"
    | "handoff"
    | "debug"
    | "you"
    | "codex"
    | "side"
    | "info"
    | "question"
    | "system"
    | "meta"
    | "error"
    | "artifact"
    | "divider"
    | "activity"
    | "verify-actions";
  text: string;
  detail?: string;
  artifact?: ArtifactCardMeta;
  spaceBefore: boolean;
  content?: unknown[];
  attachments?: ImageAttachment[];
  activity?: {
    data?: unknown;
    category: "thinking" | "command" | "files" | "tool" | "search" | "plan";
    toolKind?: string;
    detail?: string;
    completed: boolean;
    outcome?: "success" | "failure";
    startedAt?: number;
    durationMs?: number;
    tokens?: number;
  };
  action?: "revise-plan" | "continue-verifier";
  sourceId?: string;
  streaming?: boolean;
  durability?: NoticeDurability;
  severity?: string;
  intent?: SystemNoticeIntent;
  noticeType?: "routing";
  noticeKey?: string;
  pendingApproval?: boolean;
};

export type ProjectedActivityItem = {
  key: string;
  line: TranscriptLine;
  thinkingCount?: number;
};

export type ActivityGroupBlock = {
  kind: "activity-group";
  key: string;
  afterMessage?: boolean;
  items: ProjectedActivityItem[];
  visibleItems: ProjectedActivityItem[];
  hiddenItems: ProjectedActivityItem[];
  hiddenCount: number;
  expanded: boolean;
  hasActive: boolean;
  hasFailure: boolean;
};

export type TranscriptEntryBlock = {
  kind: "entry";
  key: string;
  line: TranscriptLine;
  padBefore?: number;
  padAfter?: number;
};

export type TranscriptHeaderBlock = {
  kind: "header";
  key: "__pace-header__";
};

export type TranscriptBlock = TranscriptHeaderBlock | TranscriptEntryBlock | ActivityGroupBlock;

const toolKindLabels: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  delete: "Delete",
  move: "Move",
  search: "Search",
  think: "Think",
  fetch: "Fetch",
  switch_mode: "Switch mode",
  other: "Tool",
};

function commandVerb(activity: NonNullable<TranscriptLine["activity"]>): "Running" | "Failed" | "Ran" {
  if (!activity.completed) return "Running";
  return activity.outcome === "failure" ? "Failed" : "Ran";
}

function stripCommandPrefixes(raw: string): string {
  return raw
    .replace(/^(?:Running|Ran|Failed):\s*/, "")
    .replace(/ \(exit [^)]+\)$/, "")
    .replace(/^(?:PS \(PowerShell\)|PS|Bash):\s*/, "")
    .replace(/^Execute\s+(?=\S)/, "")
    .trim();
}

export function lineStableKey(line: Pick<TranscriptLine, "id" | "sourceId">): string {
  return line.sourceId ? `src:${line.sourceId}` : `id:${line.id}`;
}

export function activityItemKey(item: ProjectedActivityItem): string {
  return item.key;
}

export function formatAcpContentSummary(line: Pick<TranscriptLine, "text" | "content">): string {
  if (!Array.isArray(line.content) || line.content.length === 0) return line.text;
  const nonText = (line.content as ContentBlock[])
    .filter(block => block && typeof block === "object" && "type" in block && block.type !== "text")
    .map(block => acpContentText(block))
    .filter(Boolean);
  if (!nonText.length) return line.text;
  const suffix = nonText.join("\n");
  if (!line.text.trim()) return suffix;
  return line.text.includes(suffix) ? line.text : `${line.text}\n${suffix}`;
}

export function isQuestionTranscriptLine(line: Pick<TranscriptLine, "role" | "text">): boolean {
  return line.role === "question" || (line.role === "info" && line.text.includes("\nYou:"));
}

/** Parse live or legacy saved question blocks into clean question/answer/comment parts. */
export function parseResolvedQuestion(text: string): {
  question: string;
  answer?: string;
  comment?: string;
} {
  const idx = text.indexOf("\nYou:");
  if (idx < 0) return { question: trimBlankLines(text) };
  const question = trimBlankLines(text.slice(0, idx));
  const rest = text.slice(idx + 5).replace(/^[ \t]+/, "").trimEnd();
  const nlIdx = rest.indexOf("\n");
  let answerPart = nlIdx >= 0 ? rest.slice(0, nlIdx).trim() : rest.trim();
  let commentPart = nlIdx >= 0 ? rest.slice(nlIdx + 1).trim() : "";
  if (!commentPart) {
    const legacyNoteIdx = answerPart.indexOf(" · Note: ");
    if (legacyNoteIdx >= 0) {
      commentPart = answerPart.slice(legacyNoteIdx + 9).trim();
      answerPart = answerPart.slice(0, legacyNoteIdx).trim();
    }
  }
  const cleanAnswer = answerPart === "[hidden]" || answerPart === "[skipped]"
    ? answerPart
    : answerPart.replace(/\s*\(recommended\)\s*/gi, " ").replace(/\s{2,}/g, " ").trim();
  return {
    question,
    ...(cleanAnswer ? { answer: cleanAnswer } : {}),
    ...(commentPart ? { comment: commentPart } : {}),
  };
}

export function questionDisplayLines(text: string, width: number): Array<{ kind: "question" | "answer" | "comment"; text: string; first: boolean }> {
  const parsed = parseResolvedQuestion(text);
  const out: Array<{ kind: "question" | "answer" | "comment"; text: string; first: boolean }> = [];
  const qLines = wrapDisplayText(sanitizeForMeasure(parsed.question), Math.max(1, width - 2), { allowOverflow: true });
  qLines.forEach((line, i) => out.push({ kind: "question", text: line, first: i === 0 }));
  if (parsed.answer) {
    const aLines = wrapDisplayText(sanitizeForMeasure(parsed.answer), Math.max(1, width - 4), { allowOverflow: true });
    aLines.forEach((line, i) => out.push({ kind: "answer", text: line, first: i === 0 }));
  }
  if (parsed.comment) {
    const cLines = wrapDisplayText(sanitizeForMeasure(parsed.comment), Math.max(1, width - 4), { allowOverflow: true });
    cLines.forEach((line, i) => out.push({ kind: "comment", text: line, first: i === 0 }));
  }
  return out;
}

function activityPayloadBudget(width: number, label: string): number {
  return Math.max(1, width - 2 - (stringWidth(label) + 4));
}

function isAskQuestionToolLine(line: TranscriptLine): boolean {
  if (line.role !== "activity" || !line.activity) return false;
  const dataName = line.activity.data && typeof line.activity.data === "object" && "name" in line.activity.data
    ? String((line.activity.data as { name?: unknown }).name ?? "")
    : "";
  return /\bask_(?:user_)?question\b/i.test(`${line.text} ${dataName}`);
}

export function formatActivityTitle(line: TranscriptLine, width: number, full = false, now = Date.now()): string {
  const activity = line.activity;
  if (!activity) return line.text;
  if (activity.toolKind === "execute") {
    const cleanBody = stripCommandPrefixes(line.text);
    const label = commandVerb(activity);
    if (full) return `${label}(${cleanBody.replace(/\s+/g, " ")})`;
    return `${label}(${truncateActivityPayload(cleanBody, activityPayloadBudget(width, label))})`;
  }
  if (activity.toolKind) {
    const label = Object.hasOwn(toolKindLabels, activity.toolKind) ? toolKindLabels[activity.toolKind]! : "Tool";
    return `${label}(${full ? line.text : truncateActivityPayload(line.text, activityPayloadBudget(width, label))})`;
  }
  const text = line.text.replace(/^(?:Running|Ran|Failed): /, "");
  if (activity.category === "thinking") {
    const elapsed = activity.startedAt === undefined ? undefined : now - activity.startedAt;
    const duration = activity.completed
      ? activity.durationMs ?? elapsed
      : activity.durationMs === undefined ? elapsed : activity.durationMs + (elapsed ?? 0);
    return `${activity.completed ? "Thought" : "Thinking"}${duration === undefined ? "" : ` for ${Math.max(0, Math.round(duration / 100) / 10)} seconds`}${activity.tokens === undefined ? "" : `, ${activity.tokens} tokens`}`;
  }
  if (activity.category === "command") {
    const command = text.replace(/ \(exit [^)]+\)$/, "");
    const shell = /^(?:PS \(PowerShell\)|PS): ([\s\S]*)$/.exec(command);
    const bash = /^Bash: ([\s\S]*)$/.exec(command);
    const body = (shell?.[1] ?? bash?.[1] ?? command).replace(/^Execute\s+(?=\S)/, "");
    const read = /^(?:cat|head|tail)[ \t]+([^\n|;&]+)$/.exec(body);
    const readTarget = read?.[1]?.trim();
    if (readTarget && !readTarget.startsWith("-")) {
      return `Read(${full ? readTarget : truncateActivityPayload(readTarget, activityPayloadBudget(width, "Read"))})`;
    }
    const label = commandVerb(activity);
    if (body.includes("\n") && !full) {
      return `${label}(${truncateActivityPayload(summarizeCommand(body, 50), activityPayloadBudget(width, label))})`;
    }
    const cleanBody = body.trim().replace(/\s+/g, " ");
    return `${label}(${full ? cleanBody : truncateActivityPayload(cleanBody, activityPayloadBudget(width, label))})`;
  }
  if (activity.category === "files") {
    const target = text.replace(/^(?:Edited|Failed to edit)\s+/, "");
    return `Edit(${full ? target : truncateActivityPayload(target, activityPayloadBudget(width, "Edit"))})`;
  }
  if (activity.category === "search") {
    const query = text.replace(/^Web search:\s*/, "");
    return `Search(${full ? query : truncateActivityPayload(query, activityPayloadBudget(width, "Search"))})`;
  }
  if (activity.category === "tool") {
    const wrapped = /^(Read|Edit|Bash|Search|Tool|Ran|Running|Failed)\(([\s\S]*)\)$/.exec(text);
    if (wrapped) {
      const label = wrapped[1]!;
      const body = wrapped[2]!;
      return `${label}(${full ? body : truncateActivityPayload(body, activityPayloadBudget(width, label))})`;
    }
    const body = text.replace(/^Tool\s+/, "").replace(/:\s*(?:in_progress|completed|failed)$/, "");
    return `Tool(${full ? body : truncateActivityPayload(body, activityPayloadBudget(width, "Tool"))})`;
  }
  return text;
}

function collapseConsecutiveThinking(lines: readonly TranscriptLine[]): ProjectedActivityItem[] {
  const collapsed: ProjectedActivityItem[] = [];
  for (const line of lines) {
    const previous = collapsed.at(-1);
    if (line.activity?.category === "thinking" && previous?.line.activity?.category === "thinking") {
      const prevAct = previous.line.activity;
      const nextAct = line.activity;
      collapsed[collapsed.length - 1] = {
        key: previous.key,
        thinkingCount: (previous.thinkingCount ?? 1) + 1,
        line: {
          ...previous.line,
          sourceId: line.sourceId ?? previous.line.sourceId,
          activity: {
            ...nextAct,
            detail: [prevAct.detail, nextAct.detail].filter(Boolean).join("\n\n") || undefined,
            startedAt: nextAct.completed ? prevAct.startedAt : nextAct.startedAt,
            durationMs: prevAct.durationMs === undefined && nextAct.durationMs === undefined
              ? undefined
              : (prevAct.durationMs ?? 0) + (nextAct.durationMs ?? 0),
            tokens: prevAct.tokens === undefined && nextAct.tokens === undefined
              ? undefined
              : (prevAct.tokens ?? 0) + (nextAct.tokens ?? 0),
          },
        },
      };
    } else {
      collapsed.push({ key: lineStableKey(line), line });
    }
  }
  return collapsed;
}

function buildActivityGroup(
  rawLines: readonly TranscriptLine[],
  expandedGroupKeys?: ReadonlySet<string>,
  expandAllGroups = false,
  afterMessage = false,
): ActivityGroupBlock {
  const items = collapseConsecutiveThinking(rawLines);
  const firstKey = items[0]?.key ?? "empty";
  const key = `group:${firstKey}`;
  const expanded = expandAllGroups || !!expandedGroupKeys?.has(key);
  const hasActive = items.some(item => !item.line.activity?.completed);
  const hasFailure = items.some(item => item.line.activity?.outcome === "failure");

  if (expanded) {
    return {
      kind: "activity-group",
      key,
      afterMessage,
      items,
      visibleItems: items,
      hiddenItems: [],
      hiddenCount: 0,
      expanded: true,
      hasActive,
      hasFailure,
    };
  }

  const completedRegularIndices: number[] = [];
  items.forEach((item, index) => {
    const act = item.line.activity;
    const alwaysVisible = !act?.completed || act.outcome === "failure" || !!item.line.pendingApproval;
    if (!alwaysVisible) completedRegularIndices.push(index);
  });

  const keepCompleted = new Set(completedRegularIndices.slice(-MAX_VISIBLE_COMPLETED_ACTIONS));
  const visibleItems: ProjectedActivityItem[] = [];
  const hiddenItems: ProjectedActivityItem[] = [];

  items.forEach((item, index) => {
    const act = item.line.activity;
    const alwaysVisible = !act?.completed || act.outcome === "failure" || !!item.line.pendingApproval;
    if (alwaysVisible || keepCompleted.has(index)) visibleItems.push(item);
    else hiddenItems.push(item);
  });

  return {
    kind: "activity-group",
    key,
    afterMessage,
    items,
    visibleItems,
    hiddenItems,
    hiddenCount: hiddenItems.length,
    expanded: false,
    hasActive,
    hasFailure,
  };
}

export function projectTranscript(
  lines: readonly TranscriptLine[],
  options?: {
    expandedGroupKeys?: ReadonlySet<string>;
    outputsExpanded?: boolean;
    expandAllGroups?: boolean;
    includeHeader?: boolean;
  },
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = options?.includeHeader ? [{ kind: "header", key: "__pace-header__" }] : [];
  projectInto(blocks, lines, options, 0, {
    lineBlockIndexes: [], blockStartIndexes: [], lastSystemTextBefore: [], lastSystemTextAfter: [],
    lineSystemKeys: [], systemKeyIndexes: new Map(), seenSystemKeys: new Set(),
  });
  return blocks;
}

type ProjectionTracking = {
  lineBlockIndexes: number[];
  blockStartIndexes: number[];
  lineSystemKeys: (string | undefined)[];
  lastSystemTextBefore: (string | undefined)[];
  lastSystemTextAfter: (string | undefined)[];
  systemKeyIndexes: Map<string, number[]>;
  seenSystemKeys: Set<string>;
  lastSystemText?: string;
  onLine?: () => void;
};

function projectInto(
  blocks: TranscriptBlock[],
  lines: readonly TranscriptLine[],
  options: { expandedGroupKeys?: ReadonlySet<string>; outputsExpanded?: boolean; expandAllGroups?: boolean; includeHeader?: boolean } | undefined,
  offset: number,
  tracking: ProjectionTracking,
): void {
  let pendingActivities: TranscriptLine[] = [];
  let pendingActivityIndexes: number[] = [];

  const allLines = lines;
  const turnHasQuestion = (atIndex: number): boolean => {
    for (let i = atIndex - 1; i >= 0; i -= 1) {
      const candidate = allLines[i]!;
      if (candidate.role === "you" || candidate.role === "divider") break;
      if (isQuestionTranscriptLine(candidate)) return true;
    }
    for (let i = atIndex; i < allLines.length; i += 1) {
      const candidate = allLines[i]!;
      if (candidate.role === "you" || candidate.role === "divider") break;
      if (isQuestionTranscriptLine(candidate)) return true;
    }
    return false;
  };
  const append = (block: TranscriptBlock, indexes: number[]) => {
    const blockIndex = blocks.length;
    blocks.push(block);
    tracking.blockStartIndexes[blockIndex] = indexes[0] ?? -1;
    for (const index of indexes) tracking.lineBlockIndexes[index] = blockIndex;
  };
  const flushActivities = () => {
    if (!pendingActivities.length) return;
    const filtered: TranscriptLine[] = [];
    const filteredIndexes: number[] = [];
    for (let i = 0; i < pendingActivities.length; i += 1) {
      const actLine = pendingActivities[i]!;
      const absIdx = pendingActivityIndexes[i]!;
      const suppress = isAskQuestionToolLine(actLine)
        && actLine.activity?.completed === true
        && actLine.activity.outcome !== "failure"
        && turnHasQuestion(absIdx - offset);
      if (!suppress) {
        filtered.push(actLine);
        filteredIndexes.push(absIdx);
      } else {
        tracking.lineBlockIndexes[absIdx] = blocks.length;
      }
    }
    pendingActivities = [];
    pendingActivityIndexes = [];
    if (!filtered.length) return;
    const previous = blocks.at(-1);
    const afterMessage = previous?.kind === "entry" && (previous.line.role === "codex" || previous.line.role === "side");
    append(buildActivityGroup(filtered, options?.expandedGroupKeys, options?.expandAllGroups, afterMessage), filteredIndexes);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const absoluteIndex = offset + index;
    const line = lines[index]!;
    tracking.onLine?.();
    tracking.lastSystemTextBefore[absoluteIndex] = tracking.lastSystemText;
    tracking.lineBlockIndexes[absoluteIndex] = -1;
    tracking.lineSystemKeys[absoluteIndex] = undefined;
    if (line.durability === "transient") {
      tracking.lastSystemTextAfter[absoluteIndex] = tracking.lastSystemText;
      continue;
    }
    if (line.role === "system") {
      if (line.noticeKey) {
        if (tracking.seenSystemKeys.has(line.noticeKey)) {
          tracking.lastSystemTextAfter[absoluteIndex] = tracking.lastSystemText;
          continue;
        }
        tracking.seenSystemKeys.add(line.noticeKey);
        const indexes = tracking.systemKeyIndexes.get(line.noticeKey) ?? [];
        indexes.push(absoluteIndex);
        tracking.systemKeyIndexes.set(line.noticeKey, indexes);
        tracking.lineSystemKeys[absoluteIndex] = line.noticeKey;
      } else if (tracking.lastSystemText === line.text) {
        tracking.lastSystemTextAfter[absoluteIndex] = tracking.lastSystemText;
        continue;
      }
      tracking.lastSystemText = line.text;
    } else if (line.role !== "activity") {
      tracking.lastSystemText = undefined;
    }

    if (line.role === "activity" && line.activity) {
      pendingActivities.push(line);
      pendingActivityIndexes.push(absoluteIndex);
      tracking.lastSystemTextAfter[absoluteIndex] = tracking.lastSystemText;
      continue;
    }
    flushActivities();
    const prevBlock = blocks.at(-1);
    const isQuestion = isQuestionTranscriptLine(line);
    const padBefore = isQuestion && prevBlock && prevBlock.kind !== "header" && !(prevBlock.kind === "entry" && prevBlock.line.role === "divider")
      ? 1
      : line.spaceBefore ? 1 : 0;
    const nextNonTransient = lines.slice(index + 1).find(item => item.durability !== "transient");
    const padAfter = isQuestion && nextNonTransient && nextNonTransient.role !== "divider" && !nextNonTransient.spaceBefore ? 1 : 0;
    append({
      kind: "entry",
      key: lineStableKey(line),
      line,
      ...(isQuestion ? { padBefore, padAfter } : {}),
    }, [absoluteIndex]);
    tracking.lastSystemTextAfter[absoluteIndex] = tracking.lastSystemText;
  }
  flushActivities();
}

/** Incrementally rebuilds only the block tail touched by a transcript update. */
export class TranscriptProjectionCache {
  private lines?: readonly TranscriptLine[];
  private options?: { expandedGroupKeys?: ReadonlySet<string>; outputsExpanded?: boolean; expandAllGroups?: boolean; includeHeader?: boolean };
  private lineBlockIndexes: number[] = [];
  private blockStartIndexes: number[] = [];
  private lineSystemKeys: (string | undefined)[] = [];
  private lastSystemTextBefore: (string | undefined)[] = [];
  private lastSystemTextAfter: (string | undefined)[] = [];
  private systemKeyIndexes = new Map<string, number[]>();
  private seenSystemKeys = new Set<string>();
  private lastSystemText?: string;
  private count = 0;
  revision = 0;
  readonly blocks: TranscriptBlock[] = [];

  get processedLineCount(): number {
    return this.count;
  }

  project(
    lines: readonly TranscriptLine[],
    options: { expandedGroupKeys?: ReadonlySet<string>; outputsExpanded?: boolean; expandAllGroups?: boolean; includeHeader?: boolean },
    changedFrom = 0,
  ): { blocks: TranscriptBlock[]; revision: number; changedBlockIndex: number } {
    const sameOptions = this.options?.expandedGroupKeys === options.expandedGroupKeys &&
      this.options?.outputsExpanded === options.outputsExpanded &&
      this.options?.expandAllGroups === options.expandAllGroups &&
      this.options?.includeHeader === options.includeHeader;
    let startLine = 0;
    let startBlock = 0;
    let appendAfterStableBlock = false;
    const full = !this.lines || !sameOptions || changedFrom <= 0 || lines.length < this.lines.length || !this.lines.length ||
      lines.slice(Math.max(0, changedFrom)).some(isQuestionTranscriptLine);

    if (!full) {
      const oldLength = this.lines!.length;
      if (changedFrom === oldLength && lines.length > oldLength) {
        const previous = this.lines![oldLength - 1];
        if (previous && previous.durability !== "transient" && previous.role !== "activity") {
          startLine = oldLength;
          startBlock = this.blocks.length;
          appendAfterStableBlock = true;
        }
      }
      if (startLine === oldLength && oldLength > 0) {
        this.lastSystemText = this.lastSystemTextAfter[oldLength - 1];
      } else {
        let candidate = Math.min(changedFrom, oldLength - 1);
        while (candidate >= 0 && (this.lineBlockIndexes[candidate] === undefined || this.lineBlockIndexes[candidate] < 0)) candidate -= 1;
        if (candidate < 0) {
          startLine = 0;
          startBlock = 0;
        } else {
          startBlock = this.lineBlockIndexes[candidate]!;
          startLine = this.blockStartIndexes[startBlock] ?? 0;
        }
      }
    }

    if (full || startLine === 0 && changedFrom > 0) {
      this.blocks.length = 0;
      this.lineBlockIndexes = [];
      this.blockStartIndexes = [];
      this.lineSystemKeys = [];
      this.lastSystemTextBefore = [];
      this.lastSystemTextAfter = [];
      this.systemKeyIndexes.clear();
      this.seenSystemKeys.clear();
      this.lastSystemText = undefined;
      if (options.includeHeader) {
        this.blocks.push({ kind: "header", key: "__pace-header__" });
        this.blockStartIndexes[0] = -1;
      }
      startLine = 0;
      startBlock = 0;
    } else if (appendAfterStableBlock) {
      this.lastSystemText = this.lastSystemTextAfter[startLine - 1];
    } else {
      for (let index = this.lineSystemKeys.length - 1; index >= startLine; index -= 1) {
        const key = this.lineSystemKeys[index];
        if (key === undefined) continue;
        const indexes = this.systemKeyIndexes.get(key);
        indexes?.pop();
        if (!indexes?.length) {
          this.systemKeyIndexes.delete(key);
          this.seenSystemKeys.delete(key);
        }
      }
      this.lastSystemText = this.lastSystemTextBefore[startLine];
      this.lineBlockIndexes.length = startLine;
      this.lineSystemKeys.length = startLine;
      this.lastSystemTextBefore.length = startLine;
      this.lastSystemTextAfter.length = startLine;
      this.blockStartIndexes.length = startBlock;
      this.blocks.length = startBlock;
    }

    const tracking: ProjectionTracking = {
      lineBlockIndexes: this.lineBlockIndexes,
      blockStartIndexes: this.blockStartIndexes,
      lineSystemKeys: this.lineSystemKeys,
      lastSystemTextBefore: this.lastSystemTextBefore,
      lastSystemTextAfter: this.lastSystemTextAfter,
      systemKeyIndexes: this.systemKeyIndexes,
      seenSystemKeys: this.seenSystemKeys,
      lastSystemText: this.lastSystemText,
      onLine: () => { this.count += 1; },
    };
    projectInto(this.blocks, lines.slice(startLine), options, startLine, tracking);
    this.lastSystemText = tracking.lastSystemText;
    this.lines = lines;
    this.options = options;
    this.revision += 1;
    return { blocks: this.blocks, revision: this.revision, changedBlockIndex: startBlock };
  }
}

function handoffSummaryText(text: string): string {
  try {
    return (JSON.parse(text) as { summary: string }).summary;
  } catch {
    return "Saved scout report";
  }
}

function sanitizeForMeasure(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function wrapCount(text: string, width: number, cacheKey?: object): number {
  if (!text) return 1;
  return countWrappedDisplayText(sanitizeForMeasure(trimBlankLines(text)), Math.max(1, width), cacheKey) || 1;
}

function logicalLineCountUpTo(text: string, limit: number): number {
  let count = 1;
  for (let index = 0; index < text.length && count < limit; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function logicalLineCount(text: string): number {
  let count = 1;
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) count += 1;
  return count;
}

function planPreview(text: string): { text: string; hasMore: boolean } {
  const lines = trimBlankLines(text).split("\n", 10);
  return { text: lines.slice(0, 9).join("\n"), hasMore: lines.length > 9 };
}

function estimateActivityItemRows(
  item: ProjectedActivityItem,
  width: number,
  options: { expanded: boolean; livePreview: boolean; expandedActionKeys?: ReadonlySet<string> },
): number {
  const line = item.line;
  const act = line.activity;
  if (!act) return 1;
  const itemExpanded = options.expanded || !!options.expandedActionKeys?.has(item.key);
  const preview = options.livePreview && !itemExpanded;
  if (act.category === "command" && line.sourceId?.startsWith("shell-")) {
    const plain = stripVTControlCharacters(act.detail ?? "Waiting for output…")
      .replace(/\r\n?/g, "\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    const lineCount = logicalLineCount(plain);
    const hidden = preview ? Math.max(0, lineCount - 6) : 0;
    const shownCount = preview ? Math.min(lineCount, 6) : wrapCount(plain, Math.max(1, width - 2), line);
    return 1 + (hidden > 0 ? 1 : 0) + Math.max(1, shownCount) + (!act.completed ? 1 : 0);
  }
  let rows = preview ? 1 : wrapCount(formatActivityTitle(line, width, itemExpanded), Math.max(1, width - 4), line);
  if (act.detail && itemExpanded) {
    const detailWidth = Math.max(10, width - 4);
    if (preview) rows += Math.min(2, logicalLineCountUpTo(act.detail, 3));
    else rows += wrapCount(act.detail, detailWidth, line);
  }
  return rows;
}

export function measureProjectedActivityItem(
  item: ProjectedActivityItem,
  width: number,
  options: { expanded: boolean; livePreview: boolean; expandedActionKeys?: ReadonlySet<string> },
): number {
  return estimateActivityItemRows(item, width, options);
}

export function activityGroupTargetRowOffset(
  block: ActivityGroupBlock,
  targetKey: string,
  width: number,
  options: { expanded: boolean; livePreview: boolean; expandedActionKeys?: ReadonlySet<string> },
  activitySpacingRows = 1,
): number | undefined {
  let offset = block.afterMessage
    ? Math.max(1, Math.min(2, activitySpacingRows))
    : block.items[0]?.line.spaceBefore ? 1 : 0;
  const hasToggle = block.hiddenCount > 0 || (block.expanded && block.items.length > MAX_VISIBLE_COMPLETED_ACTIONS);
  if (targetKey === block.key) {
    return hasToggle ? offset : undefined;
  }
  if (hasToggle) offset += 1;
  for (const item of block.visibleItems) {
    if (item.key === targetKey) return offset;
    offset += estimateActivityItemRows(item, width, options);
  }
  return undefined;
}

export function measureTranscriptBlock(
  block: TranscriptBlock,
  width: number,
  options: {
    outputsExpanded?: boolean;
    detailsExpanded?: boolean;
    livePreview?: boolean;
    expandedActionKeys?: ReadonlySet<string>;
    activitySpacingRows?: number;
  } = {},
): number {
  if (block.kind === "header") {
    return (width >= 42 ? 6 : width >= 24 ? 2 : 1) + 1;
  }
  const expanded = Boolean(options.outputsExpanded || options.detailsExpanded);
  const livePreview = Boolean(options.livePreview);
  if (block.kind === "activity-group") {
    return measureActivityGroup(block, width, options).rowCount;
  }

  const line = block.line;
  const space = line.spaceBefore ? 1 : 0;
  if (line.role === "divider") return space + 1;
  if (line.role === "plan" || line.role === "handoff" || line.role === "debug") {
    const preview = !expanded && line.role === "plan" ? planPreview(line.text) : undefined;
    const body = expanded
      ? line.text
      : line.role === "plan"
        ? preview!.text
        : line.role === "handoff"
          ? handoffSummaryText(line.text)
          : trimBlankLines(line.text).split("\n", 1)[0] ?? "";
    const foldHint = line.role === "plan" ? (preview?.hasMore ? 1 : 0) : !expanded ? 1 : 0;
    return space + 1 + (line.role === "plan" ? markdownRows(sanitizeForMeasure(body), Math.max(1, width - 2), line).length : wrapCount(body, Math.max(1, width - 2), line)) + foldHint;
  }
  if (line.role === "you" || line.role === "codex" || line.role === "side") {
    const labelWidth = line.role === "you" ? 6 : 7;
    const text = formatAcpContentSummary(line);
    const extraAttachmentRows = line.role === "you" && line.attachments?.length ? 1 : 0;
    return space + markdownRows(sanitizeForMeasure(text), Math.max(1, width - labelWidth), line).length + extraAttachmentRows;
  }
  if (isQuestionTranscriptLine(line)) {
    const padBefore = block.padBefore ?? space;
    const padAfter = block.padAfter ?? 0;
    return padBefore + Math.max(1, questionDisplayLines(line.text, width).length) + padAfter;
  }
  if (line.role === "system") return space + wrapCount(line.text, Math.max(1, width - 9), line);
  if (line.role === "error") return space + markdownRows(sanitizeForMeasure(line.text), Math.max(1, width - 8), line).length;
  if (line.role === "artifact") return space + measureArtifactCardRows(line.artifact ?? parseArtifactLineFallback(line.text), width);
  if (line.role === "verify-actions") return space + wrapCount(line.text, Math.max(10, width - 16), line);
  if (line.role === "meta") {
    const itemExpanded = expanded || !!options.expandedActionKeys?.has(block.key);
    const baseRows = wrapCount(line.text, Math.max(1, width - 1), line);
    const detailRows = itemExpanded && line.detail ? wrapCount(line.detail, Math.max(10, width - 4), line) : 0;
    return space + baseRows + detailRows;
  }
  return space + wrapCount(line.text, Math.max(1, width), line);
}

type ActivityItemMeasurement = {
  item: ProjectedActivityItem;
  startRow: number;
  rowCount: number;
};

export type ActivityItemRowWindow = {
  item: ProjectedActivityItem;
  startRow: number;
  offset: number;
  rows: number;
  totalRows: number;
};

function measureActivityGroup(
  block: ActivityGroupBlock,
  width: number,
  options: NonNullable<Parameters<typeof measureTranscriptBlock>[2]>,
): { rowCount: number; activityItems: ActivityItemMeasurement[]; activityToggleOffset?: number } {
  const space = block.afterMessage
    ? Math.max(1, Math.min(2, options.activitySpacingRows ?? 1))
    : block.items[0]?.line.spaceBefore ? 1 : 0;
  const expanded = Boolean(options.outputsExpanded || options.detailsExpanded);
  const hasToggle = block.hiddenCount > 0 || (block.expanded && block.items.length > MAX_VISIBLE_COMPLETED_ACTIONS);
  const activityToggleOffset = hasToggle ? space : undefined;
  const activityItems: ActivityItemMeasurement[] = [];
  let nextRow = space + (hasToggle ? 1 : 0);
  for (const item of block.visibleItems) {
    const rowCount = estimateActivityItemRows(item, width, {
      expanded,
      livePreview: Boolean(options.livePreview),
      expandedActionKeys: options.expandedActionKeys,
    });
    activityItems.push({ item, startRow: nextRow, rowCount });
    nextRow += rowCount;
  }
  return {
    rowCount: space + Math.max(1, nextRow - space),
    activityItems,
    ...(activityToggleOffset !== undefined ? { activityToggleOffset } : {}),
  };
}

export type MeasuredBlock = {
  block: TranscriptBlock;
  index: number;
  startRow: number;
  rowCount: number;
  rowOffset?: number;
  visibleRows?: number;
  activityItems?: readonly ActivityItemMeasurement[];
  activityToggleOffset?: number;
  visibleActivityItems?: readonly ActivityItemRowWindow[];
  activityToggleVisible?: boolean;
};

export type ViewportSlice = {
  blocks: MeasuredBlock[];
  totalRows: number;
  scrollTop: number;
  maxScrollTop: number;
  startRow: number;
  endRow: number;
  atBottom: boolean;
  anchorBlockKey?: string;
  anchorLineOffset: number;
};

type TranscriptMeasureOptions = Parameters<typeof measureTranscriptBlock>[2];

/** Reuses block measurements while scrolling a stable projection. */
export class TranscriptViewportCache {
  private blocks?: readonly TranscriptBlock[];
  private width = 0;
  private options?: TranscriptMeasureOptions;
  private measured: MeasuredBlock[] = [];
  private blockIndexes = new Map<string, number>();
  private readonly activityTargetRows = new Map<string, { blockKey: string; rowOffset: number; rowCount: number }>();
  private totalRows = 0;
  private count = 0;
  private revision?: number;

  get measurementCount(): number {
    return this.count;
  }

  get(blocks: readonly TranscriptBlock[], width: number, options?: TranscriptMeasureOptions, revision = 0, changedBlockIndex = 0) {
    const previousOptions = this.options;
    const reset = this.blocks !== blocks || this.width !== width || !this.sameOptions(options);
    const changedActionKeys = reset ? [] : changedSetKeys(previousOptions?.expandedActionKeys, options?.expandedActionKeys);
    if (reset) {
      this.blocks = blocks;
      this.width = width;
      this.options = options;
      this.measured = [];
      this.blockIndexes.clear();
      this.activityTargetRows.clear();
      this.totalRows = 0;
      this.revision = undefined;
    } else {
      this.options = options;
    }
    if (this.revision !== revision) {
      const start = this.revision === undefined ? 0 : Math.min(Math.max(0, changedBlockIndex), blocks.length);
      if (start && changedActionKeys.length) this.remeasureActionBlocks(changedActionKeys, blocks, start, width, options);
      for (let index = start; index < this.measured.length; index += 1) {
        const previous = this.measured[index]!;
        this.blockIndexes.delete(previous.block.key);
        if (previous.activityItems) {
          for (const activity of previous.activityItems) this.activityTargetRows.delete(activity.item.key);
          this.activityTargetRows.delete(previous.block.key);
        }
      }
      this.measured.length = start;
      this.totalRows = start ? this.measured[start - 1]!.startRow + this.measured[start - 1]!.rowCount : 0;
      for (let index = start; index < blocks.length; index += 1) {
        const block = blocks[index]!;
        const activity = block.kind === "activity-group" ? measureActivityGroup(block, width, options ?? {}) : undefined;
        const rowCount = Math.max(1, activity?.rowCount ?? measureTranscriptBlock(block, width, options));
        this.blockIndexes.set(block.key, index);
        const measured: MeasuredBlock = {
          block,
          index,
          startRow: this.totalRows,
          rowCount,
          ...(activity ? { activityItems: activity.activityItems, activityToggleOffset: activity.activityToggleOffset } : {}),
        };
        this.measured.push(measured);
        if (activity) {
          for (const item of activity.activityItems) {
            this.activityTargetRows.set(item.item.key, { blockKey: block.key, rowOffset: item.startRow, rowCount: item.rowCount });
          }
          if (activity.activityToggleOffset !== undefined) {
            this.activityTargetRows.set(block.key, { blockKey: block.key, rowOffset: activity.activityToggleOffset, rowCount: 1 });
          }
        }
        this.totalRows += rowCount;
      }
      this.count += blocks.length - start;
      this.revision = revision;
    } else if (changedActionKeys.length) {
      this.remeasureActionBlocks(changedActionKeys, blocks, blocks.length, width, options);
    }
    return { measured: this.measured, blockIndexes: this.blockIndexes, totalRows: this.totalRows };
  }

  activityTarget(key: string): { blockKey: string; rowOffset: number; rowCount: number } | undefined {
    return this.activityTargetRows.get(key);
  }

  private sameOptions(next?: TranscriptMeasureOptions): boolean {
    const previous = this.options;
    return previous?.outputsExpanded === next?.outputsExpanded &&
      previous?.detailsExpanded === next?.detailsExpanded &&
      previous?.livePreview === next?.livePreview &&
      previous?.activitySpacingRows === next?.activitySpacingRows;
  }

  private remeasureActionBlocks(
    keys: readonly string[],
    blocks: readonly TranscriptBlock[],
    changedTailStart: number,
    width: number,
    options?: TranscriptMeasureOptions,
  ): void {
    const affected = new Set<number>();
    for (const key of keys) {
      const blockKey = this.activityTargetRows.get(key)?.blockKey ?? key;
      const index = this.blockIndexes.get(blockKey);
      if (index !== undefined && index < changedTailStart) affected.add(index);
    }
    for (const index of [...affected].sort((a, b) => a - b)) {
      const previous = this.measured[index];
      const block = blocks[index];
      if (!previous || !block) continue;
      if (previous.activityItems) {
        for (const activity of previous.activityItems) this.activityTargetRows.delete(activity.item.key);
        this.activityTargetRows.delete(previous.block.key);
      }
      const activity = block.kind === "activity-group" ? measureActivityGroup(block, width, options ?? {}) : undefined;
      const rowCount = Math.max(1, activity?.rowCount ?? measureTranscriptBlock(block, width, options));
      const delta = rowCount - previous.rowCount;
      this.measured[index] = {
        block,
        index,
        startRow: previous.startRow,
        rowCount,
        ...(activity ? { activityItems: activity.activityItems, activityToggleOffset: activity.activityToggleOffset } : {}),
      };
      if (activity) {
        for (const item of activity.activityItems) {
          this.activityTargetRows.set(item.item.key, { blockKey: block.key, rowOffset: item.startRow, rowCount: item.rowCount });
        }
        if (activity.activityToggleOffset !== undefined) {
          this.activityTargetRows.set(block.key, { blockKey: block.key, rowOffset: activity.activityToggleOffset, rowCount: 1 });
        }
      }
      if (delta) {
        for (let later = index + 1; later < this.measured.length; later += 1) {
          this.measured[later]!.startRow += delta;
        }
        this.totalRows += delta;
      }
      this.count += 1;
    }
  }
}

function changedSetKeys(previous?: ReadonlySet<string>, next?: ReadonlySet<string>): string[] {
  if (previous === next) return [];
  const changed: string[] = [];
  for (const key of previous ?? []) if (!next?.has(key)) changed.push(key);
  for (const key of next ?? []) if (!previous?.has(key)) changed.push(key);
  return changed;
}

function expandableTargetsForBlock(block: TranscriptBlock): string[] {
  if (block.kind === "header") return [];
  if (block.kind === "activity-group") {
    const targets: string[] = [];
    if (block.hiddenCount > 0 || (block.expanded && block.items.length > MAX_VISIBLE_COMPLETED_ACTIONS)) targets.push(block.key);
    for (const item of block.visibleItems) if (item.line.activity?.detail) targets.push(item.key);
    return targets;
  }
  return block.line.role === "plan" || block.line.role === "handoff" || block.line.role === "debug" ||
    block.line.role === "artifact" ||
    (block.line.role === "meta" && !!block.line.detail) ? [block.key] : [];
}

/** Rebuilds keyboard targets only from the changed projection tail. */
export class TranscriptExpandableTargetCache {
  private blocks?: readonly TranscriptBlock[];
  private revision?: number;
  private blockTargetEnds: number[] = [];
  private readonly targetIndexes = new Map<string, number>();
  private readonly targetBlocks = new Map<string, TranscriptBlock>();
  private readonly targets: string[] = [];
  private visitedBlocks = 0;

  get processedBlockCount(): number {
    return this.visitedBlocks;
  }

  get(blocks: readonly TranscriptBlock[], revision: number, changedBlockIndex: number): readonly string[] {
    if (this.blocks !== blocks) {
      this.blocks = blocks;
      this.revision = undefined;
      this.blockTargetEnds = [];
      this.targets.length = 0;
      this.targetIndexes.clear();
      this.targetBlocks.clear();
    }
    if (this.revision === revision) return this.targets;

    const start = this.revision === undefined ? 0 : Math.min(Math.max(0, changedBlockIndex), blocks.length);
    const prefixTargetCount = start ? this.blockTargetEnds[start - 1] ?? 0 : 0;
    for (let index = prefixTargetCount; index < this.targets.length; index += 1) {
      this.targetIndexes.delete(this.targets[index]!);
      this.targetBlocks.delete(this.targets[index]!);
    }
    this.targets.length = prefixTargetCount;
    this.blockTargetEnds.length = start;

    for (let index = start; index < blocks.length; index += 1) {
      const block = blocks[index]!;
      const blockTargets = expandableTargetsForBlock(block);
      for (const key of blockTargets) {
        this.targetIndexes.set(key, this.targets.length);
        this.targetBlocks.set(key, block);
        this.targets.push(key);
      }
      this.blockTargetEnds.push((this.blockTargetEnds[index - 1] ?? 0) + blockTargets.length);
      this.visitedBlocks += 1;
    }
    this.revision = revision;
    return this.targets;
  }

  indexOf(key: string): number {
    return this.targetIndexes.get(key) ?? -1;
  }

  blockFor(key: string): TranscriptBlock | undefined {
    return this.targetBlocks.get(key);
  }
}

function firstBlockEndingAfter(measured: readonly MeasuredBlock[], row: number): number {
  let low = 0;
  let high = measured.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const item = measured[middle]!;
    if (item.startRow + item.rowCount > row) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function buildViewportSlice(
  blocks: readonly TranscriptBlock[],
  width: number,
  viewportHeight: number,
  scroll: {
    autoFollow: boolean;
    anchorBlockKey?: string;
    anchorLineOffset: number;
    scrollDelta?: number;
  },
  measureOptions?: TranscriptMeasureOptions,
  cache?: TranscriptViewportCache,
  cacheRevision?: number,
  changedBlockIndex?: number,
): ViewportSlice {
  const height = Math.max(1, viewportHeight);
  if (!blocks.length) {
    return {
      blocks: [],
      totalRows: 0,
      scrollTop: 0,
      maxScrollTop: 0,
      startRow: 0,
      endRow: 0,
      atBottom: true,
      anchorBlockKey: undefined,
      anchorLineOffset: 0,
    };
  }

  const projection = cache?.get(blocks, width, measureOptions, cacheRevision, changedBlockIndex);
  let fallbackTotalRows = 0;
  const measured = projection?.measured ?? blocks.map((block, index) => {
    const activity = block.kind === "activity-group" ? measureActivityGroup(block, width, measureOptions ?? {}) : undefined;
    const rowCount = Math.max(1, activity?.rowCount ?? measureTranscriptBlock(block, width, measureOptions));
    const item: MeasuredBlock = {
      block,
      index,
      startRow: fallbackTotalRows,
      rowCount,
      ...(activity ? { activityItems: activity.activityItems, activityToggleOffset: activity.activityToggleOffset } : {}),
    };
    fallbackTotalRows += rowCount;
    return item;
  });
  const totalRows = projection?.totalRows ?? fallbackTotalRows;

  const maxScrollTop = Math.max(0, totalRows - height);
  let scrollTop: number;
  if (scroll.autoFollow && !scroll.scrollDelta) {
    scrollTop = maxScrollTop;
  } else {
    let baseTop = maxScrollTop;
    if (scroll.anchorBlockKey) {
      const anchorIndex = projection?.blockIndexes.get(scroll.anchorBlockKey);
      const anchor = anchorIndex === undefined
        ? measured.find(item => item.block.key === scroll.anchorBlockKey)
        : measured[anchorIndex];
      if (anchor) {
        baseTop = anchor.startRow + Math.min(Math.max(0, scroll.anchorLineOffset), anchor.rowCount - 1);
      }
    }
    scrollTop = Math.max(0, Math.min(maxScrollTop, baseTop + (scroll.scrollDelta ?? 0)));
  }

  const endRow = Math.min(totalRows, scrollTop + height);
  const visible: MeasuredBlock[] = [];
  for (let index = firstBlockEndingAfter(measured, scrollTop); index < measured.length; index += 1) {
    const item = measured[index]!;
    if (item.startRow >= endRow) break;
    const rowOffset = Math.max(0, scrollTop - item.startRow);
    const visibleRows = Math.max(0, Math.min(item.rowCount - rowOffset, endRow - item.startRow - rowOffset));
    const visibleEnd = rowOffset + visibleRows;
    let visibleActivityItems: ActivityItemRowWindow[] | undefined;
    if (item.activityItems?.length) {
      let low = 0;
      let high = item.activityItems.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const activity = item.activityItems[middle]!;
        if (activity.startRow + activity.rowCount > rowOffset) high = middle;
        else low = middle + 1;
      }
      visibleActivityItems = [];
      for (let activityIndex = low; activityIndex < item.activityItems.length; activityIndex += 1) {
        const activity = item.activityItems[activityIndex]!;
        if (activity.startRow >= visibleEnd) break;
        const offset = Math.max(0, rowOffset - activity.startRow);
        const rows = Math.max(0, Math.min(activity.rowCount - offset, visibleEnd - activity.startRow - offset));
        visibleActivityItems.push({ item: activity.item, startRow: activity.startRow, offset, rows, totalRows: activity.rowCount });
      }
    }
    const activityToggleVisible = item.activityToggleOffset !== undefined &&
      item.activityToggleOffset >= rowOffset && item.activityToggleOffset < visibleEnd;
    visible.push({ ...item, rowOffset, visibleRows, visibleActivityItems, activityToggleVisible });
  }
  const first = visible[0];
  const anchorBlockKey = first?.block.key;
  const anchorLineOffset = first ? Math.max(0, scrollTop - first.startRow) : 0;

  return {
    blocks: visible,
    totalRows,
    scrollTop,
    maxScrollTop,
    startRow: scrollTop,
    endRow,
    atBottom: scrollTop >= maxScrollTop,
    anchorBlockKey,
    anchorLineOffset,
  };
}

export function searchTranscriptBlocks(blocks: readonly TranscriptBlock[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: string[] = [];
  for (const block of blocks) {
    if (block.kind === "entry") {
      if (formatAcpContentSummary(block.line).toLowerCase().includes(needle)) matches.push(block.key);
    } else if (block.kind === "activity-group") {
      const matched = block.items.some(item =>
        item.line.text.toLowerCase().includes(needle) ||
        (item.line.activity?.detail?.toLowerCase().includes(needle) ?? false),
      );
      if (matched) matches.push(block.key);
    }
  }
  return matches;
}

/** Caches lower-cased block text and narrows matches as the user extends a query. */
export class TranscriptSearchIndex {
  private blocks?: readonly TranscriptBlock[];
  private revision?: number;
  private readonly indexed: Array<{ key: string; text: string }> = [];
  private lastQuery = "";
  private lastMatches: Array<{ key: string; index: number }> = [];
  private visited = 0;
  private totalIndexed = 0;

  get processedBlockCount(): number {
    return this.totalIndexed;
  }

  get lastQueryVisitCount(): number {
    return this.visited;
  }

  search(blocks: readonly TranscriptBlock[], query: string, revision: number, changedBlockIndex: number): string[] {
    const sameBlocks = this.blocks === blocks;
    if (!sameBlocks) {
      this.blocks = blocks;
      this.revision = undefined;
      this.indexed.length = 0;
      this.lastQuery = "";
      this.lastMatches = [];
    }
    const dataChanged = this.revision !== revision;
    if (dataChanged) {
      const start = this.revision === undefined ? 0 : Math.min(Math.max(0, changedBlockIndex), blocks.length);
      this.indexed.length = start;
      for (let index = start; index < blocks.length; index += 1) {
        const block = blocks[index]!;
        const text = block.kind === "entry"
          ? formatAcpContentSummary(block.line).toLowerCase()
          : block.kind === "activity-group"
            ? block.items.map(item => `${item.line.text}\n${item.line.activity?.detail ?? ""}`).join("\n").toLowerCase()
            : "";
        this.indexed.push({ key: block.key, text });
        this.totalIndexed += 1;
      }
      this.revision = revision;
      this.lastQuery = "";
      this.lastMatches = [];
    }

    const needle = query.trim().toLowerCase();
    this.visited = 0;
    if (!dataChanged && needle === this.lastQuery) return this.lastMatches.map(match => match.key);
    if (!needle) {
      this.lastQuery = "";
      this.lastMatches = [];
      return [];
    }
    const candidates = this.lastQuery && needle.startsWith(this.lastQuery)
      ? this.lastMatches
      : this.indexed.map((item, index) => ({ key: item.key, index }));
    const matches: Array<{ key: string; index: number }> = [];
    for (const candidate of candidates) {
      this.visited += 1;
      if (this.indexed[candidate.index]?.text.includes(needle)) matches.push(candidate);
    }
    this.lastQuery = needle;
    this.lastMatches = matches;
    return matches.map(match => match.key);
  }
}
