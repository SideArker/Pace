import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import {
  validateAcpCompatibility,
  type AcpCompatibilityResult,
} from "../shared/agent-catalog.js";
import {
  AgentNotInstalledError,
  resolveAgentLaunchDescriptorSync,
  type AgentLaunchDescriptor,
  type DescriptorResolveOptions,
} from "./install/descriptors.js";

export type AcpAgent = "codex" | "agy";
export type AcpProcessFactory = (agent: AcpAgent, project: string, env?: NodeJS.ProcessEnv) => ChildProcess;

export { AgentNotInstalledError };

export function acpLaunchSpec(
  agent: AcpAgent,
  extraArgs: string[] = [],
  options?: DescriptorResolveOptions,
): [string, string[]] {
  const descriptor = resolveAgentLaunchDescriptorSync(agent, options);
  if (!descriptor.compatiblePlatform) {
    throw new Error(descriptor.reason ?? `${agent} is not supported on this platform.`);
  }
  if (!descriptor.installed || !descriptor.executable) {
    throw new AgentNotInstalledError(agent, descriptor.reason ?? `${agent} ACP adapter is not installed.`);
  }
  if (!descriptor.compatibleVersion) {
    throw new Error(descriptor.reason ?? `${agent} ACP adapter version is incompatible.`);
  }
  return [descriptor.executable, [...(descriptor.args ?? []), ...extraArgs]];
}

export function checkAcpInitCompatibility(
  agent: string,
  protocolVersion: unknown,
  agentVersion?: string,
  options: {
    fallbackVersion?: string;
    descriptor?: AgentLaunchDescriptor;
    expectedProtocolVersion?: number;
    platform?: NodeJS.Platform;
    arch?: string;
  } = {},
): AcpCompatibilityResult {
  if (options.descriptor && options.descriptor.installed && !options.descriptor.compatibleVersion) {
    const version = agentVersion || options.fallbackVersion || options.descriptor.packageVersion;
    return {
      ok: false,
      compatibleProtocol: protocolVersion === (options.expectedProtocolVersion ?? PROTOCOL_VERSION),
      compatiblePlatform: options.descriptor.compatiblePlatform,
      compatibleVersion: false,
      ...(version ? { version } : {}),
      error: options.descriptor.reason ?? `${agent} version ${version ?? "unknown"} is incompatible.`,
    };
  }
  return validateAcpCompatibility({
    agent,
    expectedProtocolVersion: options.expectedProtocolVersion ?? PROTOCOL_VERSION,
    protocolVersion,
    agentVersion: agentVersion || undefined,
    fallbackVersion: options.fallbackVersion ?? options.descriptor?.packageVersion,
    platform: options.platform,
    arch: options.arch,
  });
}

export function spawnAcpFromDescriptor(
  descriptor: AgentLaunchDescriptor,
  project: string,
  env: NodeJS.ProcessEnv = process.env,
  extraArgs: string[] = [],
): ChildProcess {
  if (!descriptor.compatiblePlatform) {
    throw new Error(descriptor.reason ?? `${descriptor.agent} is not supported on this platform.`);
  }
  if (!descriptor.installed || !descriptor.executable) {
    throw new AgentNotInstalledError(descriptor.agent, descriptor.reason ?? `${descriptor.agent} ACP adapter is not installed.`);
  }
  if (!descriptor.compatibleVersion) {
    throw new Error(descriptor.reason ?? `${descriptor.agent} ACP adapter version is incompatible.`);
  }
  const args = [...(descriptor.args ?? []), ...extraArgs];
  const command = descriptor.entrypoint && args[0] !== descriptor.entrypoint
    ? descriptor.entrypoint
    : descriptor.executable;
  return spawn(command, args, {
    cwd: project,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: { ...env, CODEX_ACP_PROMPT_SUGGESTIONS: "false" },
    windowsHide: true,
  });
}

export function spawnAcp(agent: AcpAgent, project: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const descriptor = resolveAgentLaunchDescriptorSync(agent, {
    pathEnv: env.PATH,
    baseDir: env.PACE_HOME,
  });
  if (!descriptor.compatibleVersion) {
    throw new Error(descriptor.reason ?? `${agent} ACP adapter version is incompatible.`);
  }
  return spawnAcpFromDescriptor(descriptor, project, env, descriptor.sessionArgs ?? []);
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
