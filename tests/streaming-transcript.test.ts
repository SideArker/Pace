import { messageHistoryAgent } from './fixtures/acp-message-agent.js';
import { AcpRunner } from '../src/integrations/acp-runner.js';
import { fixtureRunner, acpRoute } from './acp-fixture.js';
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToString } from "ink";
import { createTurnRunner, type TurnJob } from "../src/components/turn-runner.js";
import { createTranscriptActions } from "../src/components/app/transcript-actions.js";
import { Transcript, type Line } from "../src/components/Transcript.js";
import { TranscriptHistory } from "../src/components/transcript-history.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { newSession, PaceStore } from "../src/core/sessions.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import type { AgentRunner } from "../src/core/agent.js";
import type { Config } from "../src/shared/types.js";
import { singleVex } from "./routing-fixture.js";

vi.mock("../src/core/routing/pricing.js", async original => {
  const module = await original<typeof import("../src/core/routing/pricing.js")>();
  return { ...module, refreshVersionManifest: async () => module.currentVersionManifest() };
});
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pace-streaming-ui-")); roots.push(root);
  const store = new PaceStore(join(root, "storage")); const session = newSession(root, "manual");
  session.title = "Streaming"; session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  const config: Config = { schemaVersion: 2, routingMode: "manual", defaultRoute: session.route, models: [{ agent: "codex", backend: "acp", model: "gpt-6-sol", efforts: ["high"] }], skillFolder: null };
  const activeSessionId = { current: session.id }; const sessionLines = { current: new Map<string, Line[]>() };
  const jobs = { current: new Map<string, TurnJob>() };
  let visible: Line[] = [];
  const transcript = createTranscriptActions({
    store, activeSessionId, sessionLines, nextId: { current: 1 }, preSessionLines: { current: [] }, lastReasoningTokens: { current: new Map() },
    setLines: value => { visible = typeof value === "function" ? value(visible) : value; }, setProcesses: () => {},
  });
  const runner: AgentRunner = { async run() { return { completed: true, result: "Default result" }; } };
  const runTurn = createTurnRunner({
    turnSequence: { current: 0 }, activeSessionId, jobs, sessionLines, runner,
    promptQueue: { current: new PromptQueue() }, titleAborts: { current: new Map() }, pendingApprovals: { current: new Map() }, pendingQuestions: { current: new Map() }, unreadCompletions: { current: new Set() },
    orchestrator: new Orchestrator(store, runner, singleVex("0:high")), store, rememberSession: () => {}, onTurnStart: () => {},
    setRunningIds: () => {}, ...transcript, restoreTranscript: transcript.renderSessionTurns, resetThoughtUsage: () => {},
    getTurnActivities: (sessionId, turnId) => (sessionLines.current.get(sessionId) ?? []).filter(line => line.sourceId?.startsWith(`turn-${turnId}-`) && line.activity?.completed).map(line => ({ category: line.activity!.category, text: line.text, detail: line.activity!.detail })),
    setStatusFor: () => {}, showApproval: () => {}, showQuestion: () => {}, dismissQuestion: () => {}, setSession: () => {}, setVexState: () => {}, refreshUsage: () => {}, setQueueVersion: () => {}, setProcesses: () => {}, setLiveUsage: () => {}, getConfig: () => config,
  });
  return { root, session, store, config, runner, runTurn, transcript, jobs, activeSessionId, sessionLines, lines: () => sessionLines.current.get(session.id) ?? [], visible: () => visible };
}

