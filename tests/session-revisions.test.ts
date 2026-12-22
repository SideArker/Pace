import { afterEach, expect, it, vi } from "vitest";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { newSession, PaceStore, SessionConflictError } from "../src/core/sessions.js";
import type { SideAnswer, StageAttempt } from "../src/shared/types.js";
import { durableRunner, requiredSave } from "../src/core/task-execution.js";
import type { AgentRunner } from "../src/core/agent.js";
import { limitedAssessment } from "../src/core/task-assessment.js";
import { reapplyChanges } from "../src/core/sessions-revisions.js";
import { transferPublic } from "../src/core/public-transcript.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "pace-revisions-")); roots.push(root);
  const store = new PaceStore(root);
  const session = newSession("/example/project", "auto");
  await store.save(session);
  return { root, store, session };
}
const attempt = (id: string): StageAttempt => ({ id, taskId: "task", generation: 1, stage: "final", role: "main", status: "completed", route: { agent: "codex", backend: "acp" }, startedAt: "now", observations: [] });
const side = (id: string): SideAnswer => ({ id, attemptId: id, question: "Question", snapshotAt: "now", route: { agent: "codex", backend: "acp" }, result: "Answer" });

it("merges JSON objects without mutating inputs or sharing untouched object branches", () => {
  const base = { nested: { main: "before", side: "before", removed: "old" }, stable: { text: "large output" } };
  const desired = { nested: { main: "updated", side: "before" }, stable: { text: "large output" } };
  const latest = { nested: { main: "before", side: "updated", removed: "old" }, stable: { text: "large output" }, unseen: { text: "from disk" } };
  const inputs = structuredClone([base, desired, latest]);
  const result = reapplyChanges(base, desired, latest, "") as typeof latest;
  expect(result).toEqual({ nested: { main: "updated", side: "updated" }, stable: { text: "large output" }, unseen: { text: "from disk" } });
  result.nested.side = "caller edit"; result.stable.text = "caller edit"; result.unseen.text = "caller edit";
  expect([base, desired, latest]).toEqual(inputs);
});

it("rejects stale whole-session snapshots without changing persisted state", async () => {
  const { store, session } = await setup();
  const stale = (await store.load(session.projectPath, session.id))!;
  session.title = "Current"; await store.save(session);
  stale.title = "Stale";
  await expect(store.save(stale)).rejects.toBeInstanceOf(SessionConflictError);
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Current");
});

for (const sideFirst of [false, true]) it(`preserves independent main and side records (${sideFirst ? "side" : "main"} writes first)`, async () => {
  const { root, store, session } = await setup();
  const secondStore = new PaceStore(root);
  const main = (await store.load(session.projectPath, session.id))!;
  const aside = (await secondStore.load(session.projectPath, session.id))!;
  main.route = { agent: "codex", backend: "acp", model: "main-model", effort: "high" }; main.threadId = "main-thread";
  main.attempts = [attempt("main")];
  aside.sideAnswers = [side("side")]; aside.attempts = [{ ...attempt("side"), role: "aside" }];
  const first = sideFirst ? () => secondStore.saveChanges(aside) : () => store.saveChanges(main);
  const second = sideFirst ? () => store.saveChanges(main) : () => secondStore.saveChanges(aside);
  await first(); await second();
  const saved = (await store.load(session.projectPath, session.id))!;
  expect(saved).toMatchObject({ route: main.route, threadId: "main-thread", sideAnswers: [side("side")] });
  expect(saved.attempts?.map(record => record.id).sort()).toEqual(["main", "side"]);
  expect(saved.revision).toBe(3);
});

it("rejects conflicting changes to the same field or attempt", async () => {
  const { store, session } = await setup();
  session.attempts = [attempt("one")]; await store.saveChanges(session);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await store.load(session.projectPath, session.id))!;
  first.attempts![0]!.result = "First"; second.attempts![0]!.result = "Second";
  await store.saveChanges(first);
  await expect(store.saveChanges(second)).rejects.toThrow("attempts.one.result");
  const before = (await store.load(session.projectPath, session.id))!;
  const other = structuredClone(before);
  before.title = "First"; other.title = "Second";
  await store.saveChanges(before);
  await expect(store.saveChanges(other)).rejects.toThrow("title");
});

