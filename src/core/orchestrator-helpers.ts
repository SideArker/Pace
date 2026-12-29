import { existsSync, statSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolvePaceHome } from "../shared/pace-home.js";
import { resolve, isAbsolute, join, dirname } from "node:path";
import type { Session, TurnSummary, Usage } from "../shared/types.js";
import { sumUsage } from "../shared/usage.js";
import { stripImageTokensForPrompt } from "../shared/attachments.js";
import type { RoutingPrompts } from "./routing/routing-prompts.js";
import type { StageRecord } from "./orchestrator.js";
export async function awaitRouting<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work;
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(
        signal.reason ??
          new DOMException("This operation was aborted", "AbortError"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
export function addUsage(stages: StageRecord[]): Usage | undefined {
  const values = stages.map((stage) => stage.usage);
  if (values.some((value) => !value)) return undefined;
  return values.reduce<Usage>(
    (sum, usage) => sumUsage(sum, usage!),
    {
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    },
  );
}
export function handoffPrompt(
  request: string,
  turns: TurnSummary[],
  prompts: RoutingPrompts,
  priorHandoff?: string,
  task?: Session["activeTask"],
): string {
  const objective = prompts.handoff.scoutObjective;
  const conversation = turns
    .slice(-10)
    .map((turn) => ({ user: stripImageTokensForPrompt(turn.prompt, turn.attachments ?? []).slice(0, 1000), route: turn.route, artifacts: turn.artifacts, assistant: turn.result.slice(0, 1000) }));
  return `${objective} ${prompts.handoff.instructions}\n\n${prompts.handoff.recentConversationLabel}\n${JSON.stringify(conversation)}\n\nTask goal and constraints:\n${JSON.stringify(task ? { goal: task.originalRequest, instructions: task.instructions, constraints: task.constraints, latestOutcome: task.latestOutcome, criteria: task.criteria } : undefined)}\n\n${prompts.handoff.originalRequestLabel}\n${request}${priorHandoff ? `\n\nVerified scout report to use when planning:\n${priorHandoff}` : ""}`;
}
export function retainedConversationPrompt(prompt: string, session: Session, role: "main" | "verifier" = "main"): string {
  if (session.threadId) return prompt;
  const retained = session.turns.slice(-20).filter(turn => !turn.failed);
  const represented = new Set(retained.flatMap(turn => turn.steeringRecordIds ?? []));
  const legacyTexts = new Set(retained.filter(turn => !turn.steeringRecordIds).flatMap(turn => turn.steeringPrompts ?? []));
  const steering = (session.steeringRecords ?? []).filter(record =>
    record.state === "delivered" && !record.inactive && record.role === role &&
    record.taskId === session.activeTask?.id && !represented.has(record.id) && !legacyTexts.has(record.text) && !prompt.includes(record.text),
  ).map(record => ({ id: record.id, text: record.text }));
  const turns = retained.map(turn => {
    const linked = turn.steeringRecordIds?.map(id => session.steeringRecords?.find(record => record.id === id)).filter(record =>
      record?.state === "delivered" && !record.inactive && record.role === role && record.taskId === session.activeTask?.id,
    ).map(record => record!.text);
    const prompts = linked ?? turn.steeringPrompts;
    return { route: turn.route, artifacts: turn.artifacts, user: stripImageTokensForPrompt(turn.prompt, turn.attachments ?? []).slice(0, 2000), ...(prompts?.length ? { steering: prompts } : {}), assistant: turn.result.slice(0, 3000) };
  });
  if (!turns.length && !steering.length) return prompt;
  return `Continue this conversation using only the retained exchanges below. The current user request follows the history.\n\nTask goal and constraints:\n${JSON.stringify(session.activeTask)}\nOlder or excess text is omitted; read referenced artifacts and saved public evidence when needed.\n\nRetained conversation:\n${JSON.stringify(turns)}${steering.length ? `\n\nDelivered steering for the active task:\n${JSON.stringify(steering)}` : ""}\n\nCurrent user request:\n${prompt}`;
}
export function structuredHandoff(result: string): string {
  const cleaned = result
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(cleaned);
  } catch {
    throw new Error(
      "Planning or scout agent did not return structured JSON handoff",
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid stage handoff");
  const record = value as Record<string, unknown>;
  if (
    typeof record.summary !== "string" ||
    !record.summary.trim() ||
    !Array.isArray(record.findings) ||
    !record.findings.every((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return false;
      const finding = item as Record<string, unknown>;
      return (
        typeof finding.path === "string" &&
        !!finding.path.trim() &&
        (finding.line === undefined ||
          (typeof finding.line === "number" &&
            Number.isInteger(finding.line) &&
            finding.line > 0)) &&
        typeof finding.finding === "string" &&
        !!finding.finding.trim() &&
        typeof finding.relevance === "string" &&
        !!finding.relevance.trim()
      );
    }) ||
    (record.coverage !== undefined && (!Array.isArray(record.coverage) || !record.coverage.every(item => typeof item === "string"))) ||
    (record.gaps !== undefined && (!Array.isArray(record.gaps) || !record.gaps.every(item => typeof item === "string"))) ||
    !["nextSteps", "checks", "risks"].every(
      (key) =>
        Array.isArray(record[key]) &&
        (record[key] as unknown[]).every((item) => typeof item === "string"),
    )
  )
    throw new Error("Invalid stage handoff");
  const handoff = JSON.stringify({
    summary: record.summary,
    findings: record.findings.map((item) => {
      const finding = item as Record<string, unknown>;
      return {
        path: finding.path,
        ...(finding.line === undefined ? {} : { line: finding.line }),
        finding: finding.finding,
        relevance: finding.relevance,
      };
    }),
    ...(record.coverage === undefined ? {} : { coverage: record.coverage }),
    ...(record.gaps === undefined ? {} : { gaps: record.gaps }),
    nextSteps: record.nextSteps,
    checks: record.checks,
    risks: record.risks,
  });
  return handoff;
}

export const pacePlanningStyleInstruction = readFileSync(
  new URL("../../skills/pace-planning/SKILL.md", import.meta.url),
  "utf8",
).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

export async function loadPlanningInstructions(file = join(resolvePaceHome(), "planning-instructions.md")): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(file, `${pacePlanningStyleInstruction}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return (await readFile(file, "utf8")).trim();
}

export function planningPrompt(request: string, projectPath: string, planPath: string, currentPlan: string | undefined, instructions: string, acceptedReview?: string): string {
  return `${request}\n\n[PLANNING MODE INSTRUCTION]\nThe project is at ${projectPath}. Read its files for source context. Only ${dirname(planPath)} is writable. Do not edit project files, request command approval, or use the network. For nontrivial planning, publish native plan updates when supported. When an unresolved user decision materially changes the plan, use your structured user input tool if available; otherwise ask concisely in chat. Make safe assumptions without forcing questions and state them. Native plan updates do not replace the complete saved Markdown artifact.\nThe saved plan path is ${planPath}. ${currentPlan === undefined ? "Create the first plan there if the user requested a plan." : "For a requested revision, edit this same file unless the user explicitly requested a separate plan."}\nWhen the user requests a plan or a revision, use a filesystem tool to create or edit that exact Markdown file before replying. Do not paste a full plan into chat expecting Pace to save it. If writing fails, explain the failure in your reply. Answer questions directly in chat without changing the plan file. Pace shows your reply unchanged, so say what you actually did.\n${currentPlan === undefined ? "There is no saved plan yet." : `Complete saved plan text (the file is the source of truth):\n${currentPlan}`}${acceptedReview ? `\n\nUser accepted these verification findings for plan revision. Apply them while preserving other correct content:\n${acceptedReview}` : ""}\n\nPlanning instructions:\n${instructions}`;
}

export function executePlanPrompt(plan: string): string {
  return `Implement the following plan. This is the full handoff from a planning conversation. You are a fresh agent and cannot access that conversation, its thread, or its tool history. Follow this two-phase execution:
PHASE 1 (EXPLORE & GROUND): Inspect the current repository and all files cited in the plan. Check its findings against existing signatures, imports, code structure, and tests. Do not edit code during this phase.
PHASE 2 (IMPLEMENT & VERIFY): Follow the plan's ordered steps and constraints, run its listed verification commands, and check its acceptance criteria. Report discrepancies, failed checks, and unfinished work.

Implementation Plan:
${plan}`;
}

export function verifyPlanPrompt(plan: string, goal?: string, reviewPrompt?: string): string {
  return `Review and verify the following implementation plan against the repository. Work read-only; do not implement or edit code.
${goal ? `Original User Goal: ${goal}\n\n` : ""}Plan under review:
${plan}

${reviewPrompt ? `User's verification focus:\n${reviewPrompt}\n\n` : ""}

Your verification task:
1. Inspect the codebase to verify that file paths, methods, types, and assumptions in the plan are accurate.
2. Identify missing edge cases, architectural risks, performance concerns, or breaking changes.
3. Propose precise changes needed to fix each finding, with evidence and locations.
4. Return findings and proposed plan changes in chat. Do not edit or save the plan. State when no changes are needed.`;
}

export function tryReadPlanFile(filePath: string, projectPath: string): { path: string; content: string } | undefined {
  const trimmed = filePath.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return undefined;
  const candidates = [
    isAbsolute(trimmed) ? trimmed : resolve(projectPath, trimmed),
    resolve(process.cwd(), trimmed),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const content = readFileSync(candidate, "utf8");
        return { path: candidate, content };
      }
    } catch {}
  }
  return undefined;
}
