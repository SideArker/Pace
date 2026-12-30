import { TranscriptHistory } from "../src/components/transcript-history.js";
import { describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToString } from "ink";
import { Header, Transcript, type Line } from "../src/components/Transcript.js";
import { MarkdownText } from "../src/components/TranscriptMarkdown.js";
import { wrapDisplayRuns } from "../src/components/display-wrap.js";

describe("Header component", () => {
  it("creates React element without error", () => {
    const el = React.createElement(Header, {
      project: process.cwd(),
      vexState: "connected",
      width: 80,
    });
    expect(el).toBeDefined();
    expect(el.props.project).toBe(process.cwd());
    expect(el.props.vexState).toBe("connected");
  });

  it("handles responsive narrow widths", () => {
    const narrow = React.createElement(Header, {
      project: "/some/path/my-project",
      vexState: "connecting",
      width: 30,
    });
    expect(narrow).toBeDefined();

    const tiny = React.createElement(Header, {
      project: "/some/path/my-project",
      vexState: "failed",
      width: 15,
    });
    expect(tiny).toBeDefined();
  });
});

describe("activity transcript", () => {
  it.each([40, 80, 120])("shows retained typed Bash output and wraps long lines at width %s", width => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "activity", sourceId: "shell-1", text: "Ran: Bash: print results (exit 0)", spaceBefore: false,
        activity: { category: "command", completed: true, detail: Array.from({ length: 15 }, (_, i) => `output-${i + 1}`).join("\n") + "\n" + "x".repeat(100) + "end-of-long-line" } }],
      outputsExpanded: false, detailsExpanded: false, width,
    }), { columns: width });
    expect(output).toContain("exit 0");
    expect(output).toContain("output-15");
    expect(output.replace(/\s/g, "")).toContain("x".repeat(100) + "end-of-long-line");
    expect(output.split("\n").every(line => line.length <= width)).toBe(true);
  });

  it("bounds live Bash output, expands retained lines, and strips terminal controls", () => {
    const line: Line = { id: 1, role: "activity", sourceId: "shell-2", text: "Running: Bash: print output", spaceBefore: false,
      activity: { category: "command", completed: false, detail: Array.from({ length: 15 }, (_, i) => `output-${i + 1}`).join("\n") + "\n\x1b[2J\x1b[31mred\x1b[0m\x07" } };
    const render = (expanded: boolean) => renderToString(React.createElement(Transcript, {
      lines: [line], outputsExpanded: expanded, detailsExpanded: expanded, livePreview: true, width: 80,
    }), { columns: 80 });
    const preview = render(false);
    expect(preview).toContain("10 earlier lines");
    expect(preview).toContain("output-15");
    expect(preview).not.toContain("output-1\n");
    expect(preview).toContain("Ctrl+C stops Bash");
    expect(render(true)).toContain("output-1\n");
    expect(preview).toContain("red");
    expect(preview).not.toContain("\x1b");
    expect(preview).not.toContain("\x07");
  });

  it("labels routing notices as System messages", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "system", text: "Vex routed to GPT-6 Sol High.", spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });
    expect(output).toContain("System");
    expect(output).toContain("Vex routed to GPT-6 Sol High.");
  });

  const lines: Line[] = [
    { id: 1, role: "activity", sourceId: "thought-1", text: "Thinking", spaceBefore: false, activity: { category: "thinking", completed: false } },
    { id: 2, role: "activity", text: "Ran: PS (PowerShell): rg -n foo src (exit 0)", spaceBefore: false, activity: { category: "command", completed: true, detail: "Output" } },
  ];
  const render = (completed = false) => renderToString(React.createElement(Transcript, {
    lines: [{ ...lines[0]!, activity: { ...lines[0]!.activity!, completed } }, lines[1]!],
    outputsExpanded: false, detailsExpanded: false,
  }), { columns: 80 });

  it("keeps thinking in the transcript and compacts completed commands", () => {
    const first = render();
    expect(first).toContain("• Thinking");
    expect(first).not.toContain("Ran:");
    expect(first).toContain("✓ Ran(rg -n foo src) ▸");
    expect(first).not.toContain("Output");
    expect(render(true)).toContain("✓ Thought");
  });

  it("renders clarification question and user response with distinct styling", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "question", text: "Vex is unsure about the deliverable.\nYou: (Recommended) Run as single agent\nKeep it concise", spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });
    expect(output).toContain("? Vex is unsure about the deliverable.");
    expect(output).toContain("✓ Run as single agent");
    expect(output).toContain("Keep it concise");
    expect(output).not.toContain("Clarification:");
    expect(output).not.toContain("You:");
    expect(output).not.toContain("(Recommended)");
    expect(output).not.toContain("Note:");
  });

  it("renders multiline command text on one row", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 3, role: "activity", text: "Running: Bash: npm run dev\n--watch\n--verbose", spaceBefore: false,
        activity: { category: "command", completed: false } }],
      outputsExpanded: false, detailsExpanded: false, width: 80,
    }), { columns: 80 });
    expect(output.trim().split("\n")).toHaveLength(1);
    expect(output).toContain("Running(npm run dev");
    expect(output).not.toContain("Running command");
  });

  it.each([
    ['command', 'Running: Bash: npm test', 'Running(npm test)'],
    ['files', 'Edited src/main.ts', 'Edit(src/main.ts)'],
    ['search', 'Web search: Ink rendering', 'Search(Ink rendering)'],
    ['tool', 'Tool memory: in_progress', 'Tool(memory)'],
    ['plan', 'Inspect startup', 'Inspect startup'],
  ] as const)("shows the active %s target without expanding details", (category, text, expected) => {
    const output = renderToString(React.createElement(Transcript, { lines: [{ id: 1, role: 'activity', text, spaceBefore: false,
      activity: { category, completed: false, detail: 'Folded details' } }],
      outputsExpanded: false, detailsExpanded: false, width: 80 }), { columns: 80 });
    expect(output).toContain(expected);
    expect(output).not.toContain('Folded details');
  });

  it("retains all expanded command output for native terminal scrollback", () => {
    const detail = Array.from({ length: 70 }, (_, index) => `output ${index + 1}`).join("\n");
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 4, role: "activity", text: "Ran: npm run dev", spaceBefore: false,
        activity: { category: "command", completed: true, detail } }],
      outputsExpanded: true, detailsExpanded: true, width: 80,
    }), { columns: 80 });
    expect(output).toContain("output 10");
    expect(output).toContain("output 11");
    expect(output).toContain("output 70");
    expect(output).not.toContain("... <60 more lines>");
  });

  it("groups adjacent thoughts while keeping every summary available", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [
        { id: 1, role: "activity", text: "Thinking", spaceBefore: false, activity: { category: "thinking", detail: "First clue", completed: true } },
        { id: 2, role: "activity", text: "Thinking", spaceBefore: false, activity: { category: "thinking", detail: "Second clue", completed: true } },
        { id: 3, role: "activity", text: "Ran: rg foo", spaceBefore: false, activity: { category: "command", completed: true } },
        { id: 4, role: "activity", text: "Thinking", spaceBefore: false, activity: { category: "thinking", detail: "After command", completed: true } },
      ],
      outputsExpanded: false, detailsExpanded: true,
    }), { columns: 80 });
    expect(output).toContain("Thought");
    expect(output).toContain("First clue");
    expect(output).toContain("Second clue");
    expect(output).toContain("Ran(rg foo)");
    expect(output).toContain("After command");
    expect(output.match(/✓ Thought/g)).toHaveLength(2);
  });

  it("collapses command, diff, and reasoning details until expanded", () => {
    const lines: Line[] = [
      { id: 1, role: "activity", text: "Ran: build", spaceBefore: false, activity: { category: "command", detail: "command output", completed: true } },
      { id: 2, role: "activity", text: "Edited src/example.ts", spaceBefore: false, activity: { category: "files", detail: "@@ -1 +1 @@\n-old\n+new", completed: true } },
      { id: 3, role: "activity", text: "Thinking", spaceBefore: false, activity: { category: "thinking", detail: "reasoning detail", completed: true } },
    ];
    const render = (expanded: boolean) => renderToString(React.createElement(Transcript, {
      lines, outputsExpanded: expanded, detailsExpanded: expanded,
    }), { columns: 80 });
    const collapsed = render(false);
    expect(collapsed).toContain("Edit(src/example.ts)");
    expect(collapsed).not.toContain("command output");
    expect(collapsed).not.toContain("-old");
    expect(collapsed).not.toContain("reasoning detail");
    const expanded = render(true);
    expect(expanded).toContain("command output");
    expect(expanded).toContain("-old");
    expect(expanded).toContain("+new");
    expect(expanded).toContain("reasoning detail");
  });

  it("shows action outcomes and measured thought time and tokens", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [
        { id: 1, role: "activity", text: "Thinking", spaceBefore: false, activity: { category: "thinking", completed: true, durationMs: 2300, tokens: 42 } },
        { id: 2, role: "activity", text: "Failed: Bash: false (exit 1)", spaceBefore: false, activity: { category: "command", completed: true, outcome: "failure" } },
        { id: 3, role: "activity", text: "Edited src/file.ts", spaceBefore: false, activity: { category: "files", completed: true, outcome: "success" } },
      ], outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });
    expect(output).toContain("Thought for 2.3 seconds, 42 tokens");
    expect(output).toContain("✖ Failed(false)");
    expect(output).toContain("✓ Edit(src/file.ts)");
  });

  it("updates active thinking in tenths of a second and keeps completed time fixed", () => {
    const clock = vi.spyOn(Date, "now");
    const renderThought = (lines: Line[]) => renderToString(React.createElement(Transcript, {
      lines, outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });
    const active: Line = { id: 1, role: "activity", text: "Thinking", spaceBefore: false,
      activity: { category: "thinking", completed: false, startedAt: 1000 } };
    try {
      clock.mockReturnValue(1100);
      expect(renderThought([active])).toContain("Thinking for 0.1 seconds");
      clock.mockReturnValue(1200);
      expect(renderThought([active])).toContain("Thinking for 0.2 seconds");
      expect(renderThought([{ ...active, activity: { ...active.activity!, completed: true, durationMs: 150 } }]))
        .toContain("Thought for 0.2 seconds");
      expect(renderThought([{ ...active, activity: { ...active.activity!, completed: true, durationMs: 200 } },
        { ...active, id: 2, activity: { category: "thinking", completed: false, startedAt: 1100 } }]))
        .toContain("Thinking for 0.3 seconds");
    } finally { clock.mockRestore(); }
  });

  it("renders the full transcript for terminal history", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: Array.from({ length: 40 }, (_, index) => ({
        id: index,
        role: "info" as const,
        text: `entry-${index}`,
        spaceBefore: false,
      })),
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });

    expect(output).toContain("entry-0");
    expect(output).toContain("entry-39");
  });

  it("prints subsequent entries even while an earlier tool is running", () => {
    const lines: Line[] = [
      { id: 1, role: "you", text: "Question", spaceBefore: false },
      { id: 2, role: "activity", text: "Running: test", spaceBefore: false, sourceId: "cmd", activity: { category: "command", completed: false } },
      { id: 3, role: "info", text: "Following notice", spaceBefore: false },
    ];
    const transcript = new TranscriptHistory();
    const before = transcript.update(lines);
    const first = before.history[0];
    expect(before.history.flat().map(line => line.id)).toEqual([1, 3]);
    expect(before.live.map(line => line.id)).toEqual([2]);

    const updated = transcript.update(lines.map(line => line.id === 2
      ? { ...line, text: "Ran: test", activity: { category: "command" as const, completed: true } }
      : line));
    expect(updated.history.flat().map(line => line.id)).toEqual([1, 3, 2]);
    expect(updated.live).toEqual([]);
    expect(updated.history[0]).toBe(first);
  });
});

