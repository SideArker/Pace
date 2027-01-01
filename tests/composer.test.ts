import React from "react";
import { PassThrough, Writable } from "node:stream";
import { createRequire } from "node:module";
import { render, renderToString, Text } from "ink";
import { expect, it, vi } from "vitest";
import { Composer, commandRanges, commandToken, composerInputWidth, deleteDraftRange, deleteWordBackward, deleteWordForward, displayPastedBlocks, inputColumns, insertDraftText, insertPastedBlock, isAltBackspaceKey, isAltDeleteKey, isNewlineKey, isSteerShortcut, markdownDraftRanges, paceGradient, skipPastedBlock, verticalCursor, visibleInputRows } from "../src/components/Composer.js";
import { ComposerFrame } from "../src/components/ComposerFrame.js";
import { newSession } from "../src/core/sessions.js";
import { commands, isRegisteredCommand, normalizeNewCommand } from "../src/components/App.js";

it("keeps ./clear as ordinary input while recognizing the supported command aliases", () => {
  expect(normalizeNewCommand("./new")).toBe("/new");
  expect(normalizeNewCommand(" ./new ")).toBe("/new");
  expect(normalizeNewCommand("./new extra")).toBe("/new extra");
  expect(normalizeNewCommand("./newfile")).toBe("./newfile");
  expect(normalizeNewCommand("./resume")).toBe("./resume");
  expect(normalizeNewCommand("/.resume")).toBe("/.resume");
  expect(normalizeNewCommand("/.clear")).toBe("/clear");
  expect(normalizeNewCommand(" /.clear ")).toBe("/clear");
  expect(normalizeNewCommand("./clear")).toBe("./clear");
  expect(normalizeNewCommand("./clear now")).toBe("./clear now");
  expect(normalizeNewCommand("/.new")).toBe("/new");
  expect(normalizeNewCommand("./approval")).toBe("/approval");
  expect(normalizeNewCommand("./rules")).toBe("./rules");
  expect(normalizeNewCommand("/.rules")).toBe("/.rules");
  expect(normalizeNewCommand("./memory")).toBe("./memory");
  expect(normalizeNewCommand("/.memory")).toBe("/.memory");
  expect(normalizeNewCommand("./ruleset")).toBe("./ruleset");
  expect(isRegisteredCommand("/rules")).toBe(true);
  expect(commands.filter(command => command.includes("clear"))).toEqual(["/clear"]);
  expect(commands).not.toContain("/resume");
  expect(commands).toContain("/usage");
  expect(commands).not.toContain("/route");
  expect(isRegisteredCommand("/resume")).toBe(false);
  expect(isRegisteredCommand("/usage")).toBe(true);
  expect(isRegisteredCommand("/route")).toBe(false);
});

it("shows pasted text directly below ten lines and a marker from ten lines", () => {
  for (const count of [1, 2, 9, 10, 11]) {
    const text = Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
    const pasted = insertPastedBlock("", 0, text, []);
    const shown = displayPastedBlocks(pasted.value, pasted.cursor, pasted.blocks);
    expect(shown.value).toBe(count < 10 ? text : `[Pasted ${count} lines]`);
    expect(shown.cursor).toBe(shown.value.length);
    expect(shown.markers).toHaveLength(count < 10 ? 0 : 1);
  }
});

it("deletes words forward and backward with word boundary awareness", () => {
  expect(deleteWordForward("hello world", 0)).toEqual({ value: " world", cursor: 0 });
  expect(deleteWordForward("hello world", 5)).toEqual({ value: "hello", cursor: 5 });
  expect(deleteWordForward("hello ./world", 5)).toEqual({ value: "helloworld", cursor: 5 });
  expect(deleteWordForward("hello", 5)).toEqual({ value: "hello", cursor: 5 });

  expect(deleteWordBackward("hello world", 11)).toEqual({ value: "hello ", cursor: 6 });
  expect(deleteWordBackward("hello world  ", 13)).toEqual({ value: "hello ", cursor: 6 });
  expect(deleteWordBackward("hello", 5)).toEqual({ value: "", cursor: 0 });
  expect(deleteWordBackward("hello", 0)).toEqual({ value: "hello", cursor: 0 });
});

