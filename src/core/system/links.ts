import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const markdownLinkPattern = /\[([^\]]+)\]\((<[^>]+>|(?:[^()]|\([^()]*\))+?)\)/g;
export const plainUrlPattern = /\b(?:https?:\/\/|file:\/\/\/)[^\s<>]+/gi;

/** Trim trailing prose punctuation from bare URLs while preserving balanced parentheses. */
export function trimUrlTrailingPunctuation(raw: string): string {
  let url = raw;
  while (url.length) {
    const last = url.at(-1)!;
    if (/[.,;:!?'"\]]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const openCount = (url.match(/\(/g) ?? []).length;
      const closeCount = (url.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

export function terminalLinkTarget(destination: string, cwd = process.cwd()): string | undefined {
  const href = destination.startsWith("<") && destination.endsWith(">") ? destination.slice(1, -1) : destination;
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href)) {
    try {
      const url = new URL(href);
      return ["http:", "https:", "mailto:", "file:"].includes(url.protocol) ? url.href : undefined;
    } catch { return undefined; }
  }
  return pathToFileURL(resolve(cwd, href)).href;
}

export function terminalLink(text: string, destination: string, cwd = process.cwd()): string {
  const target = terminalLinkTarget(destination, cwd);
  return target ? `\u001b]8;;${target}\u001b\\${text}\u001b]8;;\u001b\\` : text;
}

export function markdownLinks(source: string, cwd = process.cwd()): { label: string; target: string }[] {
  // Match the rendered prose; examples in code blocks/inline code are not links.
  const prose = source.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1\s*$/gm, "").replace(/`[^`]+`/g, "");
  const combined = /\[([^\]]+)\]\((<[^>]+>|(?:[^()]|\([^()]*\))+?)\)|(\b(?:https?:\/\/|file:\/\/\/)[^\s<>]+)/gi;
  const result: { label: string; target: string }[] = [];
  for (const match of prose.matchAll(combined)) {
    if (match[1] !== undefined && match[2] !== undefined) {
      const target = terminalLinkTarget(match[2], cwd);
      if (target) result.push({ label: match[1], target });
    } else if (match[3] !== undefined) {
      const label = trimUrlTrailingPunctuation(match[3]);
      const target = terminalLinkTarget(label, cwd);
      if (target) result.push({ label, target });
    }
  }
  return result;
}

export function linkOpenCommand(target: string, platform = process.platform): [string, string[]] {
  const safe = terminalLinkTarget(target);
  if (!safe) throw new Error("Unsupported link destination");
  return platform === "darwin" ? ["open", [safe]]
    : platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", safe]]
    : ["xdg-open", [safe]];
}

export async function openLink(target: string): Promise<void> {
  const [command, args] = linkOpenCommand(target);
  await promisify(execFile)(command, args, { windowsHide: true });
}
