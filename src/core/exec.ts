import { PaceStore, newSession } from "./sessions.js";
import { Orchestrator } from "./orchestrator.js";
import type { AgentRunner } from "./agent.js";
import { classifyTurnRetry } from "./usage-retry.js";
import { VexRouter } from "./vex/client.js";
import { createCachedUsageReader } from "../integrations/usage.js";

const missingRunner: AgentRunner = {
  run: async () => { throw new Error("AgentRunner must be injected into execTurn"); },
};

export async function execTurn(prompt: string, project = process.cwd(), runner: AgentRunner = missingRunner): Promise<number> {
  if (!prompt.trim()) {
    console.error('Usage: pace exec "prompt"');
    return 2;
  }
  const store = new PaceStore(undefined, message => console.error(message));
  const vex = new VexRouter();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let lastProgressError: string | undefined;
  process.on("SIGINT", cancel);
  try {
    const config = await store.loadConfig();
    const session = await store.latest(project) ?? newSession(project, config.routingMode, undefined, config.autoLaunchSkills);
    const outcome = await new Orchestrator(store, runner, vex, createCachedUsageReader()).turn(prompt, session, config, progress => {
      if (progress.kind === "connection" && (progress.state === "stalled" || progress.state === "reconnecting" || progress.state === "interrupted")) {
        console.error(`Connection (${progress.state})${progress.detail ? `: ${progress.detail}` : ""}`);
      }
      if (progress.kind === "error") {
        lastProgressError = progress.text;
        console.error(progress.text);
      }
      if (progress.kind === "system") console.error(`System: ${progress.text}`);
      if (progress.kind === "approval") {
        console.error(`Denied command approval in non-interactive mode: ${progress.command}`);
        progress.respond("decline");
      }
      if (progress.kind === "question") {
        console.error("Skipped agent question in non-interactive mode.");
        progress.respond({});
      }
    }, controller.signal);
    controller.signal.throwIfAborted();
    console.log(outcome.result);
    return outcome.note === "Vex requested clarification" ? 2 : 0;
  } catch (error) {
    if (controller.signal.aborted) console.error("Turn cancelled by user");
    else {
      if (String(error) !== lastProgressError) console.error(String(error));
      const retry = classifyTurnRetry(error);
      if (retry.interrupted && !retry.safeAutoRetry) {
        console.error("Turn interrupted after prompt dispatch; remote execution is uncertain, so automatic replay was skipped. Inspect changes and retry explicitly.");
      }
    }
    return controller.signal.aborted ? 130 : 1;
  } finally {
    process.removeListener("SIGINT", cancel);
    await vex.close();
  }
}
