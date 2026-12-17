#!/usr/bin/env node
import { isDebugBuild } from "../core/build-mode.js";
import { render } from "ink";
import { PACE_VERSION as version } from "../shared/version.js";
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
import { RemoteDomain } from "../remote/domain.js";
import { startRemoteHost } from "../remote/server.js";
import { lanAddresses, remoteLock } from "../remote/security.js";
import qrcode from "qrcode-terminal";
import { pairingLink } from "../remote/pairing-link.js";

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
    `Pace ${version} · terminal coding client for ACP agents\n\nUsage: pace [--alt-screen|--no-alt-screen] [${isDebugBuild ? "benchmark|" : ""}doctor|setup|sessions|agents [arguments...]|mcp [arguments...]|remote start|remote status|reconnect "old path" "new path"|exec "prompt"|--help|--version]\n\nInteractive commands: type / to browse; ${isDebugBuild ? "/benchmark " : ""} /help /theme [scheme] /ui [fullscreen|inline] /execute [id|file] /models /mcp /memory /version /auto /manual /workflow /approval /remote /tasks /task /new /convo /compact /context /cancelretry /links [number] /debug [turn] /artifacts [open <id>|folder] /skills /<skill> /stats /clear /exit\nAgents: pace agents list|plan|install|update|repair|remove|verify manages optional Pace-owned ACP adapters and inspects external installs\nMCP: /mcp opens the interactive manager; pace mcp list|get|add|edit|enable|disable|remove|test|login|logout|migrate-codex manages Pace-owned MCP servers across compatible ACP agents; pace mcp --help shows options\nSkills: bundled grill-me, tdd, diagnosing-bugs, code-review, prototype, pace-planning, unslop; /skills refreshes ~/.agents/skills; /skills enable|disable <name>; /skills <folder>|default|off\nBash: ! <command> or ! to toggle Bash mode\nInput: Shift/Ctrl/Alt+Enter or Ctrl+J for newline, arrows for history, Left at the beginning of input opens file review, Right returns to chat, a/r accepts/rejects a file, Shift+A/R reviews all conversation changes with confirmation, u undoes the last review, Enter/Space focuses the diff, Up/Down selects lines, c comments on the selected line, Ctrl+O toggles plan, scout, debug, command, diff, and reasoning details`,
  );
else if (args[0] === "set-key") {
  await promptForKey();
}
else if (args[0] === "setup") {
  const { runStartupSetup } = await import("./startup-setup.js");
  await runStartupSetup();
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
} else if (args[0] === "remote") {
  const store = new PaceStore(undefined, message => console.error(message));
  const action = args[1] ?? "start";
  if (action === "status") {
    try { const release = await remoteLock(store.baseDir); await release(); console.log("Remote host stopped."); }
    catch (error) { console.log(String(error).includes("already owns") ? "Remote host lock exists; verify PID and inspect listener before use." : `Remote host unavailable: ${String(error)}`); }
  } else if (action !== "start" || args.length > 2) {
    console.error("Usage: pace remote [start|status]"); process.exitCode = 2;
  } else {
    const addresses = lanAddresses();
    if (!addresses.length) { console.error("No private IPv4 LAN interface found."); process.exitCode = 1; }
    else {
      const roots = [process.cwd(), ...(await store.listProjects({ summariesOnly: true })).filter(item => item.exists).map(item => item.projectPath)];
      const runner = new (await import("../integrations/agent-runtime.js")).AgentRuntime();
      const orchestrator = new (await import("../core/orchestrator.js")).Orchestrator(store, runner, new VexRouter());
      const domain = new RemoteDomain(store, orchestrator, [...new Set(roots)]);
      const host = await startRemoteHost({ baseDir: store.baseDir, address: addresses[0]!, domain });
      console.log(`Remote host listening on ${host.address}. Scan one-time pairing code within 2 minutes:`);
      qrcode.generate(pairingLink(host.pairing), { small: true });
      const shutdown = () => { void host.close().then(() => process.exit(0), error => { console.error(`Remote shutdown failed: ${String(error)}`); process.exit(1); }); };
      process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
      await new Promise<void>(resolve => { process.once("beforeExit", resolve); });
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
      if (launch.alternateScreen && process.stdout.isTTY) {
        process.stdout.write("\x1b[?1049l\x1b[?25h");
      }
      throw error;
    }
  }
}
