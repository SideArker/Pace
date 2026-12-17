import { isDebugBuild } from "../../core/build-mode.js";
import { COLOR_SCHEMES } from "../../shared/colors.js";

export const commands = [
  "/plan",
  "/execute",
  "/verify",
  "/theme",
  "/ui",
  "/usage",
  "/models",
  "/agents",
  "/mcp",
  "/memory",
  "/rules",
  "/version",
  "/auto",
  "/manual",
  "/workflow",
  "/new",
  "/convo",
  "/retry",
  "/cancelretry",
  "/artifacts",
  "/links",
  "/debug",
  "/skills",
  "/stats",
  "/approval",
  "/remote",
  ...(isDebugBuild ? ["/feedback", "/benchmark"] : []),
  "/tasks",
  "/compact",
  "/context",
  "/clear",
  "/exit",
];
export const hiddenCommands = ["/help", "/run-plan", "/turns"];
export const isRegisteredCommand = (input: string, skillNames: readonly string[] = []): boolean => {
  const command = input.trim().split(/\s+/, 1)[0];
  return commands.includes(command) || hiddenCommands.includes(command) || skillNames.includes(command);
};
export const commandArguments: Record<string, string> = {
  "/theme": `[${COLOR_SCHEMES.join("|")}]`,
  "/ui": "[fullscreen|inline]",
  "/usage": "[smart|pinned|off|refresh]",
  "/artifacts": "[view <id>|open <id>|folder]",
  "/plan": "[view|prompt|file]",
  "/execute": "[id|file] [prompt]",
  "/verify": "[file] [prompt]",
  "/manual": "[model] [effort]",
  "/workflow": "[name|auto]",
  "/approval": "[mode]",
  "/mcp": "[list]",
  "/skills": "[folder|enable|disable|auto|off]",
  "/links": "[number]",
  "/debug": "[turn-number]",
};
export const skillArguments = (skillName: string): string => {
  if (skillName === "caveman") return "[mode]";
  return "[request]";
};
export const commandDescriptions: Record<string, string> = {
  "/theme": "Preview themes with a diff and conversation, then save",
  "/ui": "Set default interactive terminal UI mode (fullscreen or inline)",
  "/usage": "Inspect quotas and choose which usage bars appear in the dock",
  "/plan": "Start/toggle planning, view saved plan (/plan view), or load plan file",
  "/execute": "Execute a conversation artifact ID or plan file in a fresh session",
  "/verify": "Verify plan and propose changes (e.g. /verify [file] [focus prompt])",
  "/agents": "Check installed agents, versions and native login status",
  "/models": "Choose model and reasoning effort",
  "/mcp": "Manage external MCP servers interactively",
  "/memory": "Set up and manage optional project memory",
  "/rules": "Edit global and project AGENTS.md instructions; switch to Memory",
  "/version": "Show Pace and price catalog versions",
  "/auto": "Let Pace route models automatically",
  "/manual": "Configure workflow stages, models, and effort",
  "/workflow": "Choose workflow strategy (single, scout, plan, scout-plan)",
  "/new": "Start a new conversation",
  "/convo": "Browse and manage conversation turns",
  "/retry": "Retry the latest failed request in this conversation",
  "/cancelretry": "Cancel automatic retry and clear its queue",
  "/artifacts": "Show generated artifacts",
  "/links": "List transcript links; /links <number> opens a link",
  "/debug": "Inspect local prompt provenance and separate routing decisions",
  "/skills": "Discover and manage agent skills",
  "/stats": "Show conversation stats and token costs",
  "/approval": "Set command approval mode",
  "/remote": "Pair and control this Pace session from a phone",
  ...(isDebugBuild ? { "/benchmark": "Open debug Benchmark Center: run profiles and review results", "/feedback": "Save this conversation locally for review, with an optional comment" } : {}),
  "/tasks": "Show background agent tasks",
  "/compact": "Compact conversation context to save tokens",
  "/context": "Show context window usage breakdown",
  "/clear": "Clear screen and conversation",
  "/exit": "Quit Pace",
};
export const normalizeNewCommand = (input: string) => input.trim().replace(/^(?:\.\/(?!clear(?=\s|$))|\/\.)(new|clear|approval)(?=\s|$)/, "/$1");
