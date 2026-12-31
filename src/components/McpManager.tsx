import { basename } from "node:path";
import { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { PasswordInput, TextInput } from "@inkjs/ui";
import { matchesKeybinding, useFocusScope, useIsModalTrapped, useScopedInput } from "../ui/input/index.js";
import { useTheme } from "../shared/colors.js";
import { Divider, StatusBadge, type BadgeTone } from "../ui/primitives/index.js";
import { computeManagerShellLayout, ManagerList, ManagerShell, type ManagerNavItem } from "../ui/layouts/ManagerShell.js";
import {
  MCP_ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  RESERVED_MCP_NAMES,
  adoptDiscoveredMcpCandidates,
  inspectNativeMcpDiscovery,
  isSecurityRelevantMcpOption,
  isTransportSupportedForAgent,
  recordMcpDiscoveryDecisions,
  redactMcpSecrets,
  summarizeMcpOptions,
  type McpAgentCapabilities,
  type McpConsentCandidate,
  type McpServerScope,
  type McpServerView,
  type McpSessionAttachment,
  type McpVerificationState,
} from "../core/mcp/index.js";
import { McpConsentDialog } from "./McpConsentDialog.js";
import { discoverAndListMcpViews, executePaceMcpCommand, testMcpServer } from "../integrations/mcp-service.js";
import type { AgentName } from "../shared/usage.js";

export type McpManagerService = {
  list: (
    project: string,
    signal?: AbortSignal,
    verifications?: ReadonlyMap<string, McpVerificationState>,
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  ) => Promise<McpServerView[]>;
  listWithWarnings?: (
    project: string,
    signal?: AbortSignal,
    verifications?: ReadonlyMap<string, McpVerificationState>,
    capabilitiesByAgent?: Partial<Record<AgentName, McpAgentCapabilities>>,
  ) => Promise<{ views: McpServerView[]; pendingConsent?: McpConsentCandidate[]; warnings: string[] }>;
  adopt?: (candidates: readonly McpConsentCandidate[]) => Promise<{ added: string[]; updated: string[]; warnings: string[] }>;
  recordDecision?: (candidates: readonly McpConsentCandidate[], decision: "native_only" | "removed") => Promise<void>;
  run: (args: string[], project: string, options?: { signal?: AbortSignal; onOutput?: (text: string) => void }) => Promise<string>;
  test?: (name: string, options?: { signal?: AbortSignal }) => Promise<McpVerificationState>;
};

const defaultService: McpManagerService = {
  list: async (project, _signal, verifications, capabilitiesByAgent) =>
    (await inspectNativeMcpDiscovery({ project, verifications, capabilitiesByAgent })).views,
  listWithWarnings: (project, _signal, verifications, capabilitiesByAgent) =>
    discoverAndListMcpViews({ project, verifications, capabilitiesByAgent }),
  adopt: candidates => adoptDiscoveredMcpCandidates(candidates),
  recordDecision: (candidates, decision) => recordMcpDiscoveryDecisions(candidates, decision),
  run: async (args, project, options) => {
    const res = await executePaceMcpCommand(args, project, options);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || "MCP operation failed.");
    return res.stdout;
  },
  test: (name, options) => testMcpServer(name, options),
};

const AGENT_NAMES: readonly AgentName[] = ["codex", "agy"];
const agentDisplayName = (agent: AgentName) => agent === "codex" ? "Codex" : "AGY";

type Screen =
  | "list"
  | "actions"
  | "details"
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

function humanAuthLabel(status: McpServerView["authStatus"]): string {
  switch (status) {
    case "not_required": return "None required";
    case "env_configured": return "Env token set";
    case "env_missing": return "Env token missing";
    case "oauth_authenticated": return "OAuth connected";
    case "oauth_expired": return "OAuth expired";
    case "auth_required": return "Sign-in required";
    default: return status;
  }
}

function attachmentLabel(
  attachment: McpSessionAttachment | undefined,
  item: McpServerView,
  agent?: AgentName,
): string | undefined {
  if (!attachment) return undefined;
  const entry = attachment.servers.find(s => s.name === item.name);
  if (!entry) return undefined;
  const prefix = agent ? `${agentDisplayName(agent)}: ` : "";
  if (item.fingerprint && entry.fingerprint !== item.fingerprint) {
    return `${prefix}session stale (config changed)`;
  }
  switch (attachment.lifecycle) {
    case "active": return `${prefix}attached to session (tools unverified)`;
    case "completed": return `${prefix}attached last turn (tools unverified)`;
    case "reloaded": return `${prefix}attached on reload (tools unverified)`;
    case "interrupted": return `${prefix}interrupted (reattach on next turn)`;
  }
}

function allAttachmentLabels(
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
  item: McpServerView,
): string[] {
  if (!sessionMcp) return [];
  const results: string[] = [];
  for (const agent of AGENT_NAMES) {
    const raw = sessionMcp[agent];
    if (!raw || (sessionId && raw.sessionId !== sessionId)) continue;
    const label = attachmentLabel(raw, item, agent);
    if (label) results.push(label);
  }
  return results;
}

