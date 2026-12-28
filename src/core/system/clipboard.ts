import { execFile } from "node:child_process";

export type ClipboardResult = {
  ok: boolean;
  backend?: "wl-copy" | "xclip" | "pbcopy" | "powershell";
  reason?: string;
};

export type ClipboardExec = (
  command: string,
  args: readonly string[],
  input: string,
) => Promise<void>;

function defaultClipboardExec(command: string, args: readonly string[], input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      [...args],
      { timeout: 3000, windowsHide: true },
      error => {
        if (error) reject(error);
        else resolve();
      },
    );
    child.stdin?.end(input);
  });
}

/** Copy plain text to the host OS clipboard without adding dependencies. Fails gracefully when unavailable. */
export async function copyTextToClipboard(
  text: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exec?: ClipboardExec;
  },
): Promise<ClipboardResult> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const exec = options?.exec ?? defaultClipboardExec;

  const candidates: Array<{ backend: NonNullable<ClipboardResult["backend"]>; command: string; args: readonly string[] }> =
    platform === "darwin"
      ? [{ backend: "pbcopy", command: "pbcopy", args: [] }]
      : platform === "win32"
        ? [{ backend: "powershell", command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", "$input | Set-Clipboard"] }]
        : [
            ...(env.WAYLAND_DISPLAY ? [{ backend: "wl-copy" as const, command: "wl-copy", args: [] }] : []),
            ...(env.DISPLAY ? [{ backend: "xclip" as const, command: "xclip", args: ["-selection", "clipboard"] }] : []),
          ];

  if (!candidates.length) {
    return { ok: false, reason: "No graphical clipboard backend detected." };
  }

  let lastReason = "Clipboard copy failed.";
  for (const candidate of candidates) {
    try {
      await exec(candidate.command, candidate.args, text);
      return { ok: true, backend: candidate.backend };
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, reason: lastReason };
}
