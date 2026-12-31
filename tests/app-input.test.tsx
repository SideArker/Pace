import React from "react";
import { PassThrough, Writable } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";
import { render, Text } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppInput } from "../src/components/useAppInput.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { newSession } from "../src/core/sessions.js";

type Input = (value: string, key: Partial<Record<string, boolean>>) => void;
let inputHandler: Input | undefined;
vi.mock("ink", async importOriginal => {
  const ink = await importOriginal<typeof import("ink")>();
  return { ...ink, useInput: (handler: Input) => { inputHandler = handler; } };
});

class Output extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
}

type Options = Parameters<typeof useAppInput>[0];
function fixture(overrides: Partial<Options> = {}) {
  const session = newSession(process.cwd(), "manual");
  const second = newSession(process.cwd(), "manual");
  const queue = new PromptQueue();
  const events = {
    interrupt: vi.fn(), cancelRetry: vi.fn(), activateSession: vi.fn(async () => {}), focusPicker: vi.fn(() => true),
    redrawTranscript: vi.fn(), toggleModel: vi.fn(), toggleEffort: vi.fn(),
    selectApprovalMenuItem: vi.fn(async () => {}), add: vi.fn(), renderSessionTurns: vi.fn(),
    selectManualRoute: vi.fn(async () => {}), setManualMenu: vi.fn(),
    setPickerFocused: vi.fn(), setPickerIndex: vi.fn(), setOutputsExpanded: vi.fn(),
    setApprovalMenu: vi.fn(), setApprovalMenuStep: vi.fn(), setModelMenu: vi.fn(), setMenuIndex: vi.fn(),
    setMenuModel: vi.fn(), setResumeMenu: vi.fn(), setConvoMenu: vi.fn(),
    setSession: vi.fn(), setDraft: vi.fn(), setHistory: vi.fn(),
    setQueueMenu: vi.fn(), setQueueVersion: vi.fn(),
    setPickerSearch: vi.fn(), setEditingQueueItem: vi.fn(),
    setApprovalDetailsOffset: vi.fn(),
    setDockPanel: vi.fn(), setDockTaskIndex: vi.fn(), setDockQueueIndex: vi.fn(),
    setCompactDockOpen: vi.fn(), onOpenQueueFromDock: vi.fn(), onOpenUsageFromDock: vi.fn(),
  };
  const options = {
    ...events, pickerFocused: false, pickerIndex: 0, openSessions: [session, second],
    approval: undefined, question: undefined,
    pendingApprovals: { current: new Map() }, activeSessionId: { current: session.id },
    jobs: { current: new Map() },
    outputsExpanded: false, modelMenu: undefined, approvalMenu: false, approvalMenuStep: "global",
    approvalMenuItems: [
      { key: "request-approval", label: "Request Approval" },
      { key: "limited", label: "Limited" },
      { key: "full-access", label: "Full Access" },
    ], manualMenu: false,
    manualRoutes: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" }, { agent: "codex", backend: "acp", model: "gpt-6-luna", effort: "low" }],
    menuModels: ["first", "second", "third"], menuEfforts: ["medium", "ultra"], menuIndex: 0,
    resumeMenu: false, resumeChoices: [session, second], missingProjectPaths: [],
    convoMenu: false, session, store: { saveChanges: vi.fn(async () => {}), withIdleSession: async (source: unknown, work: (value: unknown) => unknown) => work(structuredClone(source)) },
    queueMenu: false, promptQueue: { current: queue },
    ...overrides,
  } as unknown as Options;
  return { options, events, session, second, queue };
}

const instances: Array<ReturnType<typeof render>> = [];
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  inputHandler = undefined;
  vi.useRealTimers();
});

async function mount(options: Options) {
  function Hook() { return <Text>{useAppInput(options) ? "Cancel armed" : "Ready"}</Text>; }
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (value: boolean) => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const instance = render(<Hook />, {
    stdin: stdin as unknown as ReadStream,
    stdout: new Output() as unknown as WriteStream,
    stderr: new PassThrough() as unknown as WriteStream,
    patchConsole: false, alternateScreen: false,
  });
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  return {
    instance,
    async key(value = "", flags: Partial<Record<string, boolean>> = {}) {
      expect(inputHandler).toBeTypeOf("function");
      inputHandler!(value, flags);
      await instance.waitUntilRenderFlush();
    },
  };
}

