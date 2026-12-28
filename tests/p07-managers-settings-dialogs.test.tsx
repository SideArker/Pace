import React from "react";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render, renderToString } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, parseConfig } from "../src/shared/config.js";
import type { Config } from "../src/shared/types.js";
import { ManagerShell, ManagerList, computeManagerShellLayout } from "../src/ui/layouts/ManagerShell.js";
import { ConfirmDialog } from "../src/ui/primitives/ConfirmDialog.js";
import { defaultNoticeDurationMs, TransientNoticeBar } from "../src/ui/features/TransientNoticeBar.js";
import { ApprovalPanel, safeDefaultApprovalOptionIndex } from "../src/components/ApprovalPanel.js";
import { SettingsManager, SETTINGS_CATEGORIES } from "../src/components/SettingsManager.js";
import { ModelsManager } from "../src/components/ModelsManager.js";
import { isAnyOverlayOpen, isFullscreenManagerActive } from "../src/components/app/overlay-state.js";
import {
  detectOsNotificationSupport,
  formatAttentionNotification,
  formatCompletionNotification,
  sendOsNotification,
  shouldSendOsNotification,
} from "../src/integrations/os-notify.js";

class Output extends Writable {
  isTTY = true;
  columns = 110;
  rows = 30;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: ReturnType<typeof render>[] = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
});

function createInteractive(element: React.ReactElement, width = 110, height = 30) {
  const stdout = Object.assign(new Output(), { columns: width, rows: height });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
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
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 15));
    await instance.waitUntilRenderFlush();
  };
  return {
    instance,
    frame: () => stripVTControlCharacters(stdout.writes.join("")),
    clearFrame: () => { stdout.writes.length = 0; },
    async send(seq: string) {
      stdin.write(seq);
      if (seq === "\x1b") await new Promise(resolve => setTimeout(resolve, 50));
      await settle();
    },
    settle,
  };
}

