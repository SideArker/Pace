import { runAgentLogout } from "../../integrations/agent-login.js";
import { markdownLinks, openLink } from "../../core/system/links.js";
import { formatMcpListText, listAllMcpViews } from "../../integrations/mcp-service.js";
import type { Dispatch, SetStateAction } from "react";
import type { Session } from "../../shared/types.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import type { Line } from "../Transcript.js";

export const infoCommands = ["/agents", "/links", "/mcp"];

type InfoOptions = {
  session: Session;
  setMcpOpen: Dispatch<SetStateAction<boolean>>;
  setAgentsOpen: Dispatch<SetStateAction<boolean>>;
  refreshModelCatalog: (forceManifest?: boolean) => void;
  add: (role: Line["role"], text: string) => void;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
};

export async function showCommandInfo(command: string, parts: string[], {
  session, setMcpOpen, setAgentsOpen, refreshModelCatalog, add, notify,
}: InfoOptions) {
  const showToast = (severity: TransientNotice["severity"], text: string) => {
    if (notify) notify(severity, text, session.id);
    else add("info", text);
  };
  if (command === "/agents") {
    if (parts.length === 2 && parts[0] === "logout" && (parts[1] === "codex" || parts[1] === "agy")) {
      const result = await runAgentLogout(parts[1], session.projectPath);
      if (result.ok) {
        showToast("success", `${parts[1]}: logged out via ACP.`);
        refreshModelCatalog(true);
      } else {
        add("error", `${parts[1]}: ${result.message ?? "ACP logout failed."}`);
      }
      return;
    }
    if (parts.length) { add("error", "Use /agents to open the manager, or /agents logout <codex|agy>."); return; }
    setAgentsOpen(true);
    return;
  }
  if (command === "/links") {
    const sources = session.turns.flatMap(turn => [turn.prompt, turn.result, ...(turn.stages ?? []).flatMap(stage => stage.handoff ? [stage.handoff] : [])]);
    if (session.executionSource) sources.push(session.executionSource.plan);
    const links = sources.flatMap(source => markdownLinks(source, session.projectPath));
    if (!parts.length) {
      add("info", links.length
        ? links.map((link, i) => `${i + 1}. ${link.label} → ${link.target}`).join("\n") + "\nOpen with /links <number>."
        : "No supported Markdown links in this conversation.");
      return;
    }
    const index = Number(parts[0]) - 1;
    if (parts.length !== 1 || !Number.isInteger(index) || !links[index]) { add("error", "Select a link number from /links."); return; }
    try { await openLink(links[index]!.target); showToast("info", `Opened ${links[index]!.label}`); }
    catch (error) { add("error", `Could not open link: ${String(error)}`); }
    return;
  }
  if (command === "/mcp") {
    if (!parts.length) { setMcpOpen(true); return; }
    if (parts.length !== 1 || parts[0] !== "list") {
      add("error", "Use /mcp to open the interactive manager, or /mcp list to print configured servers.");
      return;
    }
    try {
      const views = await listAllMcpViews({ project: session.projectPath });
      const servers = formatMcpListText(views);
      add("info", `Configured external MCP servers (Pace-managed registry; session availability depends on negotiated ACP capabilities):\n${servers}\nManage servers in a terminal with pace mcp add|edit|enable|disable|remove|test|login|logout|migrate. Changes apply to the next turn; active turns keep their connections. Pace Memory and Vex are managed separately.`);
    } catch (error) { add("error", `Could not list MCP servers: ${String(error)}`); }
    return;
  }
}
