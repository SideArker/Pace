import { expect, it } from "vitest";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaceStore, newSession, projectKey } from "../src/core/sessions.js";
import { importProductionHistory } from "../src/core/history-import.js";

it("imports production history as an idempotent isolated snapshot and preserves existing development conversations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-history-import-"));
  try {
    const productionHome = join(root, "production");
    const developmentHome = join(root, "development");
    const projectPath = join(root, "project");
    const production = new PaceStore(productionHome);
    const development = new PaceStore(developmentHome);

    const imported = newSession(projectPath, "manual");
    imported.title = "Production conversation";
    imported.threadId = "native-production-thread";
    imported.agentSession = { agent: "codex", backend: "acp", id: "native-production-thread" };
    imported.planArtifact = `artifacts/plan-${imported.id.slice(0, 8)}.pace-plan.md`;
    imported.turns.push({
      prompt: "Keep this prompt",
      result: "Keep this transcript",
      at: "2026-12-01T10:00:00.000Z",
      route: imported.route,
      threadId: "native-production-thread",
      artifacts: ["artifacts/notes.md", ".pace/artifacts/project-note.md"],
    });
    await production.saveChanges(imported, false);

    const productionConversation = production.conversationDir(projectPath, imported.id);
    await mkdir(join(productionConversation, "artifacts"), { recursive: true });
    await mkdir(join(projectPath, ".pace", "artifacts"), { recursive: true });
    await writeFile(join(productionConversation, "artifacts", "notes.md"), "session artifact\n");
    await writeFile(join(productionConversation, "artifacts", imported.planArtifact.slice("artifacts/".length)), "plan artifact\n");
    await writeFile(join(projectPath, ".pace", "artifacts", "project-note.md"), "project artifact\n");
    const productionPath = join(production.sessionDir(projectPath), `${imported.id}.json`);
    await writeFile(`${productionPath}.execution`, "production lock fixture");
    const sourceBytes = await readFile(productionPath);

    const collision = newSession(projectPath, "manual");
    collision.id = "22222222-2222-4222-8222-222222222222";
    collision.title = "Production title that must not replace development";
    await production.saveChanges(collision, false);
    const developmentCollision = newSession(projectPath, "manual");
    developmentCollision.id = collision.id;
    developmentCollision.title = "Existing development conversation";
    developmentCollision.turns.push({ prompt: "Local only", result: "Keep it", at: new Date().toISOString() });
    await development.saveChanges(developmentCollision, false);

    const first = await importProductionHistory(development, productionHome);
    expect(first).toMatchObject({ imported: 1, alreadyPresent: 1, invalid: 0, conflicts: 0, artifactsCopied: 3, artifactsMissing: 0 });
    const saved = await development.load(projectPath, imported.id);
    expect(saved).toMatchObject({
      id: imported.id,
      title: "Production conversation",
      projectPath,
      planArtifact: imported.planArtifact,
      turns: [{ prompt: "Keep this prompt", result: "Keep this transcript", artifacts: ["artifacts/notes.md", "artifacts/project-project-note.md"] }],
    });
    expect(saved).not.toHaveProperty("threadId");
    expect(saved).not.toHaveProperty("agentSession");
    expect(saved?.turns[0]).not.toHaveProperty("threadId");
    expect(await readFile(join(development.conversationDir(projectPath, imported.id), "artifacts", "notes.md"), "utf8")).toBe("session artifact\n");
    expect(await readFile(join(development.conversationDir(projectPath, imported.id), "artifacts", "project-project-note.md"), "utf8")).toBe("project artifact\n");
    expect(await readFile(join(development.conversationDir(projectPath, imported.id), "artifacts", imported.planArtifact.slice("artifacts/".length)), "utf8")).toBe("plan artifact\n");
    expect((await development.load(projectPath, collision.id))?.title).toBe("Existing development conversation");
    expect(await readFile(productionPath)).toEqual(sourceBytes);
    await expect(stat(join(development.sessionDir(projectPath), `${imported.id}.json.execution`))).rejects.toMatchObject({ code: "ENOENT" });

    const second = await importProductionHistory(development, productionHome);
    expect(second).toMatchObject({ imported: 0, alreadyPresent: 2, invalid: 0, conflicts: 0, artifactsCopied: 0 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("refuses overlapping production and development Pace homes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-history-overlap-"));
  try {
    const store = new PaceStore(join(root, "pace"));
    await expect(importProductionHistory(store, join(root, "pace", "production"))).rejects.toThrow("must be separate");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("imports read-only legacy conversation files with referenced artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-history-legacy-import-"));
  try {
    const productionHome = join(root, "production");
    const development = new PaceStore(join(root, "development"));
    const projectPath = join(root, "project");
    const sourceDirectory = join(productionHome, "sessions", projectKey(projectPath));
    await mkdir(join(sourceDirectory, "33333333-3333-4333-8333-333333333333", "artifacts"), { recursive: true });
    const source = {
      ...newSession(projectPath, "manual"),
      schemaVersion: undefined,
      id: "33333333-3333-4333-8333-333333333333",
      title: "Older production conversation",
      route: { model: "gpt-6.2-sol", effort: "high" },
      threadId: "production-native-thread",
      agentSession: undefined,
      turns: [{ prompt: "Old request", result: "Old transcript", at: "2026-12-01T10:00:00.000Z", artifacts: ["artifacts/evidence.md"] }],
    };
    const sourceFile = join(sourceDirectory, `${source.id}.json`);
    const sourceBytes = JSON.stringify(source);
    await writeFile(sourceFile, sourceBytes);
    await writeFile(join(sourceDirectory, source.id, "artifacts", "evidence.md"), "legacy evidence\n");

    expect(await importProductionHistory(development, productionHome)).toMatchObject({ imported: 1, invalid: 0, conflicts: 0, artifactsCopied: 1 });
    const imported = await development.load(projectPath, source.id);
    expect(imported).toMatchObject({ id: source.id, title: "Older production conversation", legacySourceId: source.id, turns: [{ prompt: "Old request", result: "Old transcript", artifacts: ["artifacts/evidence.md"] }] });
    expect(imported).not.toHaveProperty("threadId");
    expect(imported).not.toHaveProperty("agentSession");
    expect(await readFile(join(development.conversationDir(projectPath, source.id), "artifacts", "evidence.md"), "utf8")).toBe("legacy evidence\n");
    expect(await readFile(sourceFile, "utf8")).toBe(sourceBytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("detects production and development homes that overlap through a symlink", async () => {
  const root = await mkdtemp(join(tmpdir(), "pace-history-symlink-"));
  try {
    const productionHome = join(root, "production");
    await mkdir(productionHome, { recursive: true });
    const alias = join(root, "production-alias");
    await symlink(productionHome, alias, "dir");
    const development = new PaceStore(join(alias, "development"));
    await expect(importProductionHistory(development, productionHome)).rejects.toThrow("must be separate");
  } finally { await rm(root, { recursive: true, force: true }); }
});