function isTransportUnsupportedForAllTargets(item: McpServerView): boolean {
  const targets = item.agents?.length ? item.agents : AGENT_NAMES;
  return targets.length > 0 && targets.every(agent => item.compatibility[agent].status === "unsupported");
}

function ownershipLabel(item: McpServerView): string {
  switch (item.ownership) {
    case "native": return "Native-only";
    case "both": return "Both (native takes precedence)";
    default: return "Pace-managed";
  }
}

function shortListStatus(
  item: McpServerView,
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
): { label: string; tone: BadgeTone } {
  if (item.ownership === "native") return { label: "Native-only", tone: "muted" };
  if (!item.enabled) return { label: "Disabled", tone: "muted" };
  if (item.verification.status === "failed") return { label: "Failed", tone: "error" };
  if (
    item.verification.status === "auth_required"
    || item.authStatus === "auth_required"
    || item.authStatus === "oauth_expired"
    || item.authStatus === "env_missing"
  ) {
    return { label: item.authStatus === "oauth_expired" ? "Auth expired" : "Auth required", tone: "warning" };
  }
  if (isTransportUnsupportedForAllTargets(item)) return { label: "Unsupported", tone: "warning" };
  if (item.verification.status === "verified_in_session") return { label: "Verified", tone: "success" };
  if (item.verification.status === "verified_independent") {
    const count = item.verification.tools?.length ?? 0;
    return { label: count ? `Tested (${count})` : "Tested", tone: "success" };
  }
  const attached = allAttachmentLabels(sessionMcp, sessionId, item);
  if (attached.length) {
    if (attached.some(a => a.includes("stale"))) return { label: "Stale", tone: "warning" };
    if (attached.some(a => a.includes("interrupted"))) return { label: "Interrupted", tone: "warning" };
    return { label: "Attached", tone: "warning" };
  }
  return { label: "Enabled", tone: "muted" };
}

function detailStatusSummary(
  item: McpServerView,
  sessionMcp: Partial<Record<AgentName, McpSessionAttachment>> | undefined,
  sessionId: string | undefined,
): string {
  const parts: string[] = [];
  if (item.ownership === "native") {
    return item.enabled ? "native config only (not managed by Pace)" : "disabled in native config";
  }
  if (!item.enabled) {
    return item.ownership === "both" ? "disabled (Pace copy only; native active)" : "disabled";
  }
  if (item.verification.status === "failed") {
    parts.push("failed");
  } else if (
    item.verification.status === "auth_required"
    || item.authStatus === "auth_required"
    || item.authStatus === "oauth_expired"
    || item.authStatus === "env_missing"
  ) {
    parts.push(item.authStatus === "oauth_expired" ? "auth required (expired)" : "auth required");
  } else if (isTransportUnsupportedForAllTargets(item)) {
    parts.push("unsupported transport");
  } else {
    const attached = allAttachmentLabels(sessionMcp, sessionId, item);
    if (attached.length) parts.push(...attached);
    if (item.verification.status === "verified_independent") {
      const count = item.verification.tools?.length ?? 0;
      parts.push(`verified independently (${count} ${count === 1 ? "tool" : "tools"})`);
    } else if (item.verification.status === "verified_in_session") {
      parts.push("verified available in session");
    }
    if (!parts.length) parts.push("configured (not verified)");
  }
  return parts.join(" · ");
}

function connectionTone(item: McpServerView): BadgeTone {
  if (item.ownership === "native" || !item.enabled) return "muted";
  if (item.verification.status === "failed") return "error";
  if (
    item.verification.status === "auth_required"
    || item.authStatus === "auth_required"
    || item.authStatus === "oauth_expired"
    || item.authStatus === "env_missing"
    || isTransportUnsupportedForAllTargets(item)
  ) return "warning";
  if (item.verification.status === "verified_independent" || item.verification.status === "verified_in_session") return "success";
  return "muted";
}

function serverHasDiagnostics(item: McpServerView | undefined): boolean {
  return Boolean(item?.sources?.some(src => src.unsupportedOptions?.length));
}

function formatSourceSummary(item: McpServerView): string {
  if (item.sources?.length) {
    const byAgent = new Map<AgentName, Set<string>>();
    for (const src of item.sources) {
      const files = byAgent.get(src.agent) ?? new Set<string>();
      files.add(basename(src.sourcePath));
      byAgent.set(src.agent, files);
    }
    return [...byAgent.entries()]
      .map(([agent, files]) => `${agentDisplayName(agent)} (${[...files].join(", ")})`)
      .join(" · ");
  }
  if (item.migratedFrom) return `${agentDisplayName(item.migratedFrom)} · Pace (${item.scope})`;
  return `Pace (${item.scope})`;
}

function agentsCompatibilityLabel(item: McpServerView): string {
  const targetAgents = item.agents?.length ? item.agents : AGENT_NAMES;
  const parts = targetAgents.map(a => {
    const status = item.compatibility[a].status;
    return `${agentDisplayName(a)}: ${status === "supported" ? "compatible" : status === "unknown" ? "unknown" : "unsupported"}`;
  });
  return parts.join(" · ");
}

