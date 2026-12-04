export type DiffRow = { text: string; oldLine?: number; newLine?: number; kind: "addition" | "deletion" | "context" | "hunk" | "meta" };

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
