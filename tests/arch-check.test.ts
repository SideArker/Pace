import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractEdges, runArchitectureCheck, type ArchBaseline } from "../scripts/arch-check-lib.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pace-arch-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

const emptyBaseline: ArchBaseline = { runtimeCycles: [], violations: [] };

describe("architecture checker", () => {
  it("passes the repository against documented baseline exceptions", () => {
    const root = resolve(import.meta.dirname, "..");
    const baseline = JSON.parse(readFileSync(join(root, "scripts", "arch-baseline.json"), "utf8")) as ArchBaseline;
    const report = runArchitectureCheck(root, baseline);
    expect(report.ok).toBe(true);
    expect(report.unexpectedCycles).toEqual([]);
    expect(report.unexpectedViolations).toEqual([]);
    expect(report.staleCycles).toEqual([]);
    expect(report.staleViolations).toEqual([]);
  });

  it("distinguishes type-only cycles and import-type nodes from runtime cycles", () => {
    const dir = createTree({
      "src/components/Transcript.tsx": `import { summarize } from "./shell-runner.js";\nexport type Line = { text: string };\nexport const render = () => summarize();`,
      "src/components/shell-runner.ts": `import type { Line } from "./Transcript.js";\nexport function summarize(): Line { return { text: "ok" }; }`,
      "src/shared/types.ts": `export type Id = string;\nexport type Foo = import("../core/model.js").Model;`,
      "src/core/model.ts": `import type { Id } from "../shared/types.js";\nexport type Model = { id: Id };`,
    });

    const { edges } = extractEdges(dir);
    expect(edges).toContainEqual({ from: "src/components/shell-runner.ts", to: "src/components/Transcript.tsx", kind: "typeOnly" });
    expect(edges).toContainEqual({ from: "src/shared/types.ts", to: "src/core/model.ts", kind: "typeOnly" });

    const report = runArchitectureCheck(dir, emptyBaseline);
    expect(report.runtimeSccs).toEqual([]);
    expect(report.unexpectedCycles).toEqual([]);
    expect(report.unexpectedViolations).toEqual([
      { from: "src/shared/types.ts", to: "src/core/model.ts", kind: "typeOnly", rule: "shared -> core" },
    ]);
  });

  it("rejects new runtime cycles including re-exports and dynamic imports", () => {
    const dir = createTree({
      "src/core/a.ts": `export { bVal } from "./b.js";\nexport const aVal = 1;`,
      "src/core/b.ts": `export const bVal = async () => (await import("./a.js")).aVal;`,
    });

    const report = runArchitectureCheck(dir, emptyBaseline);
    expect(report.ok).toBe(false);
    expect(report.unexpectedCycles).toEqual([["src/core/a.ts", "src/core/b.ts"]]);
  });

  it("rejects prohibited cross-layer edges in ui and core", () => {
    const dir = createTree({
      "src/ui/theme/tokens.ts": `import { bad } from "../primitives/Panel.js";\nexport const t = bad;`,
      "src/ui/primitives/Panel.tsx": `import { x } from "../../core/x.js";\nexport const bad = x;`,
      "src/core/x.ts": `export const x = 1;`,
    });

    const report = runArchitectureCheck(dir, emptyBaseline);
    expect(report.ok).toBe(false);
    expect(report.unexpectedViolations).toEqual([
      { from: "src/ui/primitives/Panel.tsx", to: "src/core/x.ts", kind: "runtime", rule: "ui/primitives -> core" },
      { from: "src/ui/theme/tokens.ts", to: "src/ui/primitives/Panel.tsx", kind: "runtime", rule: "ui/theme -> ui/primitives" },
    ]);
  });

  it("flags stale baseline exceptions once resolved", () => {
    const dir = createTree({
      "src/shared/ok.ts": `export const ok = true;`,
    });
    const staleBaseline: ArchBaseline = {
      runtimeCycles: [],
      violations: [
        { from: "src/shared/ok.ts", to: "src/core/gone.ts", kind: "runtime", rule: "shared -> core", owningStage: "P02", removalCriterion: "done" },
      ],
    };

    const report = runArchitectureCheck(dir, staleBaseline);
    expect(report.ok).toBe(false);
    expect(report.staleViolations).toEqual(["runtime:src/shared/ok.ts->src/core/gone.ts:shared -> core"]);
  });

  it("handles mixed imports/re-exports, side-effects, import().then(), and ignores comments/strings", () => {
    const dir = createTree({
      "src/core/entry.ts": [
        `import "./side.js";`,
        `import { type TypeOnlyA, runtimeB } from "./mixed-import.js";`,
        `import Def, { type TypeOnlyDef } from "./default-mixed.js";`,
        `export { type TypeOnlyE, reexportedVal } from "./mixed-export.js";`,
        `export { type OnlyTypeExport } from "./type-export.js";`,
        `const load = () => import("./dyn.js").then(m => m.v);`,
        `// import { bad } from "./commented.js";`,
        `/* export * from "./block-commented.js"; */`,
        `const text = "import('./string-literal.js')";`,
        `const tpl = \`import { x } from "./template-literal.js"\`;`,
        `export { TypeOnlyA, TypeOnlyDef, TypeOnlyE, runtimeB, Def, load, text, tpl };`,
      ].join("\n"),
      "src/core/side.ts": `export const s = 1;`,
      "src/core/mixed-import.ts": `export type TypeOnlyA = string; export const runtimeB = 1;`,
      "src/core/default-mixed.ts": `export type TypeOnlyDef = number; export default 2;`,
      "src/core/mixed-export.ts": `export type TypeOnlyE = boolean; export const reexportedVal = 3;`,
      "src/core/type-export.ts": `export type OnlyTypeExport = string;`,
      "src/core/dyn.ts": `export const v = 4;`,
      "src/core/commented.ts": `export const bad = 0;`,
      "src/core/block-commented.ts": `export const bad2 = 0;`,
      "src/core/string-literal.ts": `export const bad3 = 0;`,
      "src/core/template-literal.ts": `export const bad4 = 0;`,
    });

    const { edges } = extractEdges(dir);
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/side.ts", kind: "runtime" });
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/mixed-import.ts", kind: "runtime" });
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/default-mixed.ts", kind: "runtime" });
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/mixed-export.ts", kind: "runtime" });
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/type-export.ts", kind: "typeOnly" });
    expect(edges).toContainEqual({ from: "src/core/entry.ts", to: "src/core/dyn.ts", kind: "runtime" });
    expect(edges.some(e => e.to.includes("commented") || e.to.includes("literal"))).toBe(false);
  });

  it("rejects new runtime edges added between members of a baselined SCC", () => {
    const dir = createTree({
      "src/core/a.ts": `import { b } from "./b.js"; export const a = () => b();`,
      "src/core/b.ts": `import { c } from "./c.js"; export const b = () => c();`,
      "src/core/c.ts": `import { a } from "./a.js"; import { b } from "./b.js"; export const c = () => [a, b];`,
    });

    const lockedBaseline: ArchBaseline = {
      runtimeCycles: [
        {
          id: "abc",
          owningStage: "P02",
          removalCriterion: "split",
          modules: ["src/core/a.ts", "src/core/b.ts", "src/core/c.ts"],
          edges: [
            { from: "src/core/a.ts", to: "src/core/b.ts" },
            { from: "src/core/b.ts", to: "src/core/c.ts" },
            { from: "src/core/c.ts", to: "src/core/a.ts" },
          ],
        },
      ],
      violations: [],
    };

    const report = runArchitectureCheck(dir, lockedBaseline);
    expect(report.ok).toBe(false);
    expect(report.unexpectedCycles).toEqual([]);
    expect(report.unexpectedCycleEdges).toEqual([
      { cycleId: "abc", from: "src/core/c.ts", to: "src/core/b.ts" },
    ]);
  });
});