describe("ManagerShell & ConfirmDialog", () => {
  it("switches cleanly between split layout and single-pane fallback at 78 columns", () => {
    expect(computeManagerShellLayout(100, 30).split).toBe(true);
    expect(computeManagerShellLayout(60, 20).split).toBe(false);

    const wide = stripVTControlCharacters(renderToString(
      <ManagerShell
        title="Settings"
        breadcrumb="Demo"
        width={100}
        height={20}
        nav={<ManagerList items={[{ id: "a", label: "Alpha" }]} selectedIndex={0} width={24} maxRows={10} />}
        detail={<></>}
        footer="Esc Back"
      />,
      { columns: 100 },
    ));
    expect(wide).toContain("│");
    expect(wide).toContain("Settings");
    expect(wide).toContain("Alpha");

    const narrow = stripVTControlCharacters(renderToString(
      <ManagerShell
        title="Settings"
        width={50}
        height={16}
        pane="detail"
        nav={<ManagerList items={[{ id: "a", label: "AlphaNavOnly" }]} selectedIndex={0} width={48} maxRows={10} />}
        detail={<ManagerList items={[{ id: "d", label: "DetailOnly" }]} selectedIndex={0} width={48} maxRows={10} />}
        footer="Esc Back"
      />,
      { columns: 50 },
    ));
    expect(narrow).toContain("DetailOnly");
    expect(narrow).not.toContain("AlphaNavOnly");
  });

  it("defaults ConfirmDialog safely to Cancel and confirms only on explicit selection", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const ui = createInteractive(
      <ConfirmDialog
        title="Discard changes?"
        message="Unsaved edits will be lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        width={60}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
      80,
      20,
    );
    await ui.settle();
    await ui.send("\r");
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();

    await ui.send("\x1b[C");
    await ui.send("\r");
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

describe("config schema v2 extensions", () => {
  it("accepts legacy schemaVersion 2 configs and validates notifications/transcript", () => {
    const legacy = parseConfig(structuredClone(DEFAULT_CONFIG));
    expect(legacy.schemaVersion).toBe(2);
    expect(legacy.notifications).toBeUndefined();

    const extended = parseConfig({
      ...structuredClone(DEFAULT_CONFIG),
      notifications: { mode: "background", notifyOnFailure: true, notifyOnAttention: false },
      transcript: { expandOutputs: true },
    });
    expect(extended.notifications).toEqual({ mode: "background", notifyOnFailure: true, notifyOnAttention: false });
    expect(extended.transcript).toEqual({ expandOutputs: true });

    expect(() => parseConfig({ ...DEFAULT_CONFIG, notifications: { mode: "invalid" } })).toThrow(/notifications\.mode/);
    expect(() => parseConfig({ ...DEFAULT_CONFIG, transcript: { expandOutputs: "yes" } })).toThrow(/expandOutputs/);
  });
});

describe("os-notify service", () => {
  it("suppresses SSH/headless delivery and dispatches privacy-safe argv calls when supported", async () => {
    expect(detectOsNotificationSupport({
      platform: "linux",
      env: { DISPLAY: ":0", SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" },
      commandExists: () => true,
    }).supported).toBe(false);

    expect(detectOsNotificationSupport({
      platform: "linux",
      env: {},
      commandExists: () => true,
    }).supported).toBe(false);

    const exec = vi.fn(async () => {});
    const res = await sendOsNotification(
      formatCompletionNotification({
        dedupeKey: "k1",
        kind: "turn",
        sessionId: "s1",
        title: "Secret prompt /home/user/.env Bearer tok123",
        outcome: "success",
        background: true,
        at: new Date().toISOString(),
      }),
      {
        platform: "linux",
        env: { DISPLAY: ":1" },
        commandExists: name => name === "notify-send",
        exec,
      },
    );
    expect(res).toEqual({ ok: true, backend: "notify-send" });
    expect(exec).toHaveBeenCalledWith(
      "notify-send",
      ["--app-name=Pace", "--urgency=low", "--", "Pace", "Turn completed."],
      expect.objectContaining({ timeout: 3000 }),
    );

    const attention = formatAttentionNotification("approval");
    expect(attention.body).not.toContain("/");
    expect(attention.title).toBe("Pace");

    const failing = await sendOsNotification(attention, {
      platform: "darwin",
      env: {},
      commandExists: name => name === "osascript",
      exec: vi.fn(async () => { throw new Error("not permitted"); }),
    });
    expect(failing).toEqual({ ok: false, backend: "osascript", reason: "not permitted" });
  });

  it("gates delivery properly for off, background, always, failure, and attention toggles", () => {
    expect(shouldSendOsNotification(undefined, "completion", { outcome: "success", background: true })).toBe(false);
    expect(shouldSendOsNotification({ mode: "off" }, "completion", { outcome: "success", background: true })).toBe(false);
    expect(shouldSendOsNotification({ mode: "background" }, "completion", { outcome: "success", background: false })).toBe(false);
    expect(shouldSendOsNotification({ mode: "background" }, "completion", { outcome: "success", background: true })).toBe(true);
    expect(shouldSendOsNotification({ mode: "always", notifyOnFailure: false }, "completion", { outcome: "failure", background: false })).toBe(false);
    expect(shouldSendOsNotification({ mode: "always", notifyOnAttention: false }, "attention", { background: true })).toBe(false);
    expect(shouldSendOsNotification({ mode: "always", notifyOnAttention: true }, "attention", { background: true })).toBe(true);
  });
});

describe("ApprovalPanel safe default selection", () => {
  it("never preselects an allow_* option and defaults to reject_* when present", () => {
    expect(safeDefaultApprovalOptionIndex([
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "deny", name: "Reject", kind: "reject_once" },
    ])).toBe(2);

    expect(safeDefaultApprovalOptionIndex([
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    ])).toBe(-1);

    const rendered = stripVTControlCharacters(renderToString(
      <ApprovalPanel
        approval={{
          kind: "approval",
          id: "a1",
          command: "npm test",
          cwd: "/project",
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Reject", kind: "reject_once" },
          ],
          respond: () => {},
        }}
        width={72}
        maxHeight={14}
      />,
      { columns: 76 },
    ));
    expect(rendered).toContain("×");
    expect(rendered).toContain("› 2 Reject");
    expect(rendered).not.toContain("› 1 Allow once");
  });
});

describe("SettingsManager & ModelsManager", () => {
  const baseConfig: Config = {
    ...structuredClone(DEFAULT_CONFIG),
    colorScheme: "default",
    uiMode: "fullscreen",
    dockMode: "auto",
  };

  it("lists all 11 categories, filters via /, saves drafts with Ctrl+S, guards unsaved Esc, and tests notifications", async () => {
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();
    const sendTestNotification = vi.fn(async () => ({ ok: true, backend: "notify-send" as const }));
    const ui = createInteractive(
      <SettingsManager
        config={baseConfig}
        project="/project"
        baseDir="/store"
        activeAgent="agy"
        width={110}
        height={30}
        onSave={onSave}
        onClose={onClose}
        services={{
          detectNotifications: () => ({ supported: true, backend: "notify-send" }),
          sendTestNotification,
          loadMemorySummary: async () => "Project: ready · Global disabled",
          loadMcpSummary: async () => "2 servers (1 enabled)",
        }}
      />,
      110,
      30,
    );
    await ui.settle();
    const first = ui.frame();
    expect(SETTINGS_CATEGORIES).toHaveLength(11);
    for (const cat of ["Appearance", "Layout", "Transcript", "Usage", "Notifications"]) {
      expect(first).toContain(cat);
    }
    expect(first).toContain("Live preview · default");

    // Search for "rules" and verify honest AGY copy
    await ui.send("/");
    await ui.send("rules");
    await ui.send("\r");
    await vi.waitFor(() => expect(ui.frame()).toContain("manages its own rules"));

    // Clear filter and jump to Notifications via search
    await ui.send("\x1b");
    await ui.send("/");
    await ui.send("notif");
    await ui.send("\r");
    await ui.send("\t"); // Focus detail rows
    await ui.send("\r"); // Cycle mode: off -> background
    expect(ui.frame()).toContain("Unsaved changes");
    await ui.send("\x13"); // Ctrl+S save
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      notifications: expect.objectContaining({ mode: "background" }),
    })));
    await vi.waitFor(() => expect(ui.frame()).toContain("Settings saved."));

    // Move to Send test notification row (index 4: mode, failure, attention, backend, test)
    await ui.send("\x1b[B");
    await ui.send("\x1b[B");
    await ui.send("\x1b[B");
    await ui.send("\x1b[B");
    await ui.send("\r");
    await vi.waitFor(() => expect(sendTestNotification).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(ui.frame()).toContain("Sent via notify-send"));

    // Make dirty and verify Esc prompts ConfirmDialog instead of silently losing edits
    await ui.send("\x1b[A");
    await ui.send("\x1b[A");
    await ui.send("\x1b[A");
    await ui.send("\x1b[A");
    await ui.send("\r");
    await ui.send("\x1b"); // Clear filter first
    await ui.send("\x1b"); // Now prompts discard confirmation
    await vi.waitFor(() => expect(ui.frame()).toContain("Discard unsaved settings?"));
    expect(onClose).not.toHaveBeenCalled();
    await ui.send("\r"); // Default button: Keep editing
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders ModelsManager on ManagerShell and toggles model enabled state", async () => {
    const onToggleModel = vi.fn();
    const ui = createInteractive(
      <ModelsManager
        config={baseConfig}
        models={baseConfig.models.map(m => `${m.agent}/${m.backend}/${m.model}`)}
        width={100}
        height={24}
        onToggleModel={onToggleModel}
        onToggleEffort={() => {}}
        onSelectManualRoute={() => {}}
        onClose={() => {}}
      />,
      100,
      24,
    );
    await ui.settle();
    expect(ui.frame()).toContain("Models & Routing");
    expect(ui.frame()).toContain("Routing overview");
    await ui.send("\x1b[B");
    await ui.send(" ");
    expect(onToggleModel).toHaveBeenCalledOnce();
  });
});

