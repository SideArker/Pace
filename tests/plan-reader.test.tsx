import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatPlanComment, parsePlanDocument } from "../src/components/plan-rows.js";
import { PlanReaderPanel } from "../src/components/PlanReaderPanel.js";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { PaceStore } from "../src/core/sessions.js";
import { VexRouter } from "../src/core/vex/client.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";

class Terminal extends Writable {
  isTTY = true;
  columns = 110;
  rows = 30;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

const SAMPLE_PLAN = [
  "# Multi-Agent Migration",
  "",
  "Move Pace core to a neutral contract.",
  "",
  "## User Review Required",
  "",
  "> [!IMPORTANT]",
  "> Confirm cross-agent routing policy.",
  "",
  "## Proposed Changes",
  "",
  "### Core Contract",
  "",
  "#### [NEW] [agent.ts](src/core/agent.ts)",
  "- Define neutral runner interface.",
  "",
  "#### [MODIFY] [runner.ts](src/core/runner.ts)",
  "- Switch caller imports.",
  "",
  "#### [DELETE] [legacy.ts](src/legacy.ts)",
  "- Remove old wrapper.",
  "",
  "## Verification Plan",
  "",
  "```bash",
  "npm test",
  "```",
  "",
  "- [ ] Core has no Codex imports.",
  "- [x] Skill updated.",
].join("\n");

describe("parsePlanDocument", () => {
  it("parses sections, callouts, file-change badges, code blocks, and task items", () => {
    const parsed = parsePlanDocument(SAMPLE_PLAN, 70);
    expect(parsed.title).toBe("Multi-Agent Migration");

    // TOC keeps h1-h3 and omits h4 file-change headers
    expect(parsed.sections.map(s => s.label)).toEqual([
      "Multi-Agent Migration",
      "User Review Required",
      "Proposed Changes",
      "Core Contract",
      "Verification Plan",
    ]);
    expect(parsed.sections[1]?.accent).toBe("review");

    // Callout label + content
    expect(parsed.rows.some(r => r.kind === "callout-label" && r.text === "Important" && r.accent === "important")).toBe(true);
    expect(parsed.rows.some(r => r.kind === "callout" && r.text.includes("Confirm cross-agent routing policy."))).toBe(true);

    // File-change badges
    const changes = parsed.rows.filter(r => r.kind === "file-change");
    expect(changes.map(c => c.action)).toEqual(["NEW", "MODIFY", "DELETE"]);
    expect(changes[0]?.text).toBe("agent.ts · src/core/agent.ts");

    // Code block + task list
    expect(parsed.rows.some(r => r.kind === "code-fence" && r.text === "BASH")).toBe(true);
    const tasks = parsed.rows.filter(r => r.kind === "task");
    expect(tasks.map(t => ({ checked: t.checked, quote: t.quote }))).toEqual([
      { checked: false, quote: "Core has no Codex imports." },
      { checked: true, quote: "Skill updated." },
    ]);
  });

  it("formats grouped revision comments cleanly", () => {
    const formatted = formatPlanComment("Proposed Changes", "Define neutral runner interface.", "Keep sync API", "migration.pace-plan.md");
    expect(formatted).toContain("Revise plan (migration.pace-plan.md) using comment below.");
    expect(formatted).toContain("[Proposed Changes]");
    expect(formatted).toContain("> Define neutral runner interface.");
    expect(formatted).toContain("- Keep sync API");
  });
});

describe("PlanReaderPanel", () => {
  async function mountPanel(props: Partial<React.ComponentProps<typeof PlanReaderPanel>> = {}) {
    const stdout = new Terminal();
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    const onClose = vi.fn();
    const onComment = vi.fn(async () => {});
    const onExecute = vi.fn();
    const onVerify = vi.fn();
    const onOpenExternal = vi.fn(async () => {});
    const instance = render(
      <PlanReaderPanel
        fallbackContent={SAMPLE_PLAN}
        sessionKind="planning"
        width={110}
        height={28}
        onClose={onClose}
        onComment={onComment}
        onExecute={onExecute}
        onVerify={onVerify}
        onOpenExternal={onOpenExternal}
        {...props}
      />,
      { stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000 },
    );
    instances.push(instance);
    await instance.waitUntilRenderFlush();
    return { stdout, stdin, instance, onClose, onComment, onExecute, onVerify, onOpenExternal };
  }

  it("reads a plan file from disk, navigates sections, and sends inline comments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-plan-reader-"));
    const planFile = join(dir, "sample.pace-plan.md");
    try {
      await writeFile(planFile, SAMPLE_PLAN, "utf8");
      const ui = await mountPanel({ filePath: planFile, fallbackContent: undefined });
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Multi-Agent Migration"));
      expect(ui.stdout.writes.join("")).toContain("[NEW]");
      expect(ui.stdout.writes.join("")).toContain("Sections");

      // Jump down to User Review Required section, enter body, move to callout line, comment
      ui.stdin.write("\x1b[B"); // down arrow -> User Review Required
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("\r"); // focus body
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("\x1b[B"); // callout-label
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("\x1b[B"); // callout text
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("c");
      await ui.instance.waitUntilRenderFlush();
      await vi.waitFor(() => expect(ui.stdout.writes.join("")).toContain("Write requested plan change"));

      ui.stdin.write("Check ToS before enabling");
      await ui.instance.waitUntilRenderFlush();
      ui.stdin.write("\r");
      await vi.waitFor(() => expect(ui.onComment).toHaveBeenCalledTimes(1));
      const sent = ui.onComment.mock.calls[0]![0] as string;
      expect(sent).toContain("[User Review Required]");
      expect(sent).toContain("Check ToS before enabling");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports execute, verify, external open, and close shortcuts", async () => {
    const ui1 = await mountPanel({ filePath: "/tmp/nonexistent-plan.md" });
    ui1.stdin.write("e");
    await ui1.instance.waitUntilRenderFlush();
    expect(ui1.onClose).toHaveBeenCalledTimes(1);
    expect(ui1.onExecute).toHaveBeenCalledTimes(1);

    const ui2 = await mountPanel({ filePath: "/tmp/nonexistent-plan.md" });
    ui2.stdin.write("v");
    await ui2.instance.waitUntilRenderFlush();
    expect(ui2.onClose).toHaveBeenCalledTimes(1);
    expect(ui2.onVerify).toHaveBeenCalledTimes(1);

    const ui3 = await mountPanel({ filePath: "/tmp/nonexistent-plan.md" });
    ui3.stdin.write("o");
    await vi.waitFor(() => expect(ui3.onOpenExternal).toHaveBeenCalledWith("/tmp/nonexistent-plan.md"));
    ui3.stdin.write("\x1b");
    await vi.waitFor(() => expect(ui3.onClose).toHaveBeenCalledTimes(1));
  });

