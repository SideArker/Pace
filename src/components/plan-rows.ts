import { wrapDisplayText } from "./display-wrap.js";

export type PlanCalloutKind = "review" | "important" | "info" | "tip" | "warning" | "caution" | "decision";
export type FileChangeAction = "NEW" | "MODIFY" | "DELETE";

export type PlanSection = {
  label: string;
  level: 1 | 2 | 3;
  rowIndex: number;
  accent?: PlanCalloutKind;
};

export type PlanRow = {
  kind:
    | "h1" | "h2" | "h3" | "h4"
    | "file-change"
    | "callout-label" | "callout"
    | "task" | "bullet" | "numbered"
    | "code-fence" | "code"
    | "quote" | "rule" | "blank" | "text";
  text: string;
  quote?: string;
  section: string;
  accent?: PlanCalloutKind;
  action?: FileChangeAction;
  checked?: boolean;
  prefix?: string;
  continuation?: boolean;
  lang?: string;
};

export type ParsedPlan = {
  title: string;
  rows: PlanRow[];
  sections: PlanSection[];
};

const CALLOUT_MAP: Record<string, { label: string; kind: PlanCalloutKind }> = {
  "USER REVIEW": { label: "User Review", kind: "review" },
  IMPORTANT: { label: "Important", kind: "important" },
  NOTE: { label: "Note", kind: "info" },
  INFO: { label: "Info", kind: "info" },
  TIP: { label: "Tip", kind: "tip" },
  WARNING: { label: "Warning", kind: "warning" },
  CAUTION: { label: "Caution", kind: "caution" },
  DECISION: { label: "Decision", kind: "decision" },
};

const SECTION_ACCENTS: Record<string, PlanCalloutKind> = {
  "USER REVIEW": "review",
  "USER REVIEW REQUIRED": "review",
  IMPORTANT: "important",
  INFO: "info",
  NOTE: "info",
  TIP: "tip",
  WARNING: "warning",
  CAUTION: "caution",
  RISK: "caution",
  RISKS: "caution",
  DECISION: "decision",
};

export function stripInlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();
}

function formatFileChangeTarget(raw: string): string {
  const link = /^\[([^\]]+)\]\(([^)]+)\)(.*)$/.exec(raw.trim());
  if (!link) return stripInlineMarkdown(raw);
  const label = link[1]!.trim();
  const href = link[2]!.replace(/^file:\/\/\//i, "/").trim();
  const rest = stripInlineMarkdown(link[3] ?? "");
  const pathPart = href.endsWith(label) && href !== label ? `${label} · ${href}` : label;
  return rest ? `${pathPart} ${rest}` : pathPart;
}

export function formatPlanComment(section: string, quote: string, comment: string, planLabel?: string): string {
  const header = planLabel ? `Revise plan (${planLabel}) using comment below.` : "Revise plan using comment below.";
  const quoted = quote.split("\n").map(line => `> ${line}`).join("\n");
  const feedback = comment.trim().split("\n").map((line, index) => (index === 0 ? `- ${line}` : `  ${line}`)).join("\n");
  return `${header}\n\n[${section || "Plan"}]\n${quoted}\n${feedback}`;
}

