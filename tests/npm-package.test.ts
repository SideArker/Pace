import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { expect, it } from "vitest";
import { PACE_VERSION } from "../src/shared/version.js";

it("keeps release metadata synchronized", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const manifest = JSON.parse(readFileSync("versions.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  expect(PACE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  expect(manifest.pace.latest).toBe(PACE_VERSION);
  expect(lock.version).toBe(PACE_VERSION);
  expect(lock.packages[""].version).toBe(PACE_VERSION);
  for (const agentPkg of ["@openai/codex", "@agentclientprotocol/codex-acp"]) {
    expect(pkg.dependencies?.[agentPkg]).toBeUndefined();
    expect(pkg.optionalDependencies?.[agentPkg]).toBeUndefined();
    expect(lock.packages?.[`node_modules/${agentPkg}`]).toBeUndefined();
  }
});

it("ships the runnable CLI, bundled resources and licenses without local data", () => {
  const result = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  const packed = JSON.parse(result) as Record<string, { version: string; files: { path: string }[] }>;
  const pack = Object.values(packed)[0];
  if (process.platform !== "win32") expect(statSync("dist/entrypoints/cli.js").mode & 0o111).not.toBe(0);
  const paths = pack!.files.map(file => file.path);
  expect(pack?.version).toBe(PACE_VERSION);
  expect(paths).toEqual(expect.arrayContaining([
    "dist/entrypoints/cli.js", "dist/shared/version.js", "bin/vex.js", "bin/jev.js",
    "package.json", "routing-prompts.default.json", "versions.json", "README.md", "CHANGELOG.md", "LICENSE",
    "skills/UPSTREAM.md", "skills/LICENSE.mattpocock",
    ...["grill-me", "tdd", "diagnosing-bugs", "code-review", "prototype", "pace-planning", "unslop"].map(name => `skills/${name}/SKILL.md`),
    "skills/unslop/scripts/snapshot.mjs", "skills/unslop/references/visuals.md",
  ]));
  expect(paths.filter(path => !/^(?:dist\/|bin\/|skills\/|package\.json$|routing-prompts\.default\.json$|versions\.json$|README\.md$|CHANGELOG\.md$|LICENSE$)/.test(path))).toEqual([]);
  expect(paths.filter(path => {
    if (!path.startsWith("dist/") || !path.endsWith(".js")) return false;
    const source = path.replace(/^dist\//, "src/").slice(0, -3);
    return !existsSync(`${source}.ts`) && !existsSync(`${source}.tsx`);
  })).toEqual([]);
});
