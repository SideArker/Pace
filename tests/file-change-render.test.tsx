import React from "react";
import { createRequire } from "node:module";
import { stripVTControlCharacters } from "node:util";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { Transcript, type Line } from "../src/components/Transcript.js";
import { parseDiffRows } from "../src/components/diff-rows.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { newSession } from "../src/core/sessions.js";
import { fileChangeProgress } from "../src/integrations/codex-events.js";
import { ColorSchemeContext, getTheme } from "../src/shared/colors.js";

const chalk = (await import(createRequire(import.meta.resolve("ink")).resolve("chalk"))).default;

function renderChanges(changes: unknown[], completed = true, expanded = true, mono = false) {
  const progress = fileChangeProgress({ id: "edit", changes }, completed, "/project");
  if (progress.kind !== "activity") throw new Error("Expected file activity");
  const line: Line = { id: 1, role: "activity", text: progress.title, spaceBefore: false,
    activity: { category: "files", detail: progress.detail, completed } };
  return renderToString(<ColorSchemeContext value={mono ? "mono" : "default"}>
    <Transcript lines={[line]} outputsExpanded={expanded} detailsExpanded={expanded} livePreview={!completed} width={100} />
  </ColorSchemeContext>, { columns: 100 });
}

it.each([false, true])("colors created and deleted file contents in expanded chat (completed: %s)", completed => {
  const previousLevel = chalk.level;
  chalk.level = 3;
  try {
    const theme = getTheme();
    const output = renderChanges([
      { path: "/project/new.ts", kind: { type: "add" }, diff: "const value = 1;\n\n++counter;\n" },
      { path: "/project/old.ts", kind: { type: "delete" }, diff: "const value = 0;\n\n--counter;\n" },
    ], completed);
    for (const text of ["+const value = 1;", "+", "+++counter;"])
      expect(output).toContain(chalk.hex(theme.success)(text));
    for (const text of ["-const value = 0;", "-", "---counter;"])
      expect(output).toContain(chalk.hex(theme.error)(text));
    expect(stripVTControlCharacters(output)).toContain("new.ts");
    expect(stripVTControlCharacters(output)).toContain("old.ts");
  } finally { chalk.level = previousLevel; }
});

it("colors edited source beginning with ++/-- while keeping file headers neutral", () => {
  const previousLevel = chalk.level;
  chalk.level = 3;
  try {
    const theme = getTheme();
    const output = renderChanges([{ path: "edit.ts", kind: { type: "update", move_path: null },
      diff: "--- a/edit.ts\n+++ b/edit.ts\n@@ -1,3 +1,3 @@\n---counter;\n+++counter;\n-old\n+new\n unchanged" }]);
    for (const text of ["---counter;", "-old"]) expect(output).toContain(chalk.hex(theme.error)(text));
    for (const text of ["+++counter;", "+new"]) expect(output).toContain(chalk.hex(theme.success)(text));
    for (const text of ["--- a/edit.ts", "+++ b/edit.ts", " unchanged"])
      expect(output).toContain(chalk.hex(theme.muted)(text));
  } finally { chalk.level = previousLevel; }
});

it.each(["\n", "\r\n"])("preserves blank lines and trailing spaces in creation diffs with %j endings and string change kinds", newline => {
  const changes = [
    { path: "new.txt", kind: "add", diff: `one  ${newline}${newline}${newline}` },
    { path: "old.txt", kind: "delete", diff: `old  ${newline}${newline}` },
  ];
  const progress = fileChangeProgress({ changes }, true, "/project");
  if (progress.kind !== "activity") throw new Error("Expected file activity");
  expect(progress.detail).toContain("+one  \n+\n+");
  expect(progress.detail).toContain("-old  \n-");
  const output = stripVTControlCharacters(renderChanges(changes));
  expect(output).toMatch(/\+one\n[^\n]*\+\n[^\n]*\+\n/);
  expect(output).toMatch(/-old\n[^\n]*-$/);
});

it("keeps empty-file notices readable, folded patches hidden, and mono output uncolored", () => {
  const previousLevel = chalk.level;
  chalk.level = 3;
  try {
    const empty = renderChanges([{ path: "empty.txt", kind: { type: "add" }, diff: "" }]);
    expect(stripVTControlCharacters(empty)).toContain("add empty.txt");
    expect(empty).not.toContain("[object Object]");
    const changes = [{ path: "new.txt", kind: { type: "add" }, diff: "created\n" }];
    expect(stripVTControlCharacters(renderChanges(changes, true, false))).not.toContain("+created");
    const mono = renderChanges(changes, true, true, true);
    expect(mono).toContain("+created");
    expect(mono).not.toMatch(/\x1b\[(?:38|48);/);
  } finally { chalk.level = previousLevel; }
});

it("keeps metadata between files outside the preceding hunk", () => {
  const rows = parseDiffRows("@@ -1 +1 @@\n-old\n+new\n--- a/second.ts\n+++ b/second.ts\n@@ -0,0 +1 @@\n+created");
  expect(rows.slice(3, 5)).toEqual([
    { text: "--- a/second.ts", kind: "meta" }, { text: "+++ b/second.ts", kind: "meta" },
  ]);
  expect(rows.at(-1)).toMatchObject({ kind: "addition", newLine: 1 });
});

it.each([false, true])("retains diff colors when saved chat activities are restored (public transcript: %s)", publicTranscript => {
  const previousLevel = chalk.level;
  chalk.level = 3;
  try {
    const progress = fileChangeProgress({ changes: [{ path: "new.ts", kind: { type: "add" }, diff: "created\n" }] }, true, "/project");
    if (progress.kind !== "activity") throw new Error("Expected file activity");
    const session = newSession("/project", "manual");
    const activity = { text: progress.title, category: "files" as const, detail: progress.detail };
    session.turns.push({ prompt: "Create a file", result: "Done", at: new Date().toISOString(),
      ...(publicTranscript ? { publicTranscript: [{ id: "edit", at: session.createdAt, role: "main", kind: "activity", text: progress.title, activity }] }
        : { activities: [activity] }) });
    const { lines } = linesFromSession(JSON.parse(JSON.stringify(session)), 1, reference => reference);
    const output = renderToString(<Transcript lines={lines} outputsExpanded detailsExpanded />);
    expect(output).toContain(chalk.hex(getTheme().success)("+created"));
  } finally { chalk.level = previousLevel; }
});
