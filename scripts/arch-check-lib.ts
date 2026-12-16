import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { API } from "typescript/unstable/sync";
import {
  SyntaxKind,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamedImports,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  type ExportDeclaration,
  type ImportClause,
  type Node,
} from "typescript/unstable/ast";

export type DependencyEdge = {
  from: string;
  to: string;
  kind: "runtime" | "typeOnly";
};

export type LayerViolation = DependencyEdge & {
  rule: string;
};

export type CycleEdge = {
  from: string;
  to: string;
};

export type ArchBaseline = {
  runtimeCycles: Array<{
    id: string;
    owningStage: string;
    removalCriterion: string;
    modules: string[];
    edges?: CycleEdge[];
  }>;
  violations: Array<{
    from: string;
    to: string;
    kind: "runtime" | "typeOnly";
    rule: string;
    owningStage: string;
    removalCriterion: string;
  }>;
};

export type ArchReport = {
  fileCount: number;
  runtimeSccs: string[][];
  violations: LayerViolation[];
  unexpectedCycles: string[][];
  unexpectedCycleEdges: Array<{ cycleId: string; from: string; to: string }>;
  unexpectedViolations: LayerViolation[];
  staleCycles: string[];
  staleCycleEdges: Array<{ cycleId: string; from: string; to: string }>;
  staleViolations: string[];
  ok: boolean;
};

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out.sort();
}

function resolveRelativeTs(rootDir: string, fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const raw = normalize(join(dirname(fromFile), spec));
  const candidates: string[] = [raw];
  if (raw.endsWith(".js")) {
    const stem = raw.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (raw.endsWith(".jsx")) {
    const stem = raw.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else {
    candidates.push(`${raw}.ts`, `${raw}.tsx`, join(raw, "index.ts"), join(raw, "index.tsx"));
  }
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return relative(rootDir, cand).replace(/\\/g, "/");
    }
  }
  return undefined;
}

function importDeclarationKind(clause: ImportClause | undefined): "runtime" | "typeOnly" {
  // Side-effect import (`import "./side-effect.js"`) runs at module load time.
  if (!clause) return "runtime";
  if (clause.phaseModifier === SyntaxKind.TypeKeyword || Boolean((clause as { isTypeOnly?: boolean }).isTypeOnly)) {
    return "typeOnly";
  }
  if (!clause.name && clause.namedBindings && isNamedImports(clause.namedBindings)) {
    const elements = clause.namedBindings.elements;
    if (elements.length > 0 && elements.every(el => el.isTypeOnly)) return "typeOnly";
  }
  return "runtime";
}

function exportDeclarationKind(node: ExportDeclaration): "runtime" | "typeOnly" {
  if (node.isTypeOnly) return "typeOnly";
  if (node.exportClause && isNamedExports(node.exportClause)) {
    const elements = node.exportClause.elements;
    if (elements.length > 0 && elements.every(el => el.isTypeOnly)) return "typeOnly";
  }
  return "runtime";
}

