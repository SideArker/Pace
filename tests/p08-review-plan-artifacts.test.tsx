import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanCodeFromDiffRows,
  diffStats,
  hunkRowIndexes,
  parseDiffRows,
  toSideBySideRows,
} from "../src/components/diff-rows.js";
import { FileDiffPanel } from "../src/components/FileDiffPanel.js";
import { PlanReaderPanel } from "../src/components/PlanReaderPanel.js";
import { copyTextToClipboard } from "../src/core/system/clipboard.js";
import {
  artifactDirectory,
  formatArtifactSize,
  listConversationArtifacts,
} from "../src/core/system/artifacts.js";
import { FileEdits } from "../src/core/file-edits.js";
import { newSession, PaceStore } from "../src/core/sessions.js";

class Output extends Writable {
  isTTY = true;
  columns = 110;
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

function mountInteractive(element: React.ReactElement, columns = 110, rows = 24) {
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
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  return {
    stdout,
    stdin,
    instance,
    frame: () => stripVTControlCharacters(stdout.writes.join("")),
    async send(seq: string) {
      stdout.writes.length = 0;
      stdin.write(seq);
      await new Promise(resolve => setImmediate(resolve));
      await instance.waitUntilRenderFlush();
    },
  };
}

describe("diff-rows helpers", () => {
  const patch = [
    "--- a/demo.ts",
    "+++ b/demo.ts",
    "@@ -1,2 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
    "@@ -10,1 +11,1 @@",
    "-return b;",
    "+return b + c;",
  ].join("\n");

  it("computes added/removed stats, hunk indexes, clean code without gutters, and side-by-side pairs", () => {
    const rows = parseDiffRows(patch);
    expect(diffStats(rows)).toEqual({ added: 3, removed: 2 });
    expect(hunkRowIndexes(rows)).toEqual([2, 7]);
    expect(cleanCodeFromDiffRows(rows)).toBe("const a = 1;\nconst b = 3;\nconst c = 4;\nreturn b + c;");
    expect(cleanCodeFromDiffRows(rows, 5)).toBe("const b = 3;");
    expect(cleanCodeFromDiffRows(rows, 2)).toBe("");

    const sbs = toSideBySideRows(rows);
    expect(sbs.some(entry => entry.kind === "pair" && entry.left?.text === "-const b = 2;" && entry.right?.text === "+const b = 3;")).toBe(true);
    expect(sbs.some(entry => entry.kind === "pair" && !entry.left && entry.right?.text === "+const c = 4;")).toBe(true);
  });
});

describe("copyTextToClipboard", () => {
  it("dispatches platform clipboard commands safely and fails gracefully when headless", async () => {
    const exec = vi.fn(async () => {});
    const wayland = await copyTextToClipboard("hello", { platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, exec });
    expect(wayland).toEqual({ ok: true, backend: "wl-copy" });
    expect(exec).toHaveBeenCalledWith("wl-copy", [], "hello");

    const headless = await copyTextToClipboard("hello", { platform: "linux", env: {}, exec });
    expect(headless.ok).toBe(false);
    expect(headless.reason).toContain("clipboard");

    const mac = await copyTextToClipboard("hello", { platform: "darwin", env: {}, exec });
    expect(mac).toEqual({ ok: true, backend: "pbcopy" });
  });
});

describe("listConversationArtifacts", () => {
  it("lists artifacts with sizes/plan tags and skips symlinks escaping the conversation dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-art-"));
    try {
      const store = new PaceStore(join(dir, "store"));
      const project = join(dir, "project");
      await mkdir(project);
      const session = newSession(project, "manual");
      const artDir = artifactDirectory(store, session);
      await mkdir(artDir, { recursive: true });
      const outside = join(dir, "secret.md");
      await writeFile(outside, "top secret\n", "utf8");
      await writeFile(join(artDir, "notes.md"), "a".repeat(2048), "utf8");
      await writeFile(join(artDir, "migration.pace-plan.md"), "# Plan\n", "utf8");
      await symlink(outside, join(artDir, "escape.md"));

      const items = await listConversationArtifacts(store, session);
      expect(items.map(i => i.name)).toEqual(["migration.pace-plan.md", "notes.md"]);
      expect(items[0]?.isPlan).toBe(true);
      expect(items[1]?.isPlan).toBe(false);
      expect(formatArtifactSize(items[1]!.sizeBytes)).toBe("2.0 KB");
      expect(items.every(i => /^a-[a-f0-9]{8}$/.test(i.id))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("FileDiffPanel P08 enhancements", () => {
  it("supports stats, hunk jump, side-by-side toggle, clean copy, multi-comment batching, and narrow fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-diff-"));
    try {
      const project = join(dir, "project");
      await mkdir(project);
      const store = new PaceStore(join(dir, "store"));
      const session = newSession(project, "manual");
      const edits = new FileEdits(store, session);
      const initial = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
      await writeFile(join(project, "multi.ts"), initial);
      const before = await edits.capture();
      const updated = initial.replace("line 2\n", "line two\n").replace("line 22\n", "line twenty-two\n");
      await writeFile(join(project, "multi.ts"), updated);
      const id = await edits.record(before, await edits.capture());
      session.turns.push({ prompt: "edit multi", result: "done", at: new Date().toISOString(), fileEdits: id });

      const onComment = vi.fn(async () => {});
      const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
      const ui = mountInteractive(
        <FileDiffPanel
          store={store}
          session={session}
          width={120}
          height={24}
          onClose={() => {}}
          onChange={() => {}}
          isActive={() => false}
          onComment={onComment}
          onCopy={onCopy}
        />,
        120,
        24,
      );
      await vi.waitFor(() => expect(ui.frame()).toContain("Hunk 1/2"));
      expect(ui.frame()).toContain("+2 -2");

      // Hunk navigation
      await ui.send("n");
      await vi.waitFor(() => expect(ui.frame()).toContain("Hunk 2/2"));

      // Side-by-side toggle
      await ui.send("s");
      await vi.waitFor(() => expect(ui.frame()).toContain("Side-by-side Diff"));
      await ui.send("s");
      await vi.waitFor(() => expect(ui.frame()).toContain("Old"));

      // Copy clean lines without gutters or -/+ markers
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("line 22"));
      await ui.send("\x1b[B");
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("line twenty-two"));

      // Queue two comments with Shift+C and submit together with Shift+S
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Queue comment"));
      await ui.send("First note");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("1 queued"));
      await ui.send("p"); // jump to hunk 1
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Queue comment"));
      await ui.send("Second note");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("2 queued"));
      await ui.send("S");
      await vi.waitFor(() => expect(onComment).toHaveBeenCalledTimes(1));
      const payload = onComment.mock.calls[0]![0] as string;
      expect(payload).toContain("First note");
      expect(payload).toContain("Second note");

      // Narrow single-pane fallback (< 50 cols)
      const narrow = mountInteractive(
        <FileDiffPanel
          store={store}
          session={session}
          width={44}
          height={18}
          onClose={() => {}}
          onChange={() => {}}
          isActive={() => false}
          onComment={onComment}
        />,
        44,
        18,
      );
      await vi.waitFor(() => expect(narrow.frame()).toContain("multi.ts"));
      await narrow.send("\r");
      await vi.waitFor(() => expect(narrow.frame()).toContain("Diff"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("PlanReaderPanel P08 enhancements", () => {
  it("shows task counts, explicit missing-file snapshot badge, and copies clean quote text", async () => {
    const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
    const plan = "# Rollout\n\n## Tasks\n\n- [x] Build\n- [ ] Verify\n";
    const ui = mountInteractive(
      <PlanReaderPanel
        filePath="/tmp/definitely-missing-plan-xyz.pace-plan.md"
        fallbackContent={plan}
        sessionKind="planning"
        width={100}
        height={22}
        onClose={() => {}}
        onComment={async () => {}}
        onExecute={() => {}}
        onVerify={() => {}}
        onCopy={onCopy}
      />,
      100,
      22,
    );
    await vi.waitFor(() => expect(ui.frame()).toContain("snapshot"));
    expect(ui.frame()).toContain("file missing on disk");
    expect(ui.frame()).toContain("1/2 tasks");
    expect(ui.frame()).toContain("Esc Back");

    await ui.send("y");
    await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith(plan.trim()));
  });
});
