import { useTheme } from "../shared/colors.js";
import { PanelFrame } from "./PanelFrame.js";
import { terminalLayout } from "./layout.js";
import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import { TextInput } from "@inkjs/ui";
import {
  DEFAULT_AGENT_MCP_CAPABILITIES,
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  type McpServerView,
  type McpVerificationState,
} from "../core/mcp/index.js";
import { executePaceMcpCommand, listAllMcpViews, testMcpServer } from "../integrations/mcp-service.js";
import type { AgentName } from "../shared/usage.js";

export type McpManagerService = {
  list: (project: string, signal?: AbortSignal, verifications?: ReadonlyMap<string, McpVerificationState>) => Promise<McpServerView[]>;
  run: (args: string[], project: string, options?: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<string>;
  test?: (name: string, options?: { signal?: AbortSignal }) => Promise<McpVerificationState>;
};

const defaultService: McpManagerService = {
  list: (project, _signal, verifications) => listAllMcpViews({ project, verifications }),
  run: async (args, project, options) => {
    const res = await executePaceMcpCommand(args, project, options);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || "MCP operation failed.");
    return res.stdout;
  },
  test: (name, options) => testMcpServer(name, options),
};

type Screen = "list" | "actions" | "name" | "transport" | "command" | "argument" | "environment" | "url" | "bearer" | "review" | "remove";
type NewServer = { name: string; transport: "stdio" | "http" | "sse"; command: string; args: string[]; environment: string[]; url: string; bearer: string };
const emptyServer = (): NewServer => ({ name: "", transport: "stdio", command: "", args: [], environment: [], url: "", bearer: "" });
const fields: Partial<Record<Screen, string>> = {
  name: "Server name",
  command: "Executable (without arguments)",
  argument: "Next argument (Enter empty to finish)",
  environment: "Environment variable: NAME=value (Enter empty to finish)",
  url: "Server URL",
  bearer: "Bearer token environment variable (optional)",
};

function verificationLabel(state: McpVerificationState): string {
  switch (state.status) {
    case "verified_independent": return `verified independently (${state.tools?.length ?? 0} tools)`;
    case "verified_in_session": return "verified in session";
    case "auth_required": return "auth required";
    case "failed": return "test failed";
    default: return "not verified";
  }
}

