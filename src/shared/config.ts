import { COLOR_SCHEMES, type ColorScheme } from "./colors.js";
import { validateCatalogEntry } from "./agent-catalog.js";
import type { Config, Effort, ModelOption, NotificationConfig, NotificationMode, Route, TranscriptConfig, UsageDisplayConfig, UsageDisplayMode } from "./types.js";
export const CURRENT_SETUP_VERSION = 1;
export const EFFORTS: readonly Effort[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "persistent",
];
export function isGpt6OrNewer(model: string): boolean {
  const version = /^gpt-(\d+)(?:[.-]|$)/.exec(model);
  return version !== null && Number(version[1]) >= 6;
}
export const DEFAULT_CONFIG: Config = {
  schemaVersion: 2,
  models: [
    {
      agent: "codex", backend: "acp",
      model: "gpt-6-luna",
      efforts: ["low", "medium", "high"],
      defaultEffort: "low",
    },
    {
      agent: "codex", backend: "acp",
      model: "gpt-6.2-sol",
      efforts: ["medium", "high", "xhigh", "ultra"],
      defaultEffort: "high",
    },
    {
      agent: "codex", backend: "acp",
      model: "gpt-6.1-terra",
      efforts: ["medium", "high"],
      defaultEffort: "medium",
    },
    {
      agent: "codex", backend: "acp",
      model: "gpt-6.2-astra",
      efforts: ["high", "xhigh", "ultra"],
      defaultEffort: "high",
    },
  ],
  defaultRoute: { agent: "codex", backend: "acp", model: "gpt-6.2-sol", effort: "high" },
  routingMode: "auto",
  approvalMode: "request-approval",
  colorScheme: "christmas",
  seasonalThemeApplied: "christmas",
};
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isAgentIdentity(value: unknown): value is import("./types.js").AgentIdentity & Record<string, unknown> {
  return isRecord(value) && [value.agent, value.backend].every(id => typeof id === "string" && /^[a-zA-Z0-9._-]+$/.test(id));
}
export function isNativeSettings(value: unknown): boolean {
  return isRecord(value) && (value.modeId === undefined || typeof value.modeId === "string") &&
    (value.profileId === undefined || typeof value.profileId === "string") &&
    (value.options === undefined || isRecord(value.options) && Object.values(value.options).every(item => typeof item === "string" || typeof item === "boolean"));
}
export function isRoute(value: unknown): value is Route {
  return isAgentIdentity(value) && isRecord(value) &&
    (value.model === undefined || typeof value.model === "string" && !!value.model) &&
    (value.effort === undefined || typeof value.effort === "string" && !!value.effort) &&
    (value.selection === undefined || value.selection === "vex" && value.effort === undefined) &&
    (value.settings === undefined || isNativeSettings(value.settings));
}
/** Compatibility applies to executable routes, never historical attempt authorship. */
export function migrateCodexRoute<T extends import("./types.js").AgentIdentity>(route: T): T {
  return route.agent === "codex" && route.backend === "app-server" ? { ...route, backend: "acp" } : route;
}
export function sameAgent(a: import("./types.js").AgentIdentity, b: import("./types.js").AgentIdentity): boolean {
  return a.agent === b.agent && a.backend === b.backend;
}
export function validRoute(route: Route, models: ModelOption[]): boolean {
  if (!isRoute(route)) return false;
  if (!route.model) return !route.effort;
  const option = models.find(item => sameAgent(item, route) && item.model === route.model);
  return !!option && (!route.effort || option.efforts.includes(route.effort)) &&
    (!route.settings?.options || Object.entries(route.settings.options).every(([id, value]) => {
      const setting = Object.values(option.settings ?? {}).find(item => item.id === id);
      return !setting || setting.values.includes(String(value));
    }));
}
export function withModels(config: Config, models: ModelOption[]): Config {
  // Availability is transient; keep disabled/missing model preferences intact.
  return parseConfig({ ...config, models });
}
export function parseConfig(value: unknown): Config {
  if (!isRecord(value) || value.schemaVersion !== 2) throw new Error("Unsupported config schema; expected schemaVersion: 2");
  if (!Array.isArray(value.models))
    throw new Error("config.json must contain a models array");
  const models: ModelOption[] = value.models.map((item: unknown) => {
    if (!isAgentIdentity(item) || !isRecord(item) || typeof item.model !== "string" || !item.model.length ||
        !Array.isArray(item.efforts) || !item.efforts.every(effort => typeof effort === "string" && !!effort))
      throw new Error("Each model needs agent/backend, a model ID and supported settings");
    if (item.settings !== undefined && (!isRecord(item.settings) || !Object.values(item.settings).every(setting =>
      isRecord(setting) && typeof setting.id === "string" && Array.isArray(setting.values) && setting.values.every(value => typeof value === "string") &&
      (setting.default === undefined || setting.values.includes(setting.default as string))))) throw new Error("Invalid model settings catalog");
    if (item.capabilities !== undefined && (!isRecord(item.capabilities) || !Object.values(item.capabilities).every(capability =>
      isRecord(capability) && ["available", "partial", "unknown", "unavailable"].includes(String(capability.status)) &&
      (capability.detail === undefined || typeof capability.detail === "string")))) throw new Error("Invalid runtime capabilities");
    if (
      item.defaultEffort !== undefined &&
      !item.efforts.includes(item.defaultEffort)
    )
      throw new Error(`Invalid default effort for ${item.model}`);
    // Model IDs and supported reasoning efforts can vary by account and
    // provider release. The provider can
    // report model-specific incompatibilities when a route is used.
    if (item.enabled !== undefined && typeof item.enabled !== "boolean")
      throw new Error(`Invalid enabled flag for ${item.model}`);
    return {
      agent: item.agent, backend: item.backend,
      settings: item.settings as ModelOption["settings"],
      ...(item.capabilities ? { capabilities: item.capabilities as ModelOption["capabilities"] } : {}),
      model: item.model,
      efforts: [...new Set(item.efforts)] as Effort[],
      defaultEffort: item.defaultEffort as Effort | undefined,
      enabled: item.enabled as boolean | undefined,
    };
  });
  if (new Set(models.map((item) => JSON.stringify([item.agent, item.backend, item.model]))).size !== models.length)
    throw new Error("Duplicate model IDs");
  const defaultRoute = value.defaultRoute;
  if (!isRoute(defaultRoute)) throw new Error("Invalid defaultRoute identity or settings");
  if (value.routingMode !== "auto" && value.routingMode !== "manual")
    throw new Error("routingMode must be auto or manual");
  if (value.approvalMode !== undefined && !["full-access", "request-approval", "limited"].includes(value.approvalMode as string))
    throw new Error("approvalMode must be full-access, request-approval, or limited");
  if (
    value.skillFolder !== undefined &&
    (value.skillFolder !== null && (typeof value.skillFolder !== "string" || !value.skillFolder.length))
  )
    throw new Error("skillFolder must be a folder path or null");
  if (value.disabledSkills !== undefined &&
      (!Array.isArray(value.disabledSkills) || !value.disabledSkills.every((name: unknown) =>
        typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(name))))
    throw new Error("disabledSkills must be a list of skill names");
  if (value.autoLaunchSkills !== undefined &&
      (!Array.isArray(value.autoLaunchSkills) || value.autoLaunchSkills.length > 32 ||
        !value.autoLaunchSkills.every((name: unknown) =>
          typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(name))))
    throw new Error("autoLaunchSkills must be a list of up to 32 skill names");
  if (value.colorScheme !== undefined && !COLOR_SCHEMES.includes(value.colorScheme as ColorScheme))
    throw new Error(`colorScheme must be ${COLOR_SCHEMES.join(", ")}`);
  if (value.uiMode !== undefined && value.uiMode !== "fullscreen" && value.uiMode !== "inline")
    throw new Error("uiMode must be fullscreen or inline");
  if (value.dockMode !== undefined && !["auto", "right", "bottom", "hidden"].includes(value.dockMode as string))
    throw new Error("dockMode must be auto, right, bottom, or hidden");
  if (value.seasonalThemeApplied !== undefined && typeof value.seasonalThemeApplied !== "string")
    throw new Error("seasonalThemeApplied must be a string");
  if (value.setupVersion !== undefined && (typeof value.setupVersion !== "number" || !Number.isInteger(value.setupVersion) || value.setupVersion < 0))
    throw new Error("setupVersion must be a non-negative integer");
  let usageDisplay: UsageDisplayConfig | undefined;
  if (value.usageDisplay !== undefined) {
    if (!isRecord(value.usageDisplay)) throw new Error("usageDisplay must be an object");
    const mode = value.usageDisplay.mode;
    if (mode !== "smart" && mode !== "pinned" && mode !== "off")
      throw new Error("usageDisplay.mode must be smart, pinned, or off");
    const pinned = value.usageDisplay.pinned;
    if (pinned !== undefined && (!Array.isArray(pinned) || pinned.length > 24 || !pinned.every(item => typeof item === "string" && item.length > 0)))
      throw new Error("usageDisplay.pinned must be a list of usage bar keys");
    const maxBars = value.usageDisplay.maxBars;
    if (maxBars !== undefined && (typeof maxBars !== "number" || !Number.isInteger(maxBars) || maxBars < 1 || maxBars > 12))
      throw new Error("usageDisplay.maxBars must be an integer between 1 and 12");
    usageDisplay = {
      mode: mode as UsageDisplayMode,
      ...(pinned ? { pinned: [...new Set(pinned as string[])] } : {}),
      ...(maxBars !== undefined ? { maxBars } : {}),
    };
  }
  let notifications: NotificationConfig | undefined;
  if (value.notifications !== undefined) {
    if (!isRecord(value.notifications)) throw new Error("notifications must be an object");
    const mode = value.notifications.mode;
    if (mode !== "off" && mode !== "always")
      throw new Error("notifications.mode must be off or always");
    if (value.notifications.notifyOnFailure !== undefined && typeof value.notifications.notifyOnFailure !== "boolean")
      throw new Error("notifications.notifyOnFailure must be a boolean");
    if (value.notifications.notifyOnAttention !== undefined && typeof value.notifications.notifyOnAttention !== "boolean")
      throw new Error("notifications.notifyOnAttention must be a boolean");
    notifications = {
      mode: mode as NotificationMode,
      ...(value.notifications.notifyOnFailure !== undefined ? { notifyOnFailure: value.notifications.notifyOnFailure } : {}),
      ...(value.notifications.notifyOnAttention !== undefined ? { notifyOnAttention: value.notifications.notifyOnAttention } : {}),
    };
  }
  let transcript: TranscriptConfig | undefined;
  if (value.transcript !== undefined) {
    if (!isRecord(value.transcript)) throw new Error("transcript must be an object");
    if (value.transcript.expandOutputs !== undefined && typeof value.transcript.expandOutputs !== "boolean")
      throw new Error("transcript.expandOutputs must be a boolean");
    if (value.transcript.copyOnSelect !== undefined && typeof value.transcript.copyOnSelect !== "boolean")
      throw new Error("transcript.copyOnSelect must be a boolean");
    if (value.transcript.imagePreview !== undefined && value.transcript.imagePreview !== "auto" && value.transcript.imagePreview !== "text")
      throw new Error("transcript.imagePreview must be auto or text");
    transcript = {
      ...(value.transcript.expandOutputs !== undefined ? { expandOutputs: value.transcript.expandOutputs } : {}),
      ...(value.transcript.copyOnSelect !== undefined ? { copyOnSelect: value.transcript.copyOnSelect } : {}),
      ...(value.transcript.imagePreview !== undefined ? { imagePreview: value.transcript.imagePreview } : {}),
    };
  }
  let acpApprovalPolicy: Config["acpApprovalPolicy"];
  if (value.acpApprovalPolicy !== undefined) {
    if (!isRecord(value.acpApprovalPolicy)) throw new Error("acpApprovalPolicy must be an object");
    const parseOverrides = (raw: unknown, path: string): Record<string, string> | undefined => {
      if (raw === undefined) return undefined;
      if (!isRecord(raw) || Object.entries(raw).some(([key, mode]) => !key || key.length > 300 || typeof mode !== "string" || !mode || mode.length > 120))
        throw new Error(`${path} must map keys to native mode IDs`);
      return Object.fromEntries(Object.entries(raw).map(([key, mode]) => [key, mode as string]));
    };
    const byAgent = parseOverrides(value.acpApprovalPolicy.byAgent, "acpApprovalPolicy.byAgent");
    const byModel = parseOverrides(value.acpApprovalPolicy.byModel, "acpApprovalPolicy.byModel");
    acpApprovalPolicy = {
      ...(byAgent ? { byAgent } : {}),
      ...(byModel ? { byModel } : {}),
    };
  }
  return {
    schemaVersion: 2,
    ...(value.setupVersion !== undefined ? { setupVersion: value.setupVersion as number } : {}),
    ...(value.uiMode ? { uiMode: value.uiMode as Config["uiMode"] } : {}),
    ...(value.dockMode ? { dockMode: value.dockMode as Config["dockMode"] } : {}),
    colorScheme: (value.colorScheme ?? "christmas") as Config["colorScheme"],
    seasonalThemeApplied: value.seasonalThemeApplied as string | undefined,
    models: [...new Map([...models.filter(item => item.backend === "app-server"), ...models.filter(item => item.backend !== "app-server")].map(item => {
      const migrated = migrateCodexRoute(item);
      return [JSON.stringify([migrated.agent, migrated.backend, migrated.model]), migrated];
    })).values()],
    defaultRoute: migrateCodexRoute(defaultRoute),
    routingMode: value.routingMode,
    approvalMode: (value.approvalMode ?? "request-approval") as Config["approvalMode"],
    ...(acpApprovalPolicy ? { acpApprovalPolicy } : {}),
    skillFolder: value.skillFolder as string | null | undefined,
    disabledSkills: value.disabledSkills as string[] | undefined,
    autoLaunchSkills: value.autoLaunchSkills as string[] | undefined,
    ...(usageDisplay ? { usageDisplay } : {}),
    ...(notifications ? { notifications } : {}),
    ...(transcript ? { transcript } : {}),
  };
}

/** Only verified, platform-compatible native ACP harnesses participate in automatic routing. */
export function automaticModels(models: ModelOption[]): ModelOption[] {
  return models.filter(model => model.enabled !== false && validateCatalogEntry(model.agent).ok && model.backend === "acp");
}
