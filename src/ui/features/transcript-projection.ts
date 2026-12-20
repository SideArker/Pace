import { stripVTControlCharacters } from "node:util";
import type { NoticeDurability, SystemNoticeIntent } from "../../shared/types.js";
import { acpContentText } from "../../integrations/acp-content.js";
import { wrapDisplayText } from "../../components/display-wrap.js";
import { summarizeCommand, truncateCommandPreview } from "../../components/shell-runner.js";
import { trimBlankLines } from "../../components/TranscriptMarkdown.js";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";

export const MAX_VISIBLE_COMPLETED_ACTIONS = 5;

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
  spaceBefore: boolean;
  content?: unknown[];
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

export function formatActivityTitle(line: TranscriptLine, width: number, full = false, now = Date.now()): string {
  const activity = line.activity;
  if (!activity) return line.text;
  if (activity.toolKind === "execute") {
    const cleanBody = stripCommandPrefixes(line.text);
    const label = commandVerb(activity);
    if (full) return `${label}(${cleanBody.replace(/\s+/g, " ")})`;
    return `${label}(${truncateCommandPreview(cleanBody)})`;
  }
  if (activity.toolKind) {
    const label = Object.hasOwn(toolKindLabels, activity.toolKind) ? toolKindLabels[activity.toolKind] : "Tool";
    return `${label}(${line.text})`;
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
      return `Read(${full ? readTarget : truncateCommandPreview(readTarget)})`;
    }
    const label = commandVerb(activity);
    if (body.includes("\n") && !full) {
      return `${label}(${truncateCommandPreview(summarizeCommand(body, 30))})`;
    }
    const cleanBody = body.trim().replace(/\s+/g, " ");
    return `${label}(${full ? cleanBody : truncateCommandPreview(cleanBody)})`;
  }
  if (activity.category === "files") return `Edit(${text.replace(/^(?:Edited|Failed to edit)\s+/, "")})`;
  if (activity.category === "search") return `Search(${text.replace(/^Web search:\s*/, "")})`;
  if (activity.category === "tool") {
    return /^(?:Read|Edit|Bash|Search|Tool|Ran|Running|Failed)\(/.test(text)
      ? text
      : `Tool(${text.replace(/^Tool\s+/, "").replace(/:\s*(?:in_progress|completed|failed)$/, "")})`;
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
  let pendingActivities: TranscriptLine[] = [];
  const seenSystemKeys = new Set<string>();
  let lastSystemText: string | undefined;

  const flushActivities = () => {
    if (!pendingActivities.length) return;
    blocks.push(buildActivityGroup(pendingActivities, options?.expandedGroupKeys, options?.expandAllGroups));
    pendingActivities = [];
  };

  for (const line of lines) {
    if (line.durability === "transient") continue;
    if (line.role === "system") {
      if (line.noticeKey) {
        if (seenSystemKeys.has(line.noticeKey)) continue;
        seenSystemKeys.add(line.noticeKey);
      } else if (lastSystemText === line.text) {
        continue;
      }
      lastSystemText = line.text;
    } else if (line.role !== "activity") {
      lastSystemText = undefined;
    }

    if (line.role === "activity" && line.activity) {
      pendingActivities.push(line);
      continue;
    }
    flushActivities();
    blocks.push({ kind: "entry", key: lineStableKey(line), line });
  }
  flushActivities();
  return blocks;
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

function wrapCount(text: string, width: number): number {
  if (!text) return 1;
  return wrapDisplayText(sanitizeForMeasure(trimBlankLines(text)), Math.max(1, width), { allowOverflow: true }).length || 1;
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
    const outLines = plain.split("\n");
    const hidden = preview ? Math.max(0, outLines.length - 6) : 0;
    const shownCount = preview ? Math.min(outLines.length, 6) : outLines.reduce((acc, row) => acc + wrapCount(row, Math.max(1, width - 2)), 0);
    return 1 + (hidden > 0 ? 1 : 0) + Math.max(1, shownCount) + (!act.completed ? 1 : 0);
  }
  let rows = preview ? 1 : wrapCount(formatActivityTitle(line, width, itemExpanded), Math.max(1, width - 4));
  if (act.detail && itemExpanded) {
    const detailWidth = Math.max(10, width - 4);
    const detailLines = act.detail.split("\n");
    if (preview) rows += Math.min(2, detailLines.length);
    else rows += detailLines.reduce((acc, row) => acc + wrapCount(row, detailWidth), 0);
  }
  return rows;
}

export function measureTranscriptBlock(
  block: TranscriptBlock,
  width: number,
  options: {
    outputsExpanded?: boolean;
    detailsExpanded?: boolean;
    livePreview?: boolean;
    expandedActionKeys?: ReadonlySet<string>;
  } = {},
): number {
  if (block.kind === "header") {
    return (width >= 42 ? 6 : width >= 24 ? 2 : 1) + 1;
  }
  const expanded = Boolean(options.outputsExpanded || options.detailsExpanded);
  const livePreview = Boolean(options.livePreview);
  if (block.kind === "activity-group") {
    const space = block.items[0]?.line.spaceBefore ? 1 : 0;
    const itemsRows = block.visibleItems.reduce(
      (sum, item) => sum + estimateActivityItemRows(item, width, { expanded, livePreview, expandedActionKeys: options.expandedActionKeys }),
      0,
    );
    const toggleRow = block.hiddenCount > 0 || (block.expanded && block.items.length > MAX_VISIBLE_COMPLETED_ACTIONS) ? 1 : 0;
    return space + Math.max(1, itemsRows + toggleRow);
  }

  const line = block.line;
  const space = line.spaceBefore ? 1 : 0;
  if (line.role === "divider") return space + 1;
  if (line.role === "plan" || line.role === "handoff" || line.role === "debug") {
    const body = expanded
      ? line.text
      : line.role === "plan"
        ? trimBlankLines(line.text).split("\n").slice(0, 9).join("\n")
        : line.role === "handoff"
          ? handoffSummaryText(line.text)
          : trimBlankLines(line.text).split("\n")[0] ?? "";
    const foldHint = line.role === "plan" ? (!expanded && trimBlankLines(line.text).split("\n").length > 9 ? 1 : 0) : !expanded ? 1 : 0;
    return space + 1 + wrapCount(body, Math.max(1, width - 2)) + foldHint;
  }
  if (line.role === "you" || line.role === "codex" || line.role === "side") {
    const labelWidth = line.role === "you" ? 6 : 7;
    const text = formatAcpContentSummary(line);
    return space + wrapCount(text, Math.max(1, width - labelWidth));
  }
  if (line.role === "question" || (line.role === "info" && line.text.includes("\nYou:"))) {
    const idx = line.text.indexOf("\nYou:");
    const question = idx >= 0 ? line.text.slice(0, idx).trim() : line.text;
    const answer = idx >= 0 ? line.text.slice(idx + 5).trim() : undefined;
    return space + wrapCount(question, Math.max(1, width - 17)) + (answer ? wrapCount(answer, Math.max(1, width - 9)) : 0);
  }
  if (line.role === "system") return space + wrapCount(line.text, Math.max(1, width - 9));
  if (line.role === "error") return space + wrapCount(line.text, Math.max(1, width - 8));
  if (line.role === "artifact") return space + 1;
  if (line.role === "verify-actions") return space + wrapCount(line.text, Math.max(10, width - 16));
  if (line.role === "meta") {
    const itemExpanded = expanded || !!options.expandedActionKeys?.has(block.key);
    const baseRows = wrapCount(line.text, Math.max(1, width - 1));
    const detailRows = itemExpanded && line.detail ? wrapCount(line.detail, Math.max(10, width - 4)) : 0;
    return space + baseRows + detailRows;
  }
  return space + wrapCount(line.text, Math.max(1, width));
}

export type MeasuredBlock = {
  block: TranscriptBlock;
  index: number;
  startRow: number;
  rowCount: number;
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
  measureOptions?: Parameters<typeof measureTranscriptBlock>[2],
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

  const measured: MeasuredBlock[] = [];
  let totalRows = 0;
  for (const [index, block] of blocks.entries()) {
    const rowCount = Math.max(1, measureTranscriptBlock(block, width, measureOptions));
    measured.push({ block, index, startRow: totalRows, rowCount });
    totalRows += rowCount;
  }

  const maxScrollTop = Math.max(0, totalRows - height);
  let scrollTop: number;
  if (scroll.autoFollow && !scroll.scrollDelta) {
    scrollTop = maxScrollTop;
  } else {
    let baseTop = maxScrollTop;
    if (scroll.anchorBlockKey) {
      const anchor = measured.find(item => item.block.key === scroll.anchorBlockKey);
      if (anchor) {
        baseTop = anchor.startRow + Math.min(Math.max(0, scroll.anchorLineOffset), anchor.rowCount - 1);
      }
    }
    scrollTop = Math.max(0, Math.min(maxScrollTop, baseTop + (scroll.scrollDelta ?? 0)));
  }

  const endRow = Math.min(totalRows, scrollTop + height);
  const visible = measured.filter(item => item.startRow + item.rowCount > scrollTop && item.startRow < endRow);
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
