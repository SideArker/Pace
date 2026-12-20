import type { AgentRunner, CompactionResult, Execution, Progress, RunnerMode } from "../core/agent.js";
import { validateCatalogEntry } from "../shared/agent-catalog.js";
import { AcpRunner } from "./acp-runner.js";
import { resolveAgentLaunchDescriptorSync } from "./install/descriptors.js";
import { verifyAgentHandshake } from "./install/installer.js";
import { createCachedUsageReader } from "./usage.js";
import type { ApprovalMode, Route } from "../shared/types.js";

/** Dispatches a concrete route to its native harness. It never falls back to another agent. */
export class AgentRuntime implements AgentRunner {
  private readonly acp = new Map<string, AcpRunner>();
  readonly readUsage = createCachedUsageReader();

  resumeReference(ref: import("../shared/types.js").AgentSessionRef, route: Route) {
    if (ref.agent === "codex" && route.agent === "codex" && ref.backend === "app-server" && route.backend === "acp") return { agent: route.agent, backend: route.backend, id: ref.id };
    return undefined;
  }

  async checkCompatibility(agent: string, signal?: AbortSignal): Promise<{ compatible: boolean; reason?: string }> {
    signal?.throwIfAborted();
    const catalog = validateCatalogEntry(agent);
    if (!catalog.ok || !catalog.entry || (agent !== "codex" && agent !== "agy")) {
      return { compatible: false, reason: catalog.reason ?? `Agent '${agent}' is not verified.` };
    }
    const descriptor = resolveAgentLaunchDescriptorSync(agent);
    if (!descriptor.compatiblePlatform || !descriptor.installed || !descriptor.compatibleVersion) {
      return { compatible: false, reason: descriptor.reason ?? `${catalog.entry.name} is unavailable or incompatible.` };
    }
    const check = await verifyAgentHandshake(agent, { descriptor, signal });
    signal?.throwIfAborted();
    return {
      compatible: check.ok,
      ...(check.error ? { reason: check.error } : {}),
    };
  }

  private forRoute(route: Route): AgentRunner {
    if ((route.agent === "codex" || route.agent === "agy") && route.backend === "acp") {
      const key = route.agent;
      let runner = this.acp.get(key);
      if (!runner) { runner = new AcpRunner(key); this.acp.set(key, runner); }
      return runner;
    }
    throw new Error(`No agent runtime for ${route.agent}/${route.backend}`);
  }

  async run(prompt: string, project: string, route: Route, threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal, mode?: RunnerMode,
    artifactWritableRoots?: string[], approvalMode?: ApprovalMode, artifactDirectory?: string,
    memory?: Parameters<AgentRunner["run"]>[10], approvalPolicy?: Parameters<AgentRunner["run"]>[11]): Promise<Execution> {
    return this.forRoute(route).run(prompt, project, route, threadId, onProgress, signal, mode,
      artifactWritableRoots, approvalMode, artifactDirectory, memory, approvalPolicy);
  }

  async compact(threadId: string, project: string, route: Route,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal): Promise<CompactionResult> {
    const runner = this.forRoute(route);
    if (!runner.compact) throw new Error(`${route.agent} does not expose native compaction through this runtime`);
    return runner.compact(threadId, project, route, onProgress, signal);
  }
}