it("renders streamed assistant messages while preserving live activity and message order", async () => {
  const env = await fixture();
  env.runner.run = async (_prompt, _project, _route, _thread, output) => {
    await output({ kind: "message", id: "first", text: "Checking", completed: false });
    expect(env.lines().filter(line => line.role === "codex")).toMatchObject([{ streaming: true }]);
    await output({ kind: "message", id: "first", text: "Checking files", completed: false });
    expect(env.lines().filter(line => line.role === "codex")).toMatchObject([{ streaming: true }]);
    await output({ kind: "message", id: "first", text: "Checked files.", completed: true });
    expect(env.lines().filter(line => line.role === "codex")).toMatchObject([{ text: "Checked files." }]);
    await output({ kind: "activity", id: "command", category: "command", title: "Running: npm test", detail: "One test", completed: false });
    expect(new TranscriptHistory().update(env.lines()).live.some(line => line.activity?.category === "command")).toBe(true);
    await output({ kind: "activity", id: "command", category: "command", title: "Ran: npm test", detail: "All tests passed", completed: true });
    await output({ kind: "message", id: "second", text: "Finishing", completed: false });
    expect(env.lines().filter(line => line.role === "codex")).toHaveLength(2);
    await output({ kind: "message", id: "second", text: "Finished.", completed: true });
    expect(env.lines().filter(line => line.role === "codex")).toHaveLength(2);
    return { completed: true, result: "Finished.", threadId: "thread" };
  };
  expect(await env.runTurn("Work", env.session, env.config)).toBe(true);
  expect(env.lines().filter(line => line.role === "codex" || line.role === "activity").map(line => line.text)).toEqual(["Checked files.", "Ran: npm test", "Finished."]);
  expect(new TranscriptHistory().update(env.lines()).live).toEqual([]);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.turns.at(-1)?.result).toBe("Finished.");
  expect(loaded.turns.at(-1)?.publicTranscript?.filter(entry => entry.kind === "activity").map(entry => entry.activity)).toMatchObject([{ detail: "All tests passed" }]);
  for (const lines of [env.lines(), linesFromSession(loaded, 1, reference => reference).lines]) {
    const rendered = renderToString(React.createElement(Transcript, { lines, outputsExpanded: false, detailsExpanded: false, width: 90 }), { columns: 90 });
    expect(rendered.indexOf("Checked files.")).toBeLessThan(rendered.indexOf("npm test"));
    expect(rendered.indexOf("npm test")).toBeLessThan(rendered.indexOf("Finished."));
  }
});

it("settles an activity missing its completion event before the final answer enters history", async () => {
  const env = await fixture();
  env.runner.run = async (_prompt, _project, _route, _thread, output) => {
    await output({ kind: "activity", id: "thought", category: "thinking", title: "Thinking", completed: false });
    await output({ kind: "message", id: "final", text: "Done.", completed: true });
    return { completed: true, result: "Done.", threadId: "thread" };
  };
  expect(await env.runTurn("Work", env.session, env.config)).toBe(true);
  expect(env.lines().find(line => line.activity?.category === "thinking")?.activity?.completed).toBe(true);
  expect(new TranscriptHistory().update(env.lines()).live).toEqual([]);
});

for (const cancelled of [false, true]) it(`flushes partial text once after ${cancelled ? "cancellation" : "stream failure"}`, async () => {
  const env = await fixture();
  env.runner.run = async (_prompt, _project, _route, _thread, output) => {
    await output({ kind: "message", id: "partial", text: "Partial", completed: false });
    await output({ kind: "message", id: "partial", text: "Partial answer", completed: false });
    expect(env.lines().filter(line => line.role === "codex")).toMatchObject([{ streaming: true }]);
    if (cancelled) env.jobs.current.get(env.session.id)!.controller.abort();
    throw new Error("Stream interrupted");
  };
  expect(await env.runTurn("Work", env.session, env.config)).toBe(false);
  expect(env.lines().filter(line => line.role === "codex")).toMatchObject([{ text: "Partial answer" }]);
  expect(new TranscriptHistory().update(env.lines()).live).toEqual([]);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.attempts![0]!.observations.filter(item => item.kind === "answer")).toEqual([{ kind: "answer", eventId: "answer:partial", text: "Partial answer" }]);
});

