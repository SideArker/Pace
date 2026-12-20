import type { ContentBlock, Diff, ToolCallContent, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { redactTrace, sanitizeTerminalOutput } from "../core/prompt-trace.js";

/** ACP carries before/after contents. Trim shared edges to render a focused, valid hunk. */
export function acpDiff(diff: Diff): string {
  const lines = (text: string) => text.replace(/\r\n/g, "\n").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const old = lines(diff.oldText ?? ""), next = lines(diff.newText);
  let start = 0, end = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
  const removed = old.slice(start, old.length - end), added = next.slice(start, next.length - end);
  const render = (items: string[], prefix: string) => items.flatMap(line => line.endsWith("\n")
    ? [`${prefix}${line.slice(0, -1)}`] : [`${prefix}${line}`, "\\ No newline at end of file"]);
  return [`--- ${diff.oldText == null ? "/dev/null" : diff.path}`, `+++ ${diff.path}`,
    ...(removed.length || added.length ? [`@@ -${removed.length ? start + 1 : start},${removed.length} +${added.length ? start + 1 : start},${added.length} @@`,
      ...render(removed, "-"), ...render(added, "+")] : [])].join("\n");
}

/** Terminal presentation keeps binary data out of text while retaining a useful reference. */
export function acpContentText(content: ContentBlock): string {
  switch (content.type) {
    case "text": return content.text;
    case "resource_link": return `[${content.name}](${content.uri})${content.description ? ` — ${content.description}` : ""}`;
    case "resource": return "text" in content.resource ? `${content.resource.uri}\n${content.resource.text}` : `[Resource: ${content.resource.uri} (${content.resource.mimeType ?? "binary"})]`;
    case "image": return `[Image: ${content.mimeType}${content.uri ? ` — ${content.uri}` : ""}]`;
    case "audio": return `[Audio: ${content.mimeType}]`;
    default: {
      const unknownBlock = content as { type?: unknown };
      return `[Unsupported ACP content: ${typeof unknownBlock.type === "string" ? unknownBlock.type : "unknown"}]`;
    }
  }
}
export function acpToolDetail(content: ToolCallContent[]): string {
  return content.map(item => {
    if (item.type === "diff") return acpDiff(item);
    if (item.type === "content") return acpContentText(item.content);
    if (item.type === "terminal") return `Terminal: ${item.terminalId}`;
    if ("sessionId" in item && typeof item.sessionId === "string") return `Session: ${item.sessionId}`;
    const unknownItem = item as { type?: unknown };
    return `[Unsupported ACP tool content: ${typeof unknownItem.type === "string" ? unknownItem.type : "unknown"}]`;
  }).join("\n");
}
function extractCommandFromInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === "string") return rawInput.trim() || undefined;
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const record = rawInput as Record<string, unknown>;
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.toLowerCase();
    if (!["command", "cmd", "script", "commandline"].includes(key)) continue;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every(item => typeof item === "string")) {
      const joined = value.join(" ").trim();
      if (joined) return joined;
    }
  }
  return undefined;
}

/** Approval-only details keep the concise activity summary out of the authorization prompt. */
export function acpPermissionPresentation(tool: ToolCallUpdate): string {
  const clean = (value: unknown): unknown => typeof value === "string" ? sanitizeTerminalOutput(value)
    : Array.isArray(value) ? value.map(clean)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [sanitizeTerminalOutput(key), clean(item)]))
    : value;
  const argumentsText = tool.rawInput === undefined ? "" : `Arguments:\n${JSON.stringify(clean(redactTrace(tool.rawInput)), null, 2)}`;
  const sections = [
    tool.name ? `Tool: ${tool.name}` : "",
    tool.kind ? `Kind: ${tool.kind}` : "",
    tool.title ? `Operation: ${tool.title}` : "",
    ...((tool.locations ?? []).map(location => `Location: ${location.path}${location.line == null ? "" : `:${location.line}`}`)),
    argumentsText,
  ].filter(Boolean);
  const command = extractCommandFromInput(tool.rawInput);
  if (command && !sections.some(section => section === `Command: ${command}`)) sections.push(`Command: ${command}`);
  return sections.map(section => section === argumentsText ? section : sanitizeTerminalOutput(section)).filter(Boolean).join("\n\n");
}

function extractOutputFromRaw(rawOutput: unknown): { text?: string; exitCode?: number } {
  if (rawOutput == null) return {};
  if (typeof rawOutput === "string") return { text: rawOutput.trimEnd() || undefined };
  if (typeof rawOutput !== "object" || Array.isArray(rawOutput)) return {};
  const record = rawOutput as Record<string, unknown>;
  const exitRaw = record.exitCode ?? record.exit_code ?? record.code;
  const exitCode = typeof exitRaw === "number" && Number.isFinite(exitRaw) ? exitRaw : undefined;
  const parts: string[] = [];
  for (const key of ["aggregated_output", "formatted_output", "output", "stdout", "text"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      parts.push(value.trimEnd());
      break;
    }
  }
  if (typeof record.stderr === "string" && record.stderr.trim()) {
    const stderr = record.stderr.trimEnd();
    if (!parts.some(part => part.includes(stderr))) parts.push(stderr);
  }
  return { text: parts.join("\n") || undefined, exitCode };
}

export function acpToolPresentation(tool: ToolCallUpdate): string {
  const locations = (tool.locations ?? []).map(location => `${location.path}${location.line == null ? "" : `:${location.line}`}`);
  const contentItems = tool.content ?? [];
  const contentText = acpToolDetail(contentItems).trim();
  const cmd = extractCommandFromInput(tool.rawInput);
  const parsedOutput = extractOutputFromRaw(tool.rawOutput);
  const hasRealContentText = contentItems.some(item => item.type !== "terminal") && !!contentText;
  const dedupedRawOutput = parsedOutput.text && (!hasRealContentText || !contentText.includes(parsedOutput.text.trim()))
    ? parsedOutput.text
    : undefined;
  const parts: string[] = [];
  parts.push(...locations);
  if (tool.kind === "execute" && cmd && (cmd.length > 20 || cmd.includes("\n"))) {
    parts.push(`Command: ${cmd}`);
  }
  if (contentText && !(dedupedRawOutput && !hasRealContentText)) {
    parts.push(contentText);
  }
  if (dedupedRawOutput) {
    parts.push(dedupedRawOutput);
  }
  const hasAnyOutputText = hasRealContentText || !!dedupedRawOutput;
  if (parsedOutput.exitCode !== undefined && (parsedOutput.exitCode !== 0 || !hasAnyOutputText)) {
    parts.push(`Exit code: ${parsedOutput.exitCode}`);
  }
  return parts.filter(Boolean).join("\n");
}

export function acpToolDiagnosticDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const tool = data as ToolCallUpdate;
  const sections = [
    tool.name ? `Tool: ${tool.name}` : "",
    ...(tool.locations ?? []).map(location => `Location: ${location.path}${location.line == null ? "" : `:${location.line}`}`),
    tool.rawInput === undefined ? "" : `Input:\n${JSON.stringify(tool.rawInput, null, 2)}`,
    tool.rawOutput === undefined ? "" : `Output:\n${JSON.stringify(tool.rawOutput, null, 2)}`,
  ].filter(Boolean);
  return sections.length ? sections.join("\n\n") : undefined;
}
