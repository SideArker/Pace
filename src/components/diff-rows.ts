export type DiffRow = { text: string; oldLine?: number; newLine?: number; kind: "addition" | "deletion" | "context" | "hunk" | "meta" };

export type SideBySideRow = {
  kind: "hunk" | "meta" | "pair";
  text?: string;
  left?: DiffRow;
  right?: DiffRow;
};

export type ReviewComment = {
  id: string;
  path?: string;
  previousPath?: string;
  source: "session" | "git";
  oldLine?: number;
  newLine?: number;
  side?: "left" | "right" | "unified";
  snippet?: string;
  label: string;
  text: string;
};

export type FileReviewViewState = {
  mode: "session" | "git";
  filePath?: string;
  viewMode: "unified" | "side-by-side";
  offset: number;
  lineIndex: number;
  sbsRowIndex: number;
  sbsSide: "left" | "right";
  comments: ReviewComment[];
  commentDraft: string;
};

export function parseDiffRows(patch: string): DiffRow[] {
  let oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0;
  return patch.replace(/\r\n?/g, "\n").split("\n").map(text => {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]); newLine = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1); newRemaining = Number(hunk[4] ?? 1);
      return { text, kind: "hunk" };
    }
    if (newRemaining > 0 && text.startsWith("+")) {
      newRemaining--;
      return { text, newLine: newLine++, kind: "addition" };
    }
    if (oldRemaining > 0 && text.startsWith("-")) {
      oldRemaining--;
      return { text, oldLine: oldLine++, kind: "deletion" };
    }
    if (oldRemaining > 0 && newRemaining > 0 && text.startsWith(" ")) {
      oldRemaining--; newRemaining--;
      return { text, oldLine: oldLine++, newLine: newLine++, kind: "context" };
    }
    return { text, kind: "meta" };
  });
}

export function diffStats(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "addition") added++;
    else if (row.kind === "deletion") removed++;
  }
  return { added, removed };
}

export function hunkRowIndexes(rows: readonly DiffRow[]): number[] {
  return rows.flatMap((row, index) => (row.kind === "hunk" ? [index] : []));
}

export function sideBySideHunkIndexes(rows: readonly SideBySideRow[]): number[] {
  return rows.flatMap((row, index) => (row.kind === "hunk" ? [index] : []));
}

/** Strip unified diff prefix markers (+/-/' ') and never include line-number gutters or patch metadata. */
export function cleanCodeFromDiffRows(rows: readonly DiffRow[], selectedIndex?: number): string {
  if (selectedIndex !== undefined) {
    const row = rows[selectedIndex];
    if (!row || row.kind === "hunk" || row.kind === "meta") return "";
    return row.text.slice(1);
  }
  return rows
    .filter(row => row.kind === "addition" || row.kind === "context")
    .map(row => row.text.slice(1))
    .join("\n");
}

/** Pair consecutive deletions and additions within each hunk for side-by-side display. */
export function toSideBySideRows(rows: readonly DiffRow[]): SideBySideRow[] {
  const result: SideBySideRow[] = [];
  let deletions: DiffRow[] = [];
  let additions: DiffRow[] = [];
  const flush = () => {
    const len = Math.max(deletions.length, additions.length);
    for (let i = 0; i < len; i++) {
      result.push({ kind: "pair", left: deletions[i], right: additions[i] });
    }
    deletions = [];
    additions = [];
  };
  for (const row of rows) {
    if (row.kind === "deletion") { deletions.push(row); continue; }
    if (row.kind === "addition") { additions.push(row); continue; }
    flush();
    if (row.kind === "hunk" || row.kind === "meta") {
      result.push({ kind: row.kind, text: row.text });
    } else {
      result.push({ kind: "pair", left: row, right: row });
    }
  }
  flush();
  return result;
}

/** Return basename-first labels, adding only the trailing parent directories needed to disambiguate duplicates. */
export function displayFileLabels(paths: readonly string[]): string[] {
  const split = paths.map(p => p.split("/").filter(Boolean));
  const counts = (depth: number) => {
    const map = new Map<string, number>();
    for (const parts of split) {
      const label = parts.slice(-depth).join("/") || "";
      map.set(label, (map.get(label) ?? 0) + 1);
    }
    return map;
  };
  const labels = split.map(parts => parts.at(-1) ?? "");
  const maxDepth = Math.max(1, ...split.map(parts => parts.length));
  for (let depth = 1; depth <= maxDepth; depth++) {
    const seen = counts(depth);
    let updated = false;
    for (let i = 0; i < split.length; i++) {
      if ((seen.get(labels[i]!) ?? 0) > 1 && depth < split[i]!.length) {
        labels[i] = split[i]!.slice(-(depth + 1)).join("/");
        updated = true;
      }
    }
    if (!updated) break;
  }
  return labels.map((label, i) => label || paths[i]!);
}

export function validateCommentAnchor(entry: ReviewComment, rows: readonly DiffRow[]): "valid" | "stale" | "missing" {
  if (!entry.path || (entry.oldLine === undefined && entry.newLine === undefined)) return "valid";
  if (!rows.length) return "missing";
  const row = rows.find(item =>
    (entry.newLine !== undefined && item.newLine === entry.newLine)
    || (entry.oldLine !== undefined && item.oldLine === entry.oldLine),
  );
  if (!row) return "stale";
  if (entry.snippet !== undefined && row.text !== entry.snippet) return "stale";
  return "valid";
}