it("recognizes Alt+Delete and Alt+Backspace combinations across formats", () => {
  expect(isAltDeleteKey("", { delete: true, meta: true, ctrl: false })).toBe(true);
  expect(isAltDeleteKey("", { delete: true, meta: false, ctrl: true })).toBe(true);
  expect(isAltDeleteKey("\x1b[3;3~", { delete: false, meta: false, ctrl: false })).toBe(true);
  expect(isAltDeleteKey("d", { delete: false, meta: true, ctrl: false })).toBe(true);
  expect(isAltDeleteKey("", { delete: true, meta: false, ctrl: false })).toBe(false);

  expect(isAltBackspaceKey("", { backspace: true, meta: true, ctrl: false })).toBe(true);
  expect(isAltBackspaceKey("\x1b\x7f", { backspace: false, meta: false, ctrl: false })).toBe(true);
  expect(isAltBackspaceKey("w", { backspace: false, meta: false, ctrl: true })).toBe(true);
  expect(isAltBackspaceKey("", { backspace: true, meta: false, ctrl: false })).toBe(false);
});

it("recognizes Alt+M and Ctrl+M steer shortcuts across formats", () => {
  expect(isSteerShortcut("m", { meta: true, ctrl: false })).toBe(true);
  expect(isSteerShortcut("M", { meta: true, ctrl: false })).toBe(true);
  expect(isSteerShortcut("m", { meta: false, ctrl: true })).toBe(true);
  expect(isSteerShortcut("M", { meta: false, ctrl: true })).toBe(true);
  expect(isSteerShortcut("\x1bm", { meta: false, ctrl: false })).toBe(true);
  expect(isSteerShortcut("\x1bM", { meta: false, ctrl: false })).toBe(true);
  expect(isSteerShortcut("\x1b[109;3u", { meta: false, ctrl: false })).toBe(true);
  expect(isSteerShortcut("\x1b[109;5u", { meta: false, ctrl: false })).toBe(true);
  expect(isSteerShortcut("µ", { meta: false, ctrl: false })).toBe(true);
  expect(isSteerShortcut("m", { meta: false, ctrl: false })).toBe(false);
  expect(isSteerShortcut("a", { meta: true, ctrl: false })).toBe(false);
});

it("submits the draft as steering with Alt+M while plain m remains editable", async () => {
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
  }
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const onSubmit = vi.fn();
  const onChange = vi.fn();
  function Harness() {
    const [value, setValue] = React.useState("steer prompt");
    return React.createElement(Composer, {
      value, onChange: next => { onChange(next); setValue(next); }, onSubmit, history: [], disabled: false, shellMode: false,
      placeholder: "Ask Pace", onComplete: () => {}, width: 80,
    });
  }
  const instance = render(React.createElement(Harness), { stdin, stdout: new Output(), stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false });
  try {
    await instance.waitUntilRenderFlush();
    stdin.write("\x1bm");
    await instance.waitUntilRenderFlush();
    expect(onSubmit).toHaveBeenCalledWith("steer prompt", { steer: true });
  } finally { instance.unmount(); }
});

it("keeps Down for conversation navigation and Right for the queued-message menu", async () => {
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
  }
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const onMoveDown = vi.fn(() => true);
  const onMoveRight = vi.fn(() => true);
  const onChange = vi.fn();
  const instance = render(React.createElement(Composer, {
    value: "", onChange, onSubmit: () => {}, history: [], disabled: false, shellMode: false,
    placeholder: "Ask Pace", onComplete: () => {}, onMoveDown, onMoveRight,
  } as never), { stdin, stdout: new Output(), stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false });
  try {
    await instance.waitUntilRenderFlush();
    stdin.write("\x1b[B");
    await instance.waitUntilRenderFlush();
    stdin.write("\x1b[C");
    await instance.waitUntilRenderFlush();
    expect(onMoveDown).toHaveBeenCalledOnce();
    expect(onMoveRight).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  } finally { instance.unmount(); }
});

