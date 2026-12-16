import { useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import { PasswordInput } from "@inkjs/ui";
import { COLOR_SCHEMES, ColorSchemeContext, getTheme } from "../shared/colors.js";
import { parseKeyFormat } from "../core/system/keys.js";
import type { ApprovalMode, Config } from "../shared/types.js";
import { PanelFrame } from "./PanelFrame.js";
import { menuWindow } from "./conversation-menu-utils.js";

const approvals: { id: ApprovalMode; description: string }[] = [
  { id: "request-approval", description: "Sandboxed turns; ask for risky commands" },
  { id: "limited", description: "Read-only turns; ask before each typed Bash command" },
  { id: "full-access", description: "Unrestricted Codex turns; no command approval prompts" },
];
const steps = ["Agents", "Theme", "Pace Bash / native Codex", "Jev key", "Routing", "Review"];

export function StartupSetup({ config, width, height, hasRoutingKey, onSave, onFinish, onCancel, agents, onLogin }: {
  agents?: (import("../integrations/models.js").AgentSetup & { loginStatus?: "logged-in" | "auth-required" | "unknown" })[];
  onLogin?: (agent: "codex" | "agy") => void;
  config: Config; width: number; height: number; hasRoutingKey: boolean;
  onSave: (config: Config, apiKey?: string) => Promise<void>; onFinish: () => void; onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Config>({ ...config, routingMode: hasRoutingKey ? config.routingMode : "manual" });
  const [apiKey, setApiKey] = useState("");
  const [step, setStep] = useState(-1);
  const [index, setIndex] = useState(2);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const scheme = step === 0 ? COLOR_SCHEMES[index]! : draft.colorScheme;
  const theme = getTheme(undefined, scheme);
  const choices = step === -1 ? ["Log in to Codex", "Log in to AGY", "Continue setup"] : step === 0 ? [...COLOR_SCHEMES] : step === 1 ? approvals.map(mode => mode.id)
    : step === 3 ? ["manual", "auto"] : ["Save and start Pace"];
  const selectedIndex = (stage: number, value: Config) => stage === -1 ? 2 : stage === 0 ? COLOR_SCHEMES.indexOf(value.colorScheme ?? "default")
    : stage === 1 ? approvals.findIndex(mode => mode.id === (value.approvalMode ?? "request-approval"))
    : stage === 3 ? (value.routingMode === "manual" ? 0 : 1) : 0;
  const keyAvailable = hasRoutingKey || !!apiKey;
  const { start, end } = menuWindow(choices.length, index, Math.max(1, Math.min(5, height - 7)));

  const modalTrapped = useIsModalTrapped();
  useFocusScope("setup");
  useScopedInput((input, key) => {
    if (pending.current) return false;
    if (matchesKeybinding("setup.cancel", input, key)) { onCancel(); return true; }
    if (step === 2 && matchesKeybinding("setup.back", input, key)) {
      setStep(1); setIndex(selectedIndex(1, draft)); setError(undefined); return true;
    }
    if (step === 2) return;
    if (key.leftArrow && step > -1) {
      setStep(step - 1); setIndex(selectedIndex(step - 1, draft)); setError(undefined);
    } else if (key.upArrow || key.downArrow || key.tab) {
      const direction = key.upArrow || (key.tab && key.shift) ? -1 : 1;
      setIndex(value => (value + direction + choices.length) % choices.length);
      setError(undefined);
    } else if (key.return) {
      if (step === -1) {
        if (index < 2) onLogin?.(index === 0 ? "codex" : "agy");
        else { setStep(0); setIndex(selectedIndex(0, draft)); }
        return;
      }
      if (step === 4) {
        pending.current = true; setSaving(true); setError(undefined);
        void onSave(draft, apiKey || undefined).then(onFinish).catch(error => {
          setError(`Could not save setup: ${String(error)}`);
        }).finally(() => { pending.current = false; setSaving(false); });
      } else {
        if (step === 3 && index === 1 && !keyAvailable) {
          setError("Add a Jev key in the previous step, or choose manual routing."); return;
        }
        const updated: Config = step === 0 ? { ...draft, colorScheme: COLOR_SCHEMES[index]! }
          : step === 1 ? { ...draft, approvalMode: approvals[index]!.id }
          : { ...draft, routingMode: index === 0 ? "manual" : "auto" };
        setDraft(updated); setError(undefined); setStep(step + 1); setIndex(selectedIndex(step + 1, updated));
      }
    }
  }, { scope: "setup" });

  return <ColorSchemeContext value={scheme ?? "default"}><PanelFrame width={width} height={height}
    actions={<>
      {error ? <Text color={theme.error}>{error}</Text> : null}
      {step === 2 ? <Box height={1} overflow="hidden"><PasswordInput isDisabled={modalTrapped} placeholder={apiKey ? "Enter to keep staged key" : hasRoutingKey ? "Enter to keep existing key" : "Enter to skip"}
        onSubmit={raw => {
          const value = raw.trim();
          if (value && parseKeyFormat(value) === "unknown") {
            setError("Use a TypeSafe/Jev key (ts- or ts_) or OpenRouter key (sk-)."); return;
          }
          if (value) setApiKey(value);
          const updated = value && !keyAvailable ? { ...draft, routingMode: config.routingMode } : draft;
          setDraft(updated); setError(undefined); setStep(3); setIndex(selectedIndex(3, updated));
        }} /></Box> : saving ? <Text color={theme.warning}>Saving…</Text> : choices.slice(start, end).map((choice, offset) => (
        <Text key={choice} color={start + offset === index ? theme.primary : theme.muted} wrap="truncate-end">
          {start + offset === index ? "❯" : " "} {choice}
        </Text>
      ))}
    </>}
    footer={step === 2 ? "Enter continue/skip · Ctrl+B back · Esc cancel" : "↑/↓/Tab select · Enter next · ← back · Esc cancel"}>
    <Text bold color={theme.primary}>Pace setup · {step + 2}/{steps.length} · {steps[step + 1]}</Text>
    <Box flexDirection="column" marginTop={1}>
      {step === -1 ? <>
        <Text>Full agents use their own tools, login and native security modes.</Text>
        {!agents ? <Text>Checking local agents and logins…</Text> : agents.map(agent => <Box key={agent.agent} flexDirection="column">
          <Text bold>{agent.agent} · {agent.loginStatus === "logged-in" ? "Logged in" : agent.loginStatus === "auth-required" ? "Auth required" : "Login unconfirmed"} · {agent.status === "ready" ? `${agent.models.length} models` : agent.status === "auth_required" ? "Sign in via ACP" : "Unavailable"}</Text>
          <Text>{agent.login} · {agent.detail}</Text>
          <Text>{Object.entries(agent.capabilities).map(([name, value]) => `${name}: ${value.status}`).join(" · ")}</Text>
        </Box>)}
        <Text>Login runs ACP authentication. Functions and native modes: /models → F.</Text>
      </> : step === 0 ? <>
        <Text>Choose a color scheme. Changes are saved only at the end.</Text>
        <Text color={theme.secondary}>◆ Pace · <Text color={theme.accent}>Live theme preview</Text></Text>
      </> : step === 1 ? <Text>{approvals[index]!.description}</Text>
        : step === 2 ? <>
          <Text>Add an optional Jev key for Vex routing, or press Enter to skip.</Text>
          <Text color={theme.muted}>TypeSafe/Jev: ts-… or ts_… · OpenRouter: sk-…</Text>
          <Text color={theme.muted}>{apiKey ? "A key is staged for saving." : hasRoutingKey ? "A routing key is configured; leave blank to keep it." : "No key? Pace works with manual routing."}</Text>
          <Text color={theme.dim}>Input is masked. The key is saved separately from preferences at the end.</Text>
        </> : step === 3 ? <>
          <Text>{index === 0 ? "Use the default model directly, without Vex routing." : "Let Vex choose a model and reasoning effort for each turn."}</Text>
          <Text color={keyAvailable ? theme.muted : theme.warning}>{keyAvailable
            ? apiKey ? "A Jev key will be saved when you finish setup." : "A routing key is configured."
            : "Optional Vex routing needs a key. Manual mode needs no routing key."}</Text>
        </> : <>
          <Text>Theme: {draft.colorScheme ?? "default"}</Text>
          <Text>Approval: {draft.approvalMode ?? "request-approval"}</Text>
          <Text>Routing: {draft.routingMode}</Text>
          <Text>Jev key: {apiKey ? "Ready to save (hidden)" : hasRoutingKey ? "Already configured" : "Skipped"}</Text>
          <Text>Default model: {draft.defaultRoute.model ?? "Codex default"}{draft.defaultRoute.effort ? ` · ${draft.defaultRoute.effort}` : ""}</Text>
          <Text>Agents manage sign-in: codex login · agy login. Native modes are selected per conversation in /models Functions.</Text>
          <Text>Use /theme, /approval and /models to change preferences later.</Text>
        </>}
    </Box>
  </PanelFrame></ColorSchemeContext>;
}
