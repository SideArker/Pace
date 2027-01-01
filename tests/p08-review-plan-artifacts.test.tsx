import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
  sideBySideHunkIndexes,
  toSideBySideRows,
} from "../src/components/diff-rows.js";
import { FileDiffPanel } from "../src/components/FileDiffPanel.js";
import { PlanReaderPanel } from "../src/components/PlanReaderPanel.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { resolveWorkingStatusView } from "../src/components/WorkingStatus.js";
import { ArtifactCard, measureArtifactCardRows } from "../src/ui/features/ArtifactCard.js";
import { formatTasksOverview, type LiveTaskItem } from "../src/ui/features/live-tasks.js";
import { TasksDockCard } from "../src/ui/features/TasksDockCard.js";
import { createTranscriptViewportState, TranscriptViewport } from "../src/ui/layouts/TranscriptViewport.js";
import App from "../src/components/App.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import { copyTextToClipboard } from "../src/core/system/clipboard.js";
import { isExplicitPlanReference, preparePlanExecution } from "../src/core/operations.js";
import { createPlanningActions } from "../src/components/app/planning-actions.js";
import {
  artifactActionsFor,
  artifactDirectory,
  artifactId,
  formatArtifactSize,
  inspectArtifactSync,
  legacyArtifactDirectory,
  listConversationArtifacts,
  resolveSafeArtifactPath,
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
      await vi.waitFor(() => expect(ui.frame()).toContain("Side-by-side"));
      await ui.send("s");
      await vi.waitFor(() => expect(ui.frame()).toContain("Old"));

      // Copy clean lines without gutters or -/+ markers
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("line 22"));
      await ui.send("\x1b[B");
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenCalledWith("line twenty-two"));

      // Batch two comments (default) and submit together with Shift+S
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Batch comment"));
      await ui.send("First note");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("1 queued"));
      await ui.send("p"); // jump to hunk 1
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Batch comment"));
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
      // The file list can render before its asynchronous patch is ready for Enter.
      await vi.waitFor(() => {
        expect(narrow.frame()).toContain("multi.ts");
        expect(narrow.frame()).toContain("+2 -2");
      });
      await narrow.send("\r");
      await vi.waitFor(() => {
        expect(narrow.frame()).toContain("│ Diff");
        expect(narrow.frame()).toContain("↑/↓ line");
      });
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

  it("does not double-count wrapped tasks on narrow terminals and navigates body directly", async () => {
    const plan = "# Narrow\n\n## Tasks\n\n- [x] Complete this very long wrapped task item description that spans multiple lines\n- [ ] Second pending task item with plenty of text to wrap around\n";
    const ui = mountInteractive(
      <PlanReaderPanel
        fallbackContent={plan}
        sessionKind="planning"
        width={44}
        height={20}
        onClose={() => {}}
        onComment={async () => {}}
        onExecute={() => {}}
        onVerify={() => {}}
      />,
      44,
      20,
    );
    await vi.waitFor(() => expect(ui.frame()).toContain("1/2 tasks"));
    await ui.send("\x1b[B");
    await vi.waitFor(() => expect(ui.frame()).toContain("❯"));
  });

  it("toggles Sections/Body focus with Tab and distinguishes non-ENOENT read errors from missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-plan-err-"));
    try {
      const plan = "# Title\n\n## One\n\nLine one.\n\n## Two\n\nLine two.\n";
      const ui = mountInteractive(
        <PlanReaderPanel
          filePath={dir}
          fallbackContent={plan}
          sessionKind="planning"
          width={100}
          height={22}
          onClose={() => {}}
          onComment={async () => {}}
          onExecute={() => {}}
          onVerify={() => {}}
        />,
        100,
        22,
      );
      await vi.waitFor(() => expect(ui.frame()).toContain("read error"));
      expect(ui.frame()).not.toContain("file missing on disk");
      expect(ui.frame()).toContain("Enter/Tab read");
      await ui.send("\t");
      await vi.waitFor(() => expect(ui.frame()).toContain("←/Tab sections"));
      await ui.send("\t");
      await vi.waitFor(() => expect(ui.frame()).toContain("Enter/Tab read"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("FileDiffPanel side-by-side hunk jump, Tab focus, and locked comment queue", () => {
  it("tracks hunks in side-by-side mode, switches focus with Tab, and exposes queued send hint while locked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-sbs-"));
    try {
      const project = join(dir, "project");
      await mkdir(project);
      const store = new PaceStore(join(dir, "store"));
      const session = newSession(project, "manual");
      const edits = new FileEdits(store, session);
      const initial = Array.from({ length: 30 }, (_, i) => `\tconst value${i + 1} = ${i + 1};`).join("\n") + "\n";
      await writeFile(join(project, "sbs.ts"), initial);
      const before = await edits.capture();
      const updated = initial.replace("value2 = 2;", "value2 = 200;").replace("value28 = 28;", "value28 = 280;");
      await writeFile(join(project, "sbs.ts"), updated);
      const id = await edits.record(before, await edits.capture());
      session.turns.push({ prompt: "edit sbs", result: "done", at: new Date().toISOString(), fileEdits: id });

      const onComment = vi.fn(async () => {});
      const ui = mountInteractive(
        <FileDiffPanel
          store={store}
          session={session}
          width={120}
          height={20}
          onClose={() => {}}
          onChange={() => {}}
          isActive={() => true}
          onComment={onComment}
        />,
        120,
        20,
      );
      await vi.waitFor(() => expect(ui.frame()).toContain("Hunk 1/2"));
      const sbs = toSideBySideRows(parseDiffRows([
        "@@ -1,2 +1,2 @@",
        "-a",
        "+b",
        "@@ -10,2 +10,2 @@",
        "-c",
        "+d",
      ].join("\n")));
      expect(sideBySideHunkIndexes(sbs)).toEqual([0, 2]);

      // Tab enters diff and returns to files
      await ui.send("\t");
      await vi.waitFor(() => expect(ui.frame()).toContain("← files"));
      await ui.send("\t");
      await vi.waitFor(() => expect(ui.frame()).toContain("Enter/Tab diff"));

      // Side-by-side hunk jump updates offset & hunk counter
      await ui.send("s");
      await vi.waitFor(() => expect(ui.frame()).toContain("Side-by-side"));
      await ui.send("n");
      await vi.waitFor(() => expect(ui.frame()).toContain("Hunk 2/2"));
      expect(ui.frame()).toContain("value28 = 280;");

      // Locked session still shows Shift+S send queued once a comment is queued
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Batch comment"));
      await ui.send("Check locked queue");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("Shift+S send"));
      await ui.send("S");
      await vi.waitFor(() => expect(onComment).toHaveBeenCalledTimes(1));
      expect(onComment.mock.calls[0]![0]).toContain("Check locked queue");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Contextual artifacts (safe paths, card rendering, keyboard navigation)", () => {
  it("inspects ready, snapshot, missing, legacy, traversal, and symlink-escape artifacts safely", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-ctx-"));
    try {
      const store = new PaceStore(join(dir, "store"));
      const project = join(dir, "project");
      await mkdir(project);
      const session = newSession(project, "planning");
      session.plan = "# Snapshot fallback\n";
      session.planArtifact = "artifacts/deleted-plan.pace-plan.md";
      const artDir = artifactDirectory(store, session);
      await mkdir(artDir, { recursive: true });
      const legacyDir = legacyArtifactDirectory(project);
      await mkdir(legacyDir, { recursive: true });
      const outside = join(dir, "outside.md");
      await writeFile(outside, "secret\n", "utf8");
      await writeFile(join(artDir, "rollout.pace-plan.md"), "# Plan\n", "utf8");
      await writeFile(join(artDir, "notes.md"), "notes\n", "utf8");
      await symlink(outside, join(artDir, "escape.md"));
      await writeFile(join(legacyDir, "old.md"), "legacy\n", "utf8");
      await symlink(outside, join(legacyDir, "bad-legacy.md"));

      const planMeta = inspectArtifactSync(store, session, "artifacts/rollout.pace-plan.md");
      expect(planMeta).toMatchObject({ status: "ready", isPlan: true, legacy: false, id: artifactId(session.id, "rollout.pace-plan.md") });
      expect(artifactActionsFor(planMeta)).toEqual(["view", "review", "execute"]);
      expect(await resolveSafeArtifactPath(store, session, planMeta)).toBe(await realpath(join(artDir, "rollout.pace-plan.md")));

      const notesMeta = inspectArtifactSync(store, session, "artifacts/notes.md");
      expect(notesMeta).toMatchObject({ status: "ready", isPlan: false, legacy: false });
      expect(artifactActionsFor(notesMeta)).toEqual(["view", "execute", "open"]);

      const snapshotMeta = inspectArtifactSync(store, session, "artifacts/deleted-plan.pace-plan.md");
      expect(snapshotMeta.status).toBe("snapshot");
      expect(artifactActionsFor(snapshotMeta)).toEqual(["view"]);

      const missingMeta = inspectArtifactSync(store, session, "artifacts/gone.md");
      expect(missingMeta.status).toBe("missing");
      expect(artifactActionsFor(missingMeta)).toEqual([]);

      const escapeMeta = inspectArtifactSync(store, session, "artifacts/escape.md");
      expect(escapeMeta.status).toBe("unsafe");
      expect(artifactActionsFor(escapeMeta)).toEqual([]);
      await expect(resolveSafeArtifactPath(store, session, escapeMeta)).rejects.toThrow();

      const traversalMeta = inspectArtifactSync(store, session, "../outside.md");
      expect(traversalMeta.status).toBe("unsafe");
      await expect(resolveSafeArtifactPath(store, session, traversalMeta)).rejects.toThrow();

      const legacyMeta = inspectArtifactSync(store, session, ".pace/artifacts/old.md");
      expect(legacyMeta).toMatchObject({ status: "ready", legacy: true });
      expect(await resolveSafeArtifactPath(store, session, legacyMeta)).toBe(await realpath(join(legacyDir, "old.md")));

      const legacyEscape = inspectArtifactSync(store, session, ".pace/artifacts/bad-legacy.md");
      expect(legacyEscape.status).toBe("unsafe");

      // linesFromSession deduplicates repeated artifacts per turn and filters redundant Plan saved notices
      session.turns.push({
        prompt: "Draft plan",
        result: "Done",
        at: new Date().toISOString(),
        systemMessages: ["Plan saved: /tmp/x.pace-plan.md"],
        artifacts: ["artifacts/rollout.pace-plan.md", "artifacts/rollout.pace-plan.md"],
      });
      const rebuilt = linesFromSession(
        session,
        1,
        ref => ref,
        ref => inspectArtifactSync(store, session, ref),
      );
      expect(rebuilt.lines.filter(l => l.role === "artifact")).toHaveLength(1);
      expect(rebuilt.lines.some(l => l.text.includes("Plan saved:"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders ArtifactCard states within measured rows and handles narrow widths", () => {
    const readyPlan = { id: "a-12345678", reference: "artifacts/migration-plan.pace-plan.md", name: "migration-plan.pace-plan.md", sizeBytes: 4301, isPlan: true, legacy: false, status: "ready" as const };
    const missing = { id: "a-deadbeef", reference: "artifacts/gone.md", name: "gone.md", isPlan: false, legacy: false, status: "missing" as const };
    expect(measureArtifactCardRows(readyPlan, 80)).toBe(5);
    expect(measureArtifactCardRows(missing, 40)).toBe(4);

    const focused = mountInteractive(<ArtifactCard meta={readyPlan} width={60} focused focusedActionIndex={1} />, 60, 10);
    const focusedText = focused.frame();
    expect(focusedText).toContain("View");
    expect(focusedText).toContain("[Review]");
    expect(focusedText).toContain("Execute");
    expect(focusedText).toContain("Plan · 4.2 KB");
    expect(focusedText).toContain("[a-12345678]");

    const narrowMissing = mountInteractive(<ArtifactCard meta={missing} width={40} />, 40, 8);
    expect(narrowMissing.frame()).toContain("missing");
    expect(narrowMissing.frame()).toContain("File missing on disk");
    expect(narrowMissing.frame()).not.toContain("Execute");
  });

  it("supports keyboard navigation and action dispatch on contextual artifact cards inside TranscriptViewport", async () => {
    const onArtifactAction = vi.fn();
    const readyMeta = { id: "a-11223344", reference: "artifacts/migration.pace-plan.md", name: "migration.pace-plan.md", sizeBytes: 1024, isPlan: true, legacy: false, status: "ready" as const };
    const missingMeta = { id: "a-99887766", reference: "artifacts/deleted.md", name: "deleted.md", isPlan: false, legacy: false, status: "missing" as const };

    function Harness() {
      const [vp, setVp] = React.useState(() => createTranscriptViewportState());
      return (
        <TranscriptViewport
          lines={[
            { id: 1, role: "codex", text: "Here is your plan.", spaceBefore: false },
            { id: 2, role: "artifact", text: "[a-11223344] /tmp/migration.pace-plan.md", artifact: readyMeta, spaceBefore: false },
            { id: 3, role: "artifact", text: "[a-99887766] /tmp/deleted.md", artifact: missingMeta, spaceBefore: false },
          ]}
          width={90}
          height={18}
          outputsExpanded={false}
          focused
          inputActive
          state={vp}
          onStateChange={setVp}
          onReturnToComposer={() => {}}
          onArtifactAction={onArtifactAction}
        />
      );
    }

    const ui = mountInteractive(<Harness />, 90, 18);
    await vi.waitFor(() => expect(ui.frame()).toContain("migration.pace-plan.md"));
    // Default focused target is last artifact (missing) -> Enter does nothing
    await ui.send("\r");
    expect(onArtifactAction).not.toHaveBeenCalled();

    // Up arrow moves focus to ready plan card, right arrow selects Review, Enter triggers review
    await ui.send("\x1b[A");
    await ui.send("\x1b[C");
    await ui.send("\r");
    expect(onArtifactAction).toHaveBeenCalledWith(readyMeta, "review");

    // Quick key 'e' triggers execute directly
    await ui.send("e");
    expect(onArtifactAction).toHaveBeenCalledWith(readyMeta, "execute");
  });
});

describe("Tasks and subagent visibility", () => {
  it("distinguishes plan entries, active tasks, and subagent sessions honestly", () => {
    const empty = newSession("/tmp/proj", "manual");
    expect(formatTasksOverview(empty, [])).toBe("Codex has not published a plan for this conversation.");

    const session = newSession("/tmp/proj", "manual");
    session.threadId = "t1";
    session.acpSessions = {
      t1: {
        compactions: {},
        messages: {},
        cursors: {},
        subagents: {},
        plan: {
          sessionUpdate: "plan",
          entries: [
            { content: "Audit ACP", status: "completed", priority: "high" },
            { content: "Ship cards", status: "in_progress", priority: "medium" },
          ],
        },
      },
    };
    const liveTasks: LiveTaskItem[] = [
      { key: "s:shell-1", id: "shell-1", sessionId: session.id, entityKind: "pace_shell", title: "npm test", status: "running", capabilities: { canStopTask: true, canSendInput: false }, detailLines: [] },
      { key: "s:acp-1", id: "acp-1", sessionId: session.id, entityKind: "acp_tool", title: "rg foo", status: "running", capabilities: { canStopTask: false, canSendInput: false }, detailLines: [] },
      { key: "s:sub-1", id: "sub-1", sessionId: session.id, entityKind: "acp_subagent", title: "Reviewer subagent", status: "running", capabilities: { canStopTask: false, canSendInput: false }, detailLines: [] },
    ];
    const overview = formatTasksOverview(session, liveTasks);
    expect(overview).toContain("Plan entries (1/2):");
    expect(overview).toContain("Active tasks:");
    expect(overview).toContain("[SHELL] npm test (running · Pace-owned; Alt+X when focused to stop)");
    expect(overview).toContain("[ACP] rg foo (running · read-only; Esc×2 cancels turn)");
    expect(overview).toContain("Subagent sessions:");
    expect(overview).toContain("[SUBAGENT] Reviewer subagent (running · read-only; Esc×2 cancels turn)");

    // Single subagent without detailLines is still inspectable via F6
    const statusView = resolveWorkingStatusView({
      busy: true,
      status: "Working",
      runningCount: 1,
      shellJobs: 0,
      liveTasks: [liveTasks[2]!],
      width: 90,
      now: Date.now(),
    });
    expect(statusView.showDetailsToggle).toBe(true);

    // TasksDockCard surfaces active counts without mixing plan progress and runtime processes
    const dock = mountInteractive(
      <TasksDockCard
        summary={{ title: "Tasks", items: [{ id: "0", text: "Audit ACP", status: "completed", completed: true }], doneCount: 1, totalCount: 1 }}
        activeCounts={{ shells: 1, acpTools: 1, subagents: 1, total: 3 }}
        width={44}
      />,
      44,
      10,
    );
    expect(dock.frame()).toContain("1 subagent · 1 shell · 1 ACP");
    expect(dock.frame()).not.toContain("F6");
  });
});

describe("Inline mode contextual artifact keyboard flow", () => {
  it("focuses artifact card in inline mode, opens PlanReaderPanel, and handles deletion gracefully", async () => {
    const appStateMod = await import("../src/components/app/useAppState.js");
    let capturedState!: ReturnType<typeof appStateMod.useAppState>;
    const realUseAppState = appStateMod.useAppState;
    vi.spyOn(appStateMod, "useAppState").mockImplementation((...args) => {
      capturedState = realUseAppState(...args);
      return capturedState;
    });
    vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
    vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
    vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", skillFolder: null });
    vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
    vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
    vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
    vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
    vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
    vi.spyOn(models, "readAvailableModels").mockResolvedValue([]);
    vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({ agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {} }));
    vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
    vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([{ agent: "codex", limits: {} }]);
    vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
    vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

    const dir = await mkdtemp(join(tmpdir(), "pace-p08-inline-art-"));
    vi.spyOn(PaceStore.prototype, "conversationDir").mockImplementation((_project, id) => join(dir, id));
    const planText = "# Inline Plan\n\n- [x] Ready\n- [ ] Ship\n";
    let savedArtifactPath = "";
    vi.spyOn(Orchestrator.prototype, "turn").mockImplementation(async (_prompt, session) => {
      const artDir = join(dir, session.id, "artifacts");
      await mkdir(artDir, { recursive: true });
      savedArtifactPath = join(artDir, "inline-test.pace-plan.md");
      await writeFile(savedArtifactPath, planText, "utf8");
      return {
        session,
        result: "Prepared plan artifact.",
        route: session.route,
        note: "Test",
        durationMs: 1,
        stages: [],
        routing: [],
        artifacts: ["artifacts/inline-test.pace-plan.md"],
      };
    });

    try {
      const ui = mountInteractive(<App onClear={() => {}} uiMode="inline" />, 100, 26);
      await vi.waitFor(() => expect(Boolean(capturedState?.session && capturedState?.config && capturedState?.status === "Ready")).toBe(true));
      await ui.send("Create plan");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("inline-test.pace-plan.md"));
      expect(ui.frame()).toContain("View · Review · Execute");

      // Focus the inline artifact card bar directly (F6 cycling removed)
      capturedState.setInlineArtifactFocused(true);
      await vi.waitFor(() => expect(ui.frame()).toContain("[View]"));
      expect(ui.frame()).toContain("Artifact 1/1");

      // Enter opens PlanReaderPanel
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("Plan reader · Inline Plan"));
      expect(ui.frame()).toContain("1/2 tasks");

      // Close PlanReaderPanel back to inline chat
      await ui.send("\x1b");
      await vi.waitFor(() => expect(ui.frame()).toContain("Ask Pace or type /"));

      // Delete the file on disk and trigger View again -> graceful missing toast (no crash)
      await rm(savedArtifactPath);
      capturedState.setInlineArtifactFocused(true);
      await vi.waitFor(() => expect(ui.frame()).toContain("Artifact 1/1"));
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("Artifact missing"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("P08 carryover fixes", () => {
  it("keeps side-by-side selection synced to visible old/new side for copy and comment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-sbs-sel-"));
    try {
      const project = join(dir, "project");
      await mkdir(project);
      const store = new PaceStore(join(dir, "store"));
      const session = newSession(project, "manual");
      const edits = new FileEdits(store, session);
      await writeFile(join(project, "app.ts"), "const a = 1;\nconst empty = 2;\nconst b = 3;\n");
      const before = await edits.capture();
      await writeFile(join(project, "app.ts"), "const a = 10;\n\nconst b = 30;\n");
      const id = await edits.record(before, await edits.capture());
      session.turns.push({ prompt: "edit", result: "done", at: new Date().toISOString(), fileEdits: id });

      const onComment = vi.fn(async () => {});
      const onCopy = vi.fn(async () => ({ ok: true, backend: "wl-copy" as const }));
      const onClose = vi.fn();
      const ui = mountInteractive(
        <FileDiffPanel
          store={store}
          session={session}
          width={120}
          height={24}
          onClose={onClose}
          onChange={() => {}}
          isActive={() => false}
          onComment={onComment}
          onCopy={onCopy}
        />,
        120,
        24,
      );
      await vi.waitFor(() => expect(ui.frame()).toContain("Hunk 1/1"));

      // Unfocused copy labels diff hunk lines honestly (not complete file contents)
      await ui.send("y");
      await vi.waitFor(() => expect(ui.frame()).toContain("Copied diff code"));
      expect(ui.frame()).not.toContain("clean file code");

      // Enter side-by-side and focus diff
      await ui.send("s");
      await ui.send("\t");
      await vi.waitFor(() => expect(ui.frame()).toContain("Side-by-side"));
      await ui.send("h"); // select old side on first pair
      await vi.waitFor(() => expect(ui.frame()).toContain("· old"));
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenLastCalledWith("const a = 1;"));
      await ui.send("l"); // select new side on first pair
      await vi.waitFor(() => expect(ui.frame()).toContain("· new"));
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenLastCalledWith("const a = 10;"));

      // Move down to the empty new line and copy: must NOT fall back to entire diff
      await ui.send("\x1b[B");
      await ui.send("y");
      await vi.waitFor(() => expect(onCopy).toHaveBeenLastCalledWith(""));
      expect(ui.frame()).toContain("Copied empty line");

      // Comment on old side targets only old line 2 (not new line 2) and batches until Shift+S
      await ui.send("h");
      await ui.send("c");
      await vi.waitFor(() => expect(ui.frame()).toContain("old line 2"));
      expect(ui.frame()).not.toContain("new line 2");
      await ui.send("Keep this line");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("1 queued"));
      await ui.send("S");
      await vi.waitFor(() => expect(onComment).toHaveBeenCalledTimes(1));
      expect(onComment.mock.calls[0]![0]).toContain("old line 2");
      expect(onComment.mock.calls[0]![0]).not.toContain("new line 2");

      // Queue a comment, close -> cancel, discard, and send paths
      await ui.send("C");
      await vi.waitFor(() => expect(ui.frame()).toContain("Batch comment"));
      await ui.send("Pending note");
      await ui.send("\r");
      await vi.waitFor(() => expect(ui.frame()).toContain("1 queued"));
      await ui.send("\x1b");
      await vi.waitFor(() => expect(ui.frame()).toContain("S send & close"));
      expect(onClose).not.toHaveBeenCalled();
      await ui.send("c"); // cancel close
      await vi.waitFor(() => expect(ui.frame()).toContain("1 queued"));
      expect(onClose).not.toHaveBeenCalled();
      await ui.send("\x1b");
      await vi.waitFor(() => expect(ui.frame()).toContain("S send & close"));
      await ui.send("s"); // send & close
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(onComment).toHaveBeenCalledTimes(2);
      expect(onComment.mock.calls[1]![0]).toContain("Pending note");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never falls back to an unrelated active plan when an explicit artifact disappears and revalidates session identity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p08-plan-guard-"));
    try {
      const project = join(dir, "project");
      await mkdir(project);
      const store = new PaceStore(join(dir, "store"));
      const session = newSession(project, "manual", "planning");
      session.plan = "# Unrelated Active Plan\n";
      await store.saveChanges(session);

      expect(isExplicitPlanReference("artifacts/missing.pace-plan.md")).toBe(true);
      expect(isExplicitPlanReference("/tmp/missing.md")).toBe(true);
      expect(isExplicitPlanReference("a-1234abcd")).toBe(true);
      expect(isExplicitPlanReference("implement step two")).toBe(false);

      await expect(
        preparePlanExecution(store, session, structuredClone(DEFAULT_CONFIG), "/tmp/does-not-exist-pace-plan.md"),
      ).rejects.toThrow("Selected plan artifact not found");
      await expect(
        preparePlanExecution(store, session, structuredClone(DEFAULT_CONFIG), undefined, undefined, { explicitTarget: true }),
      ).rejects.toThrow("no longer available");

      const messages: string[] = [];
      const runTurn = vi.fn(async () => true);
      const activeSessionId = { current: session.id as string | undefined };
      const actions = createPlanningActions({
        session,
        config: structuredClone(DEFAULT_CONFIG),
        store,
        project,
        thisPaceIds: { current: new Set() },
        switchingSession: { current: false },
        activeSessionId,
        sessionDrafts: { current: new Map() },
        sessionLines: { current: new Map() },
        runTurnRef: { current: runTurn },
        jobs: { current: new Map() },
        promptQueue: { current: { add: vi.fn() } as never },
        onClear: () => {},
        rememberSession: () => {},
        showFreshSession: () => {},
        add: (_role, text) => { messages.push(text); },
        setSession: () => {},
        setLines: () => {},
        setQueueVersion: () => {},
      });

      await actions.handleVerifyPlan("/tmp/does-not-exist-pace-plan.md", { explicitTarget: true, expectedSessionId: session.id });
      expect(runTurn).not.toHaveBeenCalled();
      expect(messages.some(m => m.includes("not found or unreadable"))).toBe(true);

      // Switched session before verify runs -> aborted silently without touching active session
      activeSessionId.current = "other-session";
      await actions.handleVerifyPlan(undefined, { expectedSessionId: session.id });
      expect(runTurn).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