export function extractEdges(rootDir: string, srcRel = "src"): { files: string[]; edges: DependencyEdge[] } {
  const srcRoot = join(rootDir, srcRel);
  const absFiles = walkTsFiles(srcRoot);
  const fileSet = new Set(absFiles.map(f => relative(rootDir, f).replace(/\\/g, "/")));
  if (!absFiles.length) return { files: [], edges: [] };

  const edges: DependencyEdge[] = [];
  const tempCfgDir = mkdtempSync(join(tmpdir(), "pace-arch-ast-"));
  const tempCfgPath = join(tempCfgDir, "tsconfig.json");
  writeFileSync(
    tempCfgPath,
    JSON.stringify({
      compilerOptions: { jsx: "react-jsx", noEmit: true, skipLibCheck: true, types: [] },
      files: absFiles,
    }),
    "utf8",
  );

  const api = new API({ cwd: rootDir });
  let snapshot: ReturnType<API["updateSnapshot"]> | undefined;
  try {
    snapshot = api.updateSnapshot({ openProject: tempCfgPath });
    const project = snapshot.getProject(tempCfgPath);
    if (!project) throw new Error(`Could not open TypeScript AST project for ${srcRoot}`);

    for (const absFile of absFiles) {
      const sf = project.program.getSourceFile(absFile);
      if (!sf) continue;
      const from = relative(rootDir, absFile).replace(/\\/g, "/");
      const byTarget = new Map<string, "runtime" | "typeOnly">();

      const record = (spec: string, kind: "runtime" | "typeOnly") => {
        const target = resolveRelativeTs(rootDir, absFile, spec);
        if (!target || !fileSet.has(target)) return;
        if (byTarget.get(target) === "runtime") return;
        byTarget.set(target, kind);
      };

      const visit = (node: Node) => {
        if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
          record(node.moduleSpecifier.text, importDeclarationKind(node.importClause));
        } else if (isExportDeclaration(node) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
          record(node.moduleSpecifier.text, exportDeclarationKind(node));
        } else if (
          isImportEqualsDeclaration(node) &&
          isExternalModuleReference(node.moduleReference) &&
          isStringLiteral(node.moduleReference.expression)
        ) {
          record(node.moduleReference.expression.text, node.isTypeOnly ? "typeOnly" : "runtime");
        } else if (
          isImportTypeNode(node) &&
          isLiteralTypeNode(node.argument) &&
          isStringLiteral(node.argument.literal)
        ) {
          record(node.argument.literal.text, "typeOnly");
        } else if (isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
          const arg = node.arguments[0];
          if (arg && (isStringLiteral(arg) || isNoSubstitutionTemplateLiteral(arg))) {
            record(arg.text, "runtime");
          }
        }
        node.forEachChild(visit);
      };

      visit(sf);

      for (const [to, kind] of [...byTarget.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        edges.push({ from, to, kind });
      }
    }
  } finally {
    snapshot?.dispose();
    api.close();
    rmSync(tempCfgDir, { recursive: true, force: true });
  }

  return { files: [...fileSet].sort(), edges };
}

export function findRuntimeSccs(files: string[], edges: DependencyEdge[]): string[][] {
  const adj = new Map<string, string[]>();
  for (const f of files) adj.set(f, []);
  for (const edge of edges) {
    if (edge.kind === "runtime") adj.get(edge.from)?.push(edge.to);
  }
  for (const list of adj.values()) list.sort();

  let index = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, indices.get(w)!));
      }
    }
    if (low.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1 || adj.get(v)?.includes(v)) {
        sccs.push(scc.sort());
      }
    }
  };

  for (const f of files) {
    if (!indices.has(f)) strongConnect(f);
  }
  return sccs.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

function areaOf(path: string): { top: string; sub?: string } {
  const parts = path.split("/");
  return { top: parts[1] ?? "", sub: parts[2] };
}

export function checkLayerRule(edge: DependencyEdge): string | undefined {
  const from = areaOf(edge.from);
  const to = areaOf(edge.to);

  if (from.top === "shared" && to.top !== "shared") return `shared -> ${to.top}`;
  if (from.top === "core" && to.top !== "core" && to.top !== "shared") return `core -> ${to.top}`;
  if (from.top === "integrations" && ["components", "ui", "entrypoints", "remote", "benchmark"].includes(to.top)) {
    return `integrations -> ${to.top}`;
  }
  if (from.top === "remote" && ["components", "ui", "entrypoints", "benchmark"].includes(to.top)) {
    return `remote -> ${to.top}`;
  }
  if (from.top === "ui") {
    const targetArea = to.top === "ui" && to.sub ? `ui/${to.sub}` : to.top;
    if (from.sub === "theme" && !((to.top === "ui" && to.sub === "theme") || to.top === "shared")) {
      return `ui/theme -> ${targetArea}`;
    }
    if (from.sub === "input" && !((to.top === "ui" && (to.sub === "input" || to.sub === "theme")) || to.top === "shared")) {
      return `ui/input -> ${targetArea}`;
    }
    if (from.sub === "primitives" && !((to.top === "ui" && ["primitives", "theme", "input"].includes(to.sub ?? "")) || to.top === "shared")) {
      return `ui/primitives -> ${targetArea}`;
    }
    if (["entrypoints", "benchmark", "remote"].includes(to.top)) {
      return `ui -> ${to.top}`;
    }
  }
  return undefined;
}