describe("Markdown transcript", () => {
  const renderMarkdown = (text: string, width = 80) => renderToString(React.createElement(Transcript, {
    lines: [{ id: 1, role: "codex", text, spaceBefore: false }],
    outputsExpanded: false, detailsExpanded: false, width,
  }), { columns: width });

  const withoutAnsi = (text: string) => text.replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, "").replace(/\u001b\[[0-9;]*m/g, "");

  it("emits a terminal hyperlink for Markdown links", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "codex", text: "Read [docs](https://example.com/page).", spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });
    expect(output).toContain("\u001b]8;;https://example.com/page\u001b\\");
    expect(withoutAnsi(output)).toContain("Read docs.");
    expect(withoutAnsi(output)).not.toContain("https://example.com/page");
    expect(output).toContain("\u001b]8;;\u001b\\");
  });

  it("supports parenthesized URLs and local file links without unsafe schemes", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "codex", text: "[web](https://example.com/a_(b)) [file](src/components/App.tsx) [bad](javascript:alert(1))", spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 120 });
    expect(output).toContain("\u001b]8;;https://example.com/a_(b)\u001b\\");
    expect(output).toContain("\u001b]8;;file:///");
    expect(output).not.toContain("\u001b]8;;javascript:");
  });

  it("renders common Markdown for assistant and user messages", () => {
    const output = renderToString(React.createElement(Transcript, {
      lines: [
        { id: 1, role: "codex", text: "## Plan", spaceBefore: false },
        { id: 2, role: "codex", text: "Use **bold**, *italic*, `code`, and [docs](https://example.com).", spaceBefore: false },
        { id: 3, role: "codex", text: "- first item", spaceBefore: false },
        { id: 4, role: "codex", text: "> quoted", spaceBefore: false },
        { id: 5, role: "codex", text: "```ts\nconst answer = 42;\n```", spaceBefore: false },
      ],
      outputsExpanded: false, detailsExpanded: false,
    }), { columns: 80 });

    expect(output).toContain("Plan");
    expect(output).toContain("bold");
    expect(output).toContain("italic");
    expect(output).toContain("code");
    expect(withoutAnsi(output)).toContain("docs");
    expect(withoutAnsi(output)).not.toContain("https://example.com");
    expect(output).toContain("• first item");
    expect(output).toContain("│ quoted");
    expect(output).toContain("const answer = 42;");
    expect(output).not.toContain("## Plan");
    expect(output).not.toContain("```ts");
  });

  it("renders headings, rules, nested lists, tasks, and code blocks in one message", () => {
    const output = withoutAnsi(renderMarkdown("### Important\n\n---\n- first\n  - nested\n1. ordered\n- [x] done\n- [ ] todo\n```md\n- literal\n### literal\n```"));
    expect(output).toContain("Important");
    expect(output).not.toContain("▎ Important");
    expect(output).not.toMatch(/\n {0,7}\n {0,7}\n/);
    expect(output).toMatch(/─{20,}/);
    expect(output).toContain("• first");
    expect(output).toContain("  • nested");
    expect(output).toContain("1. ordered");
    expect(output).toContain("☑ done");
    expect(output).toContain("☐ todo");
    expect(output).toContain("- literal");
    expect(output).toContain("### literal");
  });

  it("renders aligned tables and keeps them within the transcript width", () => {
    const output = withoutAnsi(renderMarkdown("| Name | Count |\n| :--- | ---: |\n| **Apples** | 12 |\n| Pears | 3 |", 48));
    expect(output).toContain("┌");
    expect(output).toContain("Name");
    expect(output).toContain("Apples");
    expect(output).toContain("Pears");
    expect(output).toContain("└");
    const tableLines = output.split("\n").filter(line => /[┌└│├]/.test(line));
    expect(tableLines).toHaveLength(7);
    const rows = tableLines.filter(line => line.includes("│"));
    expect(new Set(rows.map(line => line.indexOf("│", 8))).size).toBe(1);
    for (const line of tableLines) expect(line.length).toBeLessThanOrEqual(48);
  });

  it("wraps wide table cells in a narrow terminal", () => {
    const output = withoutAnsi(renderMarkdown("| First column | Second column |\n| --- | --- |\n| a very long value | another very long value |", 32));
    expect(output).toContain("┌");
    for (const line of output.split("\n")) expect(line.length).toBeLessThanOrEqual(32);
  });

  it("shows every table value when the terminal is too narrow for columns", () => {
    const output = withoutAnsi(renderMarkdown("| A | B | C | D |\n| --- | --- | --- | --- |\n| one | two | three | four |", 25));
    expect(output).toContain("A: one");
    expect(output).toContain("D: four");
    for (const line of output.split("\n")) expect(line.length).toBeLessThanOrEqual(25);
  });

  it("wraps long user prompts within the specified width without overflowing", () => {
    const prompt = "This is a long user prompt describing a bug with line wrapping and random newlines in the chatbox display.";
    const width = 45;
    const output = renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "you", text: prompt, spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false,
      width,
    }), { columns: 80 });

    const clean = output.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
    const lines = clean.split("\n").filter(l => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(width);
    }
    expect(clean).toContain("❯ You");
    expect(clean).toContain("chatbox display.");
  });

  it("strips leading/trailing blank lines and aligns wrapped lines at exact width boundaries", () => {
    const text = "\n\nNagrywam wirtualny mikrofon (próbka angielska LibriSpeech `test-clean`, 27,5 s) w przeglądarce przez `argent`; czekam na pełny zapis ścieżki przed kliknięciem „Zakończ i analizuj”.\n\n";
    for (const width of [169, 170, 171, 172, 173, 174]) {
      const rendered = withoutAnsi(renderMarkdown(text, width));
      const rows = rendered.split("\n");
      expect(rows[0]).toMatch(/^◆ Pace Nagrywam/);
      expect(rows.length).toBe(2);
      expect(rows[1]).toMatch(/^ {7}\S/);
      for (const row of rows) expect(row.length).toBeLessThanOrEqual(width);
    }
  });

  it("does not insert blank lines when wrapped words exactly fill the available width", () => {
    const rows = withoutAnsi(renderMarkdown("hello world again", 12)).split("\n");
    expect(rows).toEqual(["◆ Pace hello", "       world", "       again"]);
  });

  it("preserves heading, list, and blockquote markers without shrinking or misaligning wrapped lines", () => {
    const heading = withoutAnsi(renderToString(React.createElement(MarkdownText, {
      source: "## A very long heading that wraps across multiple lines",
      width: 25,
    }), { columns: 25 })).split("\n");
    expect(heading[0]).toMatch(/^A /);
    for (const row of heading.slice(1)) expect(row).toMatch(/^\S/);

    const list = withoutAnsi(renderToString(React.createElement(MarkdownText, {
      source: "12. A very long numbered list item that wraps cleanly",
      width: 25,
    }), { columns: 25 })).split("\n");
    expect(list[0]).toMatch(/^12\. A /);
    for (const row of list.slice(1)) expect(row).toMatch(/^ {4}\S/);

    const quote = withoutAnsi(renderToString(React.createElement(MarkdownText, {
      source: "> A very long blockquote that wraps across lines",
      width: 25,
    }), { columns: 25 })).split("\n");
    expect(quote.length).toBeGreaterThan(1);
    for (const row of quote) expect(row).toMatch(/^│ \S/);
  });

  it("preserves quotes, contractions, snake_case identifiers, and arithmetic asterisks in prose", () => {
    const text = "Use foo_bar_baz, a__b__c, don't break it's \"quoted\" text, and 2 * 3 * 4.";
    expect(withoutAnsi(renderMarkdown(text, 100))).toBe(`◆ Pace ${text}`);
  });

  it("keeps wrapped terminal hyperlinks valid with ST terminators and no trailing space", () => {
    const output = renderToString(React.createElement(MarkdownText, {
      source: "Check [this very long documentation link](https://example.com/docs) now.",
      width: 30,
    }), { columns: 30 });
    expect(output).not.toContain("\u0007");
    expect(output).toContain("\u001b]8;;https://example.com/docs\u001b\\this very long\u001b]8;;\u001b\\");
    expect(output).toContain("\u001b]8;;https://example.com/docs\u001b\\documentation link\u001b]8;;\u001b\\");
  });

  it("keeps styles isolated, attaches punctuation across styled runs, and wraps plain transcript roles cleanly", () => {
    expect(wrapDisplayRuns([{ text: "bold", bold: true }, { text: " plain" }], 40)).toEqual([
      [{ text: "bold", bold: true }, { text: " plain" }],
    ]);
    expect(wrapDisplayRuns([{ text: "prefix " }, { text: "test-clean", code: true }, { text: ", rest" }], 17)).toEqual([
      [{ text: "prefix" }],
      [{ text: "test-clean", code: true }, { text: ", rest" }],
    ]);
    const sys = withoutAnsi(renderToString(React.createElement(Transcript, {
      lines: [{ id: 1, role: "system", text: "\n\nalpha beta gamma delta\n\n", spaceBefore: false }],
      outputsExpanded: false, detailsExpanded: false, width: 19,
    }), { columns: 19 })).split("\n");
    expect(sys).toEqual(["◆ System alpha beta", "         gamma", "         delta"]);
  });

  it("keeps internal blank lines and indented unfenced lines while stripping outer blank lines", () => {
    const rows = withoutAnsi(renderMarkdown("\n\nFiles:\n  src/a.ts\n\nDone.\n\n", 40)).split("\n");
    expect(rows.map(row => row.trimEnd())).toEqual(["◆ Pace Files:", "         src/a.ts", "", "       Done."]);
  });

  it("emits valid OSC 8 hyperlinks for plain URLs, baseDir-resolved relative links, and partial selections", () => {
    const source = "Visit https://example.com/wiki/Foo_(bar). Not `https://ignored.example` and [guide](docs/readme.md).";
    const output = renderToString(React.createElement(MarkdownText, {
      source,
      width: 120,
      baseDir: "/tmp/pace-proj",
    }), { columns: 120 });
    expect(output).not.toContain("\u0007");
    expect(output).toContain("\u001b]8;;https://example.com/wiki/Foo_(bar)\u001b\\https://example.com/wiki/Foo_(bar)\u001b]8;;\u001b\\.");
    expect(output).not.toContain("\u001b]8;;https://ignored.example");
    expect(output).toContain("\u001b]8;;file:///tmp/pace-proj/docs/readme.md\u001b\\guide\u001b]8;;\u001b\\");

    const selected = renderToString(React.createElement(MarkdownText, {
      source: "[alpha beta gamma](https://example.com/sel)",
      width: 40,
      selection: {
        blockIndex: 0,
        startBlockIndex: 0,
        endBlockIndex: 0,
        startRow: 0,
        startCol: 6,
        endRow: 0,
        endCol: 10,
      },
    }), { columns: 40 });
    expect(selected).toContain("\u001b]8;;https://example.com/sel\u001b\\alpha \u001b]8;;\u001b\\");
    expect(selected).toContain("\u001b]8;;https://example.com/sel\u001b\\ gamma\u001b]8;;\u001b\\");
  });

  it("emits OSC 8 hyperlinks in live render output with ST terminators", async () => {
    const { PassThrough, Writable } = await import("node:stream");
    const chunks: string[] = [];
    const stream = Object.assign(new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString("utf8"));
        callback();
      },
    }), {
      columns: 80,
      rows: 10,
      isTTY: true,
      hasColors: () => true,
      getColorDepth: () => 24,
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode() {},
      ref() {},
      unref() {},
    });
    const { render } = await import("ink");
    const app = render(React.createElement(MarkdownText, {
      source: "Open [Pace docs](https://example.com/pace) or https://example.com/raw.",
      width: 80,
    }), { stdout: stream as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false });
    await app.waitUntilRenderFlush();
    app.unmount();
    const joined = chunks.join("");
    expect(joined).toContain("\u001b]8;;https://example.com/pace\u001b\\Pace docs\u001b]8;;\u001b\\");
    expect(joined).toContain("\u001b]8;;https://example.com/raw\u001b\\https://example.com/raw\u001b]8;;\u001b\\");
    expect(joined).not.toContain("\u0007");
  });
});
