import { useEffect, useMemo, useRef, useState } from "react";
import { useInput, Box, Text } from "ink";
import { authenticateAcpAgent, logoutAcpAgent } from "../integrations/acp-auth.js";
import { inspectAcp, type AgentSetup } from "../integrations/models.js";
import { executeAgentPlan, planAgentActions, type AgentInstallPlan, type AgentInstallProgress, type AgentPlanAction } from "../integrations/install/installer.js";
import { getCatalogAgent } from "../shared/agent-catalog.js";
import { useTheme } from "../shared/colors.js";
import { openLink } from "../core/system/links.js";

type AgentId = "codex" | "agy";
type AgentAction = AgentPlanAction | "verify" | "login" | "logout" | "guide";
type AuthField = { id: string; label: string; sensitive: boolean; required: boolean; kind: "string" | "number" | "boolean" };
type AuthForm = { message: string; fields: AuthField[]; values: Record<string, string | number | boolean>; index: number; draft: string };

export type AgentManagerService = {
  inspect: (agent: AgentId, cwd: string, signal: AbortSignal) => Promise<AgentSetup>;
  plan: (agent: AgentId, action: AgentPlanAction, baseDir: string) => AgentInstallPlan;
  execute: (plan: AgentInstallPlan, baseDir: string, cwd: string, signal: AbortSignal, onProgress: (progress: AgentInstallProgress) => void) => ReturnType<typeof executeAgentPlan>;
  authenticate: typeof authenticateAcpAgent;
  logout: typeof logoutAcpAgent;
  openLink: typeof openLink;
};

const defaultService: AgentManagerService = {
  inspect: (agent, cwd, signal) => inspectAcp(agent, cwd, undefined, signal),
  plan: (agent, action, baseDir) => planAgentActions([{ agent, action }], { baseDir }),
  execute: (plan, baseDir, cwd, signal, onProgress) => executeAgentPlan(plan, { confirmed: true, baseDir, cwd, signal, onProgress }),
  authenticate: authenticateAcpAgent,
  logout: logoutAcpAgent,
  openLink,
};

