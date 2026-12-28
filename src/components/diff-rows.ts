export type DiffRow = { text: string; oldLine?: number; newLine?: number; kind: "addition" | "deletion" | "context" | "hunk" | "meta" };

export type SideBySideRow = {
  kind: "hunk" | "meta" | "pair";
  text?: string;
  left?: DiffRow;
  right?: DiffRow;
};

export function parseDiffRows(patch: string): DiffRow[] {
  let oldLine = 0, newLine = 0, oldRemaining = 0, newRemaining = 0;
  return patch.split("\n").map(text => {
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
