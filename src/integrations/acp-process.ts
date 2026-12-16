import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";

export type AcpAgent = "codex" | "agy";
export type AcpProcessFactory = (agent: AcpAgent, project: string, env?: NodeJS.ProcessEnv) => ChildProcess;

export function acpLaunchSpec(agent: AcpAgent, extraArgs: string[] = []): [string, string[]] {
  const launcher = agent === "codex" ? createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp") : undefined;
  return launcher
    ? [process.execPath, [launcher, ...extraArgs]]
    : ["agy", ["acp", ...extraArgs]];
}

export function spawnAcp(agent: AcpAgent, project: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const [executable, args] = acpLaunchSpec(agent, agent === "agy" ? ["--stdio", "--process-per-session"] : []);
  return spawn(executable, args, {
    cwd: project, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    env: { ...env, CODEX_ACP_PROMPT_SUGGESTIONS: "false" }, windowsHide: true,
  });
}

/** Each invocation owns one worker. No idle worker can outlive a turn or hold its lease. */
let workers = 0;
export function reserveAcpWorker(): () => void {
  if (workers >= 4) throw new Error("Pace ACP worker limit reached (4); wait for another operation to finish");
  workers++;
  let released = false;
  return () => { if (!released) { released = true; workers--; } };
}

export async function stopAcp(child: ChildProcess, cancelled = false): Promise<void> {
  const ownsGroup = Boolean(cancelled && child.pid && process.platform !== "win32" && child.spawnargs.length);
  const signal = (value: NodeJS.Signals) => {
    if (ownsGroup && child.pid) {
      // Only our detached worker is a process-group leader. Injected test processes need not be.
      try { process.kill(-child.pid, value); return; } catch { /* Already gone, or no owned group. */ }
    }
    if (child.exitCode === null && child.signalCode === null) child.kill(value);
  };
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit").catch(() => {});
    signal("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, 1200); })]);
    if (timer) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) signal("SIGKILL");
  }
  // Ensure any grandchild in our owned detached process group (e.g. codex-acp's native child holding
  // a session lock) finishes exiting before the next session/load runs.
  if (ownsGroup && child.pid) {
    const deadline = Date.now() + 600;
    const groupAlive = () => {
      try { process.kill(-child.pid!, 0); return true; } catch { return false; }
    };
    while (groupAlive() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    if (groupAlive()) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
    }
  }
}