it("merges independent changes to different fields of the same attempt", async () => {
  const { store, session } = await setup();
  session.attempts = [attempt("one")]; await store.saveChanges(session);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await store.load(session.projectPath, session.id))!;
  first.attempts![0]!.threadId = "thread-one";
  second.attempts![0]!.result = "Completed";
  await store.saveChanges(first);
  await store.saveChanges(second);
  expect((await store.load(session.projectPath, session.id))?.attempts?.[0]).toMatchObject({
    threadId: "thread-one", result: "Completed",
  });
});

it("merges observations appended concurrently by independent session writers", async () => {
  const { root, store, session } = await setup();
  session.attempts = [{ ...attempt("running"), status: "running", observations: [{ kind: "activity", text: "Started" }] }];
  await store.saveChanges(session);

  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.attempts![0]!.observations.push({ kind: "activity", text: "Main writer progress" });
  second.attempts![0]!.observations.push({ kind: "activity", text: "Concurrent writer progress" });

  await store.saveChanges(first, false);
  await expect(secondStore.saveChanges(second, false)).resolves.toBeUndefined();
  expect((await store.load(session.projectPath, session.id))?.attempts?.[0]?.observations).toEqual([
    { kind: "activity", text: "Started" },
    { kind: "activity", text: "Main writer progress" },
    { kind: "activity", text: "Concurrent writer progress" },
  ]);
});