it("toggles ON-LAUNCH with Alt+A while plain a remains editable", async () => {
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
  }
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const onChange = vi.fn();
  const onAutoLaunchToggle = vi.fn();
  function Harness() {
    const [value, setValue] = React.useState("");
    return React.createElement(Composer, {
      value, onChange: next => { onChange(next); setValue(next); }, onSubmit: () => {}, history: [], disabled: false, shellMode: false,
      placeholder: "Ask Pace", onComplete: () => {}, onAutoLaunchToggle, width: 80,
    });
  }
  const instance = render(React.createElement(Harness), { stdin, stdout: new Output(), stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false });
  try {
    await instance.waitUntilRenderFlush();
    stdin.write("/");
    await instance.waitUntilRenderFlush();
    stdin.write("\x1ba");
    await instance.waitUntilRenderFlush();
    expect(onAutoLaunchToggle).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledTimes(1);
    stdin.write("a");
    await instance.waitUntilRenderFlush();
    expect(onChange).toHaveBeenCalledWith("/a");
  } finally { instance.unmount(); }
});

it("maps the PACE gradient across terminal columns", () => {
  expect(paceGradient(0, 80)).toBe("#59E6A7");
  expect(paceGradient(79, 80)).toBe("#38BDF8");
  expect(paceGradient(0, 20)).toBe("#59E6A7");
  expect(paceGradient(19, 20)).toBe("#38BDF8");
  expect(paceGradient(39.5, 80)).toBe("#3CD9A0");
});

it("tracks input position across wraps and newlines", () => {
  expect(inputColumns("abcde\nx", 8, false)).toEqual([3, 4, 5, 6, 3, 4, 3, 4]);
  expect(inputColumns("a", 20, true)).toEqual([10, 11]);
});

it("keeps long input bounded around the cursor", () => {
  const value = "abcdefghijklmnopqrst";
  expect(visibleInputRows(value, value.length, 5, 2)).toEqual([{ start: 10, end: 15 }, { start: 15, end: 20 }]);
  expect(visibleInputRows(value, 0, 5, 2)).toEqual([{ start: 0, end: 5 }, { start: 5, end: 10 }]);
  expect(visibleInputRows("first\nsecond", 5, 20, 2)).toEqual([{ start: 0, end: 5 }, { start: 6, end: 12 }]);
  expect(visibleInputRows("abcdefghij", 5, 5, 2)).toEqual([{ start: 0, end: 5 }, { start: 5, end: 10 }]);
  const long = "x".repeat(200);
  const fullScreenRows = visibleInputRows(long, long.length, 10, 17);
  expect(fullScreenRows).toHaveLength(17);
  expect(fullScreenRows[0]).toEqual({ start: 30, end: 40 });
  expect(fullScreenRows.at(-1)).toEqual({ start: 190, end: 200 });
});

it("shows a large paste as one block and removes it with one backspace", () => {
  const text = Array.from({ length: 10 }, (_, index) => `line${index}`).join("\n");
  const pasted = insertPastedBlock("before ", 7, text, []);
  expect(displayPastedBlocks(pasted.value, pasted.cursor, pasted.blocks)).toMatchObject({
    value: "before [Pasted 10 lines]", cursor: "before [Pasted 10 lines]".length,
  });
  expect(deleteDraftRange(pasted.value, pasted.cursor - 1, pasted.cursor, pasted.blocks)).toEqual({
    value: "before ", cursor: 7, blocks: [],
  });
  expect(skipPastedBlock(pasted.cursor - 1, "left", pasted.blocks)).toBe(7);
  const extended = insertDraftText(pasted.value, pasted.cursor, "!", pasted.blocks);
  expect(displayPastedBlocks(extended.value, extended.cursor, extended.blocks).value).toBe("before [Pasted 10 lines]!");
});

it("submits full pasted text while showing its marker", async () => {
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    writes: string[] = [];
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
      this.writes.push(chunk.toString());
      done();
    }
  }
  const stdout = new Output();
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  let submitted = "";
  let currentDraft = "";
  const Harness = () => {
    const [draft, setDraft] = React.useState("");
    currentDraft = draft;
    return React.createElement(Composer, {
      value: draft, onChange: setDraft, onSubmit: text => { submitted = text; setDraft(""); },
      history: [], disabled: false, shellMode: false, placeholder: "Ask Pace", onComplete: () => {}, width: 78,
    });
  };
  const instance = render(React.createElement(Harness), {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false,
  });
  try {
    await instance.waitUntilRenderFlush();
    const largePaste = Array.from({ length: 10 }, (_, index) => `line${index}`).join("\n");
    stdin.write(`\x1b[200~${largePaste}\x1b[201~`);
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    expect(stdout.writes.join("")).toContain("[Pasted 10 lines]");
    expect(stdout.writes.join("")).not.toContain("line0");
    stdin.write("\r");
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    expect(submitted).toBe(largePaste);
    stdin.write(`\x1b[200~${largePaste}\x1b[201~`);
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    stdin.write("\x7f");
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    expect(currentDraft).toBe("");
  } finally { instance.unmount(); }
});