export function parsePlanDocument(markdown: string, bodyWidth = 80): ParsedPlan {
  const width = Math.max(20, bodyWidth);
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const rows: PlanRow[] = [];
  const sections: PlanSection[] = [];
  let title = "Plan";
  let currentSection = "Plan";
  let currentH2Index: number | undefined;
  let inCode = false;
  let inHtmlComment = false;
  let activeCallout: PlanCalloutKind | undefined;

  const pushBlank = () => {
    if (rows.length && rows.at(-1)?.kind !== "blank") {
      rows.push({ kind: "blank", text: "", section: currentSection });
    }
  };

  const pushWrapped = (
    text: string,
    kind: PlanRow["kind"],
    options: { prefix?: string; continuationPrefix?: string; quote?: string; accent?: PlanCalloutKind; checked?: boolean } = {},
  ) => {
    const firstPrefix = options.prefix ?? "";
    const nextPrefix = options.continuationPrefix ?? firstPrefix;
    const avail = Math.max(12, width - Math.max(firstPrefix.length, nextPrefix.length));
    const wrapped = wrapDisplayText(text, avail);
    for (let i = 0; i < wrapped.length; i++) {
      rows.push({
        kind,
        text: wrapped[i]!,
        prefix: i === 0 ? firstPrefix : nextPrefix,
        continuation: i > 0,
        quote: options.quote ?? text,
        section: currentSection,
        accent: options.accent,
        checked: options.checked,
      });
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (inHtmlComment) {
      if (trimmed.includes("-->")) inHtmlComment = false;
      continue;
    }
    if (!inCode && trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inHtmlComment = true;
      continue;
    }

    const fence = /^```(.*)$/.exec(trimmed);
    if (fence) {
      activeCallout = undefined;
      if (!inCode) {
        inCode = true;
        const lang = fence[1]!.trim();
        rows.push({ kind: "code-fence", text: lang ? lang.toUpperCase() : "CODE", lang, section: currentSection });
      } else {
        inCode = false;
      }
      continue;
    }

    if (inCode) {
      rows.push({ kind: "code", text: rawLine, quote: rawLine.trim() || undefined, section: currentSection });
      continue;
    }

    if (!trimmed) {
      activeCallout = undefined;
      pushBlank();
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      activeCallout = undefined;
      rows.push({ kind: "rule", text: "", section: currentSection });
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      activeCallout = undefined;
      const level = heading[1]!.length as 1 | 2 | 3 | 4;
      const rawContent = heading[2]!.trim();
      const fileChange = level >= 3 ? /^\[(NEW|MODIFY|DELETE)\]\s+(.+)$/i.exec(rawContent) : null;
      if (fileChange) {
        const action = fileChange[1]!.toUpperCase() as FileChangeAction;
        const target = formatFileChangeTarget(fileChange[2]!);
        rows.push({
          kind: "file-change",
          action,
          text: target,
          quote: `[${action}] ${stripInlineMarkdown(fileChange[2]!)}`,
          section: currentSection,
        });
        continue;
      }

      const label = stripInlineMarkdown(rawContent);
      if (level === 1 && title === "Plan") title = label;
      let accent: PlanCalloutKind | undefined;
      if (level === 2) {
        currentSection = label;
        accent = SECTION_ACCENTS[label.toUpperCase()];
      }
      const rowIndex = rows.length;
      rows.push({
        kind: `h${level}` as "h1" | "h2" | "h3" | "h4",
        text: label,
        quote: label,
        section: level === 1 ? label : currentSection,
        accent,
      });
      if (level !== 4) {
        const sectionIndex = sections.length;
        sections.push({ label, level, rowIndex, accent });
        if (level === 2) currentH2Index = sectionIndex;
      }
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      const inner = quoteMatch[1]!.trim();
      const calloutStart = /^\[!(USER REVIEW|IMPORTANT|NOTE|INFO|TIP|WARNING|CAUTION|DECISION)\]\s*(.*)$/i.exec(inner);
      if (calloutStart) {
        const entry = CALLOUT_MAP[calloutStart[1]!.toUpperCase()]!;
        activeCallout = entry.kind;
        if (currentH2Index !== undefined && !sections[currentH2Index]!.accent) {
          sections[currentH2Index]!.accent = activeCallout;
          const h2Row = rows[sections[currentH2Index]!.rowIndex];
          if (h2Row && !h2Row.accent) h2Row.accent = activeCallout;
        }
        rows.push({ kind: "callout-label", text: entry.label, section: currentSection, accent: activeCallout });
        const rest = stripInlineMarkdown(calloutStart[2]!);
        if (rest) pushWrapped(rest, "callout", { prefix: "│ ", accent: activeCallout });
        continue;
      }
      const clean = stripInlineMarkdown(inner);
      if (!clean) continue;
      if (activeCallout) {
        pushWrapped(clean, "callout", { prefix: "│ ", accent: activeCallout });
      } else {
        pushWrapped(clean, "quote", { prefix: "│ " });
      }
      continue;
    }

    activeCallout = undefined;

    const taskMatch = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(rawLine);
    if (taskMatch) {
      const indent = " ".repeat(Math.min(4, Math.floor(taskMatch[1]!.length / 2) * 2));
      const checked = taskMatch[2]!.toLowerCase() === "x";
      const clean = stripInlineMarkdown(taskMatch[3]!);
      pushWrapped(clean, "task", {
        prefix: `${indent}${checked ? "☑" : "☐"} `,
        continuationPrefix: `${indent}  `,
        quote: clean,
        checked,
      });
      continue;
    }

    const bulletMatch = /^(\s*)[-*+]\s+(.+)$/.exec(rawLine);
    if (bulletMatch) {
      const indent = " ".repeat(Math.min(4, Math.floor(bulletMatch[1]!.length / 2) * 2));
      const clean = stripInlineMarkdown(bulletMatch[2]!);
      pushWrapped(clean, "bullet", {
        prefix: `${indent}• `,
        continuationPrefix: `${indent}  `,
        quote: clean,
      });
      continue;
    }

    const numberedMatch = /^(\s*)(\d+)\.\s+(.+)$/.exec(rawLine);
    if (numberedMatch) {
      const indent = " ".repeat(Math.min(4, Math.floor(numberedMatch[1]!.length / 2) * 2));
      const num = `${numberedMatch[2]!}. `;
      const clean = stripInlineMarkdown(numberedMatch[3]!);
      pushWrapped(clean, "numbered", {
        prefix: `${indent}${num}`,
        continuationPrefix: `${indent}${" ".repeat(num.length)}`,
        quote: clean,
      });
      continue;
    }

    const clean = stripInlineMarkdown(trimmed);
    pushWrapped(clean, "text", { quote: clean });
  }

  while (rows.at(-1)?.kind === "blank") rows.pop();
  return { title, rows, sections };
}