export function AgentManager({
  agents,
  catalogStatus,
  project,
  baseDir,
  width,
  height,
  onClose,
  onRefresh,
  onSetup,
  service = defaultService,
}: {
  agents: readonly AgentSetup[];
  catalogStatus: Readonly<Record<AgentId, "loading" | "ready" | "stale" | "unavailable">>;
  project: string;
  baseDir: string;
  width: number;
  height: number;
  onClose: () => void;
  onRefresh: (agent: AgentId) => void;
  onSetup: (setup: AgentSetup) => void;
  service?: AgentManagerService;
}) {
  const theme = useTheme();
  const [agent, setAgent] = useState<AgentId>("codex");
  const [screen, setScreen] = useState<"list" | "plan" | "auth-method" | "running" | "auth">("list");
  const [action, setAction] = useState<AgentAction>("verify");
  const [progress, setProgress] = useState<AgentInstallProgress | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [authForm, setAuthForm] = useState<AuthForm | undefined>(undefined);
  const [authMethodIndex, setAuthMethodIndex] = useState(0);
  const controller = useRef<AbortController | undefined>(undefined);
  const formResolver = useRef<((result: { action: "accept"; content: Record<string, string | number | boolean> } | { action: "cancel" }) => void) | undefined>(undefined);
  const setup = agents.find(item => item.agent === agent);
  const entry = getCatalogAgent(agent)!;
  const actions = useMemo<AgentAction[]>(() => {
    const result: AgentAction[] = ["verify"];
    if (entry.installMethod === "npm") {
      result.unshift(setup?.ownership === "pace-managed" ? "update" : "install");
      if (setup?.ownership === "pace-managed") result.push("repair", "remove");
    } else result.unshift("install");
    if (setup?.auth?.methods.length) result.push("login");
    if (setup?.auth?.canLogout) result.push("logout");
    if (entry.installMethod === "external") result.push("guide");
    return result;
  }, [entry.installMethod, setup?.ownership, setup?.auth?.canLogout, setup?.auth?.methods.length]);
  const selectedIndex = Math.max(0, actions.indexOf(action));
  const currentPlan = screen === "plan" && action !== "verify" && action !== "login" && action !== "logout" && action !== "guide"
    ? service.plan(agent, action, baseDir)
    : undefined;

  useEffect(() => () => {
    controller.current?.abort();
    formResolver.current?.({ action: "cancel" });
  }, []);

  const refresh = () => onRefresh(agent);

  const inspect = async () => {
    const next = new AbortController(); controller.current = next;
    setScreen("running"); setMessage(`Checking ${agent} ACP readiness…`);
    try {
      const result = await service.inspect(agent, project, next.signal);
      setMessage(`${agent}: ${result.status} · ${result.detail}`);
      onSetup(result);
    } catch (error) {
      if (!next.signal.aborted) setMessage(`Check failed: ${String(error)}`);
    } finally { if (controller.current === next) controller.current = undefined; }
  };

  const execute = async () => {
    if (!currentPlan) return;
    if (!currentPlan.hasExecutableSteps) {
      setScreen("running");
      setMessage(currentPlan.steps.map(step => step.guidance ?? step.blockedReason ?? `${step.agent}: no managed operation available`).join("\n"));
      return;
    }
    const next = new AbortController(); controller.current = next;
    setScreen("running"); setProgress(undefined); setMessage("Applying confirmed plan…");
    try {
      const result = await service.execute(currentPlan, baseDir, project, next.signal, setProgress);
      setMessage(result.outcomes.map(outcome => `${outcome.agent}: ${outcome.message}`).join("\n") || (result.cancelled ? "Cancelled." : "No changes needed."));
      refresh();
    } catch (error) {
      if (!next.signal.aborted) setMessage(`Operation failed: ${String(error)}`);
    } finally { if (controller.current === next) controller.current = undefined; }
  };

  const logout = async () => {
    const next = new AbortController(); controller.current = next; setScreen("running");
    try {
      const result = await service.logout(agent, project, { signal: next.signal });
      setMessage(result.ok ? `${agent}: logged out through ACP.` : result.message ?? "ACP logout is unavailable.");
      refresh();
    } catch (error) { setMessage(`Logout failed: ${String(error)}`); }
    finally { if (controller.current === next) controller.current = undefined; }
  };

  const login = async (methodId?: string) => {
    const next = new AbortController(); controller.current = next; setScreen("auth"); setMessage("Starting the agent-advertised ACP authentication flow…");
    try {
      const result = await service.authenticate(agent, {
        cwd: project,
        methodId,
        signal: next.signal,
        onUrl: async info => {
          setMessage(`${info.message}\nOpened the ACP authentication URL in your browser. Finish sign-in there; Esc cancels.`);
          try { await service.openLink(info.url); } catch (error) { setMessage(`Could not open authentication URL: ${String(error)}. Retry the ACP login flow to request a fresh link.`); return false; }
          return true;
        },
        onForm: info => new Promise(resolve => {
          const schema = info.requestedSchema;
          const properties = schema.properties && typeof schema.properties === "object" ? schema.properties as Record<string, Record<string, unknown>> : {};
          const required = Array.isArray(schema.required) ? schema.required.filter((id): id is string => typeof id === "string") : [];
          const fields = Object.entries(properties).map(([id, property]) => ({
            id,
            label: typeof property.title === "string" ? property.title : id,
            sensitive: /password|secret|token|key/i.test(id) || property.format === "password",
            required: required.includes(id),
            kind: property.type === "boolean" ? "boolean" as const : property.type === "number" || property.type === "integer" ? "number" as const : "string" as const,
          }));
          if (!fields.length) { resolve({ action: "decline" }); return; }
          const values = Object.fromEntries(Object.entries(properties).flatMap(([id, property]) =>
            typeof property.default === "string" || typeof property.default === "number" || typeof property.default === "boolean"
              ? [[id, property.default]] : [],
          ));
          setAuthForm({ message: info.message, fields, values, index: 0, draft: "" });
          formResolver.current = resolve;
        }),
      });
      setAuthForm(undefined);
      setMessage(result.ok ? `${agent}: ACP authentication verified.` : result.message ?? `ACP authentication ${result.outcome}.`);
      refresh();
    } catch (error) { setMessage(`Authentication failed: ${String(error)}`); }
    finally { if (controller.current === next) controller.current = undefined; }
  };

  const startAction = () => {
    const nextAction = actions[selectedIndex]!;
    setAction(nextAction);
    if (nextAction === "verify") void inspect();
    else if (nextAction === "login") { setAuthMethodIndex(0); setScreen("auth-method"); }
    else if (nextAction === "logout") void logout();
    else if (nextAction === "guide") {
      const url = entry.trustedSource.kind === "external" ? entry.trustedSource.docsUrl : undefined;
      if (url) void service.openLink(url).then(() => setMessage(`Opened official ${entry.name} installation guide.`)).catch(error => setMessage(`Could not open guide: ${String(error)}`));
      setScreen("running"); setMessage(entry.installGuidance);
    } else setScreen("plan");
  };

  useInput((input, key) => {
    if (screen === "auth" && authForm) {
      if (key.escape) { formResolver.current?.({ action: "cancel" }); formResolver.current = undefined; setAuthForm(undefined); controller.current?.abort(); return; }
      if (key.backspace || key.delete) { setAuthForm(current => current ? { ...current, draft: current.draft.slice(0, -1) } : current); return; }
      if (key.return) {
        const field = authForm.fields[authForm.index]!;
        if (field.required && !authForm.draft && authForm.values[field.id] === undefined) {
          setMessage(`${field.label} is required.`);
          return;
        }
        if (field.kind === "number" && authForm.draft && !Number.isFinite(Number(authForm.draft))) {
          setMessage(`${field.label} must be a number.`);
          return;
        }
        setMessage("");
        const values = { ...authForm.values };
        if (authForm.draft) {
          if (field.kind === "boolean" && !/^(?:true|false)$/i.test(authForm.draft)) {
            setMessage(`${field.label} must be true or false.`);
            return;
          }
          values[field.id] = field.kind === "boolean" ? authForm.draft.toLowerCase() === "true"
            : field.kind === "number" ? Number(authForm.draft) : authForm.draft;
        }
        if (authForm.index + 1 < authForm.fields.length) setAuthForm({ ...authForm, values, index: authForm.index + 1, draft: "" });
        else { formResolver.current?.({ action: "accept", content: values }); formResolver.current = undefined; setAuthForm(undefined); }
        return;
      }
      if (input && !key.ctrl && !key.meta) setAuthForm(current => current ? { ...current, draft: current.draft + input } : current);
      return;
    }
    if (key.escape) {
      if (controller.current) { controller.current.abort(); setMessage("Cancellation requested…"); return; }
      if (screen === "plan") { setScreen("list"); return; }
      if (screen === "running" || screen === "auth") { setScreen("list"); setMessage(""); return; }
      onClose(); return;
    }
    if (screen === "plan") {
      if (key.return) void execute();
      else if (input.toLowerCase() === "c") setScreen("list");
      return;
    }
    if (screen === "auth-method") {
      const methods = setup?.auth?.methods ?? [];
      if (key.escape) { setScreen("list"); return; }
      if (key.upArrow || key.downArrow || key.tab) {
        const delta = key.upArrow || key.shift ? -1 : 1;
        setAuthMethodIndex(index => (index + delta + methods.length) % methods.length);
      } else if (key.return && methods[authMethodIndex]) void login(methods[authMethodIndex]!.id);
      return;
    }
    if (screen === "running" || screen === "auth") {
      if (input.toLowerCase() === "r" && !controller.current) {
        if (["install", "update", "repair", "remove"].includes(action)) setScreen("plan");
        else if (action === "verify") void inspect();
        else if (action === "login") setScreen("auth-method");
        else if (action === "guide") {
          const url = entry.trustedSource.kind === "external" ? entry.trustedSource.docsUrl : undefined;
          if (url) void service.openLink(url).catch(() => setMessage("Could not open the official guide."));
        }
      }
      else if (key.return && !controller.current) setScreen("list");
      return;
    }
    if (key.leftArrow || key.rightArrow) { setAgent(previous => previous === "codex" ? "agy" : "codex"); setAction("verify"); return; }
    if (key.upArrow || key.downArrow || key.tab) {
      const delta = key.upArrow || key.shift ? -1 : 1;
      setAction(actions[(selectedIndex + delta + actions.length) % actions.length]!);
      return;
    }
    if (key.return) startAction();
    else if (input.toLowerCase() === "r") void inspect();
  });

  const status = catalogStatus[agent];
  const authStatus = setup?.auth?.state === "authenticated" || setup?.auth?.state === "not_required"
    ? "signed in" : setup?.auth?.state === "unauthenticated" ? "sign-in required" : "login unconfirmed";
  const formField = authForm?.fields[authForm.index];
  const formDisplay = formField?.sensitive ? "•".repeat(authForm?.draft.length ?? 0) : authForm?.draft;

  return <Box flexDirection="column" width={width} height={height} borderStyle="round" paddingX={1}>
    <Text bold color={theme.secondary}>Agents Manager · ←/→ agent · ↑/↓ action · Enter open · Esc back</Text>
    <Text>{entry.name} · catalog {status} · {setup?.status ?? "loading"} · {setup?.ownership ?? entry.installMethod} · {setup?.version ? `v${setup.version} · ` : ""}{authStatus}</Text>
    <Text color={theme.dim}>{setup?.detail ?? "Discovering ACP readiness…"}</Text>
    {screen === "list" ? <>
      <Box flexDirection="column" marginTop={1}>
        {actions.map((item, index) => <Text key={item} color={index === selectedIndex ? theme.primary : undefined}>{index === selectedIndex ? "❯ " : "  "}{actionLabel(item, entry.installMethod)}</Text>)}
      </Box>
      {setup?.models.length ? <Text>Models: {setup.models.map(model => model.model).join(", ")}</Text> : <Text dimColor>No discovered models. Saved disabled models remain in /models.</Text>}
      {entry.installMethod === "external" ? <Text color={theme.warning}>AGY stays user-managed. Pace can verify and authenticate it, but will not take over updates or removal.</Text> : null}
      <Text dimColor>R refreshes observed ACP status and model discovery.</Text>
    </> : null}
    {screen === "plan" && currentPlan ? <Box flexDirection="column" marginTop={1}>
      <Text bold>Review {action} plan · no changes until confirmed</Text>
      {currentPlan.steps.map((step, index) => <Box key={`${step.agent}-${index}`} flexDirection="column">
        <Text>{step.agent}: {step.action}{step.fromVersion ? ` ${step.fromVersion}` : ""}{step.toVersion ? ` → ${step.toVersion}` : ""}</Text>
        {step.operations.map((operation, i) => <Text key={i} dimColor>  • {operation}</Text>)}
        {step.blockedReason ? <Text color={theme.warning}>  {step.blockedReason}</Text> : null}
        {step.guidance ? <Text>  {step.guidance}</Text> : null}
      </Box>)}
      {currentPlan.hasExecutableSteps ? <Text color={theme.primary}>Enter confirms · C/Esc cancels</Text> : <Text color={theme.warning}>No Pace-managed operation is available. Use the verified external installation guide.</Text>}
    </Box> : null}
    {screen === "auth-method" ? <Box flexDirection="column" marginTop={1}>
      <Text bold>Choose an ACP-advertised authentication method · Esc cancels</Text>
      {(setup?.auth?.methods ?? []).map((method, index) => <Text key={method.id} color={index === authMethodIndex ? theme.primary : undefined}>{index === authMethodIndex ? "❯ " : "  "}{method.name || method.id}{method.type === "terminal" ? " · terminal" : " · ACP"}{method.description ? ` · ${method.description}` : ""}</Text>)}
    </Box> : null}
    {screen === "running" || screen === "auth" ? <Box flexDirection="column" marginTop={1}>
      {progress ? <Text>{progress.agent} · {progress.phase}: {progress.message}</Text> : null}
      {message.split("\n").map((line, index) => <Text key={index}>{line}</Text>)}
      {authForm && formField ? <>
        <Text>{authForm.message}</Text>
        <Text>{formField.label}{formField.sensitive ? " (hidden)" : ""}: {formDisplay || "_"}</Text>
        <Text dimColor>Enter next field · Esc cancels · input is not written to logs</Text>
      </> : null}
      <Text dimColor>{controller.current ? "Esc cancels · wait for result" : action === "login" ? "Enter returns · R choose auth method again" : action === "verify" ? "Enter returns · R retry check" : action === "guide" ? "Enter returns · R reopen guide" : ["install", "update", "repair", "remove"].includes(action) ? "Enter returns · R review/retry plan" : "Enter returns"}</Text>
    </Box> : null}
  </Box>;
}

function actionLabel(action: AgentAction, installMethod: string): string {
  if (action === "install") return installMethod === "external" ? "Install / inspect with verified external guidance" : "Install or verify managed adapter";
  if (action === "update") return "Update Pace-managed adapter";
  if (action === "repair") return "Repair Pace-managed adapter";
  if (action === "remove") return "Remove Pace-managed adapter";
  if (action === "verify") return "Check readiness and refresh models";
  if (action === "login") return "Sign in using an advertised ACP method";
  if (action === "logout") return "Sign out using ACP logout";
  return "Open official external installation guide";
}
