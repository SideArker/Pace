import type { ContentBlock, Diff, ToolCallContent, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";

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
export function acpToolPresentation(tool: ToolCallUpdate): string {
  return [tool.name ? `Tool: ${tool.name}` : "", ...(tool.locations ?? []).map(location => `${location.path}${location.line == null ? "" : `:${location.line}`}`),
    tool.rawInput === undefined ? "" : `Input: ${JSON.stringify(tool.rawInput, null, 2)}`,
    acpToolDetail(tool.content ?? []), tool.rawOutput === undefined ? "" : `Output: ${JSON.stringify(tool.rawOutput, null, 2)}`].filter(Boolean).join("\n");
}
