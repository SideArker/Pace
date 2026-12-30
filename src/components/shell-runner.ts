import { spawn, spawnSync } from "node:child_process";
import stringWidth from "string-width";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Progress } from "../core/agent.js";
import type { Line } from "./Transcript.js";
import { commandRisk } from "../core/command-protection.js";
import { sanitizeTerminalOutput } from "../core/prompt-trace.js";

type Activity = Extract<Progress, { kind: "activity" }>;

export type RunningShell = { id: string; sessionId: string; command: string; startedAt: number; kill: () => boolean };
export type ShellDirectory = { cwd: string; oldpwd?: string };

type ShellRunnerOptions = {
  project: string;
  sessionId: string;
  getSession?: () => { id: string; projectPath: string } | undefined;
  directories: { current: Map<string, ShellDirectory> };
  nextId: { current: number };
  shells: { current: Set<RunningShell> };
  setShellJobs: (update: (count: number) => number) => void;
  approvalMode: "full-access" | "request-approval" | "limited";
  requestApproval: (command: string, reason: string | undefined, cwd: string) => Promise<boolean>;
  activity: (event: Activity, sessionId?: string) => void;
  add: (role: Line["role"], text: string, sessionId?: string) => void;
  onJobComplete?: (event: { jobId: string; sessionId: string; title: string; outcome: "success" | "failure" | "cancelled" }) => void;
};

export function oneOffShellCommand(text: string): string | undefined {
  return text.startsWith("!") && text !== "!" ? text.slice(1).trimStart() : undefined;
}

export function manualApprovalCommand(command: string): boolean {
  return commandRisk(command).action === "approve";
}

export function displayCommand(command: string): string {
  if (/^(?:Bash|PS): /i.test(command)) return command;
  const single = /^(?:"([^"]+)"|'([^']+)'|([^\s]+))$/.exec(command.trim());
  if (single) {
    const executable = single[1] ?? single[2] ?? single[3] ?? "";
    return executable.split(/[\\/]+/).at(-1) ?? command;
  }
  const invocation = /^(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]*)$/.exec(command.trim());
  if (!invocation) return command;
  const executable = invocation[1] ?? invocation[2] ?? invocation[3] ?? "";
  const args = invocation[4] ?? "";
  const basename = executable.split(/[\\/]+/).at(-1) ?? "";
  const shell = /^(?:powershell|pwsh)(?:\.exe)?$/i.test(basename)
    ? "PS"
    : /^bash(?:\.exe)?$/i.test(basename) ? "Bash" : undefined;
  if (!shell) return executable === basename ? command : `${basename} ${args}`;
  const commandFlag = shell === "Bash"
    ? /(?:^|\s)-(?:c|lc)\s+/i
    : /(?:^|\s)-(?:command|c)\s+/i;
  const flag = commandFlag.exec(args);
  const body = flag ? args.slice(flag.index + flag[0].length).trim() : args.trim();
  const script = body.length >= 2 && body[0] === body.at(-1) && (body[0] === "'" || body[0] === '"')
    ? body.slice(1, -1)
    : body;
  return `${shell}: ${script || args.trim()}`;
}

export const ACTIVITY_PAYLOAD_SOFT_LIMIT = 30;
export const ACTIVITY_PAYLOAD_HARD_LIMIT = 50;

/**
 * Word-aware truncation for collapsed activity payloads using terminal column widths.
 * Short payloads stay unchanged; prefers the first whitespace boundary at or after
 * `softLimit`, otherwise cuts cleanly at `hardLimit` with a single ellipsis inside the cap.
 */
export function truncateActivityPayload(
  payload: string,
  availableWidth?: number,
  softLimit = ACTIVITY_PAYLOAD_SOFT_LIMIT,
  hardLimit = ACTIVITY_PAYLOAD_HARD_LIMIT,
): string {
  const clean = payload.replace(/\s+/g, " ").trim();
  const hard = availableWidth !== undefined
    ? Math.max(1, Math.min(hardLimit, Math.floor(availableWidth)))
    : hardLimit;
  if (stringWidth(clean) <= hard) return clean;
  if (hard <= 1) return "…";
  const soft = Math.min(softLimit, hard - 1);
  const maxContentCols = hard - 1;

  let col = 0;
  let offset = 0;
  let hardCut = 0;
  let firstBoundary: number | undefined;
  let inWhitespace = false;

  for (const ch of clean) {
    const chWidth = stringWidth(ch);
    const isWs = /\s/.test(ch);
    if (isWs && !inWhitespace && col >= soft && col <= maxContentCols) {
      firstBoundary = offset;
      break;
    }
    inWhitespace = isWs;
    if (col + chWidth > maxContentCols) break;
    col += chWidth;
    offset += ch.length;
    hardCut = offset;
  }

  const cutIndex = firstBoundary ?? hardCut;
  return `${clean.slice(0, cutIndex).trimEnd()}…`;
}