it.each([false, true])("continues durable streamed observations after reconciliation (update=%s)", async update => {
  const { root, store, session } = await setup();
  const runner: AgentRunner = { run: async (_prompt, _cwd, _route, _thread, progress) => {
    const worker = fork(fileURLToPath(new URL("./fixtures/session-worker.ts", import.meta.url)),
      [root, session.projectPath, session.id, "append-observation"],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const workerExit = once(worker, "exit");
    try {
      const [ready] = await once(worker, "message");
      expect(ready).toBe("ready");
      await progress({ kind: "activity", id: "tool", category: "command", title: "inspect", completed: false });
      await progress({ kind: "message", id: "message", text: "Progress" });
      await progress({ kind: "tasks", items: [{ text: "Inspect", completed: false }] });
      worker.send("go");
      const [savedByWorker] = await once(worker, "message");
      expect(savedByWorker).toBe("saved");
      // Thread progress checkpoints through durableRunner, refreshing its canonical attempt.
      await progress({ kind: "thread", text: "thread" });
      expect(session.attempts![0]!.observations.map(item => item.eventId)).toEqual(["competing", "activity:tool", "answer:message", "tasks"]);
      if (update) {
        await progress({ kind: "activity", id: "tool", category: "command", title: "inspect", completed: true, outcome: "success" });
        await progress({ kind: "message", id: "message", text: "Progress complete", completed: true });
        await progress({ kind: "tasks", items: [{ text: "Inspect", completed: true }] });
      }
      return { completed: true, result: "Final answer", threadId: "thread" };
    } finally {
      if (worker.exitCode === null) worker.kill();
      await workerExit;
    }
  } };
  await durableRunner(runner, store, session, "main", "final", false, async id => {
    const record = session.attempts!.find(item => item.id === id)!;
    record.assessment = limitedAssessment(record, session.activeTask, "partial", "decision", false);
    await store.saveChanges(session, false);
  }).run("Inspect", session.projectPath, session.route, undefined, () => {}, undefined, undefined, undefined, undefined, undefined, { disabled: true });
  const saved = (await new PaceStore(root).load(session.projectPath, session.id))!.attempts![0]!;
  expect(saved.status).toBe("completed");
  expect(saved.observations).toEqual([
    { kind: "artifacts", eventId: "competing", paths: ["evidence.md"] },
    { kind: "activity", eventId: "activity:tool", text: `command: inspect${update ? "\nOutcome: success" : ""}` },
    { kind: "answer", eventId: "answer:message", text: update ? "Progress complete" : "Progress" },
    { kind: "tasks", eventId: "tasks", items: [{ text: "Inspect", completed: update }] },
    { kind: "answer", eventId: "final-answer", text: "Final answer" },
  ]);
  expect(saved.assessment!.evidenceCatalog).toMatchObject([
    { observationIndex: 0, source: "artifacts", paths: ["evidence.md"] },
    { observationIndex: 1, source: "activity" }, { observationIndex: 2, source: "answer" },
    { observationIndex: 3, source: "tasks" }, { observationIndex: 4, source: "answer" },
  ]);
});

it.each([
  { stableIds: false, assessedFirst: false }, { stableIds: true, assessedFirst: false },
  { stableIds: false, assessedFirst: true }, { stableIds: true, assessedFirst: true },
])("keeps assessment evidence bound across concurrent observations ($stableIds, $assessedFirst)", async ({ stableIds, assessedFirst }) => {
  const { root, store, session } = await setup();
  session.attempts = [attempt("assessed")];
  await store.saveChanges(session, false);
  const competingStore = new PaceStore(root);
  const competing = (await competingStore.load(session.projectPath, session.id))!;
  const record = session.attempts![0]!;
  record.observations.push({ kind: "artifacts", ...(stableIds ? { eventId: "artifact" } : {}), paths: ["report.md"] });
  record.assessment = limitedAssessment(record, session.activeTask, "partial", "decision", false);
  // Preserve actual criterion links too, without manufacturing verified coverage.
  record.assessment.criteria = [{ id: "goal", criterion: "Inspect", required: true, status: "unknown", evidenceIds: ["assessed:observation:0"], missing: ["Verification"], uncertainty: [] }];
  competing.attempts![0]!.observations.push({ kind: "activity", ...(stableIds ? { eventId: "competing" } : {}), text: "Other writer" });
  if (assessedFirst) {
    await store.saveChanges(session, false);
    await competingStore.saveChanges(competing, false);
  } else {
    await competingStore.saveChanges(competing, false);
    await store.saveChanges(session, false);
  }
  const saved = (await store.load(session.projectPath, session.id))!.attempts![0]!;
  const observationIndex = assessedFirst ? 0 : 1;
  expect(saved.observations.map(item => item.kind)).toEqual(assessedFirst ? ["artifacts", "activity"] : ["activity", "artifacts"]);
  expect(saved.assessment!.evidenceCatalog).toEqual([{ id: `assessed:observation:${observationIndex}`, attemptId: "assessed", observationIndex, source: "artifacts", paths: ["report.md"], verification: "reported" }]);
  expect(saved.assessment!.criteria![0]!.evidenceIds).toEqual([`assessed:observation:${observationIndex}`]);
});

it("does not duplicate identical legacy observations when other attempt fields change", async () => {
  const { store, session } = await setup();
  session.attempts = [attempt("legacy")];
  await store.saveChanges(session, false);
  const competing = (await store.load(session.projectPath, session.id))!;
  for (const snapshot of [session, competing]) snapshot.attempts![0]!.observations.push({ kind: "answer", text: "Same snapshot" });
  session.attempts![0]!.result = "Complete";
  competing.attempts![0]!.durationMs = 10;
  await store.saveChanges(session, false);
  await store.saveChanges(competing, false);
  expect((await store.load(session.projectPath, session.id))!.attempts![0]).toMatchObject({ result: "Complete", durationMs: 10, observations: [{ kind: "answer", text: "Same snapshot" }] });
});

it("merges progress from competing Pace processes after both loaded the same revision", async () => {
  const { root, store, session } = await setup();
  session.attempts = [{ ...attempt("running"), status: "running", observations: [] }];
  await store.saveChanges(session, false);

  const sourceUrl = new URL("../src/core/sessions.ts", import.meta.url).href;
  const worker = [
    `console.log("START " + process.pid);`,
    `const { PaceStore } = await import(${JSON.stringify(sourceUrl)});`,
    `const store = new PaceStore(process.env.PACE_TEST_ROOT);`,
    `const session = await store.load(process.env.PACE_TEST_PROJECT, process.env.PACE_TEST_SESSION);`,
    `if (!session) throw new Error("fixture session missing");`,
    `session.attempts[0].observations.push({ kind: "activity", eventId: process.env.PACE_TEST_WRITER, text: "progress" });`,
    `console.log("READY " + process.pid + " " + session.revision);`,
    `await new Promise(resolve => process.stdin.once("data", resolve));`,
    `await store.saveChanges(session, false);`,
    `process.stdout.write("SAVED " + process.pid + "\\n", () => process.exit(0));`,
  ].join("\n");
  const writers = ["activity:writer-a", "activity:writer-b"].map(writer => spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", worker],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PACE_TEST_ROOT: root,
        PACE_TEST_PROJECT: session.projectPath,
        PACE_TEST_SESSION: session.id,
        PACE_TEST_WRITER: writer,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  ));
  const output = writers.map(writer => {
    let text = "";
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    writer.stdout.setEncoding("utf8");
    writer.stdout.on("data", chunk => {
      text += chunk;
      if (text.includes("READY ")) resolveReady();
    });
    writer.stderr.setEncoding("utf8");
    let errorText = "";
    writer.stderr.on("data", chunk => { errorText += chunk; });
    writer.once("error", error => rejectReady(error));
    writer.once("exit", code => {
      if (code !== 0 && !text.includes("READY ")) rejectReady(new Error(`writer exited before ready (${code}): ${errorText}`));
    });
    return { writer, ready, get text() { return text; } };
  });
  try {
    await Promise.race([
      Promise.all(output.map(item => item.ready)),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`writer barrier timed out: ${output.map(item => item.text).join(" | ")}`)), 8_000)),
    ]);
    const readyPids = output.map(({ text }) => Number(text.match(/READY (\d+)/)?.[1]));
    expect(readyPids.every(Number.isSafeInteger)).toBe(true);
    expect(new Set(readyPids).size).toBe(2);

    const exits = writers.map(writer => once(writer, "exit"));
    for (const writer of writers) writer.stdin.end("go\n");
    const results = await Promise.all(exits);
    expect(results.map(([code]) => code)).toEqual([0, 0]);
    const saved = (await store.load(session.projectPath, session.id))!;
    expect(saved.attempts?.[0]?.observations.map(item => item.eventId).sort()).toEqual([
      "activity:writer-a", "activity:writer-b",
    ]);
  } finally {
    await Promise.all(writers.map(writer => writer.exitCode === null
      ? new Promise<void>(resolve => { writer.once("exit", () => resolve()); writer.kill("SIGKILL"); })
      : Promise.resolve()));
  }
}, 15_000);