describe("application keyboard input", () => {
  it("leaves modal keyboard input to the active panel", async () => {
    const { options, events } = fixture({ modalOpen: true });
    const ui = await mount(options);
    await ui.key("c", { ctrl: true });
    await ui.key("", { escape: true });
    await ui.key("p", { ctrl: true });
    expect(events.interrupt).not.toHaveBeenCalled();
    expect(events.cancelRetry).not.toHaveBeenCalled();
    expect(events.setDraft).not.toHaveBeenCalled();
  });
  it("closes the conversation picker with Escape, Tab, or Up at its first row", async () => {
    for (const key of [{ escape: true }, { tab: true }, { upArrow: true }]) {
      const { options, events } = fixture({ pickerFocused: true });
      const ui = await mount(options);
      await ui.key("", key);
      expect(events.setPickerFocused).toHaveBeenCalledWith(false);
      ui.instance.unmount();
    }
  });

  it("moves through the picker and wraps at the last conversation", async () => {
    const { options, events } = fixture({ pickerFocused: true, pickerIndex: 1 });
    const ui = await mount(options);
    await ui.key("", { downArrow: true });
    expect(events.setPickerIndex).toHaveBeenNthCalledWith(1, 0);
    await ui.key("", { upArrow: true });
    expect(events.setPickerIndex).toHaveBeenNthCalledWith(2, 0);
  });

  it("activates another picked conversation and ignores the current one", async () => {
    const { options, events, second } = fixture({ pickerFocused: true, pickerIndex: 1 });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.activateSession).toHaveBeenCalledWith(second);
    expect(events.setPickerFocused).toHaveBeenCalledWith(false);
    const current = fixture({ pickerFocused: true });
    const currentUi = await mount(current.options);
    await currentUi.key("", { return: true });
    expect(current.events.activateSession).not.toHaveBeenCalled();
  });

  it("searches and selects from the same conversation projection that the picker renders", async () => {
    const harness = fixture();
    const { options, events, second } = harness;
    Object.assign(options, {
      pickerFocused: true,
      pickerSearch: "background approval",
      pickerChoices: [{
        id: second.id, title: "Project conversation", prompt: "Different historical prompt", projectPath: second.projectPath,
        sectionTitle: "Needs attention · background approval", state: "approval", updatedAt: second.updatedAt,
      }],
    });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.activateSession).toHaveBeenCalledWith(second);
  });

  it("sends approval keys to the pending request for the active conversation", async () => {
    const { options, session } = fixture();
    const respond = vi.fn();
    options.approval = { kind: "approval" } as Options["approval"];
    options.pendingApprovals.current.set(session.id, { respond } as never);
    const ui = await mount(options);
    await ui.key("Y");
    await ui.key("n");
    expect(respond.mock.calls.map(call => call[0])).toEqual(["accept", "decline"]);
  });

  it.each(["10", "12"])("selects native approval option %s with a multi-digit number", async number => {
    const { options, session } = fixture();
    const respond = vi.fn();
    const request = {
      kind: "approval", id: "many-options",
      options: Array.from({ length: 12 }, (_, index) => ({
        optionId: `option-${index + 1}`, name: `Choice ${index + 1}`, kind: `mode_${index + 1}`,
      })),
      respond,
    } as Options["approval"];
    options.approval = request;
    options.pendingApprovals.current.set(session.id, request as never);
    const ui = await mount(options);
    await ui.key(number[0]!);
    await ui.key(number[1]!);
    expect(respond).not.toHaveBeenCalled();
    await ui.key("", { return: true });
    expect(respond).toHaveBeenCalledWith({ outcome: "selected", optionId: `option-${number}` });
  });

  it("does not confirm an ambiguous approval prefix until Enter", async () => {
    const { options, session } = fixture();
    const respond = vi.fn();
    const request = {
      kind: "approval", id: "many-options",
      options: Array.from({ length: 12 }, (_, index) => ({
        optionId: `option-${index + 1}`, name: `Choice ${index + 1}`, kind: `mode_${index + 1}`,
      })),
      respond,
    } as Options["approval"];
    options.approval = request;
    options.pendingApprovals.current.set(session.id, request as never);
    const ui = await mount(options);
    await ui.key("1");
    expect(respond).not.toHaveBeenCalled();
    await ui.key("", { return: true });
    expect(respond).toHaveBeenCalledWith({ outcome: "selected", optionId: "option-1" });
  });

  it("does not confirm a buffered approval after switching sessions", async () => {
    const { options, session, second } = fixture();
    const firstRespond = vi.fn();
    const secondRespond = vi.fn();
    const request = {
      kind: "approval", id: "same-request-id",
      options: [{ optionId: "choice", name: "Choice", kind: "mode" }], respond: firstRespond,
    } as Options["approval"];
    options.approval = request;
    options.pendingApprovals.current.set(session.id, request as never);
    options.pendingApprovals.current.set(second.id, { ...request, respond: secondRespond } as never);
    const ui = await mount(options);
    await ui.key("1");
    options.activeSessionId.current = second.id;
    await ui.key("", { return: true });
    expect(firstRespond).not.toHaveBeenCalled();
    expect(secondRespond).not.toHaveBeenCalled();
  });

  it("navigates approval options with arrows, scrolls details with PgDn, and uses Tab to focus another conversation", async () => {
    const { options, events, session } = fixture();
    const setApprovalSelectedIndex = vi.fn();
    options.setApprovalSelectedIndex = setApprovalSelectedIndex;
    options.approval = { kind: "approval", options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } as Options["approval"];
    options.pendingApprovals.current.set(session.id, { respond: vi.fn() } as never);
    const ui = await mount(options);

    await ui.key("", { downArrow: true });
    expect(setApprovalSelectedIndex).toHaveBeenCalledTimes(1);
    expect(events.focusPicker).not.toHaveBeenCalled();

    await ui.key("", { pageDown: true });
    expect(events.setApprovalDetailsOffset).toHaveBeenCalledTimes(1);

    await ui.key("", { tab: true });
    expect(events.focusPicker).toHaveBeenCalledWith(true);

    // Without structured ACP options, arrows still scroll approval details directly.
    const plain = fixture({ approval: { kind: "approval" } as Options["approval"] });
    const plainUi = await mount(plain.options);
    await plainUi.key("", { downArrow: true });
    expect(plain.events.setApprovalDetailsOffset).toHaveBeenCalledTimes(1);
  });

  it("never answers a background conversation's approval", async () => {
    const { options, second } = fixture();
    const respond = vi.fn();
    options.approval = { kind: "approval" } as Options["approval"];
    options.pendingApprovals.current.set(second.id, { respond } as never);
    const ui = await mount(options);
    await ui.key("y");
    expect(respond).not.toHaveBeenCalled();
  });

  it("focuses conversations from an approval with Tab and from a question with Shift+Tab", async () => {
    const approval = fixture({ approval: { kind: "approval" } as Options["approval"] });
    const first = await mount(approval.options);
    await first.key("", { tab: true });
    expect(approval.events.focusPicker).toHaveBeenCalledOnce();
    const question = fixture({ question: { kind: "question" } as Options["question"] });
    const second = await mount(question.options);
    await second.key("", { shift: true, tab: true });
    expect(question.events.focusPicker).toHaveBeenCalledOnce();
  });

  it("requires two Escape presses to interrupt an active turn", async () => {
    const { options, events, session } = fixture();
    options.jobs.current.set(session.id, {} as never);
    const ui = await mount(options);
    await ui.key("", { escape: true });
    expect(events.interrupt).not.toHaveBeenCalled();
    await ui.key("", { escape: true });
    expect(events.interrupt).toHaveBeenCalledOnce();
  });

  it("cancels a waiting or running automatic retry with one Escape", async () => {
    const waiting = fixture();
    waiting.session.deferredTurn = { prompt: "retry me", retryAt: new Date().toISOString(), attempt: 1, reason: "network" };
    const waitingUi = await mount(waiting.options);
    await waitingUi.key("", { escape: true });
    expect(waiting.events.cancelRetry).toHaveBeenCalledOnce();
    expect(waiting.events.interrupt).not.toHaveBeenCalled();

    const running = fixture();
    running.options.jobs.current.set(running.session.id, { automaticRetry: true } as never);
    const runningUi = await mount(running.options);
    await runningUi.key("", { escape: true });
    expect(running.events.interrupt).toHaveBeenCalledOnce();
  });

  it("does not interrupt when no turn, approval, or question is active", async () => {
    const { options, events } = fixture();
    const ui = await mount(options);
    await ui.key("", { escape: true });
    await ui.key("", { escape: true });
    expect(events.interrupt).not.toHaveBeenCalled();
  });

  it("Ctrl+C interrupts immediately, including while a menu is open", async () => {
    const { options, events } = fixture({ modelMenu: "models" });
    const ui = await mount(options);
    await ui.key("c", { ctrl: true });
    expect(events.interrupt).toHaveBeenCalledOnce();
    expect(events.setModelMenu).not.toHaveBeenCalled();
  });

  it("Ctrl+O redraws and cycles three-state expansion", async () => {
    const setExpansionLevel = vi.fn();
    const { options, events } = fixture({ setExpansionLevel });
    const ui = await mount(options);
    await ui.key("o", { ctrl: true });
    expect(events.redrawTranscript).toHaveBeenCalledOnce();
    const updater = setExpansionLevel.mock.calls[0]![0];
    expect(updater(0)).toBe(1);
    expect(updater(1)).toBe(2);
    expect(updater(2)).toBe(0);
  });

  it("model menu wraps navigation, selects a model, and enters effort selection", async () => {
    const { options, events } = fixture({ modelMenu: "models" });
    const ui = await mount(options);
    await ui.key("", { upArrow: true });
    expect(events.setMenuIndex.mock.calls[0]![0](0)).toBe(2);
    await ui.key("", { return: true });
    expect(events.setMenuModel).toHaveBeenCalledWith("first");
    expect(events.setModelMenu).toHaveBeenCalledWith("efforts");
    expect(events.setMenuIndex).toHaveBeenCalledWith(0);
  });

  it("model menu toggles a model with Space and backs out with Escape", async () => {
    const { options, events } = fixture({ modelMenu: "models", menuIndex: 1 });
    const ui = await mount(options);
    await ui.key(" ");
    expect(events.toggleModel).toHaveBeenCalledWith("second");
    await ui.key("", { escape: true });
    expect(events.setModelMenu).toHaveBeenCalledWith(undefined);
  });

  it("model menu cycles ACP filter tabs forward with Tab and backwards with Shift+Tab", async () => {
    const onCycleModelFilter = vi.fn();
    const { options } = fixture({
      modelMenu: "models",
      modelMenuTabs: ["all", "codex", "agy"],
      onCycleModelFilter,
    });
    const ui = await mount(options);
    await ui.key("", { tab: true });
    expect(onCycleModelFilter).toHaveBeenLastCalledWith(1);
    await ui.key("", { tab: true, shift: true });
    expect(onCycleModelFilter).toHaveBeenLastCalledWith(-1);
  });

  it("effort menu toggles on Enter and Escape returns to models", async () => {
    const { options, events } = fixture({ modelMenu: "efforts", menuIndex: 0 });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.toggleEffort).toHaveBeenCalledOnce();
    await ui.key("", { escape: true });
    expect(events.setModelMenu).toHaveBeenCalledWith("models");
  });

  it("uses the highlighted discovered effort for a manual route", async () => {
    const { options, events } = fixture({ modelMenu: "efforts", menuIndex: 1 });
    const ui = await mount(options);
    await ui.key("m");
    expect(events.selectManualRoute).toHaveBeenCalledWith("ultra");
  });

  it("global approval menu wraps and selects the highlighted mode", async () => {
    const { options, events } = fixture({ approvalMenu: true, menuIndex: 2 });
    const ui = await mount(options);
    await ui.key("", { tab: true });
    expect(events.setMenuIndex.mock.calls[0]![0](2)).toBe(0);
    await ui.key("", { return: true });
    expect(events.selectApprovalMenuItem).toHaveBeenCalledWith({ key: "full-access", label: "Full Access" });
  });

  it("approval Escape walks back through the selected scope and never opens model routing", async () => {
    const leaf = fixture({ approvalMenu: true, approvalMenuStep: "acp:codex" });
    const leafUi = await mount(leaf.options);
    await leafUi.key("", { escape: true });
    expect(leaf.events.setApprovalMenuStep).toHaveBeenLastCalledWith("acp-list");
    expect(leaf.events.setModelMenu).not.toHaveBeenCalled();
    leafUi.instance.unmount();

    const list = fixture({ approvalMenu: true, approvalMenuStep: "acp-list" });
    const listUi = await mount(list.options);
    await listUi.key("", { escape: true });
    expect(list.events.setApprovalMenuStep).toHaveBeenLastCalledWith("scope");
    expect(list.events.setModelMenu).not.toHaveBeenCalled();
    listUi.instance.unmount();

    const scope = fixture({ approvalMenu: true, approvalMenuStep: "scope" });
    const scopeUi = await mount(scope.options);
    await scopeUi.key("", { escape: true });
    expect(scope.events.setApprovalMenu).toHaveBeenCalledWith(false);
    expect(scope.events.setModelMenu).not.toHaveBeenCalled();
  });

  it("resume menu reports a missing project instead of activating it", async () => {
    const { options, events, second } = fixture({ resumeMenu: true, menuIndex: 1 });
    options.missingProjectPaths = [second.projectPath];
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.activateSession).not.toHaveBeenCalled();
    expect(events.add).toHaveBeenCalledWith("error", expect.stringContaining("Project folder is missing"));
  });

  it("resume menu activates an available selected conversation", async () => {
    const { options, events, second } = fixture({ resumeMenu: true, menuIndex: 1 });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.activateSession).toHaveBeenCalledWith(second);
  });

  it("keeps a missing-directory conversation unavailable in the active picker", async () => {
    const { options, events, second } = fixture({ pickerFocused: true, pickerIndex: 1 });
    second.projectPath = "/missing/elsewhere";
    options.missingProjectPaths = [second.projectPath];
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.activateSession).not.toHaveBeenCalled();
    expect(events.add).toHaveBeenCalledWith("error", expect.stringContaining(second.projectPath));
  });

  it("queue menu loads only the active conversation's selected prompt for in-place editing without removing it", async () => {
    const { options, events, queue, session, second } = fixture({ queueMenu: true, menuIndex: 1, draft: "unsent" });
    queue.add(session.id, "first"); queue.add(session.id, "edit me"); queue.add(second.id, "keep me");
    const targetOpId = queue.operations(session.id)[1]!.id;
    const ui = await mount(options);
    await ui.key("", { rightArrow: true });
    expect(queue.list(session.id)).toEqual(["first", "edit me"]);
    expect(queue.list(second.id)).toEqual(["keep me"]);
    expect(events.setEditingQueueItem).toHaveBeenCalledWith({ sessionId: session.id, operationId: targetOpId, originalDraft: "unsent" });
    expect(events.setDraft).toHaveBeenCalledWith("edit me");
    expect(events.setQueueMenu).toHaveBeenCalledWith(false);
  });

  it("cancelling an in-place queue edit with Escape restores original draft and preserves queued operation", async () => {
    const { options, events, queue, session } = fixture({ draft: "edit in progress" });
    options.editingQueueItem = { sessionId: session.id, operationId: "op-1", originalDraft: "keep draft" };
    queue.add(session.id, { id: "op-1", sessionId: session.id, text: "original queued", intent: "verify_plan", role: "verifier", createdAt: "now" });
    const ui = await mount(options);
    await ui.key("", { escape: true });
    expect(events.setDraft).toHaveBeenCalledWith("keep draft");
    expect(events.setEditingQueueItem).toHaveBeenCalledWith(undefined);
    expect(queue.list(session.id)).toEqual(["original queued"]);
  });

  it("supports switching dock panels with Left/Right and opening Queue or Usage directly", async () => {
    const { options, events } = fixture({
      pickerFocused: true,
      dockPanels: ["conversations", "tasks", "queue", "usage"],
      dockPanel: "conversations",
    });
    const ui = await mount(options);
    await ui.key("", { rightArrow: true });
    expect(events.setDockPanel).toHaveBeenCalledWith("tasks");

    const queueDock = fixture({
      pickerFocused: true,
      dockPanels: ["conversations", "tasks", "queue", "usage"],
      dockPanel: "queue",
      dockQueueIndex: 1,
    });
    const queueUi = await mount(queueDock.options);
    await queueUi.key("", { return: true });
    expect(queueDock.events.onOpenQueueFromDock).toHaveBeenCalledWith(1);

    const usageDock = fixture({
      pickerFocused: true,
      dockPanels: ["conversations", "tasks", "queue", "usage"],
      dockPanel: "usage",
    });
    const usageUi = await mount(usageDock.options);
    await usageUi.key("", { return: true });
    expect(usageDock.events.onOpenUsageFromDock).toHaveBeenCalledOnce();
  });

  it("queue menu supports editing with 'e' in place and reordering with K/J and Shift+Up/Down", async () => {
    const { options, events, queue, session } = fixture({ queueMenu: true, menuIndex: 1 });
    queue.add(session.id, "one");
    queue.add(session.id, "two");
    queue.add(session.id, "three");
    const ui = await mount(options);
    await ui.key("K");
    expect(queue.list(session.id)).toEqual(["two", "one", "three"]);
    expect(events.setMenuIndex).toHaveBeenCalledWith(0);

    await ui.key("", { downArrow: true, shift: true });
    expect(queue.list(session.id)).toEqual(["two", "three", "one"]);

    await ui.key("e");
    expect(queue.list(session.id)).toEqual(["two", "three", "one"]);
    expect(events.setDraft).toHaveBeenCalledWith("three");
    expect(events.setQueueMenu).toHaveBeenCalledWith(false);
  });

  it("queue menu deletes a prompt and clamps selection to the remaining row", async () => {
    const { options, events, queue, session } = fixture({ queueMenu: true, menuIndex: 1 });
    queue.add(session.id, "first"); queue.add(session.id, "last");
    const ui = await mount(options);
    await ui.key("d");
    expect(queue.list(session.id)).toEqual(["first"]);
    expect(events.setMenuIndex).toHaveBeenCalledWith(0);
    expect(events.setDraft).not.toHaveBeenCalled();
  });

  it("queue menu sends S to steering without removing or editing the selected prompt", async () => {
    const onQueueSteer = vi.fn();
    const { options, events, queue, session } = fixture({ queueMenu: true, menuIndex: 1, onQueueSteer });
    queue.add(session.id, "first"); queue.add(session.id, "steer me");
    const ui = await mount(options);
    await ui.key("s");
    expect(onQueueSteer).toHaveBeenCalledExactlyOnceWith(session.id, queue.operations(session.id)[1]!.id);
    expect(queue.list(session.id)).toEqual(["first", "steer me"]);
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.setQueueMenu).not.toHaveBeenCalled();
  });

  it("queue menu sends Alt+M to steering without removing or editing the selected prompt", async () => {
    const onQueueSteer = vi.fn();
    const { options, events, queue, session } = fixture({ queueMenu: true, menuIndex: 1, onQueueSteer });
    queue.add(session.id, "first"); queue.add(session.id, "steer me");
    const ui = await mount(options);
    await ui.key("m", { meta: true });
    expect(onQueueSteer).toHaveBeenCalledExactlyOnceWith(session.id, queue.operations(session.id)[1]!.id);
    expect(queue.list(session.id)).toEqual(["first", "steer me"]);
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.setQueueMenu).not.toHaveBeenCalled();
  });

  it("auto-sends the first queued prompt as steering with Alt+M when draft is empty", async () => {
    const onQueueSteer = vi.fn();
    const { options, queue, session } = fixture({ onQueueSteer });
    queue.add(session.id, "first queued");
    queue.add(session.id, "second queued");
    const ui = await mount(options);
    await ui.key("m", { meta: true });
    expect(onQueueSteer).toHaveBeenCalledExactlyOnceWith(session.id, queue.operations(session.id)[0]!.id);
  });

  it("reports when there is no queued message to steer on Alt+M", async () => {
    const onQueueSteer = vi.fn();
    const { options, events } = fixture({ onQueueSteer });
    const ui = await mount(options);
    await ui.key("m", { meta: true });
    expect(onQueueSteer).not.toHaveBeenCalled();
    expect(events.add).toHaveBeenCalledWith("info", "No queued message to steer.");
  });

  it("queue menu closes when its last prompt is deleted", async () => {
    const { options, events, queue, session } = fixture({ queueMenu: true });
    queue.add(session.id, "last");
    const ui = await mount(options);
    await ui.key("", { backspace: true });
    expect(queue.list(session.id)).toEqual([]);
    expect(events.setQueueMenu).toHaveBeenCalledWith(false);
  });

  it("queue menu Escape preserves pending prompts", async () => {
    const { options, events, queue, session } = fixture({ queueMenu: true });
    queue.add(session.id, "keep");
    const ui = await mount(options);
    await ui.key("", { escape: true });
    expect(queue.list(session.id)).toEqual(["keep"]);
    expect(events.setQueueMenu).toHaveBeenCalledWith(false);
  });

  it.each(["", "unfinished draft"])("leaves Left to the composer without changing the draft %j or active turn", async draft => {
    const { options, events, session } = fixture({ draft });
    session.turns.push({ prompt: "original", result: "done", at: "now" });
    options.jobs.current.set(session.id, {} as never);
    const ui = await mount(options);
    await ui.key("", { leftArrow: true });
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.renderSessionTurns).not.toHaveBeenCalled();
    expect(events.interrupt).not.toHaveBeenCalled();
    expect(options.jobs.current.has(session.id)).toBe(true);
    expect(session.turns).toHaveLength(1);
  });

  it("leaves review input to the panel and removes the old conversation undo shortcuts", async () => {
    const { options, events, session } = fixture();
    session.turns.push({ prompt: "original", result: "done", at: "now" });
    session.undoneTurns = [{ prompt: "undone", result: "old", at: "now" }];
    const ui = await mount(options);
    await ui.key("z", { ctrl: true });
    await ui.key("y", { ctrl: true });
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.setSession).not.toHaveBeenCalled();
    expect(session.turns).toHaveLength(1);
    expect(session.undoneTurns).toHaveLength(1);
    ui.instance.unmount();
    options.diffOpen = true;
    const review = await mount(options);
    await review.key("", { leftArrow: true });
    await review.key("", { escape: true });
    await review.key("c", { ctrl: true });
    expect(events.interrupt).not.toHaveBeenCalled();
  });

  it("does not consume verifier text as the apply shortcut", async () => {
    const apply = vi.fn();
    const { options, session } = fixture({ draft: "v check this", onApplyVerification: apply });
    session.turns.push({ prompt: "plan", result: "review", at: "now", intent: "verify_plan" });
    const ui = await mount(options);
    await ui.key("A");
    expect(apply).not.toHaveBeenCalled();
    ui.instance.unmount();

    const emptyDraftApply = vi.fn();
    const empty = fixture({ draft: "", onApplyVerification: emptyDraftApply });
    empty.session.turns.push({ prompt: "plan", result: "review", at: "now", intent: "verify_plan" });
    const emptyUi = await mount(empty.options);
    await emptyUi.key("a");
    expect(emptyDraftApply).toHaveBeenCalledOnce();
  });

  it("conversation menu rewinds to the selected turn and restores its prompt", async () => {
    const { options, events, session } = fixture({ convoMenu: true, menuIndex: 1 });
    session.turns.push(
      { prompt: "first", result: "one", at: "2026-01-01T00:00:00Z" },
      { prompt: "second", result: "two", at: "2026-01-02T00:00:00Z" },
      { prompt: "third", result: "three", at: "2026-01-03T00:00:00Z" },
    );
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.setDraft).toHaveBeenCalledWith("second");
    expect(events.setConvoMenu).toHaveBeenCalledWith(false);
    expect(events.setHistory).toHaveBeenCalledWith(session.turns.map(turn => ({ text: turn.prompt })));
    expect(events.renderSessionTurns).toHaveBeenCalledWith(session);
  });

  it("conversation menu deletes only the selected turn", async () => {
    const { options, events, session } = fixture({ convoMenu: true, menuIndex: 1 });
    session.turns.push(
      { prompt: "first", result: "one", at: "2026-01-01T00:00:00Z" },
      { prompt: "second", result: "two", at: "2026-01-02T00:00:00Z" },
      { prompt: "third", result: "three", at: "2026-01-03T00:00:00Z" },
    );
    const ui = await mount(options);
    await ui.key("", { delete: true });
    expect(session.turns.map(turn => turn.prompt)).toEqual(["first", "third"]);
    expect(events.setHistory).toHaveBeenCalledWith([{ text: "first" }, { text: "third" }]);
    expect(events.setMenuIndex).toHaveBeenCalledWith(1);
  });

  it("conversation menu closes when its final turn is deleted", async () => {
    const { options, events, session } = fixture({ convoMenu: true });
    session.turns.push({ prompt: "only", result: "done", at: "2026-01-01T00:00:00Z" });
    const ui = await mount(options);
    await ui.key("d");
    expect(session.turns).toEqual([]);
    expect(events.setConvoMenu).toHaveBeenCalledWith(false);
  });

  it("conversation menu keeps the empty history unchanged on Enter", async () => {
    const { options, events } = fixture({ convoMenu: true });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.renderSessionTurns).not.toHaveBeenCalled();
  });

  it("Ctrl+C clears non-empty draft and does not interrupt", async () => {
    const { options, events } = fixture({ draft: "some text or image" });
    const ui = await mount(options);
    await ui.key("c", { ctrl: true });
    expect(events.setDraft).toHaveBeenCalledWith("");
    expect(events.interrupt).not.toHaveBeenCalled();
  });

  it("Ctrl+C interrupts when draft is empty", async () => {
    const { options, events } = fixture({ draft: "" });
    const ui = await mount(options);
    await ui.key("c", { ctrl: true });
    expect(events.setDraft).not.toHaveBeenCalled();
    expect(events.interrupt).toHaveBeenCalled();
  });

  it("manual route menu selects a route on Enter", async () => {
    const { options, events } = fixture({ manualMenu: true, menuIndex: 0 });
    const ui = await mount(options);
    await ui.key("", { return: true });
    expect(events.selectManualRoute).toHaveBeenCalledWith({ agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" });
  });

  it("manual route menu navigates with arrow keys and wraps", async () => {
    const { options, events } = fixture({ manualMenu: true, menuIndex: 0 });
    const ui = await mount(options);
    await ui.key("", { downArrow: true });
    expect(events.setMenuIndex.mock.calls[0]![0](0)).toBe(1);
    await ui.key("", { upArrow: true });
    expect(events.setMenuIndex.mock.calls[1]![0](0)).toBe(1); // (0 - 1 + 2) % 2 = 1
  });

  it("manual route menu closes on Escape", async () => {
    const { options, events } = fixture({ manualMenu: true });
    const ui = await mount(options);
    await ui.key("", { escape: true });
    expect(events.setManualMenu).toHaveBeenCalledWith(false);
  });

  it("triggers planning toggle and plan execution on Ctrl+P/Alt+P and Ctrl+E/Alt+E", async () => {
    const onTogglePlan = vi.fn();
    const onExecutePlan = vi.fn();
    const { options } = fixture({ onTogglePlan, onExecutePlan });
    const ui = await mount(options);
    await ui.key("p", { ctrl: true });
    expect(onTogglePlan).toHaveBeenCalledTimes(1);
    await ui.key("p", { meta: true });
    expect(onTogglePlan).toHaveBeenCalledTimes(2);

    await ui.key("e", { ctrl: true });
    expect(onExecutePlan).toHaveBeenCalledTimes(1);
    await ui.key("e", { meta: true });
    expect(onExecutePlan).toHaveBeenCalledTimes(2);
  });

  it("handles live search typing, backspace, and escape while picker is focused", async () => {
    const { options, events } = fixture({ pickerFocused: true, pickerSearch: "" });
    const ui = await mount(options);

    // Type character
    await ui.key("a");
    expect(events.setPickerSearch).toHaveBeenCalled();
    expect(events.setPickerIndex).toHaveBeenCalledWith(0);

    // Backspace
    await ui.key("", { backspace: true });
    expect(events.setPickerSearch).toHaveBeenCalled();

    // Escape with non-empty search
    const { options: withSearch, events: eventsWithSearch } = fixture({ pickerFocused: true, pickerSearch: "hello" });
    const uiWithSearch = await mount(withSearch);
    await uiWithSearch.key("", { escape: true });
    expect(eventsWithSearch.setPickerSearch).toHaveBeenCalledWith("");
    expect(eventsWithSearch.setPickerIndex).toHaveBeenCalledWith(0);
    expect(eventsWithSearch.setPickerFocused).not.toHaveBeenCalled();

    // Escape with empty search closes picker
    const { options: emptySearch, events: eventsEmpty } = fixture({ pickerFocused: true, pickerSearch: "" });
    const uiEmpty = await mount(emptySearch);
    await uiEmpty.key("", { escape: true });
    expect(eventsEmpty.setPickerFocused).toHaveBeenCalledWith(false);
  });
});

