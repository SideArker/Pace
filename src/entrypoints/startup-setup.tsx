import { useState } from "react";
import { render } from "ink";
import { readFile } from "node:fs/promises";
import { CURRENT_SETUP_VERSION, parseConfig } from "../shared/config.js";
import { PaceStore } from "../core/sessions.js";
import { clearSetupDraft, detectSetupContext, loadSetupDraft, saveSetupDraft, type SetupDraftConfig, type SetupStepId } from "../core/setup-state.js";
import { hasConfiguredKey, saveApiKey } from "../core/system/keys.js";
import type { SelectableAgentId } from "../shared/agent-catalog.js";
import { StartupSetup } from "../components/StartupSetup.js";
import { FocusProvider } from "../ui/input/index.js";
import { useTerminalDimensions } from "../components/app/useTerminalDimensions.js";
import { interactiveInkOptions } from "./terminal-options.js";

/**
 * Returns true when onboarding must run for first-time users or users whose saved
 * config has not yet completed CURRENT_SETUP_VERSION.
 * Invalid existing config files return false so normal startup surfaces the error.
 */
export async function needsStartupSetup(baseDir: string): Promise<boolean> {
  const store = new PaceStore(baseDir);
  let raw: string;
  try {
    raw = await readFile(store.configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  try {
    const parsed = parseConfig(JSON.parse(raw));
    return (parsed.setupVersion ?? 0) < CURRENT_SETUP_VERSION;
  } catch {
    return false;
  }
}

export async function runStartupSetup(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Pace startup setup requires an interactive terminal.");
  }
  const store = new PaceStore();
  const config = await store.loadConfig();
  const hasRoutingKey = hasConfiguredKey();
  const [setupContext, initialDraft] = await Promise.all([
    detectSetupContext(store.baseDir),
    loadSetupDraft(store.baseDir),
  ]);
  let completed = false;
  let pendingDraft: { step: SetupStepId; selectedAgents: SelectableAgentId[]; draftConfig: SetupDraftConfig } | undefined =
    initialDraft
      ? { step: initialDraft.step, selectedAgents: initialDraft.selectedAgents, draftConfig: initialDraft.draftConfig }
      : undefined;
  let instance: ReturnType<typeof render>;

  function Setup() {
    const { columns, rows } = useTerminalDimensions(() => {});
    const [latestKey] = useState(hasRoutingKey);
    return (
      <FocusProvider initialRegion="setup">
        <StartupSetup
          config={config}
          hasRoutingKey={latestKey}
          cwd={process.cwd()}
          baseDir={store.baseDir}
          setupContext={setupContext}
          initialDraft={initialDraft}
          width={columns}
          height={Math.max(1, rows - 1)}
          onDraftChange={next => {
            pendingDraft = next;
            void saveSetupDraft(store.baseDir, next).catch(() => {});
          }}
          onSave={async (updated, apiKey) => {
            if (apiKey) {
              const result = saveApiKey(apiKey);
              if (!result.success) throw new Error(result.error);
            }
            const finalized = { ...updated, setupVersion: CURRENT_SETUP_VERSION };
            try {
              await store.saveConfig(finalized);
              await clearSetupDraft(store.baseDir);
            } catch (error) {
              if (apiKey) {
                throw new Error(`The routing key was saved, but preferences could not be saved: ${String(error)}`);
              }
              throw error;
            }
          }}
          onFinish={() => {
            completed = true;
            instance.unmount();
          }}
          onCancel={() => {
            if (pendingDraft) {
              void saveSetupDraft(store.baseDir, pendingDraft).catch(() => {});
            }
            instance.unmount();
          }}
        />
      </FocusProvider>
    );
  }

  instance = render(<Setup />, interactiveInkOptions);
  await instance.waitUntilExit();
  instance.clear();
  if (!completed && pendingDraft) {
    await saveSetupDraft(store.baseDir, pendingDraft).catch(() => {});
  }
  return completed;
}
