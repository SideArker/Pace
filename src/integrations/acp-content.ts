import type { Diff, ToolCallContent } from "@agentclientprotocol/sdk/unstable";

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

export function acpToolDetail(content: ToolCallContent[]): string {
  return content.flatMap(item => item.type === "diff" ? [acpDiff(item)]
    : item.type === "content" && item.content.type === "text" ? [item.content.text] : []).join("\n");
}
