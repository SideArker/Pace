import React from "react";
import { PassThrough, Writable } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";
import { render, Text } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { questionDraft, clearQuestionDraft, type QuestionDraft } from "../src/components/question-draft.js";
import { QuestionPanel } from "../src/components/QuestionPanel.js";
import type { UserAnswers, UserQuestion } from "../src/core/agent.js";
import { createInteractionActions } from "../src/components/app/interaction-actions.js";
import type { AppState } from "../src/components/app/useAppState.js";

class TerminalOutput extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const questions: UserQuestion[] = [{
  id: "scope", header: "Scope", question: "Which scope?", isOther: true, isSecret: false,
  options: [{ label: "Small", description: "One package" }, { label: "All", description: "Every package" }],
}];
const instances: Array<ReturnType<typeof render>> = [];
afterEach(() => { for (const instance of instances.splice(0)) instance.unmount(); });

async function panel(items: UserQuestion[] = questions, isActive = true, draftState?: QuestionDraft) {
  const onSubmit = vi.fn<(answers: UserAnswers) => void>();
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean; setRawMode: (value: boolean) => void; ref: () => void; unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  const output = new TerminalOutput();
  const instance = render(<QuestionPanel questions={items} onSubmit={onSubmit} isActive={isActive} draftState={draftState} />, {
    stdin: stdin as unknown as ReadStream,
    stdout: output as unknown as WriteStream,
    stderr: new PassThrough() as unknown as WriteStream,
    patchConsole: false, alternateScreen: false, maxFps: 1000, interactive: true,
  });
  instances.push(instance);
  await instance.waitUntilRenderFlush();
  return {
    onSubmit, instance,
    async show(visible: boolean) { instance.rerender(visible ? <QuestionPanel questions={items} onSubmit={onSubmit} isActive={isActive} draftState={draftState} /> : <Text>Approval or another conversation</Text>); await instance.waitUntilRenderFlush(); },
    async send(value: string) {
      output.writes.length = 0;
      stdin.write(value);
      await new Promise(resolve => setTimeout(resolve, 10));
      await instance.waitUntilRenderFlush();
    },
    frame: () => output.writes.join(""),
  };
}