export function McpManager({
  project,
  sessionId,
  initialAgent: _initialAgent,
  capabilitiesByAgent,
  sessionMcp,
  verificationsCache,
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
  verificationsCache?: Map<string, McpVerificationState>;
  width: number;
  height: number;
  onClose: () => void;
  service?: McpManagerService;
}) {
  const theme = useTheme();
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [discoveryWarnings, setDiscoveryWarnings] = useState<string[]>([]);
  const [pendingConsent, setPendingConsent] = useState<McpConsentCandidate[]>([]);
  const [consentCandidates, setConsentCandidates] = useState<McpConsentCandidate[]>([]);
  const dismissedConsentKeysRef = useRef(new Set<string>());
  const [screen, setScreen] = useState<Screen>("list");
  const [index, setIndex] = useState(0);
  const [selected, setSelected] = useState<McpServerView>();
  const [server, setServer] = useState(emptyServer);
  const [editEnvName, setEditEnvName] = useState("");
  const [draft, setDraft] = useState("");
  const [fieldRevision, setFieldRevision] = useState(0);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");
  const localVerifications = useRef(new Map<string, McpVerificationState>());
  const verifications = verificationsCache ?? localVerifications.current;
  const capabilitiesRef = useRef(capabilitiesByAgent);
  capabilitiesRef.current = capabilitiesByAgent;
  const capabilitiesKey = useMemo(() => JSON.stringify(capabilitiesByAgent ?? {}), [capabilitiesByAgent]);
  const mounted = useRef(false);
  const operation = useRef<AbortController | undefined>(undefined);
  const lastFocusedName = useRef<string | undefined>(undefined);

  const filteredServers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(item =>
      item.name.toLowerCase().includes(q)
      || item.transport.type.toLowerCase().includes(q)
      || item.scope.toLowerCase().includes(q)
      || (item.sources?.some(src => src.agent.toLowerCase().includes(q)) ?? false),
    );
  }, [servers, query]);

  if (!busy && screen === "list" && filteredServers[index]) {
    lastFocusedName.current = filteredServers[index]!.name;
  }

  const restoreSelection = (listed: McpServerView[]) => {
    const targetName = lastFocusedName.current ?? selected?.name;
    if (!targetName) return;
    const nextIdx = listed.findIndex(item => item.name === targetName);
    if (nextIdx >= 0) setIndex(nextIdx);
  };

  const syncVerifications = (listed: McpServerView[]) => {
    for (const item of listed) {
      const cached = verifications.get(item.name);
      if (cached?.fingerprint && item.fingerprint && cached.fingerprint !== item.fingerprint) {
        verifications.delete(item.name);
      }
    }
  };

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
    const returnName = selected?.name ?? lastFocusedName.current;
    const returnIdx = returnName ? filteredServers.findIndex(item => item.name === returnName) : -1;
    if (returnIdx >= 0) setIndex(returnIdx);
    setScreen("list"); setError(""); setMessage(""); setOutput("");
    try {
      if (testTarget && service.test) {
        const result = await service.test(testTarget, { signal: controller.signal });
        if (current()) {
          const matched = servers.find(s => s.name === testTarget);
          const stamped: McpVerificationState = {
            ...result,
            ...(matched?.fingerprint && !result.fingerprint ? { fingerprint: matched.fingerprint } : {}),
          };
          verifications.set(testTarget, stamped);
          if (result.status === "verified_independent") {
            setMessage(result.detail ?? `Verified ${testTarget} independently.`);
            if (result.tools?.length) setOutput(`Tools: ${result.tools.join(", ")}`);
          } else {
            setError(redactMcpSecrets(result.detail ?? `${testTarget}: ${result.status}`));
          }
        }
      } else if (args) {
        if (invalidateTarget) verifications.delete(invalidateTarget);
        const secretArgs = args.filter(a => a.includes("=")).map(a => a.slice(a.indexOf("=") + 1));
        const res = await service.run(args, project, {
          signal: controller.signal,
          onOutput: text => {
            if (current()) setOutput(value => redactMcpSecrets((value + text).slice(-16_384), secretArgs));
          },
        });
        if (current()) {
          if (res) setOutput(prev => prev || redactMcpSecrets(res, secretArgs));
          setMessage("Saved. Changes apply on the next turn.");
        }
      } else {
        const result = service.listWithWarnings
          ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
          : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
        if (current()) {
          syncVerifications(result.views);
          setServers(result.views);
          setDiscoveryWarnings(result.warnings);
          const nextPending = result.pendingConsent ?? [];
          setPendingConsent(nextPending);
          const unprompted = nextPending.filter(c => !dismissedConsentKeysRef.current.has(`${c.key}:${c.fingerprint}`));
          if (unprompted.length) setConsentCandidates(unprompted);
          restoreSelection(result.views);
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
          const result = service.listWithWarnings
            ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
            : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
          if (current()) {
            syncVerifications(result.views);
            setServers(result.views);
            setDiscoveryWarnings(result.warnings);
            setPendingConsent(result.pendingConsent ?? []);
            restoreSelection(result.views);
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

  const applyConsent = async (selectedCandidates: McpConsentCandidate[], declinedCandidates: McpConsentCandidate[]) => {
    setConsentCandidates([]);
    if (!service.adopt && !service.recordDecision) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy("Saving MCP choices…");
    setError(""); setMessage("");
    try {
      const notes: string[] = [];
      if (selectedCandidates.length && service.adopt) {
        const res = await service.adopt(selectedCandidates);
        if (res.added.length) notes.push(`Added: ${res.added.join(", ")}`);
        if (res.updated.length) notes.push(`Updated: ${res.updated.join(", ")}`);
        if (res.warnings.length) notes.push(...res.warnings);
      }
      if (declinedCandidates.length && service.recordDecision) {
        await service.recordDecision(declinedCandidates, "native_only");
        notes.push(`Kept native-only: ${declinedCandidates.map(c => c.name).join(", ")}`);
      }
      if (mounted.current) {
        setMessage(notes.join(" · ") || "Saved. Changes apply on the next turn.");
        const result = service.listWithWarnings
          ? await service.listWithWarnings(project, controller.signal, verifications, capabilitiesRef.current)
          : { views: await service.list(project, controller.signal, verifications, capabilitiesRef.current), pendingConsent: [], warnings: [] };
        syncVerifications(result.views);
        setServers(result.views);
        setDiscoveryWarnings(result.warnings);
        setPendingConsent(result.pendingConsent ?? []);
        restoreSelection(result.views);
      }
    } catch (failure) {
      if (mounted.current) setError(redactMcpSecrets(String(failure)));
    } finally {
      if (mounted.current) { operation.current = undefined; setBusy(""); }
    }
  };

  const dismissConsent = (candidates: McpConsentCandidate[]) => {
    for (const c of candidates) dismissedConsentKeysRef.current.add(`${c.key}:${c.fingerprint}`);
    setConsentCandidates([]);
  };

  useEffect(() => {
    mounted.current = true;
    void perform();
    return () => { mounted.current = false; const pending = operation.current; operation.current = undefined; pending?.abort(); };
  }, [project, service, capabilitiesKey]);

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
      if (servers.some(item => item.name.toLowerCase() === value.toLowerCase())) {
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

  const selectedCandidate = selected?.discoveryKey
    ? pendingConsent.find(c => c.key === selected.discoveryKey)
    : undefined;
  const actions = selected?.ownership === "native"
    ? [
        ...(selectedCandidate || selected.discoveryKey ? ["Add to Pace"] : []),
        ...(serverHasDiagnostics(selected) ? ["Technical details"] : []),
        "Back",
      ]
    : selected?.transport.type === "http" || selected?.transport.type === "sse"
      ? [
          ...(selectedCandidate ? ["Review native change"] : []),
          ...(service.test ? ["Test connection"] : []),
          "Edit server",
          selected.enabled ? "Disable server" : "Enable server",
          "Log in with OAuth",
          "Log out",
          ...(serverHasDiagnostics(selected) ? ["Technical details"] : []),
          "Remove server",
          "Back",
        ]
      : [
          ...(selectedCandidate ? ["Review native change"] : []),
          ...(service.test ? ["Test connection"] : []),
          "Edit server",
          selected?.enabled ? "Disable server" : "Enable server",
          ...(serverHasDiagnostics(selected) ? ["Technical details"] : []),
          "Remove server",
          "Back",
        ];

  const editChoices = selected?.transport.type === "stdio"
    ? ["Edit executable", "Add/update env secret", "Change scope", "Change agents", "Back"]
    : ["Edit URL", "Edit bearer env var", "Change scope", "Change agents", "Back"];

  const chosenAgents = server.agents?.length ? server.agents : AGENT_NAMES;
  const transportNote = (type: "http" | "sse") => {
    const notes: string[] = [];
    for (const a of chosenAgents) {
      const res = isTransportSupportedForAgent(type, capabilitiesByAgent?.[a]);
      if (res.status === "unsupported") notes.push(`${agentDisplayName(a)}: unsupported`);
      else if (res.status === "unknown") notes.push(`${agentDisplayName(a)}: unknown`);
    }
    return notes.length ? ` (${notes.join(", ")})` : "";
  };

  const listFooterActions = [
    "Add server",
    "Refresh",
  ];

  const scopeChoices = ["Global (all projects)", `Project only (${project})`];
  const agentChoices = ["All compatible agents", "Codex only", "AGY only"];

  const choices = screen === "list"
    ? [...filteredServers.map(item => item.name), ...listFooterActions]
    : screen === "actions" ? actions
    : screen === "details" ? ["Back"]
    : screen === "edit_menu" ? editChoices
    : screen === "scope" || screen === "edit_scope" ? scopeChoices
    : screen === "agents" || screen === "edit_agents" ? agentChoices
    : screen === "transport" ? [
        "Local command (stdio)",
        `Remote URL (HTTP)${transportNote("http")}`,
        `Remote URL (SSE)${transportNote("sse")}`,
      ]
    : screen === "review" ? ["Save server", "Cancel"]
    : screen === "remove" ? ["Keep server", "Remove server"] : [];

  const modalTrapped = useIsModalTrapped() || consentCandidates.length > 0;
  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (consentCandidates.length > 0) return;
    if (searching && screen === "list") {
      if (key.escape || key.return) { setSearching(false); return true; }
      if (key.backspace || key.delete) { setQuery(prev => prev.slice(0, -1)); setIndex(0); return true; }
      if (input && !key.ctrl && !key.meta) { setQuery(prev => prev + input); setIndex(0); return true; }
      return true;
    }
    if (matchesKeybinding("manager.close", input, key)) {
      if (operation.current) operation.current.abort();
      else if (screen === "list" && query) { setQuery(""); setIndex(0); }
      else if (["edit_url", "edit_bearer", "edit_command", "edit_env_name", "edit_env_value", "edit_scope", "edit_agents"].includes(screen)) go("edit_menu");
      else if (screen === "edit_menu") go("actions");
      else if (screen === "details") go(selected ? "actions" : "list");
      else if (screen !== "list") go("list");
      else onClose();
      return true;
    }
    if (busy) return;
    if (screen === "list" && input === "/") {
      setSearching(true);
      return true;
    }
    if (input.toLowerCase() === "d" && !key.ctrl && !key.meta) {
      if (screen === "list" && previewServer && (serverHasDiagnostics(previewServer) || discoveryWarnings.length > 0)) {
        setSelected(previewServer);
        lastFocusedName.current = previewServer.name;
        go("details");
        return true;
      }
      if (screen === "actions" && selected && (serverHasDiagnostics(selected) || discoveryWarnings.length > 0)) {
        go("details");
        return true;
      }
      if (screen === "list" && !previewServer && discoveryWarnings.length > 0) {
        go("details");
        return true;
      }
    }
    if (!choices.length) return;
    if (key.upArrow || key.downArrow || key.tab) {
      setIndex(value => (value + (key.upArrow || key.shift ? -1 : 1) + choices.length) % choices.length);
      return true;
    } else if (key.return) {
      if (screen === "list") {
        if (index < filteredServers.length) {
          const item = filteredServers[index]!;
          setSelected(item);
          lastFocusedName.current = item.name;
          go("actions");
        } else {
          const picked = listFooterActions[index - filteredServers.length];
          if (picked === "Add server") { setServer(emptyServer()); setMessage(""); setOutput(""); go("name"); }
          else if (picked === "Refresh") void perform();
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
      } else if (screen === "details") {
        go(selected ? "actions" : "list");
      } else if (screen === "actions") {
        const action = actions[index];
        if (action === "Add to Pace" && selected) {
          if (selectedCandidate) setConsentCandidates([selectedCandidate]);
          else if (selected.discoveryKey && selected.discoveryFingerprint) {
            setConsentCandidates([{
              key: selected.discoveryKey,
              name: selected.name,
              kind: "new",
              enabled: selected.enabled,
              scope: selected.scope,
              ...(selected.projectPath ? { projectPath: selected.projectPath } : {}),
              agents: selected.agents ? [...selected.agents] : [...AGENT_NAMES],
              transport: structuredClone(selected.transport),
              fingerprint: selected.discoveryFingerprint,
              sources: selected.sources ? selected.sources.map(s => ({ ...s })) : [],
            }]);
          }
        } else if (action === "Review native change" && selectedCandidate) {
          setConsentCandidates([selectedCandidate]);
        } else if (action === "Remove server") go("remove");
        else if (action === "Edit server") go("edit_menu");
        else if (action === "Technical details") go("details");
        else if (action === "Back") go("list");
        else if (action === "Test connection" && selected) void perform(undefined, selected.name);
        else if ((action === "Enable server" || action === "Disable server") && selected) {
          void perform([action === "Enable server" ? "enable" : "disable", selected.name], undefined, selected.name);
        } else if (selected) {
          void perform([action === "Log out" ? "logout" : "login", selected.name], undefined, selected.name);
        }
      }
      return true;
    }
    return false;
  }, { scope: "manager" });

  const layout = computeManagerShellLayout(width, height, {
    navRatio: 0.36,
    maxNavWidth: 46,
    headerRows: 1,
    hasActions: Boolean(error || message || busy),
  });
  const detailWidth = Math.max(12, layout.detailWidth);
  const isMaskedField = maskedScreens.has(screen);
  const previewServer = screen === "list" ? filteredServers[index] : selected;

  const navItems: ManagerNavItem[] = screen === "list"
    ? [
        ...filteredServers.map(item => {
          const status = shortListStatus(item, sessionMcp, sessionId);
          return {
            id: `srv-${item.id ?? item.name}`,
            label: item.name,
            badge: layout.compact ? undefined : status.label,
            badgeTone: status.tone,
          };
        }),
        ...listFooterActions.map((label, idx) => ({
          id: `act-${idx}`,
          label: label === "Add server" ? "+ Add server" : label,
          section: idx === 0 && filteredServers.length ? "Actions" : undefined,
        })),
      ]
    : choices.map((label, idx) => ({ id: `${screen}-${idx}`, label }));

  const headerRow = (
    <Box flexDirection="row" justifyContent="space-between" width={layout.contentWidth}>
      <Box flexDirection="row" gap={1} flexShrink={1}>
        <Text color={theme.muted} wrap="truncate-end">
          {servers.length} {servers.length === 1 ? "server" : "servers"}
        </Text>
        {screen === "list" ? (
          <Text color={searching ? theme.primary : theme.dim} wrap="truncate-end">
            {searching ? `/ ${query}▌` : query ? `filter: ${query}` : "/ search"}
          </Text>
        ) : null}
      </Box>
      <Box flexShrink={0}>
        <Text color={theme.accent} wrap="truncate-end">+ Add server</Text>
      </Box>
    </Box>
  );

  const serverDetailCard = (item: McpServerView) => {
    const connText = detailStatusSummary(item, sessionMcp, sessionId);
    const showAuth = item.authStatus !== "not_required" || item.transport.type !== "stdio";
    const endpoint = item.transport.type === "stdio"
      ? `${item.transport.command} ${item.transport.args.join(" ")}`.trim()
      : item.transport.url;
    const unsupportedNotes = (item.agents?.length ? item.agents : AGENT_NAMES)
      .filter(a => item.compatibility[a].status !== "supported")
      .map(a => item.compatibility[a].reason ?? `${agentDisplayName(a)}: compatibility ${item.compatibility[a].status}`);
    const collisionAgents = AGENT_NAMES.filter(agent => item.nativeCollisions?.[agent] === "enabled");
    const disabledCollisionAgents = AGENT_NAMES.filter(agent => item.nativeCollisions?.[agent] === "disabled");
    const collisionNotes: string[] = [];
    if (collisionAgents.length) {
      collisionNotes.push(`Native config present for ${collisionAgents.map(agentDisplayName).join(", ")} (not duplicated via ACP).`);
    }
    if (disabledCollisionAgents.length) {
      collisionNotes.push(`Disabled in native config for ${disabledCollisionAgents.map(agentDisplayName).join(", ")} (blocks ACP entry).`);
    }
    const actionLine = item.ownership === "native"
      ? "Enter · Add to Pace"
      : item.transport.type === "stdio"
        ? "Enter · Test · Edit · Enable/Disable · Remove"
        : "Enter · Test · Edit · Authenticate · Remove";
    return (
      <Box flexDirection="column" flexShrink={0} width={detailWidth}>
        <Box flexDirection="row" justifyContent="space-between" flexShrink={0} width={detailWidth}>
          <Text color={theme.foreground} bold wrap="truncate-end">{item.name}</Text>
          <StatusBadge
            label={item.ownership === "native" ? "Native-only" : item.enabled ? "Enabled" : "Disabled"}
            tone={item.ownership === "native" ? "muted" : item.enabled ? "success" : "muted"}
          />
        </Box>
        <Box marginTop={1} flexDirection="column" flexShrink={0}>
          <Box flexDirection="row" justifyContent="space-between" gap={2} flexShrink={0} width={detailWidth}>
            <Text color={theme.muted}>Ownership</Text>
            <Text wrap="truncate-end">{ownershipLabel(item)}</Text>
          </Box>
          {connText.length > Math.max(20, detailWidth - 14) ? (
            <Box flexDirection="column" flexShrink={0} width={detailWidth}>
              <Text color={theme.muted}>Connection</Text>
              <StatusBadge label={connText} tone={connectionTone(item)} />
            </Box>
          ) : (
            <Box flexDirection="row" justifyContent="space-between" gap={2} flexShrink={0} width={detailWidth}>
              <Text color={theme.muted}>Connection</Text>
              <Box flexShrink={1}>
                <StatusBadge label={connText} tone={connectionTone(item)} />
              </Box>
            </Box>
          )}
          <Box flexDirection="row" justifyContent="space-between" flexShrink={0} width={detailWidth}>
            <Text color={theme.muted}>Transport</Text>
            <Text>{item.transport.type.toUpperCase()}</Text>
          </Box>
          <Box flexDirection="row" justifyContent="space-between" flexShrink={0} width={detailWidth}>
            <Text color={theme.muted}>Agents</Text>
            <Text>{item.agents?.length ? item.agents.map(agentDisplayName).join(", ") : "All compatible"}</Text>
          </Box>
          {showAuth ? (
            <Box flexDirection="row" justifyContent="space-between" flexShrink={0} width={detailWidth}>
              <Text color={theme.muted}>Auth</Text>
              <Text>{humanAuthLabel(item.authStatus)}</Text>
            </Box>
          ) : null}
          <Box flexDirection="row" justifyContent="space-between" gap={2} flexShrink={0} width={detailWidth}>
            <Text color={theme.dim}>Source</Text>
            <Text color={theme.dim} wrap="truncate-end">{formatSourceSummary(item)}</Text>
          </Box>
        </Box>
        <Box flexShrink={0} width={detailWidth}>
          <Divider width={detailWidth} />
        </Box>
        <Text color={theme.muted}>Command / URL</Text>
        <Text wrap="truncate-end">{endpoint}</Text>
        <Text dimColor wrap="truncate-end">{agentsCompatibilityLabel(item)}</Text>
        {item.verification.tools?.length ? (
          <Text dimColor wrap="truncate-end">
            Tools ({item.verification.tools.length}): {item.verification.tools.join(", ")}
          </Text>
        ) : null}
        {unsupportedNotes.map((note, idx) => (
          <Text key={idx} color={theme.warning} wrap="truncate-end">{note}</Text>
        ))}
        {collisionNotes.map((note, idx) => (
          <Text key={`col-${idx}`} color={theme.dim} wrap="truncate-end">{note}</Text>
        ))}
        {item.nativeChange === "changed" ? (
          <Text color={theme.warning} wrap="truncate-end">
            {item.consentStatus === "native_only" ? "Native config changed · kept native-only (Enter to review)" : "Native config changed · Enter to review"}
          </Text>
        ) : item.nativeChange === "expanded_agents" ? (
          <Text color={theme.warning} wrap="truncate-end">
            {item.consentStatus === "native_only" ? "New native agent detected · kept native-only (Enter to review)" : "New native agent detected · Enter to review"}
          </Text>
        ) : item.nativeChange === "removed" ? (
          <Text color={theme.warning} wrap="truncate-end">Removed from native config (Pace copy retained)</Text>
        ) : null}
        {screen === "list" ? (
          <Text color={theme.accent} wrap="truncate-end">{actionLine}</Text>
        ) : null}
        {screen === "list" && serverHasDiagnostics(item) ? (
          <Text color={theme.dim} wrap="truncate-end">Native option details available · press d</Text>
        ) : null}
      </Box>
    );
  };

  const uniqueDiscoveryWarnings = useMemo(() => [...new Set(discoveryWarnings)], [discoveryWarnings]);

  const detailsPanel = () => {
    return (
      <Box flexDirection="column" flexShrink={0} width={detailWidth}>
        <Text color={theme.foreground} bold wrap="truncate-end">
          {selected ? `${selected.name} · Technical details` : "Discovery diagnostics"}
        </Text>
        {selected?.sources?.length ? (
          <Box flexDirection="column" flexShrink={0} marginTop={1}>
            {selected.sources.map((src, idx) => {
              const summarized = src.unsupportedOptions?.length ? summarizeMcpOptions(src.unsupportedOptions) : [];
              const securityCount = src.unsupportedOptions?.filter(isSecurityRelevantMcpOption).length ?? 0;
              return (
                <Box key={`src-${idx}`} flexDirection="column" flexShrink={0} marginBottom={idx < selected.sources!.length - 1 ? 1 : 0}>
                  <Text color={theme.secondary} wrap="truncate-end">
                    {agentDisplayName(src.agent)} · {src.sourcePath}
                  </Text>
                  {src.nativeName ? (
                    <Text color={theme.dim} wrap="truncate-end">Native name: {src.nativeName}</Text>
                  ) : null}
                  {summarized.length ? (
                    <Text color={theme.muted} wrap="wrap">
                      Unsupported native options: {summarized.join(", ")}
                    </Text>
                  ) : (
                    <Text color={theme.dim}>No unsupported native options.</Text>
                  )}
                  {securityCount > 0 ? (
                    <Text color={theme.warning} wrap="wrap">
                      Security-relevant options are not silently dropped when sharing across agents.
                    </Text>
                  ) : null}
                </Box>
              );
            })}
          </Box>
        ) : selected ? (
          <Text color={theme.dim} wrap="wrap">No native provenance diagnostics for this server.</Text>
        ) : null}
        {uniqueDiscoveryWarnings.length ? (
          <Box flexDirection="column" flexShrink={0} marginTop={1}>
            <Text color={theme.warning} bold>Config errors ({uniqueDiscoveryWarnings.length})</Text>
            {uniqueDiscoveryWarnings.map((warning, idx) => (
              <Text key={`cfg-err-${idx}`} color={theme.warning} wrap="wrap">{warning}</Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  };

  const detail = (
    <Box flexDirection="column" width={detailWidth} minHeight={0} overflowY="hidden">
      {screen === "list" && !servers.length && !busy ? (
        <Box marginTop={1} flexDirection="column">
          <Text wrap="wrap">No MCP servers configured. Select Add server to connect one across compatible agents.</Text>
        </Box>
      ) : null}
      {screen === "list" && servers.length > 0 && !filteredServers.length && !busy ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.muted} wrap="wrap">No servers match &quot;{query}&quot;.</Text>
        </Box>
      ) : null}
      {screen === "list" && !busy && previewServer ? serverDetailCard(previewServer) : null}
      {(screen === "actions" || screen === "edit_menu") && selected ? serverDetailCard(selected) : null}
      {screen === "details" ? detailsPanel() : null}
      {screen === "remove" ? (
        <Text wrap="wrap">
          Remove {selected?.name} from your Pace MCP registry (including stored Pace credentials)?
          {selected?.sources?.length ? " Native agent configs are kept unchanged; disable instead to suppress it on refresh." : ""}
        </Text>
      ) : null}
      {fields[screen] ? (
        <Box flexDirection="column" marginY={1}>
          <Text wrap="wrap">
            {screen === "env_value"
              ? `Value for ${server.pendingEnvName} (masked)`
              : screen === "edit_env_value"
                ? `Value for ${editEnvName} (masked)`
                : fields[screen]}
          </Text>
          {screen === "argument" ? <Text dimColor wrap="wrap">One argument per entry. Spaces stay literal. Added: {server.args.length}</Text> : null}
          {screen === "env_name" ? <Text dimColor wrap="wrap">Added: {server.environment.length}. Values are masked and stored in Pace (0600).</Text> : null}
          {isMaskedField ? <Text dimColor wrap="wrap">Input is masked and stored privately in Pace (0600).</Text> : null}
          {screen === "bearer" || screen === "edit_bearer" ? <Text dimColor wrap="wrap">Leave empty for no bearer token. OAuth remains available from the server menu.</Text> : null}
          {isMaskedField
            ? <PasswordInput key={`${screen}-${fieldRevision}`} isDisabled={modalTrapped} onChange={setDraft} onSubmit={submit} />
            : <TextInput key={`${screen}-${fieldRevision}`} isDisabled={modalTrapped} onChange={setDraft} onSubmit={submit} />}
        </Box>
      ) : null}
      {screen === "review" ? (
        <Box flexDirection="column" marginY={1}>
          <Text bold>Save {server.name} ({server.transport})?</Text>
          <Text dimColor>Scope: {server.scope} · Agents: {server.agents?.length ? server.agents.map(agentDisplayName).join(", ") : "All compatible"}</Text>
          <Text wrap="wrap">{server.transport === "stdio" ? `${server.command} ${server.args.map(arg => JSON.stringify(arg)).join(" ")}` : server.url}</Text>
          {server.bearer ? <Text>Token from environment: {server.bearer}</Text> : null}
          {server.environment.length ? <Text>Environment: {server.environment.map(entry => entry.name).join(", ")}</Text> : null}
        </Box>
      ) : null}
      {output ? (
        <Box flexDirection="column" flexShrink={1} overflowY="hidden" marginTop={1}>
          <Text wrap="wrap">{output.trim().split("\n").slice(-8).join("\n")}</Text>
        </Box>
      ) : null}
      {screen === "list" && uniqueDiscoveryWarnings.length && !busy ? (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Text color={theme.warning} wrap="truncate-end">
            {uniqueDiscoveryWarnings.length === 1
              ? `${uniqueDiscoveryWarnings[0]} · d details`
              : `${uniqueDiscoveryWarnings.length} config error(s) · press d for details`}
          </Text>
        </Box>
      ) : null}
    </Box>
  );

  const isFieldScreen = Boolean(fields[screen]);
  const singlePane = isFieldScreen || screen === "review" || screen === "remove" || screen === "details" ? "detail" : "nav";

  if (consentCandidates.length > 0) {
    return (
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <McpConsentDialog
          candidates={consentCandidates}
          width={Math.min(Math.max(44, width - 4), 76)}
          onAdopt={(selectedItems, declinedItems) => void applyConsent(selectedItems, declinedItems)}
          onKeepNative={declinedItems => void applyConsent([], declinedItems)}
          onLater={() => dismissConsent(consentCandidates)}
        />
      </Box>
    );
  }

  return (
    <ManagerShell
      title="MCP servers"
      breadcrumb={selected && screen !== "list" && !["name", "scope", "agents", "transport", "command", "argument", "env_name", "env_value", "url", "bearer", "review"].includes(screen) ? selected.name : undefined}
      backLabel="Esc Back"
      width={width}
      height={height}
      navRatio={0.36}
      maxNavWidth={46}
      headerRow={headerRow}
      headerRows={1}
      navTitle={screen === "list" ? "SERVERS" : screen.toUpperCase().replace(/_/g, " ")}
      nav={
        <ManagerList
          items={navItems}
          selectedIndex={index}
          width={layout.navWidth - 1}
          maxRows={layout.bodyHeight - 1}
          emptyText={isFieldScreen ? "Enter value →" : "No items."}
          focused={!isFieldScreen}
        />
      }
      detail={detail}
      pane={singlePane}
      focusPane={isFieldScreen ? "detail" : "nav"}
      error={error || undefined}
      actions={
        busy
          ? <Text color={theme.warning} wrap="truncate-end">{busy} · Esc cancels this operation</Text>
          : message
            ? <Text color={theme.secondary} wrap="truncate-end">{message}</Text>
            : undefined
      }
      footer={
        fields[screen]
          ? `Enter ${draft ? "continue" : layout.contentWidth < 50 ? "submit / skip" : "submit / skip optional field"} · Esc back`
          : layout.contentWidth < 54
            ? `↑/↓ select · Enter choose · Esc ${screen === "list" ? "close" : "back"}`
            : `↑/↓ Navigate · / Search · Enter Select · Esc ${screen === "list" ? "close" : "back"}`
      }
    />
  );
}