export function McpManager({ project, initialAgent = "codex", width, height, onClose, service = defaultService }: {
  project: string; initialAgent?: AgentName; width: number; height: number; onClose: () => void; service?: McpManagerService;
}) {
  const theme = useTheme();
  const [agent, setAgent] = useState<AgentName>(initialAgent);
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [screen, setScreen] = useState<Screen>("list");
  const [index, setIndex] = useState(0);
  const [selected, setSelected] = useState<McpServerView>();
  const [server, setServer] = useState(emptyServer);
  const [draft, setDraft] = useState("");
  const [fieldRevision, setFieldRevision] = useState(0);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");
  const verifications = useRef(new Map<string, McpVerificationState>());
  const mounted = useRef(false);
  const operation = useRef<AbortController | undefined>(undefined);

  const perform = async (args?: string[], testTarget?: string) => {
    if (operation.current) return;
    let controller = new AbortController();
    operation.current = controller;
    const current = () => mounted.current && operation.current === controller;
    setBusy(testTarget ? `Testing ${testTarget}…` : args ? `${args[0]} ${args[1] ?? ""}…`.trim() : "Loading servers…");
    setScreen("list"); setIndex(0); setError(""); setMessage(""); setOutput("");
    try {
      if (testTarget && service.test) {
        const result = await service.test(testTarget, { signal: controller.signal });
        if (current()) {
          verifications.current.set(testTarget, result);
          if (result.status === "verified_independent") {
            setMessage(result.detail ?? `Verified ${testTarget} independently.`);
            if (result.tools?.length) setOutput(`Tools: ${result.tools.join(", ")}`);
          } else {
            setError(result.detail ?? `${testTarget}: ${result.status}`);
          }
        }
      } else if (args) {
        const res = await service.run(args, project, {
          signal: controller.signal,
          onOutput: text => { if (current()) setOutput(value => (value + text).slice(-16_384)); },
        });
        if (current()) {
          if (res && !output) setOutput(res);
          setMessage("Saved. Server changes apply to the next turn; active turns keep their connections.");
        }
      } else {
        const listed = await service.list(project, controller.signal, verifications.current);
        if (current()) setServers(listed);
      }
    } catch (failure) {
      if (current()) setError(controller.signal.aborted ? "MCP operation cancelled." : String(failure));
    } finally {
      if ((args || testTarget) && current()) {
        controller = new AbortController(); operation.current = controller;
        try {
          const listed = await service.list(project, controller.signal, verifications.current);
          if (current()) setServers(listed);
        } catch (failure) {
          if (current()) setError(value => [value, `Could not refresh servers: ${String(failure)}`].filter(Boolean).join("\n"));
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
  const addArgs = () => server.transport === "stdio"
    ? ["add", server.name, ...server.environment.flatMap(value => ["--env", value]), "--", server.command, ...server.args]
    : ["add", server.name, "--url", server.url, ...(server.transport === "sse" ? ["--transport", "sse"] : []), ...(server.bearer ? ["--bearer-token-env-var", server.bearer] : [])];

  const submit = (raw: string) => {
    const value = raw.trim();
    if (screen === "name") {
      if (!MCP_NAME_PATTERN.test(value)) { setError("Use letters, numbers, hyphens, or underscores for the server name."); return; }
      if (RESERVED_MCP_NAMES.has(value.toLowerCase())) { setError(`"${value}" is reserved for Pace's internal memory MCP server.`); return; }
      if (servers.some(item => item.owner === "pace" && item.name === value)) { setError("That server already exists. Choose a different name."); return; }
      setServer(previous => ({ ...previous, name: value })); go("transport");
    } else if (screen === "command") {
      if (!value) { setError("Enter an executable, such as node or npx."); return; }
      setServer(previous => ({ ...previous, command: value })); go("argument");
    } else if (screen === "argument") {
      if (!raw) { go("environment"); return; }
      setServer(previous => ({ ...previous, args: [...previous.args, raw] })); go("argument");
    } else if (screen === "environment") {
      if (!raw) { go("review"); return; }
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) { setError("Use NAME=value for an environment variable."); return; }
      setServer(previous => ({ ...previous, environment: [...previous.environment, raw] })); go("environment");
    } else if (screen === "url") {
      try { if (!["http:", "https:"].includes(new URL(value).protocol)) throw new Error(); }
      catch { setError("Enter a valid http:// or https:// URL."); return; }
      setServer(previous => ({ ...previous, url: value })); go("bearer");
    } else if (screen === "bearer") {
      if (value && !MCP_ENV_NAME_PATTERN.test(value)) { setError("Enter the environment variable name, not the token value."); return; }
      setServer(previous => ({ ...previous, bearer: value })); go("review");
    }
  };

  const hasUnmigratedCodex = servers.some(s => s.owner === "codex-config");
  const actions = selected?.owner === "codex-config"
    ? ["Migrate to Pace", "Back"]
    : selected?.transport.type === "http" || selected?.transport.type === "sse"
      ? [
          ...(service.test ? ["Test connection"] : []),
          selected.enabled ? "Disable server" : "Enable server",
          "Log in with OAuth",
          "Log out",
          "Remove server",
          "Back",
        ]
      : [
          ...(service.test ? ["Test connection"] : []),
          selected?.enabled ? "Disable server" : "Enable server",
          "Remove server",
          "Back",
        ];

  const listLabels = servers.map(item => {
    const compat = item.compatibility[agent];
    const ownerTag = item.owner === "codex-config" ? "codex-config" : item.scope;
    const compatTag = compat.supported ? "" : ` · unsupported on ${agent}`;
    const verTag = item.verification.status !== "not_verified" ? ` · ${verificationLabel(item.verification)}` : "";
    return `${item.name} · ${item.transport.type} · ${item.enabled ? "enabled" : "disabled"} · ${ownerTag} · ${item.authStatus}${compatTag}${verTag}`;
  });
  const listFooterActions = [
    "Add server",
    ...(hasUnmigratedCodex ? ["Migrate from Codex config"] : []),
    `Switch agent (viewing: ${agent === "codex" ? "Codex" : "AGY"})`,
    "Refresh",
    "Close",
  ];

  const choices = screen === "list" ? [...listLabels, ...listFooterActions]
    : screen === "actions" ? actions
    : screen === "transport" ? ["Local command (stdio)", "Remote URL (HTTP)", "Remote URL (SSE — unsupported on Codex/AGY)"]
    : screen === "review" ? ["Save server", "Cancel"]
    : screen === "remove" ? ["Keep server", "Remove server"] : [];

  const modalTrapped = useIsModalTrapped();
  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (matchesKeybinding("manager.close", input, key)) {
      if (operation.current) operation.current.abort();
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
      } else if (screen === "transport") {
        const nextType = index === 0 ? "stdio" : index === 1 ? "http" : "sse";
        setServer(previous => ({ ...previous, transport: nextType }));
        go(nextType === "stdio" ? "command" : "url");
      } else if (screen === "review") {
        if (index === 0) void perform(addArgs()); else go("list");
      } else if (screen === "remove") {
        if (index === 1 && selected) void perform(["remove", selected.name]); else go("actions");
      } else if (screen === "actions") {
        const action = actions[index];
        if (action === "Remove server") go("remove");
        else if (action === "Back") go("list");
        else if (action === "Migrate to Pace") void perform(["migrate"]);
        else if (action === "Test connection" && selected) void perform(undefined, selected.name);
        else if ((action === "Enable server" || action === "Disable server") && selected) {
          void perform([action === "Enable server" ? "enable" : "disable", selected.name]);
        } else if (selected) {
          void perform([action === "Log out" ? "logout" : "login", selected.name]);
        }
      }
    }
  }, { scope: "manager" });

  const caps = DEFAULT_AGENT_MCP_CAPABILITIES[agent];
  const visibleRows = terminalLayout(width, height).listRows;
  const start = Math.max(0, Math.min(index - Math.floor(visibleRows / 2), choices.length - visibleRows));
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
      : terminalLayout(width).narrow ? "↑/↓ select · Enter choose" : "↑/↓ or Tab select · ←/→ agent · Enter choose"} · Esc {screen === "list" ? "close" : "cancel"}
  </>}>
    <Text bold color={theme.accent}>
      MCP servers{screen === "actions" || screen === "remove" ? ` · ${selected?.name}` : ""} · Agent [{agent === "codex" ? "Codex" : "AGY"}]
    </Text>
    <Text dimColor>
      Pace-owned registry · {agent === "codex" ? "Codex" : "AGY"} supports stdio{caps.http ? ", HTTP" : ""}{caps.sse ? ", SSE" : ""} (SSE unsupported) · session status verified during turns
    </Text>
    {busy ? <Text color={theme.warning}>{busy} · Esc cancels this operation</Text> : null}
    {screen === "list" && !servers.length && !busy ? <Text>No external MCP servers configured. Select Add server to connect one.</Text> : null}
    {screen === "actions" && selected ? (
      <Box flexDirection="column">
        <Text wrap="wrap">{selected.transport.type === "stdio" ? `${selected.transport.command} ${selected.transport.args.join(" ")}`.trim() : selected.transport.url}</Text>
        <Text dimColor>
          Owner: {selected.owner === "codex-config" ? "Codex config (read-only until migrated)" : `Pace (${selected.scope})`} · Auth: {selected.authStatus} · Check: {verificationLabel(selected.verification)}
        </Text>
        {!selected.compatibility[agent].supported ? (
          <Text color={theme.warning}>{selected.compatibility[agent].reason}</Text>
        ) : null}
      </Box>
    ) : null}
    {screen === "remove" ? <Text>Remove {selected?.name} from your Pace MCP registry (including stored Pace credentials)?</Text> : null}
    {fields[screen] ? <Box flexDirection="column" marginY={1}>
      <Text>{fields[screen]}</Text>
      {screen === "argument" ? <Text dimColor>One argument per entry. Spaces stay literal; no shell quoting needed. Added: {server.args.length}</Text> : null}
      {screen === "environment" ? <Text dimColor>Added: {server.environment.length}. Values are stored privately in Pace (0600) and masked in UI.</Text> : null}
      {screen === "bearer" ? <Text dimColor>Leave empty for no bearer token. OAuth login remains available from the server menu.</Text> : null}
      <TextInput key={`${screen}-${fieldRevision}`} isDisabled={modalTrapped} onChange={setDraft} onSubmit={submit} />
    </Box> : null}
    {screen === "review" ? <Box flexDirection="column" marginY={1}>
      <Text>Save {server.name} ({server.transport})?</Text>
      <Text wrap="wrap">{server.transport === "stdio" ? `${server.command} ${server.args.map(arg => JSON.stringify(arg)).join(" ")}` : server.url}</Text>
      {server.bearer ? <Text>Token from environment: {server.bearer}</Text> : null}
      {server.environment.length ? <Text>Environment: {server.environment.map(value => value.slice(0, value.indexOf("="))).join(", ")}</Text> : null}
    </Box> : null}
    {output ? <Box flexDirection="column" flexShrink={1} overflowY="hidden"><Text wrap="wrap">{output.trim().split("\n").slice(-8).join("\n")}</Text></Box> : null}
  </PanelFrame>;
}