export function runArchitectureCheck(rootDir: string, baseline: ArchBaseline, srcRel = "src"): ArchReport {
  const { files, edges } = extractEdges(rootDir, srcRel);
  const runtimeSccs = findRuntimeSccs(files, edges);
  const violations: LayerViolation[] = [];
  for (const edge of edges) {
    const rule = checkLayerRule(edge);
    if (rule) violations.push({ ...edge, rule });
  }

  const cycleKey = (mods: string[]) => [...mods].sort().join("|");
  const expectedCycles = new Map(baseline.runtimeCycles.map(c => [cycleKey(c.modules), c]));
  const actualCycleKeys = new Set(runtimeSccs.map(cycleKey));

  const unexpectedCycles = runtimeSccs.filter(scc => !expectedCycles.has(cycleKey(scc)));
  const staleCycles = baseline.runtimeCycles.filter(c => !actualCycleKeys.has(cycleKey(c.modules))).map(c => c.id);

  // Lock down runtime edges within baselined SCCs so adding a new edge between
  // existing cycle members cannot slip through unnoticed.
  const unexpectedCycleEdges: Array<{ cycleId: string; from: string; to: string }> = [];
  const staleCycleEdges: Array<{ cycleId: string; from: string; to: string }> = [];
  const edgeKey = (from: string, to: string) => `${from}->${to}`;
  for (const scc of runtimeSccs) {
    const baselineEntry = expectedCycles.get(cycleKey(scc));
    if (!baselineEntry?.edges) continue;
    const sccSet = new Set(scc);
    const actualEdges = edges.filter(
      e => e.kind === "runtime" && sccSet.has(e.from) && sccSet.has(e.to),
    );
    const expectedEdgeSet = new Set(baselineEntry.edges.map(e => edgeKey(e.from, e.to)));
    const actualEdgeSet = new Set(actualEdges.map(e => edgeKey(e.from, e.to)));
    for (const e of actualEdges) {
      if (!expectedEdgeSet.has(edgeKey(e.from, e.to))) {
        unexpectedCycleEdges.push({ cycleId: baselineEntry.id, from: e.from, to: e.to });
      }
    }
    for (const e of baselineEntry.edges) {
      if (!actualEdgeSet.has(edgeKey(e.from, e.to))) {
        staleCycleEdges.push({ cycleId: baselineEntry.id, from: e.from, to: e.to });
      }
    }
  }

  const vKey = (v: Pick<LayerViolation, "from" | "to" | "kind" | "rule">) => `${v.kind}:${v.from}->${v.to}:${v.rule}`;
  const expectedViolations = new Set(baseline.violations.map(vKey));
  const actualViolationKeys = new Set(violations.map(vKey));

  const unexpectedViolations = violations.filter(v => !expectedViolations.has(vKey(v)));
  const staleViolations = baseline.violations.filter(v => !actualViolationKeys.has(vKey(v))).map(vKey);

  return {
    fileCount: files.length,
    runtimeSccs,
    violations,
    unexpectedCycles,
    unexpectedCycleEdges,
    unexpectedViolations,
    staleCycles,
    staleCycleEdges,
    staleViolations,
    ok:
      unexpectedCycles.length === 0 &&
      unexpectedCycleEdges.length === 0 &&
      unexpectedViolations.length === 0 &&
      staleCycles.length === 0 &&
      staleCycleEdges.length === 0 &&
      staleViolations.length === 0,
  };
}