it("coalesces the same stable streamed event when writers checkpoint different text lengths", async () => {
  const { root, store, session } = await setup();
  session.attempts = [{ ...attempt("running"), status: "running", observations: [] }];
  await store.saveChanges(session);

  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.attempts![0]!.observations.push({ kind: "answer", eventId: "answer:message-1", text: "Progress" });
  second.attempts![0]!.observations.push({ kind: "answer", eventId: "answer:message-1", text: "Progress continued" });

  await store.saveChanges(first, false);
  await secondStore.saveChanges(second, false);
  expect((await store.load(session.projectPath, session.id))?.attempts?.[0]?.observations).toEqual([
    { kind: "answer", eventId: "answer:message-1", text: "Progress continued" },
  ]);
});

it("keeps the longest text when competing writers update one streamed observation", async () => {
  const { root, store, session } = await setup();
  session.attempts = [{ ...attempt("running"), status: "running", observations: [
    { kind: "activity", text: "command: inspect" },
  ] }];
  await store.saveChanges(session);

  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.attempts![0]!.observations[0]!.text = "command: inspect\nOutcome: complete";
  second.attempts![0]!.observations[0]!.text = "command: inspect\nOutcome: complete\nResult: verified";

  await store.saveChanges(first, false);
  await secondStore.saveChanges(second, false);
  expect((await store.load(session.projectPath, session.id))?.attempts?.[0]?.observations).toEqual([
    { kind: "activity", text: "command: inspect\nOutcome: complete\nResult: verified" },
  ]);
});

