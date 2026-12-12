import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render, renderToString } from "ink";
import { expect, it } from "vitest";
import { QuestionPanel } from "../src/components/QuestionPanel.js";

it("shows an agent question with choices and an editable answer", () => {
  const output = renderToString(<QuestionPanel questions={[{
    id: "scope", header: "Scope", question: "Which files should I edit?",
    options: [{ label: "All files", description: "Include generated files" }],
    isOther: true, isSecret: false,
  }]} onSubmit={() => {}} />, { columns: 48 });
  expect(output).toContain("Agent question 1/1 · Scope");
  expect(output).toContain("Which files should I edit?");
  expect(output).toContain("All files");
  expect(output).toContain("Other:");
  expect(output).toContain("Esc twice cancel");
});

it("shows a free text answer field in a narrow terminal", () => {
  const output = renderToString(<QuestionPanel questions={[{
    id: "note", header: "Note", question: "What should I know?",
    options: [], isOther: false, isSecret: true,
  }]} onSubmit={() => {}} />, { columns: 30 });
  expect(output).toContain("What should I know?");
  expect(output).toContain("Answer:");
});

it("sends selected and typed answers for consecutive questions", async () => {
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
  let result: unknown;
  const instance = render(<QuestionPanel questions={[
    { id: "scope", header: "Scope", question: "Which scope?", options: [{ label: "All", description: "" }], isOther: true, isSecret: false },
    { id: "note", header: "Note", question: "Any note?", options: [], isOther: false, isSecret: false },
  ]} onSubmit={answers => { result = answers; }} />, {
    stdin, stdout: new Output(), stderr: new PassThrough(), interactive: true, patchConsole: false, alternateScreen: false,
  });
  try {
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    stdin.write("Please keep tests");
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
    stdin.write("\r");
    await new Promise(resolve => setTimeout(resolve, 10));
    await instance.waitUntilRenderFlush();
  } finally { instance.unmount(); }
  expect(result).toEqual({ scope: { answers: ["All"] }, note: { answers: ["Please keep tests"] } });
});

it('places form context, field title, description and option description in separate rows', () => {
  const output = renderToString(<QuestionPanel message="Form context" questions={[{
    id: 'strategy', header: 'Strategy', question: 'Which strategy?', description: 'Field explanation', required: false,
    options: [{ label: 'Conservative', value: 'small', description: 'Option explanation' }], isOther: false, isSecret: false,
  }]} onSubmit={() => {}} width={76} height={20} />, { columns: 80 });
  const rows = output.split('\n');
  const positions = ['Form context', 'Which strategy?', 'Field explanation', 'Conservative', 'Option explanation'].map(text => rows.findIndex(row => row.includes(text)));
  expect(positions.every(at => at >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(output).toContain('Skip (optional)');
  expect(output).not.toContain('Other:');
});

it('keeps long question text out of the truncated header bar and preserves option indentation', () => {
  const fullQuestion = 'Specyfikacja wymaga wymiarowego Valence-Arousal, ale obecny emotion-va ma licencję niekomercyjną CC BY-NC-SA 4.0. Co wolisz?';
  const output = renderToString(<QuestionPanel message="The agent has a question." questions={[{
    id: 'q1', header: fullQuestion, question: fullQuestion, required: false, multiple: false,
    options: [
      { label: 'Pierwsza bardzo długa opcja która zawinie się w wąskim panelu', value: 'a', description: 'Opis pierwszej opcji' },
      { label: 'Druga opcja', value: 'b', description: 'Opis drugiej opcji' },
    ],
    isOther: false, isSecret: false,
  }]} onSubmit={() => {}} width={64} height={20} />, { columns: 64 });
  const rows = output.split('\n');
  const headerRow = rows.find(row => row.includes('Agent question 1/1'))!;
  expect(headerRow).toContain('· optional');
  expect(headerRow).not.toContain('Specyfikacja');
  expect(output.replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ')).toContain(fullQuestion);
  expect(rows.some(row => row.includes('│   Druga opcja'))).toBe(true);
  expect(rows.some(row => row.includes('│   Opis pierwszej opcji'))).toBe(true);
});
