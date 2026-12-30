import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render, renderToString } from "ink";
import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerFrame } from "../src/components/ComposerFrame.js";
import { ContextInspector } from "../src/ui/features/ContextInspector.js";
import { ShortcutHelpModal } from "../src/ui/features/ShortcutHelpModal.js";
import { TasksDockCard } from "../src/ui/features/TasksDockCard.js";
import { UsageMenu } from "../src/components/UsageMenu.js";
import { SettingsManager } from "../src/components/SettingsManager.js";
import { availableDockPanels } from "../src/components/BottomPanel.js";
import { contextKey } from "../src/core/context.js";
import { detectKeybindingConflicts } from "../src/ui/input/index.js";
import { newSession } from "../src/core/sessions.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { PACE_VERSION } from "../src/shared/version.js";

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

const instances: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
});

it("keeps keybindings conflict-free after adding context.inspect", () => {
  expect(detectKeybindingConflicts()).toEqual([]);
});

it("distinguishes unknown context occupancy from measured values in ContextInspector", () => {
  const session = newSession("/tmp/demo", "manual");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" };
  const unknown = stripVTControlCharacters(renderToString(
    <ContextInspector session={session} width={72} onClose={() => {}} />,
    { columns: 80 },
  ));
  expect(unknown).toContain("Unknown");
  expect(unknown).toContain("Not reported for this thread/model");
  expect(unknown).toContain("account quota is in Usage");

  session.threadId = "thr-123456";
  session.contextByThread = {
    [contextKey(session.route, "thr-123456")]: {
      tokens: 42000,
      windowTokens: 200000,
      model: "gpt-6.2-sol",
    },
  };
  const measured = stripVTControlCharacters(renderToString(
    <ContextInspector session={session} width={72} onClose={() => {}} onCompact={() => {}} />,
    { columns: 80 },
  ));
  expect(measured).toContain("21%");
  expect(measured).toContain("42,000 / 200,000 tokens");
  expect(measured).toContain("Compact");
});

it("triggers compact and close via keyboard in ContextInspector", async () => {
  const session = newSession("/tmp/demo", "manual");
  session.threadId = "thr-1";
  const onClose = vi.fn();
  const onCompact = vi.fn();
  const stdout = new Output();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(
    <ContextInspector session={session} width={72} onClose={onClose} onCompact={onCompact} />,
    { stdin, stdout, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, exitOnCtrlC: false, interactive: true },
  );
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  stdin.write("c");
  await instance.waitUntilRenderFlush();
  expect(onClose).toHaveBeenCalledOnce();
  expect(onCompact).toHaveBeenCalledOnce();
});

it("shows separate Quota and Accounting views inside UsageMenu", () => {
  const session = newSession("/tmp/demo", "manual");
  session.attempts = [{
    id: "a1",
    role: "main",
    stage: "final",
    route: { agent: "codex", backend: "acp", model: "gpt-6.2-sol" },
    status: "succeeded",
    startedAt: "2026-12-29T10:00:00.000Z",
    finishedAt: "2026-12-29T10:00:02.000Z",
    usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 150, reasoning_output_tokens: 0 },
  }];
  const output = stripVTControlCharacters(renderToString(
    <UsageMenu session={session} tab="accounting" selectedIndex={0} width={80} maxVisible={10} />,
    { columns: 80 },
  ));
  expect(output).toContain("[Accounting]");
  expect(output).toContain("API list-price estimates only");
  expect(output).toContain("Attempts: 1");
  expect(output).toContain("1000 in (200 cached");
});

it("shows TasksDockCard only when plan items or active tasks exist", () => {
  expect(availableDockPanels({ showConversations: false, hasConversationsData: false, tasksCount: 0, activeTasksCount: 0, queuedCount: 0, usageDisplay: { mode: "off" } })).toEqual([]);
  expect(availableDockPanels({ showConversations: false, hasConversationsData: false, tasksCount: 0, activeTasksCount: 2, queuedCount: 0, usageDisplay: { mode: "off" } })).toEqual(["tasks"]);
  const activeOnly = stripVTControlCharacters(renderToString(
    <TasksDockCard activeCounts={{ shells: 1, acpTools: 1, subagents: 0, total: 2 }} width={40} />,
    { columns: 40 },
  ));
  expect(activeOnly).toContain("Active tasks");
  expect(activeOnly).toContain("1 shell · 1 ACP");
  expect(activeOnly).not.toContain("F6");
  expect(activeOnly).not.toContain("/tasks");
});

it("searches both slash commands and keyboard shortcuts in ShortcutHelpModal", async () => {
  const stdout = new Output();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(
    <ShortcutHelpModal
      width={80}
      height={24}
      commands={[
        { command: "/plan", args: "[view]", description: "Start planning mode", source: "pace" },
        { command: "/agent-review", description: "Native ACP review", source: "acp" },
      ]}
      onClose={() => {}}
    />,
    { stdin, stdout, stderr: new PassThrough(), patchConsole: false, alternateScreen: false, exitOnCtrlC: false, interactive: true },
  );
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  const initial = stripVTControlCharacters(stdout.writes.join(""));
  expect(initial).toContain("Commands & Shortcuts");
  expect(initial).toContain(`Pace ${PACE_VERSION}`);
  expect(initial).toContain("/plan");
  stdout.writes.length = 0;
  stdin.write("agent-review");
  await instance.waitUntilRenderFlush();
  const filtered = stripVTControlCharacters(stdout.writes.join(""));
  expect(filtered).toContain("/agent-review");
  expect(filtered).not.toContain("/plan");
});

it("renders Diagnostics & About inside SettingsManager with version, setup state, and redacted diagnostics", () => {
  const session = newSession("/tmp/demo", "manual");
  const output = stripVTControlCharacters(renderToString(
    <SettingsManager
      config={{ ...DEFAULT_CONFIG, setupVersion: 1 }}
      project="/tmp/demo"
      baseDir="/tmp/pace"
      session={session}
      initialCategory="diagnostics"
      width={100}
      height={26}
      onSave={async () => {}}
      onClose={() => {}}
      services={{
        loadMemorySummary: async () => "Disabled",
        loadMcpSummary: async () => "0 servers",
      }}
    />,
    { columns: 100 },
  ));
  expect(output).toContain("Diagnostics & About");
  expect(output).toContain(PACE_VERSION);
  expect(output).toContain("v1 / v1");
  expect(output).toContain("Open conversation artifacts folder");
  expect(output).toContain("redacted ACP diagnostics");
});

it("shows live context percentage and unknown marker in compact ComposerFrame", () => {
  const session = newSession("/tmp/demo", "manual");
  session.threadId = "thr-1";
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const unknown = stripVTControlCharacters(renderToString(
    <ComposerFrame width={80} session={session} shellMode={false} compact>
      <></>
    </ComposerFrame>,
    { columns: 80 },
  ));
  expect(unknown).toContain("○ Context ?");
  expect(unknown).not.toContain("Context 0%");

  session.contextByThread = { [contextKey(session.route, "thr-1")]: { tokens: 5, windowTokens: 100, model: "gpt-6-sol" } };
  const measured = stripVTControlCharacters(renderToString(
    <ComposerFrame width={80} session={session} shellMode={false} compact>
      <></>
    </ComposerFrame>,
    { columns: 80 },
  ));
  expect(measured).toContain("◔ Context 5%");
});
