import type { ApprovalMode, Config, Route } from "../shared/types.js";
import type { AgentSetup, AvailableModel } from "../integrations/models.js";
import { modelLabel } from "../shared/agents.js";
import { acpModelKey } from "../integrations/acp-permissions.js";

export type ApprovalMenuStep = "scope" | "global" | "acp-list" | "model-list" | `acp:${string}` | `model:${string}`;
export type ApprovalMenuItem = { key: string; label: string; detail?: string; selected?: boolean };

export function approvalMenuTitle(step: ApprovalMenuStep): string {
  if (step === "scope") return "Approval · Scope";
  if (step === "global") return "Approval · Global default";
  if (step === "acp-list") return "Approval · Per ACP";
  if (step === "model-list") return "Approval · Per model";
  return step.startsWith("acp:") ? `Approval · ${step.slice(4)} ACP` : `Approval · ${step.slice(6)}`;
}

const GLOBAL_MODES: { id: ApprovalMode; label: string; detail: string }[] = [
  { id: "request-approval", label: "Request Approval", detail: "Use a discovered native approval mode when available" },
  { id: "limited", label: "Limited", detail: "ACP adapters may not support this Pace mode" },
  { id: "full-access", label: "Full Access", detail: "Only applied where an adapter advertises full access" },
];

export function approvalMenuItems(step: ApprovalMenuStep, config: Config | undefined, setups: readonly AgentSetup[], models: readonly AvailableModel[], currentRoute?: Route): ApprovalMenuItem[] {
  const policy = config?.acpApprovalPolicy;
  if (step === "scope") return [
    { key: "global", label: "Global default", detail: "Current default: " + (config?.approvalMode ?? "request-approval") },
    { key: "acp-list", label: "Per ACP", detail: "Override native mode for one adapter" },
    { key: "model-list", label: "Per model", detail: "Override native mode for one model" },
  ];
  if (step === "global") return GLOBAL_MODES.map(mode => ({ key: mode.id, label: mode.label, detail: mode.detail, selected: config?.approvalMode === mode.id }));
  if (step === "acp-list") return setups.map(setup => ({
    key: setup.agent, label: `${setup.agent === "codex" ? "Codex" : setup.agent} ACP`,
    detail: `${setup.modes.length} supported mode${setup.modes.length === 1 ? "" : "s"}${policy?.byAgent?.[setup.agent] ? " · override set" : " · inherits global default"}`,
  }));
  if (step === "model-list") return models.filter(model => model.backend === "acp").map(model => {
    const key = acpModelKey(model);
    const routeOverride = currentRoute?.backend === "acp" && acpModelKey(currentRoute) === key ? currentRoute.settings?.modeId : undefined;
    return { key, label: modelLabel(model), detail: policy?.byModel?.[key] || routeOverride ? "Model override set" : "Inherits ACP override" };
  });
  const isModel = step.startsWith("model:");
  const targetKey = step.slice(step.indexOf(":") + 1);
  const agent = isModel
    ? models.find(model => acpModelKey(model) === targetKey)?.agent
    : targetKey;
  const setup = setups.find(item => item.agent === agent);
  const inheritLabel = isModel ? "Inherit from ACP" : "Inherit from global default";
  const routeOverride = isModel && currentRoute?.backend === "acp" && acpModelKey(currentRoute) === targetKey ? currentRoute.settings?.modeId : undefined;
  const activeOverride = isModel ? policy?.byModel?.[targetKey] ?? routeOverride : policy?.byAgent?.[targetKey];
  return [
    { key: "__inherit__", label: inheritLabel, selected: !activeOverride },
    ...(setup?.modes ?? []).map(mode => ({ key: mode.id, label: mode.id, detail: mode.name === mode.id ? undefined : mode.name, selected: activeOverride === mode.id })),
  ];
}
