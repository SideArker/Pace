import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import type { AcpAgent } from "./acp-process.js";

function command(agent: AcpAgent, args: string[]): [string, string[]] {
  if (agent === "agy") return ["agy", args];
  const require = createRequire(import.meta.url);
  const native = createRequire(require.resolve("@agentclientprotocol/codex-acp")).resolve("@openai/codex/bin/codex.js");
  return [process.execPath, [native, ...args]];
}
export async function agentLoginStatus(agent: AcpAgent, project: string): Promise<"logged-in" | "unknown"> {
  try {
    const [executable, args] = command(agent, agent === "codex" ? ["login", "status"] : ["usage"]);
    const result = await promisify(execFile)(executable, args, { cwd: project, timeout: 10_000, maxBuffer: 64 * 1024 });
    const output = result.stdout + result.stderr;
    if (/not logged|log in|sign in|unauthenticated/i.test(output)) return "unknown";
    return agent === "codex" && /logged in/i.test(output) || agent === "agy" && /quota|usage|remaining|limit/i.test(output) ? "logged-in" : "unknown";
  } catch { return "unknown"; }
}
/** The native CLI owns browser, OAuth, credential storage, and terminal input. */
export async function runAgentLogin(agent: AcpAgent, project: string): Promise<number> {
  const [executable, args] = command(agent, ["login"]);
  const child = spawn(executable, args, { cwd: project, stdio: "inherit" });
  return new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code ?? 1)); });
}
