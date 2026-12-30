import { expect, it } from "vitest";
import { MAX_COMMAND_MENU_RESULTS, measureCommandMenuLayout } from "../src/components/CommandMenu.js";
import {
  COMMAND_REGISTRY,
  canRunWhileBusy,
  commandArguments,
  commandDescriptions,
  commands,
  hiddenCommands,
  isRegisteredCommand,
} from "../src/components/app/commands.js";
import { createCommandCompletion } from "../src/components/app/command-completion.js";
import { infoCommands } from "../src/components/app/info-commands.js";
import type { AppState } from "../src/components/app/useAppState.js";
import type { createTranscriptActions } from "../src/components/app/transcript-actions.js";
import { newAcpState } from "../src/integrations/acp-state.js";

const REMOVED_COMMANDS = [
  "/context",
  "/stats",
  "/tasks",
  "/artifacts",
  "/debug",
  "/help",
  "/version",
  "/run-plan",
  "/turns",
  "/benchmark",
  "/remote",
] as const;

it("derives command lists, metadata, and busy permissions from one typed registry", () => {
  const names = COMMAND_REGISTRY.map(item => item.name);
  expect(new Set(names).size).toBe(names.length);
  for (const entry of COMMAND_REGISTRY) {
    expect(entry.name.startsWith("/")).toBe(true);
    expect(entry.description.trim().length).toBeGreaterThan(0);
    expect(commandDescriptions[entry.name]).toBe(entry.description);
    if (entry.args) expect(commandArguments[entry.name]).toBe(entry.args);
  }
  expect(commands).toEqual(COMMAND_REGISTRY.filter(item => !item.hidden).map(item => item.name));
  expect(hiddenCommands).toEqual([]);
  expect(infoCommands).toEqual(["/agents", "/links", "/mcp"]);
  expect(canRunWhileBusy("/usage")).toBe(true);
  expect(canRunWhileBusy("/settings diagnostics")).toBe(true);
  expect(canRunWhileBusy("/config appearance")).toBe(true);
  expect(isRegisteredCommand("/config")).toBe(true);
  expect(canRunWhileBusy("/plan view")).toBe(true);
  expect(canRunWhileBusy("/new")).toBe(true);
  expect(canRunWhileBusy("/plan build something")).toBe(false);
});

it("removes retired and owner-approved slash commands from registration and completion", () => {
  for (const cmd of REMOVED_COMMANDS) {
    expect(isRegisteredCommand(cmd)).toBe(false);
    expect(commands).not.toContain(cmd);
    expect(commandDescriptions[cmd]).toBeUndefined();
    expect(commandArguments[cmd]).toBeUndefined();
    expect(canRunWhileBusy(cmd)).toBe(false);
  }
});

it("caps CommandMenu visible results at 8", () => {
  expect(MAX_COMMAND_MENU_RESULTS).toBe(8);
  const layout = measureCommandMenuLayout({
    matches: Array.from({ length: 20 }, (_, i) => `/cmd-${i}`),
    selectedIndex: 0,
  });
  expect(layout.end - layout.start).toBeLessThanOrEqual(8);
  expect(layout.maxVisible).toBe(8);
});

it("preserves native ACP command dispatch and Pace/skill collision precedence", () => {
  const snapshot = newAcpState();
  snapshot.commands = [
    { name: "agent-only", description: "Native ACP command", input: { hint: "<arg>" } },
    { name: "settings", description: "Collides with Pace command" },
    { name: "my-skill", description: "Collides with enabled skill" },
  ];
  const state = {
    config: { schemaVersion: 2, models: [], defaultRoute: { agent: "codex", backend: "acp" }, routingMode: "manual" },
    skills: [{ name: "my-skill", description: "User skill", body: "" }],
    shellMode: false,
    draft: "/",
    selection: 0,
    session: { threadId: "thr-1", acpSessions: { "thr-1": snapshot } },
  } as unknown as AppState;
  const completion = createCommandCompletion({
    state,
    transcript: {} as ReturnType<typeof createTranscriptActions>,
    rememberSession: () => {},
  });
  expect(completion.nativeCommands).toEqual(["/agent-only"]);
  expect(completion.collidingAgentCommands.map(c => c.command)).toEqual(["/settings", "/my-skill"]);
  expect(completion.commandDescriptionsWithSkills["/agent-only"]).toBe("Native ACP command");
  expect(completion.commandArgsWithSkills["/agent-only"]).toBe("<arg>");
});