it("keeps history and main thread unchanged when a menu history save fails", async () => {
  const { options, events, session } = fixture({ convoMenu: true });
  session.turns.push({ prompt: "Keep", result: "Saved", at: "now" });
  session.threadId = "main-thread";
  vi.mocked(options.store.saveChanges).mockRejectedValue(new Error("disk full"));
  const ui = await mount(options);
  await ui.key("d");
  expect(session.turns).toHaveLength(1);
  expect(session.threadId).toBe("main-thread");
  expect(events.add).toHaveBeenCalledWith("error", expect.stringContaining("Could not save history"));
});

it.each(['question', 'approval', 'pickerFocused'])('leaves entry expansion unchanged while %s owns focus', async key => {
  const { options, events } = fixture({ [key]: true, draft: 'keep draft' });
  const ui = await mount(options); await ui.key('o', { ctrl: true });
  expect(events.setOutputsExpanded).not.toHaveBeenCalled(); expect(events.setDraft).not.toHaveBeenCalled();
});

it("blocks editing, deleting, or reordering dispatched, steering-pending, and retry-owned queued operations", async () => {
  const { operation } = await import("../src/core/operations.js");
  const { options, events, session, queue } = fixture({ queueMenu: true, menuIndex: 0, draft: "draft" });
  const opRunning = operation("running op", session.id, "task");
  const opNormal = operation("normal op", session.id, "task");
  queue.add(session.id, opRunning);
  queue.add(session.id, opNormal);
  options.jobs.current.set(session.id, { session, controller: new AbortController(), prompt: opRunning.text, operationId: opRunning.id });

  const ui = await mount(options);
  await ui.key("e");
  expect(events.setEditingQueueItem).not.toHaveBeenCalled();
  expect(events.add).toHaveBeenCalledWith("info", expect.stringContaining("already executing"));

  await ui.key("d");
  expect(queue.list(session.id)).toEqual(["running op", "normal op"]);

  await ui.key("]");
  expect(queue.list(session.id)).toEqual(["running op", "normal op"]);

  // Steering-pending and retry-owned are equally blocked
  options.jobs.current.set(session.id, { session, controller: new AbortController(), prompt: "other", pendingSteerOperationId: opRunning.id });
  await ui.key("e");
  expect(events.setEditingQueueItem).not.toHaveBeenCalled();
  expect(events.add).toHaveBeenLastCalledWith("info", expect.stringContaining("steering"));

  options.jobs.current.clear();
  session.deferredTurn = { prompt: opRunning.text, retryAt: new Date(Date.now() + 60_000).toISOString(), attempt: 1, operation: opRunning };
  await ui.key("e");
  expect(events.setEditingQueueItem).not.toHaveBeenCalled();
  expect(events.add).toHaveBeenLastCalledWith("info", expect.stringContaining("automatic retry"));
});
