import { execFile } from "node:child_process";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;
const GIT_DIFF_MAX_BUFFER = 8 * 1024 * 1024;

export type GitDiffFile = {
  path: string;
  previousPath?: string;
  status: "Modified" | "Created" | "Deleted" | "Moved";
  staged: boolean;
  unstaged: boolean;
  untracked?: boolean;
  added?: number;
  removed?: number;
};

export function getGitBranch(projectPath: string): string | undefined {
  try {
    let gitPath = join(projectPath, ".git");
    if (!existsSync(gitPath)) return undefined;
    const info = statSync(gitPath);
    if (info.isFile()) {
      const gitDirLine = readFileSync(gitPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/m.exec(gitDirLine);
      if (match) gitPath = resolve(projectPath, match[1]!);
    }
    const headPath = join(gitPath, "HEAD");
    if (!existsSync(headPath)) return undefined;
    const head = readFileSync(headPath, "utf8").trim();
    if (head.startsWith("ref: refs/heads/")) return head.slice(16);
    if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 7);
  } catch {
    // Gracefully handle any fs permission or format errors
  }
  return undefined;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: GIT_DIFF_MAX_BUFFER,
    encoding: "utf8",
  });
  return stdout;
}

async function hasGitHead(cwd: string): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function parseNumstat(output: string): Map<string, { added: number; removed: number }> {
  const stats = new Map<string, { added: number; removed: number }>();
  const tokens = output.split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]!;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(line);
    if (!match) continue;
    const added = match[1] === "-" ? 0 : Number(match[1]);
    const removed = match[2] === "-" ? 0 : Number(match[2]);
    let filePath = match[3]!;
    if (!filePath && i + 2 < tokens.length) {
      i += 2;
      filePath = tokens[i]!;
    }
    if (filePath) stats.set(filePath, { added, removed });
  }
  return stats;
}

export async function readGitDiffFiles(projectPath: string): Promise<{ isRepo: boolean; files: GitDiffFile[]; error?: string }> {
  try {
    await runGit(projectPath, ["rev-parse", "--show-toplevel"]);
  } catch {
    return { isRepo: false, files: [] };
  }
  try {
    const statusRaw = await runGit(projectPath, ["status", "--porcelain=v1", "-z", "-uall"]);
    const headExists = await hasGitHead(projectPath);
    const stats = new Map<string, { added: number; removed: number }>();
    if (headExists) {
      try {
        for (const [k, v] of parseNumstat(await runGit(projectPath, ["diff", "--numstat", "-z", "HEAD"]))) {
          stats.set(k, v);
        }
      } catch { /* ignore stat errors */ }
    } else {
      for (const extra of [["--cached"], []]) {
        try {
          for (const [k, v] of parseNumstat(await runGit(projectPath, ["diff", "--numstat", "-z", ...extra]))) {
            const prev = stats.get(k);
            stats.set(k, { added: (prev?.added ?? 0) + v.added, removed: (prev?.removed ?? 0) + v.removed });
          }
        } catch { /* ignore stat errors */ }
      }
    }
    const entries = statusRaw.split("\0");
    const files: GitDiffFile[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const x = entry[0]!;
      const y = entry[1]!;
      const filePath = entry.slice(3);
      let previousPath: string | undefined;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        previousPath = entries[i + 1] || undefined;
        i += 1;
      }
      const untracked = x === "?" && y === "?";
      const status: GitDiffFile["status"] =
        untracked || x === "A" || y === "A" ? "Created"
          : x === "D" || y === "D" ? "Deleted"
            : previousPath ? "Moved"
              : "Modified";
      const num = stats.get(filePath);
      files.push({
        path: filePath,
        ...(previousPath ? { previousPath } : {}),
        status,
        staged: x !== " " && x !== "?",
        unstaged: y !== " " && y !== "?",
        ...(untracked ? { untracked: true } : {}),
        ...(num ? num : {}),
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { isRepo: true, files };
  } catch (error) {
    return { isRepo: true, files: [], error: error instanceof Error ? error.message : String(error) };
  }
}

export async function readGitFileDiff(projectPath: string, file: GitDiffFile): Promise<string> {
  if (file.untracked) {
    const root = resolve(projectPath);
    const abs = resolve(root, file.path);
    if (abs !== root && !abs.startsWith(root + sep)) {
      return `--- /dev/null\n+++ b/${file.path}\n(untracked path outside repository not previewed)`;
    }
    const info = await lstat(abs);
    if (info.isSymbolicLink()) {
      const target = await readlink(abs).catch(() => "(unreadable target)");
      return `--- /dev/null\n+++ b/${file.path}\n(untracked symlink not previewed -> ${target})`;
    }
    if (!info.isFile()) {
      return `--- /dev/null\n+++ b/${file.path}\n(untracked non-regular file not previewed)`;
    }
    const [realRoot, realParent] = await Promise.all([realpath(root), realpath(dirname(abs))]);
    if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
      return `--- /dev/null\n+++ b/${file.path}\n(untracked path outside repository not previewed)`;
    }
    const noFollowFlag = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const handle = await open(abs, constants.O_RDONLY | noFollowFlag);
    try {
      const fdInfo = await handle.stat();
      if (!fdInfo.isFile()) {
        return `--- /dev/null\n+++ b/${file.path}\n(untracked non-regular file not previewed)`;
      }
      if (fdInfo.size > MAX_UNTRACKED_DIFF_BYTES) {
        return `--- /dev/null\n+++ b/${file.path}\n(untracked file too large to preview: ${Math.round(fdInfo.size / 1024)} KiB)`;
      }
      const buf = await handle.readFile();
      if (buf.includes(0)) {
        return `--- /dev/null\n+++ b/${file.path}\nBinary untracked file (${buf.length} bytes)`;
      }
      const text = buf.toString("utf8").replace(/\r\n?/g, "\n");
      if (!text) return `--- /dev/null\n+++ b/${file.path}\n(empty untracked file)`;
      const hadTrailingNewline = text.endsWith("\n");
      const lines = hadTrailingNewline ? text.slice(0, -1).split("\n") : text.split("\n");
      return [
        "--- /dev/null",
        `+++ b/${file.path}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map(line => `+${line}`),
        ...(hadTrailingNewline ? [] : ["\\ No newline at end of file"]),
      ].join("\n");
    } finally {
      await handle.close();
    }
  }
  const paths = file.previousPath ? [file.previousPath, file.path] : [file.path];
  if (await hasGitHead(projectPath)) {
    return runGit(projectPath, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "HEAD", "--", ...paths]);
  }
  const staged = await runGit(projectPath, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--cached", "--", ...paths]).catch(() => "");
  const unstaged = await runGit(projectPath, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", ...paths]).catch(() => "");
  return [staged, unstaged].filter(part => part.trim()).join("\n");
}
