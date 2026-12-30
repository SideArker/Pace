import { isDebugBuild } from "../../core/build-mode.js";
import { COLOR_SCHEMES } from "../../shared/colors.js";

export type CommandScope = "always" | "idle" | "debug";

export type CommandDefinition = {
  name: string;
  args?: string;
  description: string;
  scope: CommandScope;
  hidden?: boolean;
};

/**
 * Single typed source of truth for interactive Pace slash commands.
 * Contextual UI replaces /context (Alt+C), /stats (Usage Accounting tab),
 * /tasks (contextual Tasks dock), /artifacts (artifact cards + Settings folder action),
 * /debug and /version (Settings → Diagnostics & About), and /help (F1 Commands & Shortcuts).
 */
export const COMMAND_REGISTRY: readonly CommandDefinition[] = [
  { name: "/plan", args: "[view|prompt|file]", description: "Start/toggle planning, view saved plan (/plan view), or load plan file", scope: "idle" },
  { name: "/execute", args: "[id|file] [prompt]", description: "Execute a conversation artifact ID or plan file in a fresh session", scope: "idle" },
  { name: "/verify", args: "[file] [prompt]", description: "Verify plan and propose changes (e.g. /verify [file] [focus prompt])", scope: "idle" },
  { name: "/settings", args: "[category]", description: "Open Pace settings (appearance, layout, routing, diagnostics & about)", scope: "always" },
  { name: "/theme", args: `[${COLOR_SCHEMES.join("|")}]`, description: "Preview themes with a diff and conversation, then save", scope: "always" },
  { name: "/ui", args: "[fullscreen|inline]", description: "Set default interactive terminal UI mode (fullscreen or inline)", scope: "always" },
  { name: "/dock", args: "[auto|right|bottom|hidden]", description: "Choose dock position (auto, right, bottom, or hidden)", scope: "always" },
  { name: "/usage", args: "[smart|pinned|off|refresh]", description: "Inspect quotas and session accounting; configure dock usage bars", scope: "always" },
  { name: "/models", args: "[manager]", description: "Choose model and reasoning effort", scope: "always" },
  { name: "/agents", description: "Open the agent installation, readiness and authentication manager", scope: "idle" },
  { name: "/mcp", args: "[list]", description: "Manage external MCP servers interactively", scope: "always" },
  { name: "/memory", description: "Set up and manage optional project memory", scope: "idle" },
  { name: "/rules", description: "Edit shared AGENTS.md and agent rule files (Codex/AGY); switch to Memory", scope: "idle" },
  { name: "/auto", description: "Let Pace route models automatically", scope: "idle" },
  { name: "/manual", args: "[model] [effort]", description: "Configure workflow stages, models, and effort", scope: "idle" },
  { name: "/workflow", args: "[name|auto]", description: "Choose workflow strategy (single, scout, plan, scout-plan)", scope: "idle" },
  { name: "/new", description: "Start a new conversation", scope: "always" },
  { name: "/convo", description: "Browse and manage conversation turns", scope: "idle" },
  { name: "/retry", description: "Retry the latest failed request in this conversation", scope: "idle" },
  { name: "/cancelretry", description: "Cancel automatic retry and clear its queue", scope: "idle" },
  { name: "/links", args: "[number]", description: "List transcript links; /links <number> opens a link", scope: "always" },
  { name: "/skills", args: "[folder|enable|disable|auto|off]", description: "Discover and manage agent skills", scope: "always" },
  { name: "/approval", args: "[mode]", description: "Set command approval mode", scope: "always" },
  ...(isDebugBuild
    ? [{ name: "/feedback", description: "Save this conversation locally for review, with an optional comment", scope: "debug" as const }]
    : []),
  { name: "/compact", description: "Compact conversation context to save tokens", scope: "always" },
  { name: "/clear", description: "Clear screen and conversation", scope: "always" },
  { name: "/exit", description: "Quit Pace", scope: "always" },
];

export const commands: string[] = COMMAND_REGISTRY.filter(entry => !entry.hidden).map(entry => entry.name);
export const hiddenCommands: string[] = COMMAND_REGISTRY.filter(entry => entry.hidden).map(entry => entry.name);

export const commandArguments: Record<string, string> = Object.fromEntries(
  COMMAND_REGISTRY.filter(entry => entry.args).map(entry => [entry.name, entry.args!]),
);

export const commandDescriptions: Record<string, string> = Object.fromEntries(
  COMMAND_REGISTRY.map(entry => [entry.name, entry.description]),
);

export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  "/config": "/settings",
};

export const resolveCommandAlias = (command: string): string =>
  COMMAND_ALIASES[command] ?? command;

const BUSY_ALLOWED_SET = new Set(
  COMMAND_REGISTRY.filter(entry => entry.scope === "always" || entry.scope === "debug").map(entry => entry.name),
);

export const canRunWhileBusy = (text: string): boolean => {
  const command = resolveCommandAlias(text.trim().split(/\s+/, 1)[0] ?? "");
  return BUSY_ALLOWED_SET.has(command) || /^\/plan\s+(?:view|read)$/.test(text.trim());
};

export const isRegisteredCommand = (input: string, skillNames: readonly string[] = []): boolean => {
  const raw = input.trim().split(/\s+/, 1)[0] ?? "";
  const command = resolveCommandAlias(raw);
  return commands.includes(command) || hiddenCommands.includes(command) || skillNames.includes(raw);
};

export const skillArguments = (skillName: string): string => {
  if (skillName === "caveman") return "[mode]";
  return "[request]";
};

export const normalizeNewCommand = (input: string) =>
  input.trim().replace(/^(?:\.\/(?!clear(?=\s|$))|\/\.)(new|clear|approval)(?=\s|$)/, "/$1");
