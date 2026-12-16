import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

type EslintFileReport = {
  filePath: string;
  messages: Array<{ ruleId: string | null; severity: number; message: string; line: number }>;
};

type KnipJsonReport = {
  files?: string[];
  issues?: Array<{
    file: string;
    dependencies?: Array<{ name: string }>;
    devDependencies?: Array<{ name: string }>;
    exports?: Array<{ name: string }>;
    types?: Array<{ name: string }>;
    unlisted?: Array<{ name: string }>;
    unresolved?: Array<{ name: string }>;
    files?: Array<{ name: string }>;
  }>;
};

type JscpdJsonReport = {
  statistics?: {
    total?: {
      clones: number;
      duplicatedLines: number;
      lines: number;
      percentage: number;
      sources: number;
    };
  };
};

export function runAdvisoryEslint(cwd = root): { files: number; errors: number; warnings: number; byRule: Record<string, number> } {
  const eslintBin = join(cwd, "tools", "eslint", "node_modules", "eslint", "bin", "eslint.js");
  const res = spawnSync(process.execPath, [eslintBin, ".", "--format", "json"], {
    cwd,
    env: { ...process.env, PACE_ESLINT_ADVISORY: "1" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw new Error(`ESLint failed to launch: ${res.error.message}`);
  if (res.status === null || res.status >= 2) {
    throw new Error(`ESLint failed with exit code ${String(res.status)}: ${res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout) as EslintFileReport[];
  const byRule: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const file of parsed) {
    for (const msg of file.messages) {
      if (msg.severity === 2) errors++;
      else warnings++;
      const key = msg.ruleId ?? "fatal";
      byRule[key] = (byRule[key] ?? 0) + 1;
    }
  }
  return { files: parsed.length, errors, warnings, byRule };
}

export function runKnipReport(cwd = root): {
  unusedFiles: number;
  unusedDeps: number;
  unusedDevDeps: number;
  unusedExports: number;
  unusedTypes: number;
  unlisted: number;
  unresolved: number;
} {
  const knipBin = join(cwd, "node_modules", "knip", "bin", "knip.js");
  const res = spawnSync(process.execPath, [knipBin, "--reporter", "json", "--no-progress"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw new Error(`Knip failed to launch: ${res.error.message}`);
  if (res.status === null || res.status > 1) {
    throw new Error(`Knip failed with exit code ${String(res.status)}: ${res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout) as KnipJsonReport;
  const issues = parsed.issues ?? [];
  let unusedFiles = parsed.files?.length ?? 0;
  let unusedDeps = 0;
  let unusedDevDeps = 0;
  let unusedExports = 0;
  let unusedTypes = 0;
  let unlisted = 0;
  let unresolved = 0;
  for (const issue of issues) {
    unusedFiles += issue.files?.length ?? 0;
    unusedDeps += issue.dependencies?.length ?? 0;
    unusedDevDeps += issue.devDependencies?.length ?? 0;
    unusedExports += issue.exports?.length ?? 0;
    unusedTypes += issue.types?.length ?? 0;
    unlisted += issue.unlisted?.length ?? 0;
    unresolved += issue.unresolved?.length ?? 0;
  }
  return { unusedFiles, unusedDeps, unusedDevDeps, unusedExports, unusedTypes, unlisted, unresolved };
}

export function runJscpdReport(cwd = root): {
  clones: number;
  duplicatedLines: number;
  lines: number;
  percentage: number;
  sources: number;
} {
  const jscpdBin = join(cwd, "node_modules", "jscpd", "run-jscpd.js");
  const outDir = mkdtempSync(join(tmpdir(), "pace-jscpd-"));
  try {
    const res = spawnSync(process.execPath, [jscpdBin, "--reporters", "json", "--output", outDir, "--silent"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) throw new Error(`jscpd failed to launch: ${res.error.message}`);
    if (res.status !== 0) {
      throw new Error(`jscpd failed with exit code ${String(res.status)}: ${res.stderr || res.stdout}`);
    }
    const raw = readFileSync(join(outDir, "jscpd-report.json"), "utf8");
    const parsed = JSON.parse(raw) as JscpdJsonReport;
    const total = parsed.statistics?.total;
    if (!total) throw new Error("jscpd JSON report missing statistics.total");
    return {
      clones: total.clones,
      duplicatedLines: total.duplicatedLines,
      lines: total.lines,
      percentage: Number(total.percentage.toFixed(2)),
      sources: total.sources,
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("quality-report.ts")) {
  const eslint = runAdvisoryEslint(root);
  const knip = runKnipReport(root);
  const jscpd = runJscpdReport(root);
  console.log("=== Pace Quality Monitoring Report (Advisory) ===");
  console.log(`ESLint advisory: ${eslint.errors} errors, ${eslint.warnings} warnings across ${eslint.files} files`);
  for (const [rule, count] of Object.entries(eslint.byRule).sort((a, b) => b[1] - a[1])) {
    console.log(`  - ${rule}: ${count}`);
  }
  console.log(
    `Knip candidates: ${knip.unusedFiles} unused files, ${knip.unusedDeps} deps, ${knip.unusedDevDeps} devDeps, ${knip.unusedExports} exports, ${knip.unusedTypes} types, ${knip.unlisted} unlisted, ${knip.unresolved} unresolved`,
  );
  console.log(
    `jscpd duplication: ${jscpd.clones} clones, ${jscpd.duplicatedLines}/${jscpd.lines} lines (${jscpd.percentage}%) across ${jscpd.sources} files`,
  );
}
