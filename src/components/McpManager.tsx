import { useTheme } from "../shared/colors.js";
import { PanelFrame } from "./PanelFrame.js";
import { terminalLayout } from "./layout.js";
import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import { PasswordInput, TextInput } from "@inkjs/ui";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  isTransportSupportedForAgent,
  redactMcpSecrets,
  type McpAgentCapabilities,
  type McpServerScope,
  type McpServerView,
  type McpSessionAttachment,
  type McpVerificationState,
} from "../core/mcp/index.js";
import { executePaceMcpCommand, listAllMcpViews, testMcpServer } from "../integrations/mcp-service.js";
import type { AgentName } from "../shared/usage.js";

export type McpManagerService = {
  list: (
    project: string,
    signal?: AbortSignal,
    verifications?: ReadonlyMap<string, McpVerificationState>,
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  ) => Promise<McpServerView[]>;
  run: (args: string[], project: string, options?: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<string>;
  test?: (name: string, options?: { signal?: AbortSignal }) => Promise<McpVerificationState>;
};

const defaultService: McpManagerService = {
  list: (project, _signal, verifications, capabilitiesByAgent) =>
    listAllMcpViews({ project, verifications, capabilitiesByAgent }),
  run: async (args, project, options) => {
    const res = await executePaceMcpCommand(args, project, options);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || "MCP operation failed.");
    return res.stdout;
  },
  test: (name, options) => testMcpServer(name, options),
};

type Screen =
  | "list"
  | "actions"
  | "edit_menu"
  | "edit_url"
  | "edit_bearer"
  | "edit_command"
  | "edit_env_name"
  | "edit_env_value"
  | "edit_scope"
  | "edit_agents"
  | "name"
  | "scope"
  | "agents"
  | "transport"
  | "command"
  | "argument"
  | "env_name"
  | "env_value"
  | "url"
  | "bearer"
  | "review"
  | "remove";

type NewServer = {
  name: string;
  scope: McpServerScope;
  agents?: AgentName[];
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string[];
  environment: Array<{ name: string; value: string }>;
  pendingEnvName: string;
  url: string;
  bearer: string;
};

const emptyServer = (): NewServer => ({
  name: "",
  scope: "global",
  transport: "stdio",
  command: "",
  args: [],
  environment: [],
  pendingEnvName: "",
  url: "",
  bearer: "",
});

const fields: Partial<Record<Screen, string>> = {
  name: "Server name",
  command: "Executable (without arguments)",
  argument: "Next argument (Enter empty to finish)",
  env_name: "Environment variable name (Enter empty to finish)",
  env_value: "Environment variable value (masked)",
  url: "Server URL",
  bearer: "Bearer token environment variable (optional)",
  edit_url: "New server URL",
  edit_bearer: "Bearer token environment variable (Enter empty to clear)",
  edit_command: "New executable (without arguments)",
  edit_env_name: "Environment variable name to add or update",
  edit_env_value: "Environment variable value (masked)",
};

const maskedScreens = new Set<Screen>(["env_value", "edit_env_value"]);

function attachmentLabel(attachment: McpSessionAttachment | undefined, item: McpServerView): string | undefined {
  if (!attachment || item.owner !== "pace") return undefined;
  const entry = attachment.servers.find(s => s.name === item.name);
  if (!entry) return undefined;
  if (item.fingerprint && entry.fingerprint !== item.fingerprint) {
    return "session attachment stale (config changed)";
  }
  switch (attachment.lifecycle) {
    case "active": return "attached to active session (tools unverified)";
    case "completed": return "attached in last turn (tools unverified)";
    case "reloaded": return "attached in reloaded session (tools unverified)";
    case "interrupted": return "session interrupted (reattach required)";
  }
}

function statusSummary(item: McpServerView, attachment: McpSessionAttachment | undefined): string {
  const parts: string[] = [];
  if (item.verification.status === "failed") {
    parts.push("failed");
  } else if (
    item.verification.status === "auth_required" ||
    item.authStatus === "auth_required" ||
    item.authStatus === "oauth_expired" ||
    item.authStatus === "env_missing"
  ) {
    parts.push(item.authStatus === "oauth_expired" ? "auth required (expired)" : "auth required");
  } else {
    const attached = attachmentLabel(attachment, item);
    if (attached) parts.push(attached);
    if (item.verification.status === "verified_independent") {
      parts.push(`verified independently (${item.verification.tools?.length ?? 0} tools)`);
    } else if (item.verification.status === "verified_in_session") {
      parts.push("verified available in session");
    }
    if (!parts.length) parts.push("configured");
  }
  return parts.join(" · ");
}

