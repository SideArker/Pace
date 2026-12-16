import { createInterface } from "node:readline/promises";
import { getCatalogAgent, isSelectableAgentId } from "../../shared/agent-catalog.js";
import {
  executeAgentPlan,
  inspectCatalogAgents,
  planAgentActions,
  verifyAgentHandshake,
  type AgentInstallPlan,
  type AgentInstallProgress,
  type AgentPlanAction,
  type HandshakeVerificationResult,
  type HandshakeVerifier,
  type NpmInstallRunner,
} from "./installer.js";
import type { DescriptorResolveOptions } from "./descriptors.js";

export type PaceAgentsCliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

function formatHelp(): string {
  return [
    "Usage: pace agents <command> [options]",
    "",
    "Commands:",
    "  list [--json]                             Show supported agents, ownership, versions, and ACP compatibility",
    "  plan <install|update|repair|remove> <agent...> [--json]",
    "                                            Preview exact installation plan without modifying files",
    "  install <agent...> [--yes] [--json]       Install selected optional agent(s) after plan confirmation",
    "  update <agent...> [--yes] [--json]        Update Pace-managed agent(s) to pinned version",
    "  repair <agent...> [--yes] [--json]        Repair Pace-managed agent(s) and verify ACP handshake",
    "  remove <agent...> [--yes] [--json]        Remove Pace-managed agent(s) (preserves sessions & credentials)",
    "  verify <agent...> [--json]                Verify installed agent(s) via ACP initialize handshake",
    "",
    "Verified selectable agents: codex, agy",
  ].join("\n");
}

function formatPlanText(plan: AgentInstallPlan): string {
  const lines = ["Agent installation plan (existing sessions, config, and credentials are preserved):"];
  for (const step of plan.steps) {
    lines.push(`- ${step.agent} [${step.action}] (${step.ownership})`);
    for (const op of step.operations) lines.push(`  • ${op}`);
    if (step.blockedReason) lines.push(`  ! Blocked: ${step.blockedReason}`);
    if (step.guidance) lines.push(`  → ${step.guidance}`);
  }
  return lines.join("\n");
}

async function defaultConfirmPrompt(plan: AgentInstallPlan, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted || !process.stdin.isTTY || !process.stdout.isTTY) return false;
  console.log(formatPlanText(plan));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = signal
      ? await rl.question("Proceed with this plan? [y/N] ", { signal })
      : await rl.question("Proceed with this plan? [y/N] ");
    return /^y(?:es)?$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

