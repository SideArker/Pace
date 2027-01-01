import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render, renderToString } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import App from "../src/components/App.js";
import * as appState from "../src/components/app/useAppState.js";
import { availableDockPanels, BottomPanel } from "../src/components/BottomPanel.js";
import { ComposerFrame } from "../src/components/ComposerFrame.js";
import { ResumeMenu } from "../src/components/ResumeMenu.js";
import { Transcript, type Line } from "../src/components/Transcript.js";
import { resolveUsageLayout, UsageBar } from "../src/components/UsageBar.js";
import { formatCommandActivity, formatCommandStatus, truncateCommandPreview } from "../src/components/shell-runner.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { formatTurnFooter, formatTurnFooterDetails } from "../src/components/turn-format.js";
import { acpPermissionPresentation, acpToolDiagnosticDetail, acpToolPresentation } from "../src/integrations/acp-content.js";
import { layoutApprovalPanel } from "../src/components/ApprovalPanel.js";
import { isRedundantSystemNotice } from "../src/components/session-transcript.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { VexRouter } from "../src/core/vex/client.js";
import * as pricing from "../src/core/routing/pricing.js";
import * as models from "../src/integrations/models.js";
import * as usage from "../src/integrations/usage.js";
import * as npmVersion from "../src/core/npm-version.js";
import * as skills from "../src/core/system/skills.js";
import * as memoryConfig from "../src/core/memory/config.js";
import * as globalMemory from "../src/core/memory/global.js";
import { FullscreenShell } from "../src/ui/layouts/FullscreenShell.js";
import { CommandMenu } from "../src/components/CommandMenu.js";
import { TranscriptViewport } from "../src/ui/layouts/TranscriptViewport.js";
import { projectTranscript } from "../src/ui/features/transcript-projection.js";

class Terminal extends Writable {
  isTTY = true;
  columns = 120;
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

async function mountApp(options?: { columns?: number; rows?: number; alternateScreen?: boolean }) {
  vi.spyOn(memoryConfig, "loadMemory").mockResolvedValue({ state: "unconfigured" });
  vi.spyOn(globalMemory, "loadGlobalMemory").mockResolvedValue({});
  vi.spyOn(PaceStore.prototype, "loadConfig").mockResolvedValue({ ...structuredClone(DEFAULT_CONFIG), colorScheme: "default", skillFolder: null });
  vi.spyOn(PaceStore.prototype, "listProjects").mockResolvedValue([]);
  vi.spyOn(PaceStore.prototype, "saveChanges").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "start").mockResolvedValue();
  vi.spyOn(VexRouter.prototype, "close").mockResolvedValue();
  vi.spyOn(pricing, "refreshVersionManifest").mockResolvedValue(pricing.currentVersionManifest());
  vi.spyOn(models, "readAvailableModels").mockResolvedValue([
    { agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["low", "medium", "high"] },
    { agent: "claude", backend: "acp", model: "claude-sonnet-4", efforts: ["medium"] },
  ]);
  vi.spyOn(models, "inspectAcp").mockImplementation(async agent => ({
    agent, status: "ready", detail: "", login: `${agent} login`, models: [], modes: [], capabilities: {},
  }));
  vi.spyOn(usage, "readUsageLimits").mockResolvedValue({});
  vi.spyOn(usage, "readInstalledUsage").mockResolvedValue([
    { agent: "codex", limits: { primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: { usedPercent: 40, windowDurationMins: 10080 } } },
  ]);
  vi.spyOn(npmVersion, "latestNpmVersion").mockResolvedValue(undefined);
  vi.spyOn(skills, "configuredSkills").mockResolvedValue([]);

  let state: appState.AppState | undefined;
  const realUseAppState = appState.useAppState;
  vi.spyOn(appState, "useAppState").mockImplementation((...args) => {
    state = realUseAppState(...args);
    return state;
  });

