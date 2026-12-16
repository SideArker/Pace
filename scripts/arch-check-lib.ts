import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

export type DependencyEdge = {
  from: string;
  to: string;
  kind: "runtime" | "typeOnly";
};

export type LayerViolation = DependencyEdge & {
  rule: string;
};

export type ArchBaseline = {
  runtimeCycles: Array<{
    id: string;
    owningStage: string;
    removalCriterion: string;
    modules: string[];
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
  unexpectedViolations: LayerViolation[];
  staleCycles: string[];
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

/** Replace comments and non-import string literals safely enough for module edge extraction. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        if (c === "\\" && i + 1 < source.length) {
          out += source[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function namedClauseAllTypeOnly(clauseBody: string): boolean {
  const inner = clauseBody.replace(/^\{|\}$/g, "").trim();
  if (!inner) return true;
  const parts = inner.split(",").map(part => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => /^type\s+/.test(part));
}

function isTypeOnlyImportClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (/^type(?:\s*\{|\s+[A-Za-z_$*])/.test(trimmed)) return true;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return namedClauseAllTypeOnly(trimmed);
  }
  return false;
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

export function extractEdges(rootDir: string, srcRel = "src"): { files: string[]; edges: DependencyEdge[] } {
  const srcRoot = join(rootDir, srcRel);
  const absFiles = walkTsFiles(srcRoot);
  const fileSet = new Set(absFiles.map(f => relative(rootDir, f).replace(/\\/g, "/")));
  const edges: DependencyEdge[] = [];

  const staticStmtRe = /(?:^|[;\n])\s*(import|export)\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\3/g;
  const sideEffectImportRe = /(?:^|[;\n])\s*import\s+(['"])([^'"]+)\1/g;
  const dynamicImportRe = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g;

  for (const absFile of absFiles) {
    const from = relative(rootDir, absFile).replace(/\\/g, "/");
    const cleaned = stripComments(readFileSync(absFile, "utf8"));
    const byTarget = new Map<string, "runtime" | "typeOnly">();

    const record = (spec: string, kind: "runtime" | "typeOnly") => {
      const target = resolveRelativeTs(rootDir, absFile, spec);
      if (!target || !fileSet.has(target)) return;
      if (byTarget.get(target) === "runtime") return;
      byTarget.set(target, kind);
    };

    for (const match of cleaned.matchAll(staticStmtRe)) {
      const keyword = match[1]!;
      const clause = match[2]!;
      const spec = match[4]!;
      if (keyword === "import") {
        record(spec, isTypeOnlyImportClause(clause) ? "typeOnly" : "runtime");
      } else {
        const isTypeExport = /^type(?:\s*\{|\s*\*)/.test(clause.trim()) ||
          (clause.trim().startsWith("{") && clause.trim().endsWith("}") && namedClauseAllTypeOnly(clause.trim()));
        record(spec, isTypeExport ? "typeOnly" : "runtime");
      }
    }

    for (const match of cleaned.matchAll(sideEffectImportRe)) {
      record(match[2]!, "runtime");
    }

    for (const match of cleaned.matchAll(dynamicImportRe)) {
      const idx = match.index ?? 0;
      const before = cleaned.slice(Math.max(0, idx - 32), idx);
      const after = cleaned.slice(idx + match[0].length, idx + match[0].length + 24);
      const isTypeNode = /\.\s*[A-Za-z_$]/.test(after.trimStart()[0] === "." ? after : "") && !/\bawait\s*(?:\(\s*)?$/.test(before);
      record(match[2]!, isTypeNode ? "typeOnly" : "runtime");
    }

    for (const [to, kind] of [...byTarget.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      edges.push({ from, to, kind });
    }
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
  const expectedCycles = new Map(baseline.runtimeCycles.map(c => [cycleKey(c.modules), c.id]));
  const actualCycleKeys = new Set(runtimeSccs.map(cycleKey));

  const unexpectedCycles = runtimeSccs.filter(scc => !expectedCycles.has(cycleKey(scc)));
  const staleCycles = baseline.runtimeCycles.filter(c => !actualCycleKeys.has(cycleKey(c.modules))).map(c => c.id);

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
    unexpectedViolations,
    staleCycles,
    staleViolations,
    ok: unexpectedCycles.length === 0 && unexpectedViolations.length === 0 && staleCycles.length === 0 && staleViolations.length === 0,
  };
}