it("keeps the full context footer visible beside hints at medium widths", () => {
  for (const width of [112, 120, 140]) {
    const output = renderToString(React.createElement(ComposerFrame, {
      width, shellMode: false, approvalMode: "full-access", children: React.createElement(Text, null, "Input"),
    }), { columns: width });
    expect(output).toContain("Auto · ○ Context ? · Full Access");
    expect(output).toContain("F1 Help");
    expect(output.split("\n").every(line => line.length <= width)).toBe(true);
  }
});

it("recognizes modified Enter and Ctrl+J as newline input", () => {
  const key = { return: true, shift: false, ctrl: false, meta: false };
  expect(isNewlineKey("", key)).toBe(false);
  expect(isNewlineKey("", { ...key, shift: true })).toBe(true);
  expect(isNewlineKey("", { ...key, ctrl: true })).toBe(true);
  expect(isNewlineKey("", { ...key, meta: true })).toBe(true);
  expect(isNewlineKey("j", { ...key, return: false, ctrl: true })).toBe(true);
  expect(isNewlineKey("\n", { ...key, return: false })).toBe(true);
  expect(isNewlineKey("j", { ...key, return: false })).toBe(false);
  expect(isNewlineKey("[27;2;13~", { ...key, return: false })).toBe(true);
});

it("accepts three consecutive newline keys before submitting one draft", async () => {
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
  }
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  let currentDraft = "";
  let submitted = "";
  const Harness = () => {
    const [draft, setDraft] = React.useState("");
    currentDraft = draft;
    return React.createElement(Composer, {
      value: draft, onChange: setDraft, onSubmit: text => { submitted = text; setDraft(""); },
      history: [], disabled: false, shellMode: false, placeholder: "Ask Pace", onComplete: () => {}, width: 80,
    });
  };
  const instance = render(React.createElement(Harness), {
    stdin, stdout: new Output(), stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false,
  });
  try {
    await instance.waitUntilRenderFlush();
    stdin.write("first");
    await instance.waitUntilRenderFlush();
    for (let index = 0; index < 3; index++) {
      stdin.write("\x0a");
      await instance.waitUntilRenderFlush();
      expect(currentDraft).toBe(`first${"\n".repeat(index + 1)}`);
    }
    for (let index = 0; index < 2; index++) {
      stdin.write("\x1b[13;2u");
      await instance.waitUntilRenderFlush();
      expect(currentDraft).toBe(`first${"\n".repeat(index + 4)}`);
    }
    stdin.write("last");
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await instance.waitUntilRenderFlush();
    expect(submitted).toBe("first\n\n\n\n\nlast");
  } finally { instance.unmount(); }
});

it("preserves visible height for empty lines in multiline input", () => {
  const rendered = renderToString(React.createElement(Composer, {
    value: "first\n\nlast",
    onChange: () => {},
    onSubmit: () => {},
    history: [],
    disabled: false,
    shellMode: false,
    placeholder: "Ask Pace",
    onComplete: () => {},
    width: 80,
  }));
  const lines = rendered.split("\n");
  expect(lines.length).toBeGreaterThanOrEqual(3);
  expect(rendered).toContain("first");
  expect(rendered).toContain("last");
});

it("finds command tokens after text and newlines", () => {
  expect(commandToken("/mo")).toEqual({ start: 0, prefix: "/mo" });
  expect(commandToken("@rig")).toEqual({ start: 0, prefix: "@rig" });
  expect(commandToken("explain this /mo")).toEqual({ start: 13, prefix: "/mo" });
  expect(commandToken("first line\n/mo")).toEqual({ start: 11, prefix: "/mo" });
  expect(commandToken("first line\nmore /mo")).toEqual({ start: 16, prefix: "/mo" });
  expect(commandToken("review @rig")).toEqual({ start: 7, prefix: "@rig" });
  expect(commandToken("plain text")).toBeUndefined();
  expect(commandToken("/models option")).toBeUndefined();
});