it("keeps message updates isolated by session and attempt, including background conversations", async () => {
  const env = await fixture();
  env.transcript.addFor(env.session.id, "codex", "Main partial", { sourceId: "main-message" });
  const mainVisible = env.visible();
  env.transcript.addFor("background", "codex", "Background partial", { sourceId: "main-message" });
  env.transcript.addFor("background", "codex", "Background final", { sourceId: "main-message" });
  expect(env.visible()).toBe(mainVisible);
  expect(env.sessionLines.current.get("background")).toMatchObject([{ text: "Background final" }]);
  env.transcript.addFor(env.session.id, "codex", "Another attempt", { sourceId: "other-message" });
  env.transcript.addFor(env.session.id, "codex", "Main final", { sourceId: "main-message" });
  expect(env.lines().map(line => line.text)).toEqual(["Main final", "Another attempt"]);
});

it("updates task snapshots during the turn and restores reasoning summaries behind the detail toggle", async () => {
  const env = await fixture();
  env.runner.run = async (_prompt, _project, _route, _thread, output) => {
    await output({ kind: "tasks", items: [{ text: "Inspect code", completed: false }] });
    expect(env.session.tasks?.[0]).toMatchObject({ text: "Inspect code", completed: false });
    await output({ kind: "activity", id: "thinking", category: "thinking", title: "Thinking", detail: "Checking", completed: false });
    await output({ kind: "activity", id: "thinking", category: "thinking", title: "Thinking", detail: "Checked repository", completed: true });
    await output({ kind: "tasks", items: [{ text: "Inspect code", completed: true }] });
    expect(env.session.tasks?.[0]?.completed).toBe(true);
    return { completed: true, result: "Done" };
  };
  await env.runTurn("Work", env.session, env.config);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  const { lines } = linesFromSession(loaded, 1, reference => reference);
  const render = (expanded: boolean) => renderToString(React.createElement(Transcript, { lines, outputsExpanded: expanded, detailsExpanded: expanded }), { columns: 80 });
  expect(render(false)).not.toContain("Checked repository");
  expect(render(true)).toContain("Checked repository");
  expect(loaded.turns.at(-1)?.publicTranscript?.filter(entry => entry.kind === "activity").map(entry => entry.activity)).toMatchObject([{ category: "thinking", detail: "Checked repository" }]);
});


it("hydrates saved history before background execution creates its first display entry", async () => {
  const env = await fixture();
  env.session.turns = Array.from({ length: 25 }, (_, index) => ({
    prompt: `Saved request ${index}`, result: `Saved final ${index}`, at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
    publicTranscript: [{ id: `comment-${index}`, kind: 'message' as const, role: 'main' as const, text: `Saved commentary ${index}`, at: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString() }],
  }));
  await env.store.save(env.session);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  env.activeSessionId.current = 'another-chat';
  env.runner.run = async () => ({ completed: true, result: 'Background final' });
  expect(await env.runTurn('Background request', loaded, env.config)).toBe(true);
  expect(env.visible()).toEqual([]);
  for (let index = 0; index < 25; index++) {
    expect(env.lines().map(line => line.text)).toContain(`Saved request ${index}`);
    expect(env.lines().map(line => line.text)).toContain(`Saved commentary ${index}`);
    expect(env.lines().map(line => line.text)).toContain(`Saved final ${index}`);
  }
  expect(env.lines().filter(line => line.text === 'Background final')).toHaveLength(1);
  const reloaded = (await env.store.load(env.root, env.session.id))!;
  const restored = linesFromSession(reloaded, 1, p => p).lines.map(line => line.text);
  for (let index = 0; index < 25; index++) expect(restored).toContain(`Saved commentary ${index}`);
  expect(restored.filter(text => text === 'Background final')).toHaveLength(1);
});

