import { spawn } from "node:child_process";

export type ClipboardResult = {
  ok: boolean;
  backend?: "wl-copy" | "xclip" | "xsel" | "pbcopy" | "powershell" | "osc52";
  reason?: string;
};

export type ClipboardExec = (
  command: string,
  args: readonly string[],
  input: string,
) => Promise<void>;

const MAX_OSC52_BYTES = 100_000;

function defaultClipboardExec(command: string, args: readonly string[], input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, [...args], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      finish(new Error(`${command} timed out.`));
      child.kill();
    }, 3000);
    timer.unref?.();
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.once("error", finish);
    // Use "exit" with ignored stdout/stderr so daemonizing backends (wl-copy, xclip, xsel)
    // return as soon as the parent hands off the selection instead of blocking on pipe EOF.
    child.once("exit", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(signal ? `${command} killed by ${signal}.` : `${command} exited with code ${code}.`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function encodeOsc52(text: string, inTmux: boolean): string {
  const encoded = Buffer.from(text, "utf8").toString("base64");
  const sequence = `\u001b]52;c;${encoded}\u0007`;
  if (!inTmux) return sequence;
  return `\u001bPtmux;\u001b${sequence}\u001b\\`;
}

/** Copy plain text to the host OS clipboard without adding dependencies. Fails gracefully when unavailable. */
export async function copyTextToClipboard(
  text: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exec?: ClipboardExec;
    osc52Write?: (sequence: string) => void;
    isTTY?: boolean;
  },
): Promise<ClipboardResult> {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const exec = options?.exec ?? defaultClipboardExec;

  const candidates: Array<{ backend: NonNullable<ClipboardResult["backend"]>; command: string; args: readonly string[] }> =
    platform === "darwin"
      ? [{ backend: "pbcopy", command: "pbcopy", args: [] }]
      : platform === "win32" || env.WSL_DISTRO_NAME
        ? [{ backend: "powershell", command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", "$input | Set-Clipboard"] }]
        : [
            ...(env.WAYLAND_DISPLAY ? [{ backend: "wl-copy" as const, command: "wl-copy", args: [] }] : []),
            ...(env.DISPLAY ? [
              { backend: "xclip" as const, command: "xclip", args: ["-selection", "clipboard"] },
              { backend: "xsel" as const, command: "xsel", args: ["--clipboard", "--input"] },
            ] : []),
          ];

  let lastReason = candidates.length ? "Clipboard copy failed." : "No graphical clipboard backend detected.";
  for (const candidate of candidates) {
    try {
      await exec(candidate.command, candidate.args, text);
      return { ok: true, backend: candidate.backend };
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }

  const osc52Eligible = env.PACE_OSC52 === "1" || Boolean(env.SSH_TTY || env.SSH_CONNECTION || env.TMUX);
  const canWriteOsc52 = Boolean(options?.osc52Write) || (options?.isTTY ?? Boolean(process.stdout.isTTY));
  if (osc52Eligible && canWriteOsc52) {
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength > MAX_OSC52_BYTES) {
      return { ok: false, reason: `${lastReason} (OSC 52 skipped: selection exceeds ${MAX_OSC52_BYTES} bytes.)` };
    }
    try {
      const seq = encodeOsc52(text, Boolean(env.TMUX));
      if (options?.osc52Write) options.osc52Write(seq);
      else process.stdout.write(seq);
      return { ok: true, backend: "osc52" };
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }

  return { ok: false, reason: lastReason };
}