it("styles completed inline Markdown while preserving editable source", () => {
  const value = `**bold** *italic* \`code\` ~~old~~ "double quoted" 'single quoted'`;
  expect(markdownDraftRanges(value)).toEqual([
    { start: 2, end: 6, style: "bold" },
    { start: 10, end: 16, style: "italic" },
    { start: 19, end: 23, style: "code" },
    { start: 27, end: 30, style: "strike" },
    { start: 34, end: 47, style: "quote" },
    { start: 50, end: 63, style: "quote" },
  ]);
  const output = renderToString(React.createElement(Composer, {
    value, onChange: () => {}, onSubmit: () => {}, history: [], disabled: false, shellMode: false,
    placeholder: "Ask Pace", onComplete: () => {}, width: 80,
  }), { columns: 80 });
  expect(output).toContain(value);
  expect(markdownDraftRanges("**unfinished")).toEqual([]);
});

it("renders Markdown emphasis in the live editor without removing its syntax", async () => {
  const chalk = (await import(createRequire(import.meta.resolve("ink")).resolve("chalk"))).default;
  const previousLevel = chalk.level;
  chalk.level = 3;
  class Output extends Writable {
    isTTY = true;
    columns = 80;
    rows = 24;
    writes: string[] = [];
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
      this.writes.push(chunk.toString());
      done();
    }
  }
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const stdout = new Output();
  const instance = render(React.createElement(Composer, {
    value: "say **bold** and *italic*", onChange: () => {}, onSubmit: () => {}, history: [], disabled: false,
    shellMode: false, placeholder: "Ask Pace", onComplete: () => {}, width: 80,
  }), { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false });
  try {
    await instance.waitUntilRenderFlush();
    const output = stdout.writes.join("");
    const plain = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(plain).toContain("**bold**");
    expect(plain).toContain("*italic*");
    expect(output).toMatch(/\x1b\[1m(?:\x1b\[[0-9;]*m)*bold/);
    expect(output).toMatch(/\x1b\[3m(?:\x1b\[[0-9;]*m)*italic/);
  } finally { instance.unmount(); chalk.level = previousLevel; }
});

it("marks only registered commands in multiline input", () => {
  const registered = ["/usage", "/models", "/help", "@review"];
  expect(commandRanges("/usage and /models\nnext /help", registered)).toEqual([
    { start: 0, end: 6 }, { start: 11, end: 18 }, { start: 24, end: 29 },
  ]);
  expect(commandRanges("@review and /help", registered)).toEqual([{ start: 0, end: 7 }, { start: 12, end: 17 }]);
  expect(commandRanges("/unknown and /usr/bin/python", registered)).toEqual([]);
  expect(isRegisteredCommand("/clear")).toBe(true);
  expect(isRegisteredCommand("/retry")).toBe(true);
  expect(isRegisteredCommand("/usage")).toBe(true);
  expect(isRegisteredCommand("/help")).toBe(false);
  expect(isRegisteredCommand("/caveman full", ["/caveman"])).toBe(true);
  expect(isRegisteredCommand("/unknown and /clear")).toBe(false);
});

it("frames input with concise status, model indicator, and F1 help hint", () => {
  const composer = React.createElement(Composer, {
    value: "", onChange: () => {}, onSubmit: () => {}, history: [], disabled: false,
    shellMode: false, placeholder: "Ask Pace", onComplete: () => {},
  });
  const output = renderToString(React.createElement(ComposerFrame, {
    width: 80, shellMode: false, children: composer,
  }), { columns: 80 });
  expect(output).not.toContain("Auto routing");
  expect(output).not.toContain("/help for commands");
  expect(output).not.toContain("! for shell");
  expect(output).not.toContain("!cmd for bash");
  expect(output).toContain("Auto · ○ Context ? · Request Approval");
  expect(output).toContain("Context ?");
  expect(output.indexOf("Context ?")).toBeGreaterThan(output.indexOf("Ask Pace"));
  expect(output).toContain("F1 Help");
  const lines = output.split("\n");
  expect(lines.filter(line => line.includes("───"))).toHaveLength(2);
  expect(output.indexOf("Auto ·")).toBeLessThan(output.indexOf("F1 Help"));
});

it("keeps status bar and F1 help on one footer row in wide terminals", () => {
  const output = renderToString(React.createElement(ComposerFrame, {
    width: 140, shellMode: false, children: React.createElement(Text, null, "Input"),
  }), { columns: 140 });
  const hintLine = output.split("\n").find(line => line.includes("Auto · ○ Context ?"));
  expect(hintLine).toContain("Request Approval");
  expect(hintLine).toContain("F1 Help");
});

it("keeps manual model name, context, and approval visible below input in narrow terminals", () => {
  const session = newSession(process.cwd(), "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const output = renderToString(React.createElement(ComposerFrame, {
    width: 30, session, shellMode: false, children: React.createElement(Text, null, "Input"),
  }), { columns: 30 });
  expect(output).toContain("Codex/Sol 6 High · ○ Context ?");
  expect(output).not.toContain("· manual");
  expect(output).toContain("Request Approval");
  expect(output).toContain("F1 Help");
  expect(output.indexOf("Context ?")).toBeGreaterThan(output.indexOf("Input"));
  expect(output.split("\n").every(line => line.length <= 30)).toBe(true);
});

it("moves within multiline drafts before using history", () => {
  const draft = "long line\nshort\nlast line";
  expect(verticalCursor(draft, 22, "up")).toBe(15);
  expect(verticalCursor(draft, 15, "up")).toBe(5);
  expect(verticalCursor(draft, 5, "up")).toBeUndefined();
  expect(verticalCursor(draft, 5, "down")).toBe(15);
  expect(verticalCursor(draft, 22, "down")).toBeUndefined();
});

it("wraps long drafts inside narrow terminals", () => {
  const output = renderToString(React.createElement(Composer, {
    value: "one two three four five six seven eight",
    onChange: () => {},
    onSubmit: () => {},
    history: [],
    disabled: false,
    shellMode: false,
    width: 15,
    placeholder: "Ask Pace",
    onComplete: () => {},
  }), { columns: 15 });
  expect(output.split("\n").every(line => line.length <= 15), JSON.stringify(output)).toBe(true);
  expect(output.split("\n").length).toBeLessThanOrEqual(4);
  expect(output).toContain("one two");
});

it("bounds long unbroken input to composer width and height", () => {
  const output = renderToString(React.createElement(Composer, {
    value: "s".repeat(100), onChange: () => {}, onSubmit: () => {}, history: [],
    disabled: false, shellMode: false, width: 15, maxRows: 2,
    placeholder: "Ask Pace", onComplete: () => {},
  }), { columns: 15 });
  expect(output.split("\n")).toHaveLength(2);
  expect(output.split("\n").every(line => line.length <= 15)).toBe(true);
});

it("keeps multiline shell input within a narrow terminal", () => {
  const output = renderToString(React.createElement(Composer, {
    value: "first command\nsecond command",
    onChange: () => {},
    onSubmit: () => {},
    history: [],
    disabled: false,
    shellMode: true,
    placeholder: "Bash command",
    onComplete: () => {},
  }), { columns: 15 });
  expect(output.split("\n").every(line => line.length <= 15), JSON.stringify(output)).toBe(true);
  expect(output).toContain("second");
});

it("renders without duplicate React keys when value has leading or multiple spaces", () => {
  const errorLogs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.join(" "));
  };
  try {
    renderToString(React.createElement(Composer, {
      value: "  two spaces  and  more",
      onChange: () => {},
      onSubmit: () => {},
      history: [],
      disabled: false,
      shellMode: false,
      placeholder: "Ask Pace",
      onComplete: () => {},
    }));
    expect(errorLogs.some(msg => msg.includes("Encountered two children with the same key"))).toBe(false);
  } finally {
    console.error = originalError;
  }
});