it('keeps settled commentary and the final answer in live and restored history while streaming drafts', async () => {
  const env = await fixture();
  env.runner.run = async (_prompt, _project, _route, _thread, output) => {
    await output({ kind: 'message', id: 'comment', text: 'Checking files', completed: false });
    expect(env.lines().filter(line => line.role === 'codex')).toMatchObject([{ text: 'Checking files', streaming: true }]);
    await output({ kind: 'message', id: 'comment', text: 'Checking files', completed: true });
    await output({ kind: 'message', id: 'final', text: 'Done.', completed: false });
    await output({ kind: 'message', id: 'final', text: 'Done.', completed: true });
    return { completed: true, result: 'Done.' };
  };
  expect(await env.runTurn('Work', env.session, env.config)).toBe(true);
  expect(env.lines().filter(line => line.role === 'codex').map(line => line.text)).toEqual(['Checking files', 'Done.']);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(linesFromSession(loaded, 1, p => p).lines.filter(line => line.role === 'codex').map(line => line.text)).toEqual(['Checking files', 'Done.']);
});

it('repairs display of saved concatenated ACP results without changing persisted history', async () => {
  const env = await fixture();
  const turn = { prompt: 'Work', result: 'Checking files\n\nFinal answer', at: '2026-12-11T00:00:00Z', publicTranscript: [
    { id: 'attempt:message:comment', attemptId: 'attempt', role: 'main' as const, kind: 'message' as const, text: 'Checking files', at: '2026-12-11T00:00:00Z' },
    { id: 'attempt:message:answer', attemptId: 'attempt', role: 'main' as const, kind: 'message' as const, text: 'Final answer', at: '2026-12-11T00:00:00Z' },
    { id: 'attempt:final', attemptId: 'attempt', role: 'main' as const, kind: 'message' as const, text: 'Checking files\n\nFinal answer', at: '2026-12-11T00:00:00Z' },
  ] };
  env.session.turns = [turn];
  const original = JSON.stringify(env.session);
  const lines = linesFromSession(env.session, 1, p => p).lines;
  expect(lines.filter(line => line.role === 'codex').map(line => line.text)).toEqual(['Checking files', 'Final answer']);
  expect(JSON.stringify(env.session)).toBe(original);
});

it('runs actual ACP chunks through the TUI and persisted history without draft duplication', async () => {
  const env = await fixture();
  env.session.route = acpRoute;
  env.config.defaultRoute = acpRoute;
  env.config.models = [{ ...acpRoute, efforts: [] }];
  const acp = fixtureRunner('progress');
  env.runner.run = (...args) => acp.run(...args);
  expect(await env.runTurn('Work', env.session, env.config)).toBe(true);
  expect(env.lines().filter(line => line.role === 'codex').map(line => line.text)).toEqual(['First answer', 'Second answer']);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.turns.at(-1)?.result).toBe('Second answer');
  expect(linesFromSession(loaded, 1, p => p).lines.filter(line => line.role === 'codex').map(line => line.text)).toEqual(['First answer', 'Second answer']);
});

it('preserves ACP commentary before commands in both the current and reloaded chat', async () => {
  const env = await fixture();
  const route = { agent: 'codex', backend: 'acp', model: 'test' };
  env.session.route = route; env.config.defaultRoute = route; env.config.models = [{ ...route, efforts: [] }];
  const acp = new AcpRunner('codex', () => messageHistoryAgent());
  const history = new TranscriptHistory();
  env.runner.run = (...args) => acp.run(...args);
  // The actual turn runner receives ACP events and upserts the same rows the view renders.
  expect(await env.runTurn('Work', env.session, env.config)).toBe(true);
  const expected = ['Checking files.', 'Run check', 'Final answer.'];
  expect(history.update(env.lines()).history.flat().filter(line => line.role === 'codex' || line.role === 'activity').map(line => line.text)).toEqual(expected);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.turns.at(-1)?.result).toBe('Final answer.');
  expect(linesFromSession(loaded, 1, p => p).lines.filter(line => line.role === 'codex' || line.role === 'activity').map(line => line.text)).toEqual(expected);
});