export function truncateCommandPreview(command: string, maxLength = ACTIVITY_PAYLOAD_HARD_LIMIT): string {
  return truncateActivityPayload(command, maxLength);
}

export function formatCommandStatus(title: string): string {
  const verbMatch = /^(Running|Ran|Failed): ([\s\S]*?)(?: \(exit [^)]+\))?$/.exec(title);
  const label = verbMatch?.[1] ?? "Running";
  const raw = verbMatch ? verbMatch[2]! : title;
  const shellMatch = /^(?:PS \(PowerShell\)|PS|Bash): ([\s\S]*)$/.exec(raw);
  const body = (shellMatch ? shellMatch[1]! : raw).trim();
  return `${label}(${truncateCommandPreview(body)})`;
}

export function previewLines(value: string, limit = 10): string {
  const lines = value.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (lines.length <= limit) return lines.join("\n");
  return `${lines.slice(0, limit).join("\n")}\n... <${lines.length - limit} more lines>`;
}

export function previewCommandDetail(detail: string): string {
  const marker = "\n\nOutput:\n";
  const outputAt = detail.indexOf(marker);
  if (outputAt < 0) return previewLines(detail);
  return `${previewLines(detail.slice(0, outputAt))}${marker}${previewLines(detail.slice(outputAt + marker.length))}`;
}

export function summarizeCommand(command: string, maxLength = 80): string {
  const lines = command.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const suffix = lines.length > 1 ? ` ... <${lines.length - 1} more lines>` : "";
  const first = lines[0]?.trim() ?? "";
  const available = Math.max(8, maxLength - suffix.length);
  return `${first.length > available ? `${first.slice(0, available - 3)}...` : first}${suffix}`;
}

export function formatCommandActivity(title: string, detail?: string): { title: string; detail?: string } {
  const match = /^(Running|Ran|Failed): ([\s\S]*?)( \(exit [^)]+\))?$/.exec(title);
  if (!match) return { title, detail: detail === undefined ? undefined : previewLines(detail) };
  const display = displayCommand(match[2]!);
  const output = detail === undefined ? undefined : previewLines(detail);
  if (display === match[2] && !match[2]!.includes("\n")) return { title, detail: output };
  return {
    title: `${match[1]}: ${display}${match[3] ?? ""}`,
    detail: [`Command line: ${previewLines(match[2]!)}`, output ? `Output:\n${output}` : undefined].filter(Boolean).join("\n\n"),
  };
}