export async function executePaceAgentsCommand(
  args: readonly string[],
  options: {
    baseDir?: string;
    cwd?: string;
    signal?: AbortSignal;
    onProgress?: (event: AgentInstallProgress) => void;
    confirm?: (plan: AgentInstallPlan, signal?: AbortSignal) => Promise<boolean>;
    runNpm?: NpmInstallRunner;
    verifyHandshake?: HandshakeVerifier;
    resolveOptions?: DescriptorResolveOptions;
  } = {},
): Promise<PaceAgentsCliResult> {
  const json = args.includes("--json");
  const yes = args.includes("--yes") || args.includes("-y");
  const positional = args.filter(a => a !== "--json" && a !== "--yes" && a !== "-y");
  const sub = positional[0] ?? "list";

  if (sub === "--help" || sub === "-h" || sub === "help") {
    return { exitCode: 0, stdout: formatHelp(), stderr: "" };
  }

  if (sub === "list") {
    const statuses = await inspectCatalogAgents({
      cwd: options.cwd,
      baseDir: options.baseDir,
      checkHandshake: true,
      signal: options.signal,
      resolveOptions: options.resolveOptions,
      verifyHandshake: options.verifyHandshake,
    });
    if (json) return { exitCode: 0, stdout: JSON.stringify(statuses, null, 2), stderr: "" };
    const lines = statuses.map(item => {
      const state = !item.entry.verified
        ? "unverified (not selectable)"
        : !item.compatiblePlatform
          ? "unsupported platform"
          : !item.installed
            ? "not installed"
            : item.ready
              ? `${item.ownership}${item.version ? ` v${item.version}` : ""} (ready)`
              : `${item.ownership}${item.version ? ` v${item.version}` : ""} (incompatible / ACP check failed)`;
      return `${item.entry.id} (${item.entry.name}): ${state}\n  ${item.detail}\n  auth: ${item.entry.authGuidance}`;
    });
    return { exitCode: 0, stdout: lines.join("\n\n"), stderr: "" };
  }

  if (sub === "verify") {
    const targets = positional.slice(1);
    const selected = targets.length ? targets : ["codex", "agy"];
    const results: Array<Omit<HandshakeVerificationResult, "agent"> & { agent: string }> = [];
    for (const id of selected) {
      if (!isSelectableAgentId(id)) {
        const entry = getCatalogAgent(id);
        results.push({
          ok: false,
          agent: id,
          ownership: "missing",
          compatibleVersion: false,
          authMethods: [],
          error: entry?.installGuidance ?? `Unknown or unverified agent '${id}'.`,
        });
        continue;
      }
      const res = options.verifyHandshake
        ? await options.verifyHandshake(id, { cwd: options.cwd, baseDir: options.baseDir, signal: options.signal })
        : await verifyAgentHandshake(id, { cwd: options.cwd, baseDir: options.baseDir, resolveOptions: options.resolveOptions, signal: options.signal });
      results.push(res);
    }
    const ok = results.every(r => r.ok);
    if (json) return { exitCode: ok ? 0 : 1, stdout: JSON.stringify(results, null, 2), stderr: "" };
    return {
      exitCode: ok ? 0 : 1,
      stdout: results.map(r => `${r.agent}: ${r.ok ? `verified (${r.ownership}${r.version ? `, v${r.version}` : ""})` : `failed — ${r.error}`}`).join("\n"),
      stderr: "",
    };
  }

  if (sub === "plan") {
    const action = positional[1];
    const agents = positional.slice(2);
    if (!action || !["install", "update", "repair", "remove"].includes(action) || !agents.length) {
      return { exitCode: 2, stdout: "", stderr: "Usage: pace agents plan <install|update|repair|remove> <agent...> [--json]" };
    }
    const plan = planAgentActions(
      agents.map(agent => ({ agent, action: action as AgentPlanAction })),
      { baseDir: options.baseDir, ...options.resolveOptions },
    );
    return {
      exitCode: plan.hasBlockedSteps ? 1 : 0,
      stdout: json ? JSON.stringify(plan, null, 2) : formatPlanText(plan),
      stderr: "",
    };
  }

  if (sub === "install" || sub === "update" || sub === "repair" || sub === "remove") {
    const agents = positional.slice(1);
    if (!agents.length) {
      return { exitCode: 2, stdout: "", stderr: `Usage: pace agents ${sub} <agent...> [--yes] [--json]` };
    }
    const plan = planAgentActions(
      agents.map(agent => ({ agent, action: sub })),
      { baseDir: options.baseDir, ...options.resolveOptions },
    );

    if (!plan.hasExecutableSteps && plan.hasBlockedSteps) {
      return {
        exitCode: 1,
        stdout: json ? JSON.stringify(plan, null, 2) : formatPlanText(plan),
        stderr: "",
      };
    }

    let confirmed = yes;
    if (!confirmed) {
      confirmed = await (options.confirm ?? defaultConfirmPrompt)(plan, options.signal);
    }
    if (options.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: json ? JSON.stringify({ confirmed: false, cancelled: true, plan }, null, 2) : "",
        stderr: json ? "" : "Cancelled.",
      };
    }
    if (!confirmed) {
      const msg = "Plan not confirmed; no changes made. Preview with 'pace agents plan ...' or pass --yes after reviewing the plan.";
      return {
        exitCode: 1,
        stdout: json ? JSON.stringify({ confirmed: false, plan }, null, 2) : `${formatPlanText(plan)}\n\n${msg}`,
        stderr: json ? "" : msg,
      };
    }

    const result = await executeAgentPlan(plan, {
      confirmed: true,
      baseDir: options.baseDir,
      cwd: options.cwd,
      signal: options.signal,
      onProgress: options.onProgress,
      runNpm: options.runNpm,
      verifyHandshake: options.verifyHandshake,
      resolveOptions: options.resolveOptions,
    });
    const exitCode = result.cancelled ? 130 : result.ok ? 0 : 1;
    if (json) {
      return { exitCode, stdout: JSON.stringify(result, null, 2), stderr: "" };
    }
    return {
      exitCode,
      stdout: result.outcomes.map(o => `${o.agent}: [${o.status}] ${o.message}`).join("\n"),
      stderr: "",
    };
  }

  return { exitCode: 2, stdout: "", stderr: `Unknown 'pace agents' subcommand '${sub}'. Run 'pace agents --help'.` };
}

export async function runPaceAgentsCli(
  args: readonly string[],
  deps: {
    processObj?: Pick<NodeJS.Process, "on" | "off">;
    log?: (line: string) => void;
    err?: (line: string) => void;
    execute?: typeof executePaceAgentsCommand;
  } = {},
): Promise<number> {
  const controller = new AbortController();
  const proc = deps.processObj ?? process;
  const log = deps.log ?? console.log;
  const err = deps.err ?? console.error;
  const json = args.includes("--json");
  const onSignal = (sig: string) => {
    if (!controller.signal.aborted) {
      controller.abort(new Error(`Interrupted by ${sig}`));
    }
  };
  const sigintHandler = () => onSignal("SIGINT");
  const sigtermHandler = () => onSignal("SIGTERM");
  proc.on("SIGINT", sigintHandler);
  proc.on("SIGTERM", sigtermHandler);
  try {
    const res = await (deps.execute ?? executePaceAgentsCommand)(args, {
      signal: controller.signal,
      ...(!json
        ? {
            onProgress: event => {
              log(`[${event.agent}] ${event.phase}: ${event.message}`);
            },
          }
        : {}),
    });
    if (res.stdout) log(res.stdout);
    if (res.stderr) err(res.stderr);
    return res.exitCode;
  } finally {
    proc.off("SIGINT", sigintHandler);
    proc.off("SIGTERM", sigtermHandler);
  }
}
