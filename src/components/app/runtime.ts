export { PACE_VERSION as installedVersion } from "../../shared/version.js";
import { PaceStore } from "../../core/sessions.js";
import { Orchestrator } from "../../core/orchestrator.js";
import { AgentRuntime } from "../../integrations/agent-runtime.js";
import { VexRouter } from "../../core/vex/client.js";
import { createCachedUsageReader } from "../../integrations/usage.js";

export const project = process.cwd();
export const store = new PaceStore();
export const vex = new VexRouter();
export const runner = new AgentRuntime();
export const orchestrator = new Orchestrator(store, runner, vex, createCachedUsageReader());