  const stdout = Object.assign(new Terminal(), {
    columns: options?.columns ?? 120,
    rows: options?.rows ?? 30,
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {},
  });
  const instance = render(<App onClear={() => {}} />, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    patchConsole: false,
    alternateScreen: options?.alternateScreen ?? true,
    maxFps: 1000,
  });
  instances.push(instance);
  await vi.waitFor(() => expect(Boolean(state?.session && state?.config && state?.status === "Ready")).toBe(true));
  await instance.waitUntilRenderFlush();
  return { stdout, stdin, instance };
}

it("keeps Conversations visible by default with 1 conversation and preserves chat when typing /", async () => {
  const ui = await mountApp({ columns: 120, rows: 30, alternateScreen: true });
  const initial = stripVTControlCharacters(ui.stdout.writes.join(""));
  expect(initial).toContain("This pace (1)");
  expect(initial).toContain("New conversation");
  expect(initial).toContain("Auto");
  expect(initial).toContain("F1 Help");
  expect(initial).toContain("██████╗   █████╗   ██████╗ ███████╗");

  ui.stdout.writes.length = 0;
  ui.stdin.write("/");
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("◈ Commands"));
  const withMenu = stripVTControlCharacters(ui.stdout.writes.join(""));
  expect(withMenu).toContain("/agents");
  expect(withMenu).toContain("1–8 of 27");
  ui.stdin.write("\x1b[B".repeat(15));
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("▶ /models"));
  ui.stdin.write("\t"); // Tab completes the same selected match.
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("❯ /models"));
  ui.stdin.write("\x03"); // clear the composer and verify Enter's completion path too
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("/");
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\x1b[B".repeat(15));
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("▶ /models"));
  ui.stdin.write("\r");
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("❯ /models"));

  // Full frame verification: FullscreenShell renders both chat history and / command menu together.
  const shellOutput = stripVTControlCharacters(renderToString(
    <FullscreenShell
      width={100}
      height={24}
      project="/project"
      sessionTitle="Feature session"
      vexState="ready"
      lines={[
        { id: 1, role: "you", text: "Visible user question", spaceBefore: false },
        { id: 2, role: "codex", text: "Visible assistant reply", spaceBefore: true },
      ]}
      tick={0}
      outputsExpanded={false}
      transcriptFocused={false}
      transcriptInputActive={false}
      viewportState={{ scrollOffset: 0, follow: true, selectedIndex: 0 }}
      onViewportStateChange={() => {}}
      showChat={true}
      emptyState={<></>}
      menusSlot={<CommandMenu prefix="/" matches={["/plan", "/model"]} descriptions={{ "/plan": "Plan", "/model": "Model" }} args={{}} selectedIndex={0} width={96} maxHeight={7} />}
      workingStatusSlot={null}
      bannerSlot={null}
      composerSlot={<ComposerFrame width={96} shellMode={false}><></></ComposerFrame>}
      bottomOverlaySlot={null}
      bottomChromeRows={11}
      dockMaxHeight={6}
      viewportHeight={9}
      sidebar={{
        dockMode: "bottom",
        dockFocused: false,
        activeDockPanel: "conversations",
        dockTaskIndex: 0,
        dockQueueIndex: 0,
        hasCompactDockOverlay: false,
        showConversations: true,
        conversations: { choices: [{ id: "1", prompt: "Feature session", state: "done" }], selectedIndex: 0, focused: false },
        queuedPrompts: [],
        passive: false,
      }}
    />,
    { columns: 100 },
  ));
  expect(shellOutput).toContain("Visible user question");
  expect(shellOutput).toContain("Visible assistant reply");
  expect(shellOutput).toContain("◈ Commands");
  expect(shellOutput).toContain("/plan");
});