describe("TransientNoticeBar & overlay-state", () => {
  it("keeps durations in 2–4s and displays coalesce count, queue count, and persistent dismiss cue", () => {
    expect(defaultNoticeDurationMs("info")).toBeGreaterThanOrEqual(2000);
    expect(defaultNoticeDurationMs("info")).toBeLessThanOrEqual(4000);
    expect(defaultNoticeDurationMs("warning")).toBeLessThanOrEqual(4000);

    const rendered = stripVTControlCharacters(renderToString(
      <TransientNoticeBar
        notice={{ id: 1, severity: "error", text: "Disk full", count: 3, persistent: true }}
        queueCount={2}
        width={80}
      />,
      { columns: 80 },
    ));
    expect(rendered).toContain("Disk full (×3)");
    expect(rendered).toContain("+2");
    expect(rendered).toContain("Alt+N dismiss");
  });

  it("treats settingsOpen, modelsOpen, and agentsOpen consistently without an active session", () => {
    const base = {
      helpOpen: false,
      inlineDetailsOpen: false,
      settingsOpen: false,
      modelsOpen: false,
      themeOpen: false,
      agentsOpen: true,
      diffOpen: false,
      mcpOpen: false,
      memoryOpen: false,
      rulesOpen: false,
      hasSession: false,
    };
    expect(isAnyOverlayOpen(base)).toBe(true);
    expect(isFullscreenManagerActive(base)).toBe(true);
    expect(isFullscreenManagerActive({ ...base, agentsOpen: false, settingsOpen: true })).toBe(true);
    expect(isFullscreenManagerActive({ ...base, agentsOpen: false, modelsOpen: true })).toBe(true);
    expect(isFullscreenManagerActive({ ...base, agentsOpen: false, mcpOpen: true })).toBe(false);
  });
});
