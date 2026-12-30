import React from "react";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextToClipboard } from "../src/core/system/clipboard.js";
import {
  FULLSCREEN_MOUSE_DISABLE,
  FULLSCREEN_MOUSE_ENABLE,
  FocusProvider,
  parseSgrMouseEvents,
  stripSgrMouseSequences,
} from "../src/ui/input/index.js";
import { projectTranscript } from "../src/ui/features/transcript-projection.js";
import {
  extractBlockCopyText,
  extractSelectionText,
  resolveVisibleLinkTarget,
  sliceGraphemesByColumns,
} from "../src/ui/features/transcript-selection.js";
import {
  createTranscriptViewportState,
  TranscriptViewport,
} from "../src/ui/layouts/TranscriptViewport.js";
import type { Line } from "../src/components/Transcript.js";

class Output extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: Array<ReturnType<typeof render>> = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

function mountViewport(element: React.ReactElement, columns = 80, rows = 20) {
  const stdout = Object.assign(new Output(), { columns, rows });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  const instance = render(element, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    exitOnCtrlC: false,
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  return {
    stdout,
    stdin,
    instance,
    raw: () => stdout.writes.join(""),
    frame: () => stripVTControlCharacters(stdout.writes.join("")),
    async send(seq: string) {
      stdout.writes.length = 0;
      stdin.write(seq);
      await new Promise(resolve => setImmediate(resolve));
      await instance.waitUntilRenderFlush();
    },
  };
}

describe("SGR mouse event parser", () => {
  it("distinguishes wheel, press, button-motion drag, release, and strips mouse escapes", () => {
    const chunk = "\x1b[<64;5;3M\x1b[<65;5;3M\x1b[<0;4;6M\x1b[<32;12;6M\x1b[<0;12;6m\x1b[<2;8;8M";
    const events = parseSgrMouseEvents(chunk);
    expect(events).toEqual([
      expect.objectContaining({ kind: "wheel", delta: -3, col: 5, row: 3 }),
      expect.objectContaining({ kind: "wheel", delta: 3, col: 5, row: 3 }),
      expect.objectContaining({ kind: "press", button: "left", col: 4, row: 6 }),
      expect.objectContaining({ kind: "drag", button: "left", col: 12, row: 6 }),
      expect.objectContaining({ kind: "release", button: "left", col: 12, row: 6 }),
      expect.objectContaining({ kind: "press", button: "right", col: 8, row: 8 }),
    ]);
    expect(stripSgrMouseSequences(`hi\x1b[<32;12;6Mthere`)).toBe("hithere");
  });
});

describe("copyTextToClipboard extended backends", () => {
  it("falls back to xsel on X11, supports WSL powershell, and gates OSC 52 by environment and size", async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "xclip") throw new Error("xclip missing");
    });
    const xsel = await copyTextToClipboard("a | b", {
      platform: "linux",
      env: { DISPLAY: ":0" },
      exec,
    });
    expect(xsel).toEqual({ ok: true, backend: "xsel" });
    expect(exec).toHaveBeenCalledWith("xsel", ["--clipboard", "--input"], "a | b");

    const wslExec = vi.fn(async () => {});
    const wsl = await copyTextToClipboard("wsl text", {
      platform: "linux",
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      exec: wslExec,
    });
    expect(wsl).toEqual({ ok: true, backend: "powershell" });

    const oscWrites: string[] = [];
    const ssh = await copyTextToClipboard("hello ąę", {
      platform: "linux",
      env: { SSH_CONNECTION: "1 2 3 4", TMUX: "/tmp/tmux" },
      exec,
      osc52Write: seq => oscWrites.push(seq),
    });
    expect(ssh).toEqual({ ok: true, backend: "osc52" });
    expect(oscWrites[0]).toMatch(/^\x1bPtmux;\x1b\x1b\]52;c;[A-Za-z0-9+/=]+\x07\x1b\\$/);

    const tooBig = await copyTextToClipboard("x".repeat(120_000), {
      platform: "linux",
      env: { SSH_TTY: "/dev/pts/0" },
      osc52Write: () => {},
    });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.reason).toContain("OSC 52 skipped");
  });

  it("returns immediately when a daemonizing clipboard backend (e.g. wl-copy) keeps stdio open in a child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-clip-daemon-"));
    const prevPath = process.env.PATH;
    try {
      const captured = join(dir, "captured.txt");
      const fakeWlCopy = join(dir, "wl-copy");
      await writeFile(
        fakeWlCopy,
        `#!${process.execPath}
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => {
  writeFileSync(${JSON.stringify(captured)}, Buffer.concat(chunks));
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 3500)"], { detached: true, stdio: "inherit" });
  holder.unref();
  process.exit(0);
});
`,
      );
      await chmod(fakeWlCopy, 0o755);
      // Spawn resolves binaries from the live process PATH, so temporarily prepend our fake wl-copy.
      process.env.PATH = `${dir}:${prevPath ?? ""}`;
      const started = Date.now();
      const result = await copyTextToClipboard("hello fast copy", {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-test", PATH: process.env.PATH },
      });
      const elapsedMs = Date.now() - started;
      expect(result).toEqual({ ok: true, backend: "wl-copy" });
      expect(elapsedMs).toBeLessThan(1000);
      expect(await readFile(captured, "utf8")).toBe("hello fast copy");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("transcript-selection extraction", () => {
  it("preserves literal pipes, Unicode wide graphemes, blank lines, and rejoins soft wraps without ANSI or gutters", () => {
    const code = "```sh\necho a | grep b\n\n日本語テスト\n```";
    const lines: Line[] = [
      { id: 1, role: "codex", text: `${code}\nThis is a single long paragraph that wraps cleanly across a narrow terminal width.`, spaceBefore: false },
      { id: 2, role: "you", text: "raw\tindented\n  value | ok", spaceBefore: true },
    ];
    const blocks = projectTranscript(lines, { outputsExpanded: false });
    const order = new Map(blocks.map((b, i) => [b.key, i]));

    // Select whole code block (block 0) across top/bottom padding
    const codeSel = extractSelectionText(
      blocks,
      order,
      {
        anchor: { blockKey: blocks[0]!.key, blockRow: 0, col: 0 },
        focus: { blockKey: blocks[0]!.key, blockRow: 4, col: 40 },
      },
      40,
    );
    expect(codeSel).toBe("echo a | grep b\n\n日本語テスト");
    expect(codeSel).not.toContain("\x1b");

    // Soft-wrapped paragraph rejoins without artificial newline
    const wrapSel = extractSelectionText(
      blocks,
      order,
      {
        anchor: { blockKey: blocks[0]!.key, blockRow: 5, col: 0 },
        focus: { blockKey: blocks[0]!.key, blockRow: 9, col: 40 },
      },
      30,
    );
    expect(wrapSel).not.toContain("\n");
    expect(wrapSel).toBe("This is a single long paragraph that wraps cleanly across a narrow terminal width.");

    // Wide grapheme slicing never splits a CJK char
    expect(sliceGraphemesByColumns("a日本b", 1, 3)).toEqual({ before: "a", selected: "日", after: "本b" });

    // Keyboard single-block copy preserves original tabs verbatim
    expect(extractBlockCopyText(blocks[1])).toBe("raw\tindented\n  value | ok");
  });
});

describe("TranscriptViewport simultaneous wheel scrolling and drag selection", () => {
  it("enables button-motion SGR tracking, supports drag-copy + wheel scroll, and cleans up on unmount", async () => {
    const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
    const onCopyResult = vi.fn();
    const onArtifactAction = vi.fn();
    const lines: Line[] = Array.from({ length: 18 }, (_, i) => ({
      id: i + 1,
      role: i % 2 === 0 ? "you" : "codex",
      text: `Line ${i + 1}: alpha | beta`,
      spaceBefore: false,
    }));

    function Harness({ copyOnSelect }: { copyOnSelect: boolean }) {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <FocusProvider initialRegion="transcript">
          <TranscriptViewport
            lines={lines}
            width={60}
            height={10}
            outputsExpanded={false}
            focused
            inputActive
            state={vp}
            onStateChange={setVp}
            onReturnToComposer={() => {}}
            onArtifactAction={onArtifactAction}
            showLogo={false}
            originCol={1}
            originRow={1}
            copyOnSelect={copyOnSelect}
            onCopy={onCopy}
            onCopyResult={onCopyResult}
          />
        </FocusProvider>
      );
    }

    const ui = mountViewport(<Harness copyOnSelect />, 60, 10);
    await vi.waitFor(() => expect(ui.raw()).toContain(FULLSCREEN_MOUSE_ENABLE));
    expect(ui.frame()).toContain("Line 18");

    // Drag across "Line 18: alpha | beta" on row 10 (originCol=1, originRow=1, label "◆ Pace " = 7 cols)
    await ui.send("\x1b[<0;8;10M\x1b[<32;29;10M\x1b[<0;29;10m");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledTimes(1));
    expect(onCopy.mock.calls[0]![0]).toBe("Line 18: alpha | beta");
    expect(onCopyResult).toHaveBeenCalledWith({ ok: true, backend: "wl-copy" }, "Line 18: alpha | beta");
    expect(onArtifactAction).not.toHaveBeenCalled();

    // Wheel scroll up while selection exists moves viewport immediately without losing selection
    await ui.send("\x1b[<64;10;5M\x1b[<64;10;5M");
    await vi.waitFor(() => expect(ui.frame()).toContain("Line 12"));

    // Simple click without drag clears selection and does NOT copy again
    await ui.send("\x1b[<0;10;5M\x1b[<0;10;5m");
    expect(onCopy).toHaveBeenCalledTimes(1);

    // Unmount emits exact SGR mouse disable sequence
    ui.stdout.writes.length = 0;
    ui.instance.unmount();
    expect(ui.raw()).toContain(FULLSCREEN_MOUSE_DISABLE);
  });

  it("supports copyOnSelect=false with explicit Ctrl+C/y copy, Esc clearing, and zero SGR leak into search", async () => {
    const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
    const onReturnToComposer = vi.fn();
    const lines: Line[] = [
      { id: 1, role: "codex", text: "Hello\tWorld | ąę", spaceBefore: false },
    ];

    function Harness() {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <FocusProvider initialRegion="transcript">
          <TranscriptViewport
            lines={lines}
            width={50}
            height={8}
            outputsExpanded={false}
            focused
            inputActive
            state={vp}
            onStateChange={setVp}
            onReturnToComposer={onReturnToComposer}
            showLogo={false}
            originCol={1}
            originRow={1}
            copyOnSelect={false}
            onCopy={onCopy}
          />
        </FocusProvider>
      );
    }

    const ui = mountViewport(<Harness />, 50, 8);
    await vi.waitFor(() => expect(ui.frame()).toContain("Hello"));

    // Drag without auto-copy
    await ui.send("\x1b[<0;8;1M\x1b[<32;24;1M\x1b[<0;24;1m");
    expect(onCopy).not.toHaveBeenCalled();

    // Esc clears selection before returning to composer
    await ui.send("\x1b");
    expect(onReturnToComposer).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 60));

    // Keyboard y copies clean original block text preserving tab
    await ui.send("y");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("Hello\tWorld | ąę"));

    // Ctrl+F search does not receive SGR mouse escape sequences
    await ui.send("\x06");
    await ui.send("\x1b[<64;10;5M");
    expect(ui.frame()).not.toContain("[<64");

    // Closing search returns to transcript
    await ui.send("\x1b");
    await new Promise(resolve => setTimeout(resolve, 60));
    // Drag + Ctrl+C copies selection instead of exiting
    await ui.send("\x1b[<0;8;1M\x1b[<32;24;1M\x1b[<0;24;1m");
    await ui.send("\x03");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledTimes(2));
  });

  it("invalidates selection cleanly on streaming mutation, activity reordering, resize, and session switch", async () => {
    const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
    const baseLines: Line[] = [
      { id: 1, role: "codex", text: "Original alpha message", spaceBefore: false },
      { id: 2, role: "activity", text: "Read a.ts", spaceBefore: false, sourceId: "act-a", activity: { category: "files", completed: true, outcome: "success" } },
      { id: 3, role: "activity", text: "Read b.ts", spaceBefore: false, sourceId: "act-b", activity: { category: "files", completed: true, outcome: "success" } },
    ];

    function DynamicHarness({ lines, width, sessionKey }: { lines: Line[]; width: number; sessionKey: string }) {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <FocusProvider initialRegion="transcript">
          <TranscriptViewport
            lines={lines}
            sessionKey={sessionKey}
            width={width}
            height={10}
            outputsExpanded={false}
            focused
            inputActive
            state={vp}
            onStateChange={setVp}
            onReturnToComposer={() => {}}
            showLogo={false}
            originCol={1}
            originRow={1}
            copyOnSelect={false}
            onCopy={onCopy}
          />
        </FocusProvider>
      );
    }

    const ui = mountViewport(<DynamicHarness lines={baseLines} width={60} sessionKey="sess-a" />, 60, 10);
    await vi.waitFor(() => expect(ui.frame()).toContain("Original alpha message"));

    // 1. Unrelated append after selection keeps selection valid and copies exact original text
    await ui.send("\x1b[<0;8;1M\x1b[<32;30;1M\x1b[<0;30;1m");
    ui.instance.rerender(
      <DynamicHarness
        lines={[...baseLines, { id: 4, role: "codex", text: "Appended later", spaceBefore: false }]}
        width={60}
        sessionKey="sess-a"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x03");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("Original alpha message"));
    onCopy.mockClear();

    // 2. Streaming mutation inside the selected block invalidates selection instead of copying mutated text
    await ui.send("\x1b[<0;8;1M\x1b[<32;30;1M\x1b[<0;30;1m");
    ui.instance.rerender(
      <DynamicHarness
        lines={[
          { id: 1, role: "codex", text: "MUTATED streaming text", spaceBefore: false },
          baseLines[1]!,
          baseLines[2]!,
        ]}
        width={60}
        sessionKey="sess-a"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x03");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onCopy).not.toHaveBeenCalled();

    // 3. Resize (width change) invalidates selection
    await ui.send("\x1b[<0;8;1M\x1b[<32;30;1M\x1b[<0;30;1m");
    ui.instance.rerender(<DynamicHarness lines={baseLines} width={40} sessionKey="sess-a" />);
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x03");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onCopy).not.toHaveBeenCalled();

    // 4. Activity reordering invalidates activity-group selection
    await ui.send("\x1b[<0;3;2M\x1b[<32;12;2M\x1b[<0;12;2m");
    ui.instance.rerender(
      <DynamicHarness
        lines={[baseLines[0]!, baseLines[2]!, baseLines[1]!]}
        width={40}
        sessionKey="sess-a"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x03");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onCopy).not.toHaveBeenCalled();

    // 5. Session switch with colliding id:1 invalidates selection
    await ui.send("\x1b[<0;8;1M\x1b[<32;30;1M\x1b[<0;30;1m");
    ui.instance.rerender(
      <DynamicHarness
        lines={[{ id: 1, role: "codex", text: "Different conversation!", spaceBefore: false }]}
        width={40}
        sessionKey="sess-b"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x03");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onCopy).not.toHaveBeenCalled();

    // 6. Mid-drag mutation on the pending endpoint block (not anchor) cancels drag and copies nothing
    const twoBlockLines: Line[] = [
      { id: 10, role: "codex", text: "Anchor block line", spaceBefore: false },
      { id: 11, role: "codex", text: "Endpoint original", spaceBefore: false },
    ];
    ui.instance.rerender(<DynamicHarness lines={twoBlockLines} width={60} sessionKey="sess-c" />);
    await vi.waitFor(() => expect(ui.frame()).toContain("Endpoint original"));
    await ui.send("\x1b[<0;8;1M\x1b[<32;25;2M");
    ui.instance.rerender(
      <DynamicHarness
        lines={[
          twoBlockLines[0]!,
          { id: 11, role: "codex", text: "Endpoint MUTATED!", spaceBefore: false },
        ]}
        width={60}
        sessionKey="sess-c"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x1b[<0;25;2m");
    await ui.send("\x03");
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onCopy).not.toHaveBeenCalled();

    // 7. Unrelated append outside the pending drag range preserves drag and copies exact text
    ui.instance.rerender(<DynamicHarness lines={twoBlockLines} width={60} sessionKey="sess-d" />);
    await vi.waitFor(() => expect(ui.frame()).toContain("Endpoint original"));
    await ui.send("\x1b[<0;8;1M\x1b[<32;25;2M");
    ui.instance.rerender(
      <DynamicHarness
        lines={[...twoBlockLines, { id: 12, role: "codex", text: "Unrelated tail", spaceBefore: false }]}
        width={60}
        sessionKey="sess-d"
      />,
    );
    await ui.instance.waitUntilRenderFlush();
    await ui.send("\x1b[<0;25;2m");
    await ui.send("\x03");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("Anchor block line\nEndpoint original"));
  });

  it("styles selection inline on canonical syntax-highlighted code blocks and artifact cards without replacing layout", async () => {
    const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
    const lines: Line[] = [
      { id: 1, role: "codex", text: "```ts\nconst answer = 42;\n```", spaceBefore: false },
      {
        id: 2,
        role: "artifact",
        text: "/tmp/plan.pace-plan.md",
        artifact: {
          reference: "plan.pace-plan.md",
          name: "plan.pace-plan.md",
          id: "a1",
          isPlan: true,
          legacy: false,
          status: "ready",
        },
        spaceBefore: false,
      },
    ];

    function Harness() {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <FocusProvider initialRegion="transcript">
          <TranscriptViewport
            lines={lines}
            sessionKey="inline-style-test"
            width={60}
            height={12}
            outputsExpanded={false}
            focused
            inputActive
            state={vp}
            onStateChange={setVp}
            onReturnToComposer={() => {}}
            showLogo={false}
            originCol={1}
            originRow={1}
            copyOnSelect
            onCopy={onCopy}
          />
        </FocusProvider>
      );
    }

    const prevChalkLevel = chalk.level;
    chalk.level = 3;
    try {
    const ui = mountViewport(<Harness />, 60, 12);
    await vi.waitFor(() => expect(ui.frame()).toContain("const answer = 42;"));
    // Both syntax-highlighted code and rounded artifact card are present before selection.
    expect(ui.frame()).toContain("╭");
    expect(ui.frame()).toContain("plan.pace-plan.md");
    expect(ui.frame()).toContain("View");

    // Find the actual rendered row index of "const answer = 42;".
    const renderedRows = ui.frame().split("\n");
    const codeRowIdx = renderedRows.findIndex(r => r.includes("const answer = 42;"));
    expect(codeRowIdx).toBeGreaterThanOrEqual(0);
    const codeRow1Based = codeRowIdx + 1;
    const constCol1Based = renderedRows[codeRowIdx]!.indexOf("const") + 1;
    const answerEndCol1Based = constCol1Based + "const".length;

    // Drag only over "const" — selection highlights inline with inverse SGR and preserves "= 42;" + artifact card.
    const initialRaw = ui.raw();
    expect(initialRaw).toContain("42");
    ui.stdout.writes.length = 0;
    await ui.send(`\x1b[<0;${constCol1Based};${codeRow1Based}M\x1b[<32;${answerEndCol1Based};${codeRow1Based}M\x1b[<0;${answerEndCol1Based};${codeRow1Based}m`);
    await vi.waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("const");
      expect(ui.raw()).toContain("\x1b[7m");
    });
    const rawAfterSelect = ui.raw();
    expect(rawAfterSelect).toContain("const");
    // Unselected trailing syntax-highlighted code stays on the line with ANSI color codes (not downgraded to plain text).
    expect(rawAfterSelect).toContain("42");
    expect(rawAfterSelect).toMatch(/\x1b\[(?:3[0-7]|9[0-7]|38;)/);
    // Artifact card structure stays intact (not replaced by plain "[a1] plan.pace-plan.md").
    expect(ui.frame()).toContain("╭");
    expect(ui.frame()).toContain("View");

    // Drag across the artifact card keeps its rounded box and action labels intact.
    const artRowIdx = renderedRows.findIndex(r => r.includes("plan.pace-plan.md"));
    expect(artRowIdx).toBeGreaterThanOrEqual(0);
    await ui.send(`\x1b[<0;3;${artRowIdx + 1}M\x1b[<32;20;${artRowIdx + 1}M\x1b[<0;20;${artRowIdx + 1}m`);
    await vi.waitFor(() => {
      expect(ui.raw()).toContain("\x1b[7m");
      expect(ui.frame()).toContain("╭");
    });
    expect(ui.frame()).toContain("View");
    expect(ui.frame()).toContain("Review");
    } finally {
      chalk.level = prevChalkLevel;
    }
  });

  it("opens Markdown, plain, and baseDir-relative links on Ctrl/Meta+Click while preserving plain click, drag copy, and wheel scroll", async () => {
    const onCopy = vi.fn(async () => ({ ok: true as const, method: "osc52" as const }));
    const onOpenLink = vi.fn(async () => {});
    const onLinkResult = vi.fn();
    const lines: Line[] = [
      {
        id: 1,
        role: "codex",
        text: "See [a wrapped docs link](https://example.com/docs), visit https://example.com/wiki/Foo_(bar)., open [local guide](docs/guide.md), and ignore [bad](javascript:alert(1)).",
        spaceBefore: false,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: idx + 2,
        role: "codex" as const,
        text: `Filler row ${idx + 1}`,
        spaceBefore: false,
      })),
    ];

    const blocks = projectTranscript(lines, {});
    const measured = [{ block: blocks[0]!, height: 6, rowCount: 6, rowOffset: 0, visibleRows: 6 }];
    const wrappedHit = resolveVisibleLinkTarget(measured, 0, 12, 34, {}, "/tmp/pace-proj");
    expect(wrappedHit).toEqual({ label: "a wrapped docs link", target: "https://example.com/docs" });
    // Wrapped continuation row of the same Markdown link still resolves its target.
    const wrappedLineBlocks = projectTranscript([{ id: 98, role: "codex", text: "See [a wrapped docs link](https://example.com/docs)", spaceBefore: false }], {});
    const wrappedLineMeasured = [{ block: wrappedLineBlocks[0]!, height: 3, rowCount: 3, rowOffset: 0, visibleRows: 3 }];
    expect(resolveVisibleLinkTarget(wrappedLineMeasured, 1, 8, 22, {}, "/tmp/pace-proj")).toEqual({ label: "docs link", target: "https://example.com/docs" });
    expect(resolveVisibleLinkTarget(measured, 0, 2, 34, {}, "/tmp/pace-proj")).toBeUndefined();
    const unsafeBlocks = projectTranscript([{ id: 99, role: "codex", text: "[bad](javascript:alert(1))", spaceBefore: false }], {});
    expect(resolveVisibleLinkTarget([{ block: unsafeBlocks[0]!, height: 1, rowCount: 1, rowOffset: 0, visibleRows: 1 }], 0, 8, 60, {}, "/tmp/pace-proj")).toBeUndefined();

    function Harness() {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <FocusProvider initialRegion="transcript">
          <TranscriptViewport
            lines={lines}
            sessionKey="link-click-test"
            width={72}
            height={16}
            outputsExpanded={false}
            focused
            inputActive
            state={vp}
            onStateChange={setVp}
            onReturnToComposer={() => {}}
            showLogo={false}
            originCol={1}
            originRow={1}
            copyOnSelect
            onCopy={onCopy}
            baseDir="/tmp/pace-proj"
            onOpenLink={onOpenLink}
            onLinkResult={onLinkResult}
          />
        </FocusProvider>
      );
    }

    const ui = mountViewport(<Harness />, 72, 16);
    const cleanFrame = () => stripVTControlCharacters(ui.raw().replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, ""));
    await vi.waitFor(() => expect(cleanFrame()).toContain("local guide"));
    expect(ui.raw()).toContain("\u001b]8;;https://example.com/wiki/Foo_(bar)\u001b\\https://example.com/wiki/Foo_(bar)\u001b]8;;\u001b\\");
    expect(ui.raw()).toContain("\u001b]8;;file:///tmp/pace-proj/docs/guide.md\u001b\\local guide\u001b]8;;\u001b\\");

    const rows = cleanFrame().split("\n");
    const docsRow = rows.findIndex(r => r.includes("a wrapped docs link"));
    expect(docsRow).toBeGreaterThanOrEqual(0);
    const docsCol = rows[docsRow]!.indexOf("wrapped") + 1;

    // Plain unmodified click does NOT open link.
    await ui.send(`\x1b[<0;${docsCol};${docsRow + 1}M\x1b[<0;${docsCol};${docsRow + 1}m`);
    await new Promise(r => setTimeout(r, 20));
    expect(onOpenLink).not.toHaveBeenCalled();

    // Ctrl+Click opens wrapped Markdown link and reports success.
    await ui.send(`\x1b[<16;${docsCol};${docsRow + 1}M\x1b[<16;${docsCol};${docsRow + 1}m`);
    await vi.waitFor(() => expect(onOpenLink).toHaveBeenCalledWith("https://example.com/docs", "a wrapped docs link"));
    await vi.waitFor(() => expect(onLinkResult).toHaveBeenCalledWith(true, "a wrapped docs link"));

    // Plain URL trims trailing punctuation and preserves balanced parens on Meta+Click (even if release drops Meta bit).
    const plainRow = rows.findIndex(r => r.includes("Foo_(bar)"));
    expect(plainRow).toBeGreaterThanOrEqual(0);
    const plainCol = rows[plainRow]!.indexOf("Foo_(bar)") + 1;
    await ui.send(`\x1b[<8;${plainCol};${plainRow + 1}M\x1b[<0;${plainCol};${plainRow + 1}m`);
    await vi.waitFor(() => expect(onOpenLink).toHaveBeenCalledWith("https://example.com/wiki/Foo_(bar)", "https://example.com/wiki/Foo_(bar)"));

    // Relative local file link resolves against baseDir.
    const guideRow = rows.findIndex(r => r.includes("local guide"));
    expect(guideRow).toBeGreaterThanOrEqual(0);
    const guideCol = rows[guideRow]!.indexOf("local guide") + 1;
    await ui.send(`\x1b[<16;${guideCol};${guideRow + 1}M\x1b[<16;${guideCol};${guideRow + 1}m`);
    await vi.waitFor(() => expect(onOpenLink).toHaveBeenCalledWith("file:///tmp/pace-proj/docs/guide.md", "local guide"));

    // Unsafe javascript: scheme is ignored.
    const badRow = rows.findIndex(r => r.includes("bad"));
    expect(badRow).toBeGreaterThanOrEqual(0);
    const badCol = rows[badRow]!.indexOf("bad") + 1;
    await ui.send(`\x1b[<16;${badCol};${badRow + 1}M\x1b[<16;${badCol};${badRow + 1}m`);
    await new Promise(r => setTimeout(r, 20));
    expect(onOpenLink).toHaveBeenCalledTimes(3);

    // Drag selection still copies text without opening links.
    const dragStart = rows[docsRow]!.indexOf("wrapped") + 1;
    const dragEnd = dragStart + "wrapped".length;
    await ui.send(`\x1b[<0;${dragStart};${docsRow + 1}M\x1b[<32;${dragEnd};${docsRow + 1}M\x1b[<0;${dragEnd};${docsRow + 1}m`);
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("wrapped"));
    expect(onOpenLink).toHaveBeenCalledTimes(3);

    // Wheel event still works without opening links.
    await ui.send(`\x1b[<64;10;5M`);
    await new Promise(r => setTimeout(r, 20));
    expect(onOpenLink).toHaveBeenCalledTimes(3);
  });
});