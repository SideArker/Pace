#!/usr/bin/env node
import { render } from "ink";
import { PACE_VERSION as version } from "../shared/version.js";
import { CURRENT_SETUP_VERSION } from "../shared/config.js";
import { commands as slashCommands } from "../components/app/commands.js";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { PaceStore } from "../core/sessions.js";
import { VexRouter } from "../core/vex/client.js";
import App from "../components/App.js";
import { execTurn } from "../core/exec.js";
import { getGitBranch } from "../core/system/git.js";
import { interactiveInkOptions, parseLaunchFlags, resolveLaunchMode } from "./terminal-options.js";
import { hasConfiguredKey, promptForKey } from "../core/system/keys.js";
import { cleanupTerminalGraphics } from "../integrations/terminal-graphics.js";
import { FULLSCREEN_MOUSE_DISABLE } from "../ui/input/mouse.js";

export function runTerminalClear(): void {
  try {
    if (process.platform === "win32") {
      spawnSync("cmd.exe", ["/c", "cls"], { stdio: "inherit" });
    } else {
      spawnSync("clear", [], { stdio: "inherit" });
    }
  } catch {
    // fallback
  }
}

const rawArgs = process.argv.slice(2);
const parsedFlags = rawArgs[0] === "exec"
  ? { setup: false, remainingArgs: rawArgs }
  : parseLaunchFlags(rawArgs);
const args = parsedFlags.remainingArgs;
if (parsedFlags.conflict) {
  console.error(parsedFlags.conflict);
  process.exitCode = 2;
} else if (args.includes("--version")) console.log(`pace ${version}`);
else if (args.includes("--help"))
  console.log(
    `Pace ${version} · terminal coding client for ACP agents\n\nUsage: pace [--alt-screen|--no-alt-screen] [doctor|setup|set-key|sessions|agents [arguments...]|mcp [arguments...]|reconnect "old path" "new path"|exec "prompt"|--help|--version]\n\nInteractive commands: type / to browse; ${slashCommands.join(" ")}\nContextual UI: F1 commands & shortcuts · Alt+C context window · /usage (Tab accounting) · Tasks dock + F6 · Artifact cards · Settings → Diagnostics & About (version, artifacts folder, redacted diagnostics)\nAgents: pace agents list|plan|install|update|repair|remove|verify manages optional Pace-owned ACP adapters and inspects external installs\nMCP: /mcp opens the interactive manager; pace mcp list|get|add|edit|enable|disable|remove|test|login|logout|migrate-codex manages Pace-owned MCP servers across compatible ACP agents; pace mcp --help shows options\nSkills: bundled grill-me, tdd, diagnosing-bugs, code-review, prototype, pace-planning, unslop; /skills refreshes ~/.agents/skills; /skills enable|disable <name>; /skills <folder>|default|off\nNon-interactive setup: pace agents install codex; set TYPESAFE_API_KEY or OPENROUTER_API_KEY for optional Vex routing\nBash: ! <command> or ! to toggle Bash mode\nInput: Shift/Ctrl/Alt+Enter or Ctrl+J for newline, arrows for history, Left at the beginning of input opens file review, Right returns to chat, a/r accepts/rejects a file, Shift+A/R reviews all conversation changes with confirmation, u undoes the last review, Enter/Space focuses the diff, Up/Down selects lines, c comments on the selected line, Ctrl+O toggles plan, scout, command, diff, and reasoning details`,
  );
else if (args[0] === "set-key") {
  await promptForKey();
}
else if (args[0] === "setup") {
  try {
    const { runStartupSetup } = await import("./startup-setup.js");
    await runStartupSetup();
  } catch (error) {
    console.error(`Could not run startup setup: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
else if (args[0] === "doctor") {
  const notices: string[] = [];
  const store = new PaceStore(undefined, (message) => notices.push(message));
  console.log(
    `Node: ${process.version} ${Number(process.versions.node.split(".")[0]) >= 22 ? "OK" : "requires 22+"}`,
  );
  try {
    await access(store.baseDir, constants.R_OK | constants.W_OK);
    console.log(`Pace directory: ${store.baseDir} OK`);
  } catch (error) {
    console.log(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `Pace directory: ${store.baseDir} not created yet`
        : `Pace directory: ${String(error)}`,
    );
  }
  try {
    const config = await store.loadConfig();
    console.log(
      notices.length
        ? `Config: ${notices.join("; ")}`
        : `Config: valid (${config.models.length} models)`,
    );
    const setupVersion = config.setupVersion ?? 0;
    console.log(
      setupVersion >= CURRENT_SETUP_VERSION
        ? `Setup: complete (v${setupVersion})`
        : `Setup: pending (v${setupVersion} < v${CURRENT_SETUP_VERSION}; run 'pace setup' interactively, or 'pace agents install codex' for non-interactive setup)`,
    );
  } catch (error) {
    console.log(`Config: ${String(error)}`);
  }
  const vex = new VexRouter();
  try {
    await vex.verify();
    console.log("Vex MCP: connected; vex_choose available");
  } catch (error) {
    console.log(`Vex MCP: unavailable (${String(error)})`);
    process.exitCode = 1;
  } finally {
    await vex.close();
  }
  if (!hasConfiguredKey()) {
    console.log("API key: missing (run 'pace setup' or set OPENROUTER_API_KEY / TYPESAFE_API_KEY)");
  }
  try {
    if (!getGitBranch(process.cwd())) throw new Error("Git metadata not found");
    console.log("Project: Git repository");
  } catch {
    console.log(
      "Project: Git repository not detected (Codex may refuse the directory)",
    );
  }
  const { inspectCatalogAgents } = await import("../integrations/install/installer.js");
  const catalogStatuses = await inspectCatalogAgents({ checkHandshake: true });
  for (const item of catalogStatuses) {
    if (!item.entry.selectable) continue;
    const status = !item.compatiblePlatform
      ? "unsupported platform"
      : !item.installed
        ? "not installed"
        : item.ready
          ? `${item.ownership}${item.version ? ` v${item.version}` : ""} (ready)`
          : `${item.ownership}${item.version ? ` v${item.version}` : ""} (incompatible / ACP check failed)`;
    console.log(`Agent (${item.entry.id}): ${status} · ${item.detail}`);
  }
} else if (args[0] === "sessions" && args.length === 1) {
  const projects = await new PaceStore().listProjects();
  if (!projects.length) console.log("No saved conversations.");
  else for (const project of projects) {
    console.log(`${project.exists ? "available" : "missing"} · ${project.sessions.length} conversation${project.sessions.length === 1 ? "" : "s"} · ${project.projectPath}`);
    for (const session of project.sessions) {
      const prompt = session.turns.at(-1)?.prompt.replace(/\s+/g, " ").trim() || "(empty)";
      console.log(`  ${session.id.slice(0, 8)} · ${session.updatedAt.slice(0, 16).replace("T", " ")} · ${prompt.slice(0, 60)}`);
    }
  }
} else if (args[0] === "reconnect") {
  if (args.length !== 3) {
    console.error('Usage: pace reconnect "old path" "new path"');
    process.exitCode = 2;
  } else {
    try {
      const count = await new PaceStore().reconnectProject(args[1]!, args[2]!);
      console.log(`Reconnected ${count} conversation${count === 1 ? "" : "s"} to ${args[2]}.`);
    } catch (error) {
      console.error(`Could not reconnect project: ${String(error)}`);
      process.exitCode = 1;
    }
  }
} else if (args[0] === "exec") {
  const { AgentRuntime } = await import("../integrations/agent-runtime.js");
  process.exitCode = await execTurn(args.slice(1).join(" "), process.cwd(), new AgentRuntime());
} else if (args.length) {
  console.error(`Unknown command: ${args.join(" ")}. Run pace --help.`);
  process.exitCode = 2;
} else {
  let start = true;
  if (parsedFlags.setup || (process.stdin.isTTY && process.stdout.isTTY)) {
    try {
      const { needsStartupSetup, runStartupSetup } = await import("./startup-setup.js");
      if (parsedFlags.setup || await needsStartupSetup(new PaceStore().baseDir)) {
        start = await runStartupSetup();
      }
    } catch (error) {
      console.error(`Could not run startup setup: ${String(error)}`);
      process.exitCode = 1;
      start = false;
    }
  }
  if (start) {
    const launchConfig = await new PaceStore().loadConfig().catch(() => undefined);
    const launch = resolveLaunchMode({
      altScreenFlag: parsedFlags.altScreenFlag,
      configUiMode: launchConfig?.uiMode,
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    let instance: ReturnType<typeof render>;
    instance = render(
      <App
        mode={launch.mode}
        onClear={() => {
          instance?.clear();
          if (!launch.alternateScreen) {
            runTerminalClear();
            process.stdout.write("\x1b[3J\x1b[2J\x1b[H");
          }
        }}
      />,
      { ...interactiveInkOptions, alternateScreen: launch.alternateScreen },
    );
    try {
      await instance.waitUntilExit();
    } catch (error) {
      cleanupTerminalGraphics();
      if (launch.alternateScreen && process.stdout.isTTY) {
        process.stdout.write(`${FULLSCREEN_MOUSE_DISABLE}\x1b[?1049l\x1b[?25h`);
      }
      throw error;
    } finally {
      cleanupTerminalGraphics();
      if (launch.alternateScreen && process.stdout.isTTY) {
        process.stdout.write(FULLSCREEN_MOUSE_DISABLE);
      }
    }
  }
}