it('keeps streaming rows redrawable and commits their final text once in transcript order', () => {
  const history = new TranscriptHistory();
  const draft: Line = { id: 1, role: 'codex', text: 'Partial', spaceBefore: false, streaming: true };
  expect(history.update([draft])).toEqual({ history: [], live: [draft], liveChangedFrom: 0 });
  const next = { ...draft, text: 'Partial answer' };
  expect(history.update([next]).live).toEqual([next]);
  const tool: Line = { id: 2, role: 'activity', text: 'Tool', spaceBefore: false, activity: { category: 'tool', completed: true } };
  const withTool = history.update([next, tool], false, 1);
  expect(withTool.history).toEqual([]);
  expect(withTool.liveChangedFrom).toBe(1);
  const settled = { ...next, streaming: false };
  const state = history.update([settled, tool]);
  expect(state.history.flat().map(line => line.text)).toEqual(['Partial answer', 'Tool']);
  expect(state.live).toEqual([]);
  expect(history.update([settled, tool]).history.flat()).toHaveLength(2);
});

it('persists ACP session state, full tool data and multimodal content through the real turn path', async () => {
  const env = await fixture();
  env.session.route = acpRoute; env.config.defaultRoute = acpRoute; env.config.models = [{ ...acpRoute, efforts: [] }];
  const acp = fixtureRunner('p1-events');
  env.runner.run = (...args) => acp.run(...args);
  expect(await env.runTurn('Work', env.session, env.config)).toBe(true);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.acpSessions?.['native-session']?.subagents.child?.title).toBe('Researcher');
  expect(loaded.acpSessions?.['native-session']?.currentModeId).toBe('read-only');
  expect(loaded.acpSessions?.['native-session']?.compactions.c?.summary).toHaveLength(2);
  const transcript = loaded.turns.at(-1)?.publicTranscript ?? [];
  expect(transcript.find(entry => entry.text === 'Full tool')?.activity?.data).toMatchObject({ rawInput: { command: 'pwd' }, rawOutput: { exitCode: 0 } });
  expect(transcript.find(entry => entry.kind === 'message')?.content).toMatchObject([{ type: 'image', data: 'aGVsbG8=' }, { type: 'audio' }, { type: 'resource_link' }]);
  expect(linesFromSession(loaded, 1, p => p).lines.some(line => line.text.includes('[Image: image/png]'))).toBe(true);
});

it('reloads effective ACP state, notice severity, full plan entries and user message IDs without saving accounts', async () => {
  const env = await fixture();
  env.session.route = acpRoute; env.config.defaultRoute = acpRoute; env.config.models = [{ ...acpRoute, efforts: [] }];
  const acp = fixtureRunner('p12-events'); env.runner.run = (...args) => acp.run(...args);
  expect(await env.runTurn('Work', env.session, env.config)).toBe(true);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.tasks).toMatchObject([{ priority: 'high', status: 'in_progress' }, { priority: 'low', status: 'pending' }]);
  const entries = loaded.turns.at(-1)?.publicTranscript ?? [];
  expect(entries.filter(e => e.kind === 'user').map(e => e.text)).toEqual(['First user', 'Second user']);
  expect(entries.find(e => e.kind === 'system' && e.text.includes('Notice'))?.severity).toBe('warning');
  expect(loaded.acpSessions?.['native-session']?.usage?.cost).toEqual({ amount: 1.25, currency: 'USD' });
  expect(JSON.stringify(loaded)).not.toContain('PRIVATE_ACCOUNT');
  expect(linesFromSession(loaded, 1, p => p).lines.filter(line => line.role === 'you').map(line => line.text)).toContain('First user');
});

it('persists native cancellation as cancelled even without a local AbortSignal', async () => {
  const env = await fixture();
  env.session.route = acpRoute; env.config.defaultRoute = acpRoute; env.config.models = [{ ...acpRoute, efforts: [] }];
  const acp = fixtureRunner('p12-stop-cancelled'); env.runner.run = (...args) => acp.run(...args);
  expect(await env.runTurn('Work', env.session, env.config)).toBe(false);
  const loaded = (await env.store.load(env.root, env.session.id))!;
  expect(loaded.turns.at(-1)?.cancelled).toBe(true);
  expect(loaded.attempts?.find(attempt => attempt.role === 'main')).toMatchObject({ status: 'cancelled', stopReason: 'cancelled' });
});