export function createShellRunner(options: ShellRunnerOptions) {
  return async (command: string): Promise<void> => {
    const active = options.getSession?.();
    const targetSessionId = active?.id ?? options.sessionId;
    const baseProject = active?.projectPath ?? options.project;
    const risk = commandRisk(command);
    if (risk.action === "block") { options.add("error", `${risk.reason} Command: ${command}`, targetSessionId); return; }
    const directory = options.directories.current.get(targetSessionId);
    const cwd = directory?.cwd ?? baseProject;
    if (options.approvalMode !== "full-access" && (options.approvalMode === "limited" || risk.action === "approve") && !await options.requestApproval(command, risk.reason, cwd)) return;
    const id = `shell-${options.nextId.current++}`;
    const startedAt = Date.now();
    options.activity({ kind: "activity", id, category: "command", owner: "pace_shell", title: `Running: Bash: ${command}`, completed: false }, targetSessionId);
    const executable = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
    let metadataDirectory: string | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let cancelled = false;
    let closed = false;
    let completionEmitted = false;
    const emitComplete = (outcome: "success" | "failure" | "cancelled") => {
      if (completionEmitted) return;
      completionEmitted = true;
      options.onJobComplete?.({ jobId: id, sessionId: targetSessionId, title: sanitizeTerminalOutput(command), outcome });
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (signal: NodeJS.Signals): boolean => {
      if (!child?.pid) return false;
      try {
        if (process.platform === "win32") {
          return spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).status === 0;
        }
        return process.kill(-child.pid, signal);
      } catch { return false; }
    };
    const running: RunningShell = {
      id,
      sessionId: targetSessionId,
      command,
      startedAt,
      kill: () => {
        if (closed || cancelled) return false;
        cancelled = true;
        if (!child) return true;
        const killed = killGroup("SIGINT");
        killTimer = setTimeout(() => killGroup("SIGKILL"), 1000);
        killTimer.unref();
        return killed;
      },
    };
    const finish = () => {
      closed = true;
      clearTimeout(killTimer);
      options.shells.current.delete(running);
      options.setShellJobs(count => Math.max(0, count - 1));
    };
    options.shells.current.add(running);
    options.setShellJobs(count => count + 1);
    try {
      metadataDirectory = await mkdtemp(join(tmpdir(), "pace-shell-cwd-"));
      if (cancelled) {
        await rm(metadataDirectory, { recursive: true, force: true });
        finish();
        emitComplete("cancelled");
        options.activity({ kind: "activity", id, category: "command", owner: "pace_shell", title: `Cancelled: Bash: ${command}`, completed: true, outcome: "failure" }, targetSessionId);
        return;
      }
      const directoryFile = join(metadataDirectory, "cwd");
      // Capture Bash's own directory changes without parsing cd or mixing metadata into output.
      // shortcut: exec or replacing the EXIT trap skips cwd capture; full shell state needs a persistent shell.
      const reportDirectory = process.platform === "win32"
        ? 'builtin printf "%s\\0" "$(builtin pwd -W)" "$(cygpath -am -- "${OLDPWD-}" 2>/dev/null)" > "$PACE_SHELL_CWD_FILE"'
        : 'builtin printf "%s\\0" "$PWD" "${OLDPWD-}" > "$PACE_SHELL_CWD_FILE"';
      // macOS bash 3.2 drops inherited OLDPWD from env; restore it explicitly before running the user command.
      const restoreOldpwd = process.platform !== "win32" && directory?.oldpwd
        ? 'OLDPWD="$PACE_SHELL_OLDPWD"; unset PACE_SHELL_OLDPWD\n'
        : "";
      child = spawn(executable, ["--noprofile", "--norc", "-c", `${restoreOldpwd}trap '${reportDirectory}' EXIT\n${command}`], {
        cwd,
        env: { ...process.env, PWD: cwd, OLDPWD: directory?.oldpwd,
          ...(process.platform !== "win32" && directory?.oldpwd ? { PACE_SHELL_OLDPWD: directory.oldpwd } : {}),
          PACE_SHELL_CWD_FILE: process.platform === "win32" ? directoryFile.replace(/\\/g, "/") : directoryFile },
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let clipped = false;
      let failed = false;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      const detail = () => `${clipped ? "[earlier output truncated; showing latest 32,768 characters]\n" : ""}${output.trimEnd() || "(no output)"}`;
      const append = (text: string) => {
        output += text;
        if (output.length > 32768) {
          clipped = true;
          output = output.slice(-32768);
        }
        flushTimer ??= setTimeout(() => {
          flushTimer = undefined;
          if (!failed) options.activity({ kind: "activity", id, category: "command", owner: "pace_shell", title: `Running: Bash: ${command}`, detail: detail(), completed: false }, targetSessionId);
        }, 50);
      };
      child.stdout!.setEncoding("utf8").on("data", append);
      child.stderr!.setEncoding("utf8").on("data", append);
      child.on("error", error => {
        failed = true;
        emitComplete("failure");
        options.activity({ kind: "activity", id, category: "command", owner: "pace_shell", title: `Failed: Bash: ${command}`, detail: String(error), completed: true, outcome: "failure" }, targetSessionId);
      });
      child.on("close", async (code, signal) => {
        closed = true;
        clearTimeout(flushTimer);
        if (cancelled) killGroup("SIGKILL");
        clearTimeout(killTimer);
        const directoryReport = await readFile(directoryFile, "utf8").catch(() => "");
        await rm(metadataDirectory!, { recursive: true, force: true }).catch(error => options.add("error", `Could not remove Bash directory metadata: ${String(error)}`, targetSessionId));
        const [nextCwd, oldpwd, end] = directoryReport.split("\0");
        if (!failed && !cancelled && nextCwd && end === "" &&
          options.directories.current.get(targetSessionId) === directory &&
          (nextCwd !== cwd || (oldpwd || undefined) !== directory?.oldpwd)) {
          options.directories.current.set(targetSessionId, { cwd: nextCwd, oldpwd: oldpwd || undefined });
        }
        finish();
        if (!failed) {
          emitComplete(cancelled ? "cancelled" : code === 0 ? "success" : "failure");
          options.activity({
          kind: "activity",
          id,
          category: "command",
          owner: "pace_shell",
          title: `${cancelled ? "Cancelled" : code === 0 ? "Ran" : "Failed"}: Bash: ${command} (${signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`})`,
          detail: detail(),
          completed: true,
          outcome: !cancelled && code === 0 ? "success" : "failure",
        }, targetSessionId);
        }
      });
    } catch (error) {
      if (metadataDirectory) await rm(metadataDirectory, { recursive: true, force: true }).catch(() => {});
      finish();
      emitComplete("failure");
      options.activity({ kind: "activity", id, category: "command", owner: "pace_shell", title: `Failed: Bash: ${command}`, detail: String(error), completed: true, outcome: "failure" }, targetSessionId);
    }
  };
}