it("removes the old file commands from registration, completion and highlighting", async () => {
  const { commandDescriptions, hiddenCommands } = await import("../src/components/app/commands.js");
  for (const command of ["/diff", "/undo", "/redo", "/context", "/stats", "/tasks", "/artifacts", "/debug", "/help", "/version", "/run-plan", "/turns", "/benchmark", "/remote"]) {
    expect(commands).not.toContain(command);
    expect(hiddenCommands).not.toContain(command);
    expect(isRegisteredCommand(command)).toBe(false);
    expect(commandDescriptions[command]).toBeUndefined();
    expect(commandRanges(command, commands)).toEqual([]);
  }
});

it("always shows current permission mode including Full Access in compact short-terminal frames", async () => {
  const { ComposerFrame } = await import("../src/components/ComposerFrame.js");
  const { newSession } = await import("../src/core/sessions.js");
  const session = newSession(process.cwd(), "manual");
  const compactFull = renderToString(
    React.createElement(ComposerFrame, {
      width: 60,
      compact: true,
      session,
      shellMode: false,
      approvalMode: "full-access",
      editingQueueLabel: "Editing queued #1 in place · Enter saves · Esc cancels",
      children: React.createElement(Text, null, "INPUT"),
    }),
    { columns: 60 },
  );
  expect(compactFull).toContain("Full Access");
  expect(compactFull).toContain("Editing queued #1 in place");
});

