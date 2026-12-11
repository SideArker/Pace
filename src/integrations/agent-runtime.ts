import type { AgentRunner, CompactionResult, Execution, Progress, RunnerMode } from "../core/agent.js";
import { AppServerRunner } from "./app-server-runner.js";
import { AcpRunner } from "./acp-runner.js";
import type { ApprovalMode, Route } from "../shared/types.js";

/** Dispatches a concrete route to its native harness. It never falls back to another agent. */
export class AgentRuntime implements AgentRunner {
  private readonly codex = new AppServerRunner();
  private readonly acp = new Map<string, AcpRunner>();

  resumeReference(ref: import("../shared/types.js").AgentSessionRef, route: Route) {
    if (ref.agent === "codex" && route.agent === "codex" && ref.backend === "app-server" && route.backend === "acp") return { agent: route.agent, backend: route.backend, id: ref.id };
    return undefined;
  }

  private forRoute(route: Route): AgentRunner {
    if (route.agent === "codex" && route.backend === "app-server") return this.codex;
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
    memory?: Parameters<AgentRunner["run"]>[10]): Promise<Execution> {
    return this.forRoute(route).run(prompt, project, route, threadId, onProgress, signal, mode,
      artifactWritableRoots, approvalMode, artifactDirectory, memory);
  }

  async compact(threadId: string, project: string, route: Route,
    onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal): Promise<CompactionResult> {
    const runner = this.forRoute(route);
    if (!runner.compact) throw new Error(`${route.agent} does not expose native compaction through this runtime`);
    return runner.compact(threadId, project, route, onProgress, signal);
  }
}