function capabilitySummary(agent: AgentName, caps: McpAgentCapabilities | undefined): string {
  const label = agent === "codex" ? "Codex" : "AGY";
  if (!caps) return `${label}: capabilities not yet negotiated (stdio baseline; HTTP/SSE unknown)`;
  const supported = ["stdio", ...(caps.http ? ["HTTP"] : []), ...(caps.sse ? ["SSE"] : [])];
  const unsupported = [...(!caps.http ? ["HTTP"] : []), ...(!caps.sse ? ["SSE"] : [])];
  return `${label} negotiated transports: ${supported.join(", ")}${unsupported.length ? ` (${unsupported.join("/")} unsupported)` : ""}`;
}

export function McpManager({
  project,
  sessionId,
  initialAgent = "codex",
  capabilitiesByAgent,
  sessionMcp,
  width,
  height,
  onClose,
  service = defaultService,
}: {
  project: string;
  sessionId?: string;
  initialAgent?: AgentName;
  capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>;
  sessionMcp?: Partial<Record<AgentName, McpSessionAttachment>>;
  width: number;
  height: number;
  onClose: () => void;
  service?: McpManagerService;
}) {
  const theme = useTheme();
  const [agent, setAgent] = useState<AgentName>(initialAgent);
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [screen, setScreen] = useState<Screen>("list");
  const [index, setIndex] = useState(0);
  const [selected, setSelected] = useState<McpServerView>();
  const [server, setServer] = useState(emptyServer);
  const [editEnvName, setEditEnvName] = useState("");
  const [draft, setDraft] = useState("");
  const [fieldRevision, setFieldRevision] = useState(0);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");
  const verifications = useRef(new Map<string, McpVerificationState>());
  const mounted = useRef(false);
  const operation = useRef<AbortController | undefined>(undefined);

  const rawAttachment = sessionMcp?.[agent];
  const sessionAttachment = rawAttachment && (!sessionId || rawAttachment.sessionId === sessionId) ? rawAttachment : undefined;

  const perform = async (args?: string[], testTarget?: string, invalidateTarget?: string) => {
    if (operation.current) return;
    let controller = new AbortController();
    operation.current = controller;
    const current = () => mounted.current && operation.current === controller;
    const actionLabel = testTarget
      ? `Testing ${testTarget}…`
      : args
        ? `${args[0]} ${args[1] ?? ""}…`.trim()
        : "Loading servers…";
    setBusy(actionLabel);
    setScreen("list"); setIndex(0); setError(""); setMessage(""); setOutput("");
    try {
      if (testTarget && service.test) {
        const result = await service.test(testTarget, { signal: controller.signal });
        if (current()) {
          const matched = servers.find(s => s.name === testTarget);
          const stamped: McpVerificationState = {
            ...result,
            ...(matched?.fingerprint && !result.fingerprint ? { fingerprint: matched.fingerprint } : {}),
          };
          verifications.current.set(testTarget, stamped);
          if (result.status === "verified_independent") {
            setMessage(result.detail ?? `Verified ${testTarget} independently.`);
            if (result.tools?.length) setOutput(`Tools: ${result.tools.join(", ")}`);
          } else {
            setError(redactMcpSecrets(result.detail ?? `${testTarget}: ${result.status}`));
          }
        }
      } else if (args) {
        if (invalidateTarget) verifications.current.delete(invalidateTarget);
        const secretArgs = args.filter(a => a.includes("=")).map(a => a.slice(a.indexOf("=") + 1));
        const res = await service.run(args, project, {
          signal: controller.signal,
          onOutput: text => {
            if (current()) setOutput(value => redactMcpSecrets((value + text).slice(-16_384), secretArgs));
          },
        });
        if (current()) {
          if (res) setOutput(prev => prev || redactMcpSecrets(res, secretArgs));
          setMessage("Saved. Server changes apply to the next turn; active turns keep their connections.");
        }
      } else {
        const listed = await service.list(project, controller.signal, verifications.current, capabilitiesByAgent);
        if (current()) {
          // Prune stale cached verifications whose config fingerprint no longer matches.
          for (const item of listed) {
            const cached = verifications.current.get(item.name);
            if (cached?.fingerprint && item.fingerprint && cached.fingerprint !== item.fingerprint) {
              verifications.current.delete(item.name);
            }
          }
          setServers(listed);
        }
      }
    } catch (failure) {
      if (current()) {
        setError(controller.signal.aborted ? "MCP operation cancelled." : redactMcpSecrets(String(failure)));
      }
    } finally {
      if ((args || testTarget) && current()) {
        controller = new AbortController(); operation.current = controller;
        try {
          const listed = await service.list(project, controller.signal, verifications.current, capabilitiesByAgent);
          if (current()) {
            for (const item of listed) {
              const cached = verifications.current.get(item.name);
              if (cached?.fingerprint && item.fingerprint && cached.fingerprint !== item.fingerprint) {
                verifications.current.delete(item.name);
              }
            }
            setServers(listed);
          }
        } catch (failure) {
          if (current()) {
            setError(value => [value, `Could not refresh servers: ${redactMcpSecrets(String(failure))}`].filter(Boolean).join("\n"));
          }
        }
      }
      if (current()) { operation.current = undefined; setBusy(""); }
    }
  };

  useEffect(() => {
    mounted.current = true;
    void perform();
    return () => { mounted.current = false; const pending = operation.current; operation.current = undefined; pending?.abort(); };
  }, [project, service]);

  const go = (next: Screen) => { setScreen(next); setIndex(0); setDraft(""); setError(""); setFieldRevision(value => value + 1); };

  const addArgs = () => {
    const common = [
      ...(server.scope === "project" ? ["--scope", "project"] : []),
      ...(server.agents?.length ? server.agents.flatMap(a => ["--agent", a]) : []),
    ];
    return server.transport === "stdio"
      ? ["add", server.name, ...common, ...server.environment.flatMap(entry => ["--env", `${entry.name}=${entry.value}`]), "--", server.command, ...server.args]
      : ["add", server.name, ...common, "--url", server.url, ...(server.transport === "sse" ? ["--transport", "sse"] : []), ...(server.bearer ? ["--bearer-token-env-var", server.bearer] : [])];
  };

  const submit = (raw: string) => {
    const value = raw.trim();
    if (screen === "name") {
      if (!MCP_NAME_PATTERN.test(value)) { setError("Use letters, numbers, hyphens, or underscores for the server name."); return; }
      if (RESERVED_MCP_NAMES.has(value.toLowerCase())) { setError(`"${value}" is reserved for Pace's internal memory MCP server.`); return; }
      if (servers.some(item => item.owner === "pace" && item.name.toLowerCase() === value.toLowerCase())) {
        setError("That server already exists. Choose a different name.");
        return;
      }
      setServer(previous => ({ ...previous, name: value })); go("scope");
    } else if (screen === "command") {
      if (!value) { setError("Enter an executable, such as node or npx."); return; }
      setServer(previous => ({ ...previous, command: value })); go("argument");
    } else if (screen === "argument") {
      if (!raw) { go("env_name"); return; }
      setServer(previous => ({ ...previous, args: [...previous.args, raw] })); go("argument");
    } else if (screen === "env_name") {
      if (!value) { go("review"); return; }
      if (!MCP_ENV_NAME_PATTERN.test(value)) { setError("Enter a valid environment variable name (e.g. API_KEY), without the value."); return; }
      setServer(previous => ({ ...previous, pendingEnvName: value })); go("env_value");
    } else if (screen === "env_value") {
      const envName = server.pendingEnvName;
      setServer(previous => ({
        ...previous,
        pendingEnvName: "",
        environment: [...previous.environment.filter(e => e.name !== envName), { name: envName, value: raw }],
      }));
      go("env_name");
    } else if (screen === "url") {
      try { if (!["http:", "https:"].includes(new URL(value).protocol)) throw new Error(); }
      catch { setError("Enter a valid http:// or https:// URL."); return; }
      setServer(previous => ({ ...previous, url: value })); go("bearer");
    } else if (screen === "bearer") {
      if (value && !MCP_ENV_NAME_PATTERN.test(value)) { setError("Enter the environment variable name, not the token value."); return; }
      setServer(previous => ({ ...previous, bearer: value })); go("review");
    } else if (screen === "edit_url" && selected) {
      try { if (!["http:", "https:"].includes(new URL(value).protocol)) throw new Error(); }
      catch { setError("Enter a valid http:// or https:// URL."); return; }
      void perform(["edit", selected.name, "--url", value], undefined, selected.name);
    } else if (screen === "edit_bearer" && selected) {
      if (value && !MCP_ENV_NAME_PATTERN.test(value)) { setError("Enter the environment variable name, not the token value."); return; }
      void perform(["edit", selected.name, "--bearer-token-env-var", value], undefined, selected.name);
    } else if (screen === "edit_command" && selected) {
      if (!value) { setError("Enter an executable, such as node or npx."); return; }
      void perform(["edit", selected.name, "--command", value], undefined, selected.name);
    } else if (screen === "edit_env_name" && selected) {
      if (!MCP_ENV_NAME_PATTERN.test(value)) { setError("Enter a valid environment variable name (e.g. API_KEY)."); return; }
      setEditEnvName(value);
      go("edit_env_value");
    } else if (screen === "edit_env_value" && selected) {
      const keyName = editEnvName;
      setEditEnvName("");
      void perform(["edit", selected.name, "--env", `${keyName}=${raw}`], undefined, selected.name);
    }
  };

  const hasUnmigratedCodex = servers.some(s => s.owner === "codex-config");
  const actions = selected?.owner === "codex-config"
    ? ["Migrate to Pace", "Back"]
    : selected?.transport.type === "http" || selected?.transport.type === "sse"
      ? [
          ...(service.test ? ["Test connection"] : []),
          "Edit server",
          selected.enabled ? "Disable server" : "Enable server",
          "Log in with OAuth",
          "Log out",
          "Remove server",
          "Back",
        ]
      : [
          ...(service.test ? ["Test connection"] : []),
          "Edit server",
          selected?.enabled ? "Disable server" : "Enable server",
          "Remove server",
          "Back",
        ];

  const editChoices = selected?.transport.type === "stdio"
    ? ["Edit executable", "Add/update env secret", "Change scope", "Change agents", "Back"]
    : ["Edit URL", "Edit bearer env var", "Change scope", "Change agents", "Back"];

  const caps = capabilitiesByAgent?.[agent];
  const httpCompat = isTransportSupportedForAgent("http", caps);
  const sseCompat = isTransportSupportedForAgent("sse", caps);
  const transportLabel = (base: string, status: "supported" | "unsupported" | "unknown") =>
    status === "supported" ? base : status === "unknown" ? `${base} (capability unknown)` : `${base} (unsupported on ${agent === "codex" ? "Codex" : "AGY"})`;

  const listLabels = servers.map(item => {
    const compat = item.compatibility[agent];
    const ownerTag = item.owner === "codex-config" ? "codex-config" : item.scope;
    const compatTag = compat.status === "supported"
      ? ""
      : compat.status === "unknown"
        ? ` · ${agent} capability unknown`
        : ` · unsupported on ${agent}`;
    const collisionTag = agent === "codex" && item.codexNativeCollision ? ` · codex-native:${item.codexNativeCollision}` : "";
    const stateTag = statusSummary(item, sessionAttachment);
    return `${item.name} · ${item.transport.type} · ${item.enabled ? "enabled" : "disabled"} · ${ownerTag} · ${stateTag}${compatTag}${collisionTag}`;
  });
  const listFooterActions = [
    "Add server",
    ...(hasUnmigratedCodex ? ["Migrate from Codex config"] : []),
    `Switch agent (viewing: ${agent === "codex" ? "Codex" : "AGY"})`,
    "Refresh",
    "Close",
  ];

  const scopeChoices = ["Global (all projects)", `Project only (${project})`];
  const agentChoices = ["All compatible agents", "Codex only", "AGY only"];

  const choices = screen === "list" ? [...listLabels, ...listFooterActions]
    : screen === "actions" ? actions
    : screen === "edit_menu" ? editChoices
    : screen === "scope" || screen === "edit_scope" ? scopeChoices
    : screen === "agents" || screen === "edit_agents" ? agentChoices
    : screen === "transport" ? [
        "Local command (stdio)",
        transportLabel("Remote URL (HTTP)", httpCompat.status),
        transportLabel("Remote URL (SSE)", sseCompat.status),
      ]
    : screen === "review" ? ["Save server", "Cancel"]
    : screen === "remove" ? ["Keep server", "Remove server"] : [];

  const modalTrapped = useIsModalTrapped();
  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (matchesKeybinding("manager.close", input, key)) {
      if (operation.current) operation.current.abort();
      else if (screen === "edit_url" || screen === "edit_bearer" || screen === "edit_command" || screen === "edit_env_name" || screen === "edit_env_value" || screen === "edit_scope" || screen === "edit_agents") go("edit_menu");
      else if (screen === "edit_menu") go("actions");
      else if (screen !== "list") go("list");
      else onClose();
      return true;
    }
    if (busy || !choices.length) return;
    if (screen === "list" && (key.leftArrow || key.rightArrow)) {
      setAgent(prev => prev === "codex" ? "agy" : "codex");
      return;
    }
    if (key.upArrow || key.downArrow || key.tab) {
      setIndex(value => (value + (key.upArrow || key.shift ? -1 : 1) + choices.length) % choices.length);
    } else if (key.return) {
      if (screen === "list") {
        if (index < servers.length) { setSelected(servers[index]); go("actions"); }
        else {
          const picked = listFooterActions[index - servers.length];
          if (picked === "Add server") { setServer(emptyServer()); setMessage(""); setOutput(""); go("name"); }
          else if (picked === "Migrate from Codex config") void perform(["migrate"]);
          else if (picked?.startsWith("Switch agent")) setAgent(prev => prev === "codex" ? "agy" : "codex");
          else if (picked === "Refresh") void perform();
          else onClose();
        }
      } else if (screen === "scope") {
        setServer(previous => ({ ...previous, scope: index === 1 ? "project" : "global" }));
        go("agents");
      } else if (screen === "agents") {
        const pickedAgents: AgentName[] | undefined = index === 1 ? ["codex"] : index === 2 ? ["agy"] : undefined;
        setServer(previous => ({ ...previous, agents: pickedAgents }));
        go("transport");
      } else if (screen === "transport") {
        const nextType = index === 0 ? "stdio" : index === 1 ? "http" : "sse";
        setServer(previous => ({ ...previous, transport: nextType }));
        go(nextType === "stdio" ? "command" : "url");
      } else if (screen === "review") {
        if (index === 0) void perform(addArgs()); else go("list");
      } else if (screen === "remove") {
        if (index === 1 && selected) void perform(["remove", selected.name], undefined, selected.name); else go("actions");
      } else if (screen === "edit_menu" && selected) {
        const choice = editChoices[index];
        if (choice === "Edit URL") go("edit_url");
        else if (choice === "Edit bearer env var") go("edit_bearer");
        else if (choice === "Edit executable") go("edit_command");
        else if (choice === "Add/update env secret") go("edit_env_name");
        else if (choice === "Change scope") go("edit_scope");
        else if (choice === "Change agents") go("edit_agents");
        else go("actions");
      } else if (screen === "edit_scope" && selected) {
        const nextScope = index === 1 ? "project" : "global";
        void perform(["edit", selected.name, "--scope", nextScope], undefined, selected.name);
      } else if (screen === "edit_agents" && selected) {
        const agentArgs = index === 1 ? ["--agent", "codex"] : index === 2 ? ["--agent", "agy"] : ["--all-agents"];
        void perform(["edit", selected.name, ...agentArgs], undefined, selected.name);
      } else if (screen === "actions") {
        const action = actions[index];
        if (action === "Remove server") go("remove");
        else if (action === "Edit server") go("edit_menu");
        else if (action === "Back") go("list");
        else if (action === "Migrate to Pace") void perform(["migrate"]);
        else if (action === "Test connection" && selected) void perform(undefined, selected.name);
        else if ((action === "Enable server" || action === "Disable server") && selected) {
          void perform([action === "Enable server" ? "enable" : "disable", selected.name], undefined, selected.name);
        } else if (selected) {
          void perform([action === "Log out" ? "logout" : "login", selected.name], undefined, selected.name);
        }
      }
    }
  }, { scope: "manager" });

  const visibleRows = terminalLayout(width, height).listRows;
  const start = Math.max(0, Math.min(index - Math.floor(visibleRows / 2), choices.length - visibleRows));
  const isMaskedField = maskedScreens.has(screen);
  return <PanelFrame width={width} height={height} actions={<>
    {!busy ? choices.slice(start, start + visibleRows).map((label, offset) => (
      <Text key={offset} color={start + offset === index ? theme.secondary : undefined} wrap="truncate-end">
        {start + offset === index ? "❯" : " "} {label}
      </Text>
    )) : null}
    {choices.length > visibleRows ? <Text dimColor>{start + 1}–{Math.min(choices.length, start + visibleRows)} of {choices.length}</Text> : null}
    {error ? <Text color={theme.error} wrap="wrap">{error}</Text> : null}
    {message ? <Text color={theme.secondary}>{message}</Text> : null}
  </>} footer={<>
    {fields[screen]
      ? `Enter ${draft ? "continue" : terminalLayout(width).narrow ? "submit / skip" : "submit / skip optional field"}`
      : terminalLayout(width).narrow ? "↑/↓ select · Enter choose" : "↑/↓ or Tab select · ←/→ agent · Enter choose"} · Esc {screen === "list" ? "close" : "back"}
  </>}>
    <Text bold color={theme.accent}>
      MCP servers{selected && screen !== "list" && !["name", "scope", "agents", "transport", "command", "argument", "env_name", "env_value", "url", "bearer", "review"].includes(screen) ? ` · ${selected.name}` : ""} · Agent [{agent === "codex" ? "Codex" : "AGY"}]
    </Text>
    <Text dimColor>
      Pace-owned registry · {capabilitySummary(agent, caps)}
    </Text>
    {busy ? <Text color={theme.warning}>{busy} · Esc cancels this operation</Text> : null}
    {screen === "list" && !servers.length && !busy ? <Text>No external MCP servers configured. Select Add server to connect one.</Text> : null}
    {(screen === "actions" || screen === "edit_menu") && selected ? (
      <Box flexDirection="column">
        <Text wrap="wrap">{selected.transport.type === "stdio" ? `${selected.transport.command} ${selected.transport.args.join(" ")}`.trim() : selected.transport.url}</Text>
        <Text dimColor>
          Owner: {selected.owner === "codex-config" ? "Codex config (read-only until migrated)" : `Pace (${selected.scope})`} · Agents: {selected.agents?.length ? selected.agents.join(", ") : "all compatible"} · Auth: {selected.authStatus} · Status: {statusSummary(selected, sessionAttachment)}
        </Text>
        {selected.compatibility[agent].status !== "supported" ? (
          <Text color={theme.warning}>{selected.compatibility[agent].reason}</Text>
        ) : null}
        {agent === "codex" && selected.codexNativeCollision ? (
          <Text color={theme.warning}>
            {selected.codexNativeCollision === "disabled"
              ? "Disabled in Codex config.toml (shadows Pace's ACP entry on Codex)."
              : "Also defined in Codex config.toml; Codex uses its native entry (not duplicated via ACP)."}
          </Text>
        ) : null}
      </Box>
    ) : null}
    {screen === "remove" ? <Text>Remove {selected?.name} from your Pace MCP registry (including stored Pace credentials)?</Text> : null}
    {fields[screen] ? <Box flexDirection="column" marginY={1}>
      <Text>{screen === "env_value" ? `Value for ${server.pendingEnvName} (masked)` : screen === "edit_env_value" ? `Value for ${editEnvName} (masked)` : fields[screen]}</Text>
      {screen === "argument" ? <Text dimColor>One argument per entry. Spaces stay literal; no shell quoting needed. Added: {server.args.length}</Text> : null}
      {screen === "env_name" ? <Text dimColor>Added: {server.environment.length}. Values are entered masked and stored privately in Pace (0600).</Text> : null}
      {isMaskedField ? <Text dimColor>Input is masked. Stored strictly in Pace credentials (0600).</Text> : null}
      {screen === "bearer" || screen === "edit_bearer" ? <Text dimColor>Leave empty for no bearer token. OAuth login remains available from the server menu.</Text> : null}
      {isMaskedField
        ? <PasswordInput key={`${screen}-${fieldRevision}`} isDisabled={modalTrapped} onChange={setDraft} onSubmit={submit} />
        : <TextInput key={`${screen}-${fieldRevision}`} isDisabled={modalTrapped} onChange={setDraft} onSubmit={submit} />}
    </Box> : null}
    {screen === "review" ? <Box flexDirection="column" marginY={1}>
      <Text>Save {server.name} ({server.transport})?</Text>
      <Text dimColor>Scope: {server.scope} · Agents: {server.agents?.length ? server.agents.join(", ") : "all compatible"}</Text>
      <Text wrap="wrap">{server.transport === "stdio" ? `${server.command} ${server.args.map(arg => JSON.stringify(arg)).join(" ")}` : server.url}</Text>
      {server.bearer ? <Text>Token from environment: {server.bearer}</Text> : null}
      {server.environment.length ? <Text>Environment: {server.environment.map(entry => entry.name).join(", ")}</Text> : null}
    </Box> : null}
    {output ? <Box flexDirection="column" flexShrink={1} overflowY="hidden"><Text wrap="wrap">{output.trim().split("\n").slice(-8).join("\n")}</Text></Box> : null}
  </PanelFrame>;
}
