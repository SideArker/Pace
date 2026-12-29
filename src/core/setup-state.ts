import { access, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { COLOR_SCHEMES, type ColorScheme } from "../shared/colors.js";
import { isRecord } from "../shared/config.js";
import { isSelectableAgentId, type SelectableAgentId } from "../shared/agent-catalog.js";
import type { ApprovalMode, DockMode, UiMode } from "../shared/types.js";
import { atomicJson, PaceStore } from "./sessions.js";

export type SetupStepId =
  | "welcome"
  | "agents"
  | "installation"
  | "signin"
  | "appearance"
  | "preferences"
  | "review";

export const SETUP_STEPS: readonly { id: SetupStepId; label: string }[] = [
  { id: "welcome", label: "Welcome" },
  { id: "agents", label: "Agents" },
  { id: "installation", label: "Installation" },
  { id: "signin", label: "Sign in" },
  { id: "appearance", label: "Appearance" },
  { id: "preferences", label: "Preferences" },
  { id: "review", label: "Review" },
];

export type SetupDraftConfig = {
  colorScheme?: ColorScheme;
  uiMode?: UiMode;
  dockMode?: DockMode;
  approvalMode?: ApprovalMode;
  routingMode?: "auto" | "manual";
};

/** Non-secret resumable onboarding state. API keys and auth tokens are never persisted here. */
export type SetupDraftState = {
  version: 1;
  step: SetupStepId;
  selectedAgents: SelectableAgentId[];
  draftConfig: SetupDraftConfig;
  updatedAt: string;
};

export type SetupContextSummary = {
  isUpgrade: boolean;
  hasConfig: boolean;
  hasSessions: boolean;
  hasLegacySessions: boolean;
};

const VALID_STEP_IDS = new Set<string>(SETUP_STEPS.map(step => step.id));
const VALID_UI_MODES = new Set<string>(["fullscreen", "inline"]);
const VALID_DOCK_MODES = new Set<string>(["auto", "right", "bottom", "hidden"]);
const VALID_APPROVAL_MODES = new Set<string>(["full-access", "request-approval", "limited"]);
const VALID_ROUTING_MODES = new Set<string>(["auto", "manual"]);

export function setupStatePath(baseDir: string): string {
  return join(new PaceStore(baseDir).dataDir, "setup-state.json");
}

function parseSetupDraft(raw: unknown): SetupDraftState | undefined {
  if (!isRecord(raw) || raw.version !== 1) return undefined;
  if (typeof raw.step !== "string" || !VALID_STEP_IDS.has(raw.step)) return undefined;
  if (!Array.isArray(raw.selectedAgents)) return undefined;
  const selectedAgents = [...new Set(raw.selectedAgents.filter((id): id is SelectableAgentId => typeof id === "string" && isSelectableAgentId(id)))];
  const cfgRaw = isRecord(raw.draftConfig) ? raw.draftConfig : {};
  const draftConfig: SetupDraftConfig = {};
  if (typeof cfgRaw.colorScheme === "string" && COLOR_SCHEMES.includes(cfgRaw.colorScheme as ColorScheme)) {
    draftConfig.colorScheme = cfgRaw.colorScheme as ColorScheme;
  }
  if (typeof cfgRaw.uiMode === "string" && VALID_UI_MODES.has(cfgRaw.uiMode)) {
    draftConfig.uiMode = cfgRaw.uiMode as UiMode;
  }
  if (typeof cfgRaw.dockMode === "string" && VALID_DOCK_MODES.has(cfgRaw.dockMode)) {
    draftConfig.dockMode = cfgRaw.dockMode as DockMode;
  }
  if (typeof cfgRaw.approvalMode === "string" && VALID_APPROVAL_MODES.has(cfgRaw.approvalMode)) {
    draftConfig.approvalMode = cfgRaw.approvalMode as ApprovalMode;
  }
  if (typeof cfgRaw.routingMode === "string" && VALID_ROUTING_MODES.has(cfgRaw.routingMode)) {
    draftConfig.routingMode = cfgRaw.routingMode as "auto" | "manual";
  }
  return {
    version: 1,
    step: raw.step as SetupStepId,
    selectedAgents,
    draftConfig,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

export async function loadSetupDraft(baseDir: string): Promise<SetupDraftState | undefined> {
  try {
    const raw = JSON.parse(await readFile(setupStatePath(baseDir), "utf8")) as unknown;
    return parseSetupDraft(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Ignore corrupt draft state so interrupted onboarding never permanently bricks setup.
    if (error instanceof SyntaxError) return undefined;
    return undefined;
  }
}

export async function saveSetupDraft(baseDir: string, draft: Omit<SetupDraftState, "version" | "updatedAt">): Promise<void> {
  const payload: SetupDraftState = {
    version: 1,
    step: draft.step,
    selectedAgents: [...new Set(draft.selectedAgents.filter(isSelectableAgentId))],
    draftConfig: {
      ...(draft.draftConfig.colorScheme ? { colorScheme: draft.draftConfig.colorScheme } : {}),
      ...(draft.draftConfig.uiMode ? { uiMode: draft.draftConfig.uiMode } : {}),
      ...(draft.draftConfig.dockMode ? { dockMode: draft.draftConfig.dockMode } : {}),
      ...(draft.draftConfig.approvalMode ? { approvalMode: draft.draftConfig.approvalMode } : {}),
      ...(draft.draftConfig.routingMode ? { routingMode: draft.draftConfig.routingMode } : {}),
    },
    updatedAt: new Date().toISOString(),
  };
  await atomicJson(setupStatePath(baseDir), payload);
}

export async function clearSetupDraft(baseDir: string): Promise<void> {
  await rm(setupStatePath(baseDir), { force: true });
}

async function hasDirectoryEntries(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return entries.length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return false;
  }
}

export async function detectSetupContext(baseDir: string): Promise<SetupContextSummary> {
  const store = new PaceStore(baseDir);
  let hasConfig = false;
  try {
    await access(store.configPath);
    hasConfig = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") hasConfig = false;
  }
  const hasSessions = await hasDirectoryEntries(join(store.dataDir, "sessions"));
  const hasLegacySessions = await hasDirectoryEntries(join(store.baseDir, "sessions"));
  return {
    isUpgrade: hasConfig || hasSessions || hasLegacySessions,
    hasConfig,
    hasSessions,
    hasLegacySessions,
  };
}