  it("opens via /plan view and Ctrl+R through the mounted App", async () => {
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

    const dir = await mkdtemp(join(tmpdir(), "pace-app-plan-reader-"));
    vi.spyOn(PaceStore.prototype, "conversationDir").mockImplementation((_project, id) => join(dir, id));
    const planFile = join(dir, "demo.pace-plan.md");
    try {
      await writeFile(planFile, SAMPLE_PLAN, "utf8");
      let state: appState.AppState | undefined;
      const realUseAppState = appState.useAppState;
      vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
        state = realUseAppState(...args);
        return state;
      });
      const stdout = new Terminal();
      const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
      const instance = render(<App onClear={() => {}} />, {
        stdin, stdout, stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false, maxFps: 1000,
      });
      instances.push(instance);
      await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
      await instance.waitUntilRenderFlush();

      // Ctrl+R without a plan informs the user
      stdin.write("\x12");
      await vi.waitFor(() => expect(stdout.writes.join("")).toContain("No saved plan in this conversation yet"));

      // Load plan file via /plan <file>, then open reader via /plan view
      stdin.write(`/plan ${planFile}`);
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Loaded plan from demo.pace-plan.md"));

      stdout.writes.length = 0;
      stdin.write("/plan view");
      await instance.waitUntilRenderFlush();
      stdin.write("\r");
      await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Plan reader · Multi-Agent Migration"));
      expect(stdout.writes.join("")).toContain("[NEW]");

      // Close back to chat
      stdout.writes.length = 0;
      stdin.write("\x1b");
      await vi.waitFor(() => expect(stdout.writes.join("")).toContain("Ask Pace or type /"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