it("fails closed when competing writers replace the same observation with divergent content", async () => {
  const { root, store, session } = await setup();
  session.attempts = [{ ...attempt("running"), status: "running", observations: [
    { kind: "activity", eventId: "activity:tool-1", text: "command: inspect" },
  ] }];
  await store.saveChanges(session);

  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.attempts![0]!.observations[0]!.text = "command: inspect\nOutcome: complete";
  second.attempts![0]!.observations[0]!.text = "command: inspect\nOutcome: failed";

  await store.saveChanges(first, false);
  await expect(secondStore.saveChanges(second, false)).rejects.toThrow("observations");
});

it("keeps finalized transcript transfers when a stale progress snapshot saves", async () => {
  const { root, store, session } = await setup();
  const entry = { id: "message", at: "2026-10-22T10:00:00.000Z", role: "main" as const, kind: "message" as const, text: "Progress" };
  session.attempts = [{ ...attempt("one"), status: "running", publicTranscript: [entry] }];
  await store.saveChanges(session);
  const firstStore = new PaceStore(root), secondStore = new PaceStore(root);
  const stale = (await firstStore.load(session.projectPath, session.id))!;
  const finalized = (await secondStore.load(session.projectPath, session.id))!;
  stale.attempts![0]!.publicTranscript!.push({ id: "activity", at: "2026-10-22T10:00:01.000Z", role: "main", kind: "activity", text: "Checking" });
  const completed = finalized.attempts![0]!;
  completed.status = "completed";
  const turn = { prompt: "Task", result: "Done", at: "2026-10-22T10:01:00.000Z" };
  finalized.turns.push(turn);
  transferPublic(finalized, [completed], turn);

  await secondStore.saveChanges(finalized);
  await firstStore.saveChanges(stale);

  const saved = (await store.load(session.projectPath, session.id))!;
  expect(saved.attempts?.[0]).toMatchObject({ status: "completed", publicTurnAt: turn.at });
  expect(saved.attempts?.[0]?.publicTranscript).toBeUndefined();
  expect(saved.turns.at(-1)?.publicTranscript?.map(entry => entry.id)).toEqual(["message"]);
});

it("still rejects divergent edits to an unfinalized public transcript", async () => {
  const { store, session } = await setup();
  session.attempts = [{ ...attempt("one"), publicTranscript: [
    { id: "message", at: "2026-10-22T10:00:00.000Z", role: "main", kind: "message", text: "Original" },
  ] }];
  await store.saveChanges(session);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await store.load(session.projectPath, session.id))!;
  first.attempts![0]!.publicTranscript![0]!.text = "First edit";
  second.attempts![0]!.publicTranscript![0]!.text = "Second edit";

  await store.saveChanges(first);
  await expect(store.saveChanges(second)).rejects.toThrow("attempts.one.publicTranscript");
});

it("tracks spread snapshots by their revision and preserves unseen latest fields", async () => {
  const { store, session } = await setup();
  const spread = { ...session, title: "Main title" };
  await store.update(session, latest => { latest.sideAnswers = [side("side")]; });
  await store.saveChanges(spread);
  expect(spread.sideAnswers).toEqual([side("side")]);
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Main title");
});

