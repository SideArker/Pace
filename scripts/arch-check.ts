import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runArchitectureCheck, type ArchBaseline } from "./arch-check-lib.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "scripts", "arch-baseline.json");
const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as ArchBaseline;
const report = runArchitectureCheck(root, baseline);

if (!report.ok) {
  if (report.unexpectedCycles.length) {
    console.error("New runtime circular dependencies detected:");
    for (const cycle of report.unexpectedCycles) console.error(`  - ${cycle.join(" <-> ")}`);
  }
  if (report.unexpectedCycleEdges.length) {
    console.error("New runtime edges inside baselined circular dependencies detected:");
    for (const e of report.unexpectedCycleEdges) console.error(`  - [${e.cycleId}] ${e.from} -> ${e.to}`);
  }
  if (report.unexpectedViolations.length) {
    console.error("New prohibited layer dependencies detected:");
    for (const v of report.unexpectedViolations) console.error(`  - [${v.kind}] ${v.from} -> ${v.to} (${v.rule})`);
  }
  if (report.staleCycles.length) {
    console.error(`Retired baseline cycles still listed in scripts/arch-baseline.json: ${report.staleCycles.join(", ")}`);
  }
  if (report.staleCycleEdges.length) {
    console.error("Retired baseline SCC edges still listed in scripts/arch-baseline.json:");
    for (const e of report.staleCycleEdges) console.error(`  - [${e.cycleId}] ${e.from} -> ${e.to}`);
  }
  if (report.staleViolations.length) {
    console.error("Retired baseline violations still listed in scripts/arch-baseline.json:");
    for (const v of report.staleViolations) console.error(`  - ${v}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `arch:check OK (${report.fileCount} files; ${report.runtimeSccs.length} baselined runtime cycle, ${report.violations.length} baselined layer exceptions, 0 new violations)`,
  );
}
