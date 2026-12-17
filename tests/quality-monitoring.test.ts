import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runAdvisoryEslint, runJscpdReport, runKnipReport } from "../scripts/quality-report.js";

const eslintBin = join(process.cwd(), "tools", "eslint", "node_modules", "eslint", "bin", "eslint.js");
const knipBin = join(process.cwd(), "node_modules", "knip", "bin", "knip.js");
const jscpdBin = join(process.cwd(), "node_modules", "jscpd", "run-jscpd.js");

it("ESLint detects representative correctness regressions", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pace-eslint-test-")));
  try {
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import { createRequire } from "node:module";
const req = createRequire(${JSON.stringify(join(process.cwd(), "tools", "eslint", "package.json"))});
const tseslint = req("typescript-eslint");
const reactHooks = req("eslint-plugin-react-hooks");
export default [{
  files: ["*.ts", "*.tsx", "**/*.ts", "**/*.tsx"],
  languageOptions: { parser: tseslint.parser, parserOptions: { project: "./tsconfig.json", tsconfigRootDir: ${JSON.stringify(dir)} } },
  plugins: { "@typescript-eslint": tseslint.plugin, "react-hooks": reactHooks },
  rules: {
    "no-unreachable": "error",
    "@typescript-eslint/await-thenable": "error",
    "react-hooks/rules-of-hooks": "error",
  },
}];`,
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", jsx: "react-jsx", strict: true }, include: ["sample.tsx"] }),
    );
    writeFileSync(
      join(dir, "sample.tsx"),
      `import { useState } from "react";
export async function bad(flag: boolean) {
  await 123;
  if (flag) { const [v] = useState(0); return v; }
  return 1;
  console.log("unreachable");
}
`,
    );
    const res = spawnSync(process.execPath, [eslintBin, "--config", join(dir, "eslint.config.mjs"), "sample.tsx", "--format", "json"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(res.status, res.stderr || res.stdout).toBe(1);
    const report = JSON.parse(res.stdout) as Array<{ messages: Array<{ ruleId: string }> }>;
    const rules = report[0]!.messages.map(m => m.ruleId);
    expect(rules).toContain("@typescript-eslint/await-thenable");
    expect(rules).toContain("react-hooks/rules-of-hooks");
    expect(rules).toContain("no-unreachable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("Knip detects unused files and exports and fails closed on invalid config", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pace-knip-test-")));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "knip-fixture", private: true, type: "module" }));
    writeFileSync(join(dir, "knip.json"), JSON.stringify({ entry: ["entry.ts"], project: ["*.ts"] }));
    writeFileSync(join(dir, "entry.ts"), `import { used } from "./lib.js"; export const x = used();\n`);
    writeFileSync(join(dir, "lib.ts"), `export function used() { return 1; }\nexport function unusedExport() { return 2; }\n`);
    writeFileSync(join(dir, "orphan.ts"), `export const orphan = true;\n`);

    const res = spawnSync(process.execPath, [knipBin, "--reporter", "json", "--no-progress"], { cwd: dir, encoding: "utf8" });
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { issues?: Array<{ file: string; files?: Array<{ name: string }>; exports?: Array<{ name: string }> }> };
    expect(parsed.issues?.some(i => i.files?.some(f => f.name === "orphan.ts"))).toBe(true);
    expect(parsed.issues?.some(i => i.exports?.some(e => e.name === "unusedExport"))).toBe(true);

    expect(() => runKnipReport(join(dir, "missing-dir"))).toThrow();
    expect(() => runAdvisoryEslint(join(dir, "missing-dir"))).toThrow();
    expect(() => runJscpdReport(join(dir, "missing-dir"))).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("jscpd detects duplicated code blocks in fixtures", () => {
  const dir = mkdtempSync(join(tmpdir(), "pace-jscpd-test-"));
  const out = join(dir, "out");
  try {
    const block = Array.from({ length: 12 }, (_, i) => `  acc += input * ${i + 1} + ${i + 7};`).join("\n");
    writeFileSync(join(dir, "a.ts"), `export function fnA(input: number) {\n  let acc = 0;\n${block}\n  return acc;\n}\n`);
    writeFileSync(join(dir, "b.ts"), `export function fnB(input: number) {\n  let acc = 0;\n${block}\n  return acc;\n}\n`);
    const res = spawnSync(process.execPath, [jscpdBin, "--min-lines", "5", "--min-tokens", "20", "--reporters", "json", "--output", out, "--silent", dir], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const report = JSON.parse(readFileSync(join(out, "jscpd-report.json"), "utf8")) as {
      statistics: { total: { clones: number; duplicatedLines: number } };
    };
    expect(report.statistics.total.clones).toBeGreaterThanOrEqual(1);
    expect(report.statistics.total.duplicatedLines).toBeGreaterThanOrEqual(5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