it("keeps a spread snapshot usable after many later revisions", async () => {
  const { store, session } = await setup();
  const spread = { ...session, title: "Main title" };
  for (let revision = 0; revision < 2_050; revision++) {
    session.threadTurnCount = revision;
    await store.saveChanges(session);
  }

  await store.saveChanges(spread);
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Main title");
  expect((await store.load(session.projectPath, session.id))?.threadTurnCount).toBe(2_049);
}, 20_000);

it("keeps a cloned snapshot usable after its baseline leaves the strong cache", async () => {
  const { root, store, session } = await setup();
  const owner = (await store.load(session.projectPath, session.id))!;
  const detached = structuredClone(owner);
  const writer = new PaceStore(root);
  for (let revision = 0; revision < 5; revision++) {
    await writer.update(session, latest => { latest.threadTurnCount = revision; }, false);
  }

  detached.title = "Cloned snapshot title";
  await store.saveChanges(detached, false);
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Cloned snapshot title");
  expect((await store.load(session.projectPath, session.id))?.threadTurnCount).toBe(4);
});

it("merges independent appended turns from separate session snapshots", async () => {
  const { root, store, session } = await setup();
  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.turns.push({ prompt: "First", result: "One", at: "2026-10-22T10:00:00.000Z" });
  second.turns.push({ prompt: "Second", result: "Two", at: "2026-10-22T10:00:01.000Z" });
  await store.saveChanges(first);
  await secondStore.saveChanges(second);
  expect((await store.load(session.projectPath, session.id))?.turns.map(turn => turn.prompt)).toEqual(["First", "Second"]);
});

it("serializes overlapping saves that enrich the same appended turn", async () => {
  const { store, session } = await setup();
  const turn = { prompt: "Task", result: "Done", at: "2026-10-22T10:00:00.000Z" };
  session.turns.push(turn);
  const initialSave = store.saveChanges(session);
  session.turns[0]!.activities = [{ id: "activity", category: "command", title: "Check", text: "npm test" }];
  const enrichmentSave = store.saveChanges(session);
  await Promise.all([initialSave, enrichmentSave]);
  expect((await store.load(session.projectPath, session.id))?.turns).toEqual([session.turns[0]]);
});

it("saves successive enrichments of an existing turn while an earlier save is queued", async () => {
  const { store, session } = await setup();
  session.turns.push({ prompt: "Task", result: "Done", at: "2026-10-22T10:00:00.000Z" });
  await requiredSave(store, session);
  session.turns[0]!.steeringPrompts = ["Focus on storage"];
  const steeringSave = requiredSave(store, session);
  session.turns[0]!.activities = [{ category: "command", text: "npm test" }];
  const activitiesSave = requiredSave(store, session);
  await Promise.all([steeringSave, activitiesSave]);
  expect((await store.load(session.projectPath, session.id))?.turns).toEqual(session.turns);
});

for (const appendFirst of [false, true]) it(`merges turn enrichment and a concurrent append (append first: ${appendFirst})`, async () => {
  const { store, session } = await setup();
  session.turns.push({ prompt: "Earlier", result: "Done", at: "2026-10-22T10:00:00.000Z" });
  await requiredSave(store, session);
  const display = (await store.load(session.projectPath, session.id))!;
  display.turns[0]!.activities = [{ category: "command", text: "npm test" }];
  session.turns.push({ prompt: "Next", result: "Done", at: "2026-10-22T10:00:01.000Z" });
  await requiredSave(store, appendFirst ? session : display);
  await requiredSave(store, appendFirst ? display : session);
  expect((await store.load(session.projectPath, session.id))?.turns).toEqual([
    { ...display.turns[0], activities: [{ category: "command", text: "npm test" }] },
    { prompt: "Next", result: "Done", at: "2026-10-22T10:00:01.000Z" },
  ]);
});