it("computes composer input width for normal and shell modes and wraps wide chars accurately", () => {
  expect(composerInputWidth(40, false)).toBe(36);
  expect(composerInputWidth(40, true)).toBe(29);
  expect(composerInputWidth(4, true)).toBe(1);
  // 5 double-width CJK characters = 10 columns -> wraps across 2 rows at width 6.
  expect(visibleInputRows("漢字漢字漢", 5, 6, 10)).toHaveLength(2);
  // 10-line draft renders all 10 lines when maxRows is 10.
  const tenLines = Array.from({ length: 10 }, (_, index) => `row-${index + 1}`).join("\n");
  const rendered = renderToString(React.createElement(Composer, {
    value: tenLines,
    onChange: () => {},
    onSubmit: () => {},
    history: [],
    disabled: false,
    shellMode: false,
    width: 60,
    maxRows: 10,
    placeholder: "Ask Pace",
    onComplete: () => {},
  }), { columns: 60 });
  const lines = rendered.split("\n");
  expect(lines).toHaveLength(10);
  expect(rendered).toContain("row-1");
  expect(rendered).toContain("row-10");
});

it("expands the App prompt bar upwards up to 10 lines before scrolling", async () => {
  const { stripVTControlCharacters } = await import("node:util");
  const { PaceStore } = await import("../src/core/sessions.js");
  const { DEFAULT_CONFIG } = await import("../src/shared/config.js");
  const { VexRouter } = await import("../src/core/vex/client.js");
  const pricing = await import("../src/core/routing/pricing.js");
  const models = await import("../src/integrations/models.js");
  const usage = await import("../src/integrations/usage.js");
  const npmVersion = await import("../src/core/npm-version.js");
  const skills = await import("../src/core/system/skills.js");
  const memoryConfig = await import("../src/core/memory/config.js");
  const globalMemory = await import("../src/core/memory/global.js");
  const { default: App } = await import("../src/components/App.js");

  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", skillFolder: null });
  vi.spyOn(PaceStore.prototype, "saveConfig").mockResolvedValue();
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({ agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {} }));
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  class Terminal extends Writable {
    isTTY = true;
    columns = 100;
    rows = 30;
    writes: string[] = [];
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
      this.writes.push(chunk.toString());
      done();
    }
  }
  const appState = await import("../src/components/app/useAppState.js");
  let state: ReturnType<typeof appState.useAppState> | undefined;
  const realUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    state = realUseAppState(...args);
    return state;
  });
  const stdout = new Terminal();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(React.createElement(App, { onClear: () => {} }), {
    stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  try {
    await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
    await instance.waitUntilRenderFlush();
    for (let i = 1; i <= 10; i++) {
      stdin.write(`draftline-${String(i).padStart(2, "0")}`);
      if (i < 10) stdin.write("\x0a");
      await instance.waitUntilRenderFlush();
    }
    await vi.waitFor(() => {
      const plain = stripVTControlCharacters(stdout.writes.join(""));
      expect(plain).toContain("draftline-01");
      expect(plain).toContain("draftline-10");
    });
    const beforeOverflow = stdout.writes.length;
    stdin.write("\x0a");
    await instance.waitUntilRenderFlush();
    stdin.write("draftline-11");
    await instance.waitUntilRenderFlush();
    await vi.waitFor(() => {
      const latest = stripVTControlCharacters(stdout.writes.slice(beforeOverflow).join(""));
      expect(latest).toContain("draftline-11");
      expect(latest).toContain("draftline-02");
      expect(latest).not.toContain("draftline-01");
    });
  } finally {
    instance.unmount();
    vi.restoreAllMocks();
  }
});