it("updates the status bar model label immediately when manual model selection changes", async () => {
  const autoSession = newSession("/project", "auto");
  const manualSession = newSession("/project", "manual");
  manualSession.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };

  const autoOut = stripVTControlCharacters(renderToString(
    <ComposerFrame width={100} session={autoSession} shellMode={false}><></></ComposerFrame>,
    { columns: 100 },
  ));
  expect(autoOut).toContain("Auto · ○ Context ?");

  const immediateManualOut = stripVTControlCharacters(renderToString(
    <ComposerFrame
      width={100}
      session={autoSession}
      shellMode={false}
      routingOverride={{ routingMode: "manual", route: manualSession.route }}
    ><></></ComposerFrame>,
    { columns: 100 },
  ));
  expect(immediateManualOut).toContain("Codex/Sol 6 High · ○ Context ?");
  expect(immediateManualOut).not.toContain("Manual");

  const ui = await mountApp({ columns: 120, rows: 30, alternateScreen: true });
  ui.stdout.writes.length = 0;
  ui.stdin.write("/manual gpt-6.2-sol high");
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write("\r");
  await vi.waitFor(() => expect(stripVTControlCharacters(ui.stdout.writes.join(""))).toContain("Codex/Sol 6.2 High"));
});

it("keeps Usage above Tasks, Queue and Conversations in the shared dock order", () => {
  expect(availableDockPanels({
    showConversations: true, hasConversationsData: true, tasksCount: 2, queuedCount: 1,
    usageDisplay: { mode: "smart" },
  })).toEqual(["usage", "tasks", "queue", "conversations"]);

  const frame = stripVTControlCharacters(renderToString(
    <FullscreenShell
      width={120} height={30} project="/project" vexState="connected" lines={[]}
      outputsExpanded={false} transcriptFocused={false} transcriptInputActive={false}
      viewportState={{ scrollOffset: 0, follow: true, selectedIndex: 0 }}
      onViewportStateChange={() => {}} onReturnToComposer={() => {}}
      showChat={false} workingStatusSlot={null} bannerSlot={null} composerSlot={null}
      bottomChromeRows={0}
      sidebar={{
        dockMode: "right", showConversations: true, passive: true,
        conversations: { choices: [{ id: "current", prompt: "Conversation last", state: "ready" }], activeId: "current", selectedIndex: 0, focused: false },
        tasksSummary: { title: "Plan Tasks", items: [{ id: "task-1", text: "Implement task", status: "in_progress", completed: false }], doneCount: 0, totalCount: 1 },
        queuedPrompts: ["Queue item"],
        usageProviders: [{ agent: "codex", limits: { primary: { usedPercent: 20, windowDurationMins: 300 } } }],
        usageDisplay: { mode: "smart" },
      }}
    />,
    { columns: 120 },
  ));
  const order = ["Codex Usage", "Plan Tasks", "Queued messages", "Conversations"].map(label => frame.indexOf(label));
  expect(order.every(position => position >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

it("dynamically fits usage bars in available dock height and preserves pinned configuration", () => {
  const readings = [
    {
      agent: "codex" as const,
      limits: {
        windows: [
          { usedPercent: 15, windowDurationMins: 300 },
          { usedPercent: 35, windowDurationMins: 10080 },
        ],
      },
    },
    {
      agent: "agy" as const,
      limits: {
        windows: [
          { usedPercent: 10, windowDurationMins: 300 },
          { usedPercent: 50, windowDurationMins: 10080 },
        ],
      },
    },
  ];
  const veryTight = resolveUsageLayout(readings, { width: 50, height: 5 });
  expect(veryTight.selected.bars.length).toBe(1);
  expect(veryTight.estimatedRows).toBeLessThanOrEqual(5);

  const tight = resolveUsageLayout(readings, { width: 50, height: 7 });
  expect(tight.selected.bars.length).toBe(2);
  expect(tight.estimatedRows).toBeLessThanOrEqual(7);

  const roomy = resolveUsageLayout(readings, { width: 50, height: 12 });
  expect(roomy.selected.bars.length).toBe(4);
  expect(roomy.estimatedRows).toBeLessThanOrEqual(12);

  const manyWindows = [{ agent: "codex" as const, limits: { windows: Array.from({ length: 7 }, (_, index) => ({ usedPercent: 10 + index, windowDurationMins: 60 * (index + 1) })) } }];
  const manyRoomy = resolveUsageLayout(manyWindows, { width: 50, height: 12 });
  expect(manyRoomy.selected.bars.length).toBe(7);
  expect(manyRoomy.estimatedRows).toBe(10);
  expect(resolveUsageLayout(manyWindows, { width: 50, height: 8 }).selected.bars.length).toBe(4);
  expect(resolveUsageLayout(manyWindows, { width: 50, height: 12, display: { mode: "smart", maxBars: 3 } }).selected.bars).toHaveLength(7);

  const pinned = resolveUsageLayout(readings, {
    width: 50,
    height: 12,
    display: { mode: "pinned", pinned: ["agy:default:10080"] },
  });
  expect(pinned.selected.bars.map(bar => `${bar.agent}:${bar.shortLabel}`)).toEqual(["agy:7d"]);

  const renderedTight = stripVTControlCharacters(renderToString(
    <UsageBar providers={readings} width={45} height={6} />,
    { columns: 45 },
  ));
  expect(renderedTight.trimEnd().split("\n").length).toBeLessThanOrEqual(6);
  expect(renderedTight).toContain("╰");
});

it("accounts for spacing between usage windows and provider groups, and ignores legacy maxBars limits", () => {
  const readings = [
    { agent: "codex" as const, limits: { windows: [
      { usedPercent: 10, windowDurationMins: 300 }, { usedPercent: 20, windowDurationMins: 10080 },
    ] } },
    { agent: "agy" as const, limits: { windows: [
      { usedPercent: 30, windowDurationMins: 300 }, { usedPercent: 40, windowDurationMins: 10080 },
    ] } },
  ];
  const rendered = renderToString(<UsageBar providers={readings} width={80} height={14} />, { columns: 80 });
  expect(rendered.split("\n").length).toBeLessThanOrEqual(14);
  expect(rendered.match(/\[(?:5h|7d)\]/g)).toHaveLength(4);

  const ignoredLegacyCap = stripVTControlCharacters(renderToString(<UsageBar providers={readings} width={80} height={20} display={{ mode: "smart", maxBars: 2 }} />, { columns: 80 }));
  expect(ignoredLegacyCap).not.toContain("max 2");
  expect(ignoredLegacyCap.match(/\[(?:5h|7d)\]/g)).toHaveLength(4);

  const pinnedMissing = stripVTControlCharacters(renderToString(
    <UsageBar
      providers={[{ agent: "codex", limits: { windows: [
        { usedPercent: 10, windowDurationMins: 300 }, { usedPercent: 20, windowDurationMins: 10080 },
      ] } }]}
      width={80}
      display={{ mode: "pinned", pinned: ["codex:default:300", "codex:default:999"] }}
    />,
    { columns: 80 },
  ));
  expect(pinnedMissing).toContain("1 pinned window unavailable");

  const pinnedAllPresentWithMissing = resolveUsageLayout(
    [{ agent: "codex", limits: { windows: [{ usedPercent: 10, windowDurationMins: 300 }] } }],
    { width: 80, height: 6, display: { mode: "pinned", pinned: ["codex:default:300", "codex:default:999"] } },
  );
  expect(pinnedAllPresentWithMissing.estimatedRows).toBe(5);

  const loading = stripVTControlCharacters(renderToString(<UsageBar width={60} />, { columns: 60 }));
  expect(loading).toContain("Loading usage");
  expect(loading).not.toContain("Codex Usage");
});

it("never exceeds maxHeight on constrained BottomPanel and prioritizes readable titles over IDs", () => {
  const choices = [
    { id: "abcd1234-9999-0000-1111-222233334444", prompt: "Fix dock clipping on bottom placement", state: "ready" as const },
    { id: "efgh5678-9999-0000-1111-222233334444", prompt: "Audit transcript spacing", state: "done" as const },
  ];
  const bottom = stripVTControlCharacters(renderToString(
    <BottomPanel
      width={60}
      height={20}
      maxHeight={8}
      conversations={{ choices, selectedIndex: 0, focused: false }}
      queuedPrompts={["queued-one"]}
      usageLimits={{ primary: { usedPercent: 30, windowDurationMins: 300 }, secondary: { usedPercent: 60, windowDurationMins: 10080 } }}
    />,
    { columns: 60 },
  ));
  expect(bottom.trimEnd().split("\n").length).toBeLessThanOrEqual(8);
  expect(bottom).toContain("Fix dock clipping on bottom placement");
  expect(bottom).not.toContain("abcd1234");

  const resumeSession = newSession("/repo", "manual");
  resumeSession.id = "deadbeef-1234";
  resumeSession.turns = [{ prompt: "Investigate Ctrl+O rendering", result: "Done", at: "now" }];
  const resume = stripVTControlCharacters(renderToString(
    <ResumeMenu choices={[resumeSession]} selectedIndex={0} />,
    { columns: 70 },
  ));
  expect(resume).toContain("Investigate Ctrl+O rendering");
  expect(resume.indexOf("Investigate Ctrl+O rendering")).toBeLessThan(resume.indexOf("deadbeef"));
});

it("sanitizes raw control sequences on Ctrl+O output expansion and keeps group vs output toggles independent", () => {
  const toolLines: Line[] = Array.from({ length: 7 }, (_, i) => ({
    id: i + 1,
    role: "activity" as const,
    text: i === 6 ? `Ran: echo item ${i + 1}` : `Read src/file${i + 1}.ts`,
    sourceId: `item-${i + 1}`,
    spaceBefore: false,
    activity: {
      category: i === 6 ? "command" : "files",
      toolKind: i === 6 ? "execute" : "read",
      completed: true,
      detail: i === 6 ? "col1\t\u001b[31mred\u001b[0m\rcol2\n+added\n unchanged" : undefined,
    },
  }));
  const groupKey = projectTranscript(toolLines).find(block => block.kind === "activity-group")!.key;

  const outputOnly = stripVTControlCharacters(renderToString(
    <Transcript lines={toolLines} outputsExpanded={true} detailsExpanded={true} width={80} />,
    { columns: 80 },
  ));
  expect(outputOnly).toContain("+2 Actions · Expand");
  expect(outputOnly).toContain("col1  red");
  expect(outputOnly).toContain("col2");
  expect(outputOnly).toContain(" unchanged");
  expect(outputOnly).not.toContain("\t");
  expect(outputOnly).not.toContain("\r");

  const groupOnly = stripVTControlCharacters(renderToString(
    <Transcript lines={toolLines} outputsExpanded={false} detailsExpanded={false} expandedGroupKeys={new Set([groupKey])} width={80} />,
    { columns: 80 },
  ));
  expect(groupOnly).not.toContain("+2 Actions · Expand");
  expect(groupOnly).toContain("file1.ts");
  expect(groupOnly).not.toContain("col1  red");
});

it("truncates command previews with 30-soft/50-hard column word-aware limits and cleans ACP tool presentations", () => {
  expect(truncateCommandPreview("npm run test:integration -- --reporter=verbose")).toBe("npm run test:integration -- --reporter=verbose");
  const preview = truncateCommandPreview("npx vitest run tests/sessions/all transcript-projection.test.ts --reporter=verbose");
  expect(preview.endsWith("…")).toBe(true);
  expect(preview.length).toBeLessThanOrEqual(50);
  expect(preview).toBe("npx vitest run tests/sessions/all…");

  const status = formatCommandStatus("Ran: git status --short --branch --untracked-files=all --ignored");
  expect(status).toBe("Ran(git status --short --branch --untracked-files=all…)");
  const formatted = formatCommandActivity("Ran: git status --short --branch --untracked-files=all --ignored");
  expect(formatted.title).toContain("git status --short --branch --untracked-files=all --ignored");

  const presentation = acpToolPresentation({
    toolCallId: "cmd-1",
    kind: "execute",
    title: "Run tests",
    rawInput: { command: "npm run test:unit --watch=false" },
    rawOutput: { stdout: "all 10 tests passed\n", exitCode: 0 },
    content: [{ type: "content", content: { type: "text", text: "all 10 tests passed\n" } }],
  });
  expect(presentation).toContain("Command: npm run test:unit --watch=false");
  expect(presentation).toContain("all 10 tests passed");
  expect(presentation).not.toContain("Input: {");
  expect(presentation).not.toContain("Output: {");
  expect(presentation.match(/all 10 tests passed/g)).toHaveLength(1);

  const diag = acpToolDiagnosticDetail({
    toolCallId: "cmd-1",
    kind: "execute",
    rawInput: { command: "npm run test:unit --watch=false" },
    rawOutput: { stdout: "all 10 tests passed\n", exitCode: 0 },
  });
  expect(diag).toContain("Input:\n{");
  expect(diag).toContain("Output:\n{");
});

it("keeps ACP permission arguments inspectable, redacted, and separate from compact transcript summaries", () => {
  const codex = acpPermissionPresentation({
    toolCallId: "codex-command", kind: "execute", title: "Run build", name: "shell",
    rawInput: { command: "npm run build", api_key: "private-value" },
  } as never);
  expect(codex).toContain('"command": "npm run build"');
  expect(codex).toContain('"api_key": "[redacted]"');
  expect(codex).not.toContain("private-value");

  const agy = acpPermissionPresentation({
    toolCallId: "agy-command", kind: "execute", title: "Run AGY command",
    rawInput: { CommandLine: "git status --short" },
  } as never);
  expect(agy).toContain('"CommandLine": "git status --short"');
  expect(agy).toContain("Command: git status --short");

  const generic = acpPermissionPresentation({
    toolCallId: "generic", kind: "other", title: "Write file",
    rawInput: { path: "/tmp/output.txt", contents: "Bearer abcdefghijklmnop" },
  } as never);
  expect(generic).toContain('"path": "/tmp/output.txt"');
  expect(generic).toContain("Bearer [redacted]");

  const ordinary = acpToolPresentation({
    toolCallId: "summary", kind: "execute", title: "Run build", rawInput: { command: "npm run build" },
  } as never);
  expect(ordinary).not.toContain('"command"');

  const approval = {
    kind: "approval", command: "Run AGY command", cwd: "/tmp/project", toolCall: {},
    reason: ["Arguments:", ...Array.from({ length: 10 }, (_, index) => `  \"option-${index}\": \"value-${index}\"`)].join("\n"),
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
  } as never;
  const firstPage = layoutApprovalPanel(approval, 36, 8);
  expect(firstPage.renderedRows).toBeLessThanOrEqual(8);
  expect(firstPage.detailMaxOffset).toBeGreaterThan(0);
  expect(firstPage.detailLines.join("\n")).toContain("Operation:");
  expect(firstPage.optionRows.join("\n")).toContain("Allow once");
  const pages = Array.from({ length: firstPage.detailMaxOffset + 1 }, (_, offset) => layoutApprovalPanel(approval, 36, 8, offset).detailLines.join("\n")).join("\n");
  expect(pages).toContain("value-9");
});

it("keeps every native approval choice inspectable when the terminal cannot show them all", () => {
  const approval = {
    kind: "approval", command: "Run operation", cwd: "/tmp/project", toolCall: {},
    options: Array.from({ length: 12 }, (_, index) => ({
      optionId: `choice-${index + 1}`, name: `Distinct choice ${index + 1}`, kind: `policy_${index + 1}`,
    })),
  } as never;
  const firstPage = layoutApprovalPanel(approval, 24, 8);
  const pages = Array.from({ length: firstPage.detailMaxOffset + 1 }, (_, offset) =>
    layoutApprovalPanel(approval, 24, 8, offset).detailLines.join("\n"),
  ).join("\n");
  expect(pages).toContain("10 Distinct choice");
  expect(pages).toContain("policy_10");
  expect(pages).toContain("12 Distinct choice");
  expect(pages).toContain("policy_12");
});

it("filters only structured routine ACP routing notices and preserves informational notices", () => {
  expect(isRedundantSystemNotice("[info] Routing", "notice", "info", "routing")).toBe(true);
  expect(isRedundantSystemNotice("[info] Informational ACP notice", "notice", "info")).toBe(false);
  expect(isRedundantSystemNotice("[debug] Routine diagnostic", "notice", "debug")).toBe(false);
  expect(isRedundantSystemNotice("[warning] Routing", "notice", "warning", "routing")).toBe(false);
});

it("adds spacing between user and agent messages, simplifies turn metadata, filters routine notices, and scrolls HeaderLogo without nav hints", () => {
  const session = newSession("/project", "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "medium" };
  session.turns = [{
    prompt: "Inspect layout",
    result: "Updated Footer layout.",
    at: "now",
    route: session.route,
    routeNote: "Selected by Vex",
    durationMs: 1400,
    usage: { input_tokens: 1200, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 300 },
    systemMessages: [
      "Vex routed to Codex/Sol 6 Medium.",
      "Plan saved: /tmp/plan.md",
      "Warning: disk space is low.",
    ],
  }, {
    prompt: "Follow-up",
    result: "Done.",
    at: "later",
    route: session.route,
    durationMs: 500,
    usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 50 },
    publicTranscript: [
      { id: "sys-info", kind: "system", attemptId: "a1", text: "Routine debug status", severity: "info", intent: "notice", createdAt: "later" },
      { id: "sys-routing", kind: "system", attemptId: "a1", text: "[info] Routing", severity: "info", intent: "notice", noticeType: "routing", createdAt: "later" },
      { id: "sys-warn", kind: "system", attemptId: "a1", text: "Rate limit nearing threshold", severity: "warning", createdAt: "later" },
      { id: "msg-done", kind: "message", attemptId: "a1", text: "Done.", createdAt: "later" },
    ],
  }];
  const { lines } = linesFromSession(session, 1, x => x);
  const agentFirst = lines.find(line => line.role === "codex" && line.text.includes("Updated Footer"))!;
  expect(agentFirst.spaceBefore).toBe(true);
  const meta = lines.find(line => line.role === "meta" && line.text.includes("1.5k tokens"))!;
  expect(meta.text).toBe("Codex/Sol 6 Medium · 1.4s · 1.5k tokens");
  expect(meta.detail).toContain("Route:");
  expect(lines.some(line => line.text.includes("Vex routed to"))).toBe(false);
  expect(lines.some(line => line.text.includes("Plan saved:"))).toBe(false);
  expect(lines.some(line => line.text.includes("Routine debug status"))).toBe(true);
  expect(lines.some(line => line.text.includes("[info] Routing"))).toBe(false);
  expect(lines.some(line => line.text.includes("Warning: disk space is low."))).toBe(true);
  expect(lines.some(line => line.text.includes("Rate limit nearing threshold"))).toBe(true);

  const footer = formatTurnFooter(session.route, "Selected by Vex", session.turns[0]!.usage, 1400);
  expect(footer).toBe("Codex/Sol 6 Medium · 1.4s · 1.5k tokens");
  expect(formatTurnFooterDetails(session.route, "Selected by Vex", session.turns[0]!.usage)).toContain("Cache:");

  const topViewport = stripVTControlCharacters(renderToString(
    <TranscriptViewport
      lines={lines}
      width={80}
      height={24}
      outputsExpanded={false}
      focused={false}
      inputActive={false}
      state={{ scrollOffset: 0, follow: false, selectedIndex: 0 }}
      expandedGroupKeys={new Set()}
      emptyState={<></>}
    />,
    { columns: 80 },
  ));
  expect(topViewport.match(/██████╗ {3}█████╗ {3}██████╗ ███████╗/g)).toHaveLength(1);
  expect(topViewport).not.toContain("Live · PgUp");
  expect(topViewport).not.toContain("PgUp Scroll");

  const scrolledViewport = stripVTControlCharacters(renderToString(
    <TranscriptViewport
      lines={lines}
      width={80}
      height={8}
      outputsExpanded={false}
      focused={false}
      inputActive={false}
      state={{ scrollOffset: 10, follow: true, selectedIndex: 0 }}
      expandedGroupKeys={new Set()}
      emptyState={<></>}
    />,
    { columns: 80 },
  ));
  expect(scrolledViewport).not.toContain("██████╗   █████╗   ██████╗ ███████╗");
});