it("serializes progress and terminal saves for the same existing attempt", async () => {
  const { store, session } = await setup();
  session.attempts = [{ ...attempt("main"), status: "running" }];
  await requiredSave(store, session);
  session.attempts[0]!.observations.push({ kind: "activity", text: "Checking" });
  const progressSave = requiredSave(store, session);
  session.attempts[0]!.status = "completed";
  session.attempts[0]!.result = "Done";
  const terminalSave = requiredSave(store, session);
  await Promise.all([progressSave, terminalSave]);
  expect((await store.load(session.projectPath, session.id))?.attempts).toEqual(session.attempts);
});

it("keeps unseen attempts when the caller mutates during an in-flight write", async () => {
  const { store, session } = await setup();
  session.attempts = [{ ...attempt("main"), status: "running" }];
  await requiredSave(store, session);
  await store.update(session, latest => { latest.attempts!.push(attempt("aside")); }, false);
  let entered!: () => void, release!: () => void;
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(store, "activate").mockImplementationOnce(async () => { entered(); await gate; });
  session.title = "Main title";
  const save = requiredSave(store, session);
  await writing;
  session.attempts[0]!.status = "completed";
  release(); await save;
  await requiredSave(store, session);
  expect((await store.load(session.projectPath, session.id))?.attempts?.map(item => item.id)).toEqual(["main", "aside"]);
});

it("does not mistake undefined nested fields for concurrent history edits", async () => {
  const { store, session } = await setup();
  session.turns.push({ prompt: "Task", result: "Done", at: "2026-10-22T10:00:00.000Z", stages: [{ objective: "main", route: { agent: "codex", backend: "acp" }, durationMs: 1 }] });
  await requiredSave(store, session);
  const display = (await store.load(session.projectPath, session.id))!;
  session.turns[0]!.stages![0]!.estimatedCostUsd = undefined;
  display.turns[0]!.stages![0]!.estimatedCostUsd = 0.01;
  await requiredSave(store, display);
  await requiredSave(store, session);
  expect(session.turns[0]?.stages?.[0]?.estimatedCostUsd).toBe(0.01);
});

it("merges edits to different fields of the same retained turn", async () => {
  const { store, session } = await setup();
  session.turns.push({ prompt: "Task", result: "Done", at: "now" });
  await requiredSave(store, session);
  const display = (await store.load(session.projectPath, session.id))!;
  display.turns[0]!.activities = [{ category: "command", text: "npm test" }];
  session.turns[0]!.steeringPrompts = ["Focus on storage"];
  await requiredSave(store, display);
  await requiredSave(store, session);
  expect(session.turns[0]).toMatchObject({ activities: display.turns[0]?.activities, steeringPrompts: ["Focus on storage"] });
});

it("rejects history deletion concurrent with enrichment without overwriting saved history", async () => {
  const { store, session } = await setup();
  session.turns.push({ prompt: "Task", result: "Done", at: "now" });
  await requiredSave(store, session);
  const display = (await store.load(session.projectPath, session.id))!;
  display.turns[0]!.activities = [{ category: "command", text: "npm test" }];
  session.turns = [];
  await requiredSave(store, display);
  await expect(requiredSave(store, session)).rejects.toThrow("turns");
  expect((await store.load(session.projectPath, session.id))?.turns).toEqual(display.turns);
});

it("retains conflict detection for local edits made during a write that merged unseen changes", async () => {
  const { store, session } = await setup();
  await store.update(session, latest => { latest.title = "Other writer"; }, false);
  let entered!: () => void, release!: () => void;
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(store, "activate").mockImplementationOnce(async () => { entered(); await gate; });
  session.route = { agent: "codex", backend: "acp", model: "main"  };
  const save = requiredSave(store, session);
  await writing;
  session.title = "Local edit";
  release(); await save;
  expect(session.title).toBe("Local edit");
  await expect(requiredSave(store, session)).rejects.toThrow("title");
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Other writer");
});

it("rejects conflicting contents for the same concurrently appended turn", async () => {
  const { root, store, session } = await setup();
  const secondStore = new PaceStore(root);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.turns.push({ prompt: "First", result: "One", at: "2026-10-22T10:00:00.000Z" });
  second.turns.push({ prompt: "Second", result: "Two", at: "2026-10-22T10:00:00.000Z" });
  await store.saveChanges(first);
  await expect(secondStore.saveChanges(second)).rejects.toThrow("turns.");
});

