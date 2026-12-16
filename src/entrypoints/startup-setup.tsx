import { useEffect, useState } from "react";
import { readAgentSetup, type AgentSetup } from "../integrations/models.js";
import { runAgentLogin, type AgentLoginStatus } from "../integrations/agent-login.js";
import { resolveAgentLaunchDescriptorSync } from "../integrations/install/descriptors.js";
import { render } from "ink";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { PaceStore } from "../core/sessions.js";
import { hasConfiguredKey, saveApiKey } from "../core/system/keys.js";
import { StartupSetup } from "../components/StartupSetup.js";
import { FocusProvider } from "../ui/input/index.js";
import { useTerminalDimensions } from "../components/app/useTerminalDimensions.js";
import { interactiveInkOptions } from "./terminal-options.js";

export async function needsStartupSetup(baseDir: string): Promise<boolean> {
  for (const path of ["config.json", "sessions"]) {
    try {
      await access(join(new PaceStore(baseDir).dataDir, path));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return true;
}

export async function runStartupSetup(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Pace startup setup requires an interactive terminal.");
  const store = new PaceStore();
  const config = await store.loadConfig();
  const hasRoutingKey = hasConfiguredKey();
  let completed = false;
  let loginRequest: "codex" | "agy" | undefined;
  let instance: ReturnType<typeof render>;
  function Setup() {
    const [agents, setAgents] = useState<(AgentSetup & { loginStatus?: AgentLoginStatus })[]>();
    useEffect(() => {
      const controller = new AbortController();
      void readAgentSetup(process.cwd(), controller.signal).then(found => {
        if (controller.signal.aborted) return;
        setAgents(found.map(agent => ({
          ...agent,
          loginStatus: agent.auth?.state === "authenticated" || agent.auth?.state === "not_required"
            ? "logged-in"
            : agent.auth?.state === "unauthenticated" || agent.status === "auth_required"
              ? "auth-required"
              : "unknown",
        })));
      }).catch(() => {});
      return () => { controller.abort(); };
    }, []);
    const { columns, rows } = useTerminalDimensions(() => {});
    return <FocusProvider initialRegion="setup"><StartupSetup agents={agents} onLogin={agent => { loginRequest = agent; instance.unmount(); }} config={config} hasRoutingKey={hasRoutingKey} width={columns} height={Math.max(1, rows - 1)}
      onSave={async (updated, apiKey) => {
        if (apiKey) {
          const result = saveApiKey(apiKey);
          if (!result.success) throw new Error(result.error);
        }
        try { await store.saveConfig(updated); }
        catch (error) {
          if (apiKey) throw new Error(`The routing key was saved, but preferences could not be saved: ${String(error)}`);
          throw error;
        }
      }}
      onFinish={() => { completed = true; instance.unmount(); }} onCancel={() => instance.unmount()} /></FocusProvider>;
  }
  do {
    loginRequest = undefined;
    instance = render(<Setup />, interactiveInkOptions);
    await instance.waitUntilExit();
    instance.clear();
    if (loginRequest) {
      const descriptor = resolveAgentLaunchDescriptorSync(loginRequest);
      if (!descriptor.installed || !descriptor.compatiblePlatform || !descriptor.compatibleVersion) {
        console.error(descriptor.reason ?? `${loginRequest} ACP adapter is not installed or incompatible.`);
      } else {
        try { await runAgentLogin(loginRequest, process.cwd()); }
        catch (error) { console.error(`ACP login unavailable: ${String(error)}`); }
      }
    }
  } while (loginRequest && !completed);
  return completed;
}