describe("agent question keyboard interaction", () => {
  it("keeps an answer in a visible waiting state until Codex sends its next event", () => {
    const setStatus = vi.fn();
    const state = {
      sessionStatuses: { current: new Map() }, questionAnsweredAt: { current: new Map() },
      activeSessionId: { current: "session-1" }, pendingApprovals: { current: new Map() },
      pendingQuestions: { current: new Map() }, setStatus, setPendingRevision: vi.fn(),
      setApproval: vi.fn(), setQuestion: vi.fn(), setApprovalMenu: vi.fn(), setResumeMenu: vi.fn(),
      setConvoMenu: vi.fn(), setQueueMenu: vi.fn(),
    } as unknown as AppState;
    const respond = vi.fn();
    const request = { kind: "question" as const, id: "question-1", questions: [questions[0]!], respond };
    const actions = createInteractionActions({
      state,
      transcript: { addFor: vi.fn() } as never,
    });
    actions.showQuestion(request, "session-1");
    state.pendingQuestions.current.get("session-1")!.respond({ scope: { answers: ["Small"] } });
    expect(respond).toHaveBeenCalledWith({ scope: { answers: ["Small"] } });
    expect(setStatus).toHaveBeenLastCalledWith("Answer submitted · waiting for agent");
    expect(state.questionAnsweredAt.current.get("session-1")).toBeTypeOf("number");
  });

  it("records selected label and native note together in one transcript entry without queuing or steering", () => {
    const addFor = vi.fn();
    const state = {
      sessionStatuses: { current: new Map() }, questionAnsweredAt: { current: new Map() },
      activeSessionId: { current: "session-1" }, pendingApprovals: { current: new Map() },
      pendingQuestions: { current: new Map() }, setStatus: vi.fn(), setPendingRevision: vi.fn(),
      setApproval: vi.fn(), setQuestion: vi.fn(),
    } as unknown as AppState;
    const respond = vi.fn();
    const nativeQuestion: UserQuestion = {
      id: "layout", header: "Layout", question: "Which layout?", required: true,
      options: [{ label: "Adaptive", value: "adaptive", description: "" }],
      isOther: false, isSecret: false,
      noteField: {
        id: "other", header: "Other", question: "Other",
        description: "Optional free-form answer to: Which layout?",
        required: false, schema: { type: "string" }, options: [], isOther: true, isSecret: false,
      },
    };
    const actions = createInteractionActions({ state, transcript: { addFor } as never });
    actions.showQuestion({ kind: "question", id: "q-agy", questions: [nativeQuestion], respond }, "session-1");
    state.pendingQuestions.current.get("session-1")!.respond({
      layout: { answers: ["adaptive"] },
      other: { answers: ["Compact spacing"] },
    });
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      layout: { answers: ["adaptive"] },
      other: { answers: ["Compact spacing"] },
    });
    expect(addFor).toHaveBeenCalledExactlyOnceWith("session-1", "question", "Which layout?\nYou: Adaptive · Note: Compact spacing");
  });

  it("submits the first choice by default", async () => {
    const ui = await panel();
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ["Small"] } });
  });

  it("moves to the second choice with Down", async () => {
    const ui = await panel();
    await ui.send("\x1b[B");
    expect(ui.frame()).toContain("❯ 2. All");
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ["All"] } });
  });

  it("wraps upward from the first choice to Other", async () => {
    const ui = await panel();
    await ui.send("\x1b[A");
    expect(ui.frame()).toContain("❯ Other:");
    await ui.send("\r");
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it("cycles through choices and Other with Tab", async () => {
    const ui = await panel();
    await ui.send("\t");
    expect(ui.frame()).toContain("❯ 2. All");
    await ui.send("\t");
    expect(ui.frame()).toContain("❯ Other:");
    await ui.send("\t");
    expect(ui.frame()).toContain("❯ 1. Small");
  });

  it("typing selects Other and trims its answer on submit", async () => {
    const ui = await panel();
    await ui.send("  Only docs  ");
    expect(ui.frame()).toContain("❯ Other:   Only docs  ▌");
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ["Only docs"] } });
  });

  it("Backspace edits a free text answer", async () => {
    const ui = await panel([{ ...questions[0]!, options: [] }]);
    await ui.send("yesx");
    await ui.send("\x7f");
    expect(ui.frame()).toContain("Answer: yes▌");
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ["yes"] } });
  });

  it("does not submit blank free text", async () => {
    const ui = await panel([{ ...questions[0]!, options: [] }]);
    await ui.send("   ");
    await ui.send("\r");
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it("hides a secret answer while retaining the submitted value", async () => {
    const ui = await panel([{ ...questions[0]!, options: [], isSecret: true }]);
    await ui.send("secret");
    expect(ui.frame()).toContain("••••••▌");
    expect(ui.frame()).not.toContain("secret");
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ["secret"] } });
  });

  it("ignores keyboard input while another UI element is active", async () => {
    const ui = await panel(questions, false);
    await ui.send("\r");
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it("does not submit on Escape or Shift+Tab", async () => {
    const ui = await panel();
    await ui.send("\x1b");
    await ui.send("\x1b[Z");
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it("resets the selection for a following free text question", async () => {
    const ui = await panel([
      questions[0]!,
      { id: "note", header: "Note", question: "Any note?", options: [], isOther: false, isSecret: false },
    ]);
    await ui.send("\x1b[B");
    await ui.send("\r");
    expect(ui.frame()).toContain("Agent question 2/2 · Note");
    expect(ui.frame()).toContain("❯ Answer:");
    await ui.send("Next");
    await ui.send("\r");
    expect(ui.onSubmit).toHaveBeenCalledWith({
      scope: { answers: ["All"] }, note: { answers: ["Next"] },
    });
  });
});

for (const newline of ['\n', '\x1b[13;2u', '\x1b[13;5u', '\x1b[13;3u', '\x1b[27;2;13~', '[27;2;13~', '[13;2~']) it(`inserts exactly one newline for ${JSON.stringify(newline)}`, async () => {
  const ui = await panel([{ ...questions[0]!, options: [] }]);
  await ui.send('first'); await ui.send(newline); expect(ui.onSubmit).not.toHaveBeenCalled();
  await ui.send('second'); await ui.send('\r'); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith({ scope: { answers: ['first\nsecond'] } });
});
it('normalizes multiline paste, ignores unknown control tails and keeps choices-only input intact', async () => {
  const ui = await panel([{ ...questions[0]!, options: [] }]);
  await ui.send('\x1b[200~first\r\nsecond\x1b[201~'); await ui.send('[27;9;13~'); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith({ scope: { answers: ['first\nsecond'] } });
  const choices = await panel([{ ...questions[0]!, isOther: false }]); await choices.send('\n'); await choices.send('ignored'); await choices.send('\r');
  expect(choices.onSubmit).toHaveBeenCalledExactlyOnceWith({ scope: { answers: ['Small'] } });
});
it('cycles through questions without confirming defaults, rejects incomplete batches and submits revised answers once', async () => {
  const items = [questions[0]!, { ...questions[0]!, id: 'next', header: 'Next' }];
  const state = questionDraft(items); const ui = await panel(items, true, state);
  await ui.send('\x1b[1;5D'); expect(state.index).toBe(1); expect(state.items.scope.confirmed).toBe(false);
  await ui.send('\r'); expect(ui.onSubmit).not.toHaveBeenCalled(); expect(state.index).toBe(0);
  await ui.send('first'); await ui.send('\r'); await ui.send('\x1b[1;5D');
  await ui.send(' revised'); expect(state.items.scope.confirmed).toBe(false);
  await ui.send('\x1b[1;5C'); await ui.send('\r'); expect(ui.onSubmit).not.toHaveBeenCalled(); expect(state.index).toBe(0);
  await ui.send('\r'); await ui.send('\r'); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith({ scope: { answers: ['first revised'] }, next: { answers: ['Small'] } });
});
it('retains option, Other, text and confirmations through actual unmount/remount, with isolated secret state', async () => {
  const items = [questions[0]!, { ...questions[0]!, id: 'secret', header: 'Credential', options: [], isSecret: true }, { ...questions[0]!, id: 'last' }];
  const state = questionDraft(items); const ui = await panel(items, true, state);
  await ui.send('\x1b[B'); await ui.send('\r'); await ui.send('private-draft');
  await ui.show(false); await ui.show(true);
  expect(state.index).toBe(1); expect(ui.frame()).not.toContain('private-draft');
  expect(state.items.scope).toMatchObject({ selected: 1, confirmed: true });
  await ui.send('\r'); await ui.show(false); await ui.show(true);
  await ui.send('\x1b[1;5D'); expect(state.items.secret).toMatchObject({ text: 'private-draft', confirmed: true });
  await ui.send('\x1b[1;5C'); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith({ scope: { answers: ['All'] }, secret: { answers: ['private-draft'] }, last: { answers: ['Small'] } });
  clearQuestionDraft(state); expect(state.items).toEqual({});
  expect(questionDraft(items).items.secret.text).toBe('');
});

it('submits blank optional fields without requiring a fabricated answer', async () => {
  const ui = await panel([{ ...questions[0]!, id: 'note', options: [], required: false }]);
  await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith({ note: { answers: [] } });
});

it('can skip optional choices and submits enum values rather than labels', async () => {
  const ui = await panel([{ ...questions[0]!, required: false, isOther: false, options: [{ label: 'Small change', value: 'small', description: '' }] }]);
  await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: [] } });
  const choice = await panel([{ ...questions[0]!, isOther: false, options: [{ label: 'Small change', value: 'small', description: '' }] }]);
  await choice.send('\r');
  expect(choice.onSubmit).toHaveBeenCalledWith({ scope: { answers: ['small'] } });
});

it('lets users select multiple enum values and validates the selection count', async () => {
  const ui = await panel([{ ...questions[0]!, multiple: true, isOther: false,
    schema: { type: 'array', items: { type: 'string', enum: ['Small', 'All'] }, minItems: 2 } }]);
  await ui.send(' '); await ui.send('\r');
  expect(ui.onSubmit).not.toHaveBeenCalled();
  await ui.send('\x1b[B'); await ui.send(' '); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ['Small', 'All'] } });
});

it('keeps invalid scalar input editable and prepopulates schema defaults', async () => {
  const ui = await panel([{ ...questions[0]!, options: [], schema: { type: 'integer', minimum: 1, maximum: 3, default: 2 } }]);
  await ui.send('\x7f'); await ui.send('2.5'); await ui.send('\r');
  expect(ui.onSubmit).not.toHaveBeenCalled();
  await ui.send('\x7f'); await ui.send('\x7f'); await ui.send('\r');
  expect(ui.onSubmit).toHaveBeenCalledWith({ scope: { answers: ['2'] } });
});