it("retains all turns and enriched metadata when concurrent append saves merge", async () => {
  const { root, store, session } = await setup();
  const secondStore = new PaceStore(root);
  session.turns = Array.from({ length: 20 }, (_, index) => ({ prompt: `Turn ${index}`, result: "Done", at: `2026-10-22T09:${String(index).padStart(2, "0")}:00.000Z` }));
  await store.saveChanges(session);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await secondStore.load(session.projectPath, session.id))!;
  first.turns = [...first.turns, { prompt: "Turn 20", result: "Done", at: "2026-10-22T10:00:00.000Z" }];
  first.turns[19]!.activities = [{ category: "command", text: "npm test" }];
  second.turns = [...second.turns, { prompt: "Turn 21", result: "Done", at: "2026-10-22T10:00:01.000Z" }];
  await store.saveChanges(first);
  await secondStore.saveChanges(second);
  const turns = (await store.load(session.projectPath, session.id))!.turns;
  expect(turns).toHaveLength(22);
  expect(turns.at(-2)?.prompt).toBe("Turn 20");
  expect(turns.at(-1)?.prompt).toBe("Turn 21");
  expect(turns.at(-3)?.activities).toEqual([{ category: "command", text: "npm test" }]);
});

it("rejects concurrent edits to the same saved turn", async () => {
  const { root, store, session } = await setup();
  session.turns = [{ prompt: "Original", result: "Done", at: "2026-10-22T10:00:00.000Z" }];
  await store.saveChanges(session);
  const first = (await store.load(session.projectPath, session.id))!;
  const second = (await new PaceStore(root).load(session.projectPath, session.id))!;
  first.turns[0]!.result = "First edit";
  second.turns[0]!.result = "Second edit";
  await store.saveChanges(first);
  await expect(new PaceStore(root).saveChanges(second)).rejects.toThrow("turns");
});

it("serializes latest-state updates across independent store instances", async () => {
  const { root, store, session } = await setup();
  const second = new PaceStore(root);
  await Promise.all(Array.from({ length: 8 }, (_, index) => (index % 2 ? store : second).update(session, async latest => {
    await new Promise(resolve => setTimeout(resolve, 1));
    latest.threadTurnCount = (latest.threadTurnCount ?? 0) + 1;
  }, false)));
  expect(await store.load(session.projectPath, session.id)).toMatchObject({ threadTurnCount: 8, revision: 9 });
});

it("leaves failed mutations unwritten and releases the update queue", async () => {
  const { store, session } = await setup();
  await expect(store.update(session, latest => { latest.title = "Bad"; throw new Error("failed mutation"); })).rejects.toThrow("failed mutation");
  expect((await store.load(session.projectPath, session.id))?.title).toBeUndefined();
  await store.update(session, latest => { latest.title = "Good"; });
  expect((await store.load(session.projectPath, session.id))?.title).toBe("Good");
});

it("migrates legacy sessions without a revision and rejects untracked stale baselines", async () => {
  const { root, store, session } = await setup();
  const legacy = { ...session }; delete legacy.revision;
  await writeFile(join(store.sessionDir(session.projectPath), `${session.id}.json`), JSON.stringify(legacy));
  const loaded = (await store.load(session.projectPath, session.id))!;
  loaded.title = "Legacy updated"; await store.saveChanges(loaded);
  expect(loaded.revision).toBe(1);
  const unknown = newSession("/other/project", "auto");
  const otherStore = new PaceStore(root);
  // A non-existent revision cannot stand in for the baseline of a copied object.
  const untracked = { ...unknown, id: session.id, projectPath: session.projectPath, revision: 999, title: "Unknown" };
  await expect(otherStore.saveChanges(untracked)).rejects.toThrow("unknown snapshot baseline");
});
