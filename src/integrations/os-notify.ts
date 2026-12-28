import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { TaskCompletionEvent, TaskCompletionOutcome } from "../core/completion-events.js";
import type { NotificationConfig } from "../shared/types.js";

export type OsNotificationBackend = "notify-send" | "osascript" | "powershell";

export type OsNotificationSupport = {
  supported: boolean;
  backend?: OsNotificationBackend;
  reason?: string;
};

export type OsNotificationPayload = {
  title: string;
  body: string;
  urgency?: "low" | "normal" | "critical";
};

export type OsNotificationResult = {
  ok: boolean;
  backend?: OsNotificationBackend;
  reason?: string;
};

export type OsExecRunner = (
  command: string,
  args: readonly string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<void>;

const DEFAULT_TIMEOUT_MS = 3000;

function hasBinary(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return false;
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        accessSync(join(dir, `${name}${ext}`), platform === "win32" ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        // continue searching PATH
      }
    }
  }
  return false;
}

function defaultExec(
  command: string,
  args: readonly string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: options.timeout, env: options.env, windowsHide: true },
      error => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

export function detectOsNotificationSupport(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  commandExists?: (name: string) => boolean;
}): OsNotificationSupport {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const commandExists = options?.commandExists ?? (name => hasBinary(name, env, platform));

  if (env.SSH_TTY || env.SSH_CLIENT || env.SSH_CONNECTION) {
    return { supported: false, reason: "Disabled in remote SSH session" };
  }

  if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY && !env.DBUS_SESSION_BUS_ADDRESS) {
      return { supported: false, reason: "No graphical desktop or DBus session detected" };
    }
    if (commandExists("notify-send")) {
      return { supported: true, backend: "notify-send" };
    }
    return { supported: false, reason: "notify-send is not installed" };
  }

  if (platform === "darwin") {
    if (commandExists("osascript")) {
      return { supported: true, backend: "osascript" };
    }
    return { supported: false, reason: "osascript is unavailable" };
  }

  if (platform === "win32") {
    if (commandExists("powershell.exe") || commandExists("pwsh.exe")) {
      return { supported: true, backend: "powershell" };
    }
    return { supported: false, reason: "PowerShell is unavailable" };
  }

  return { supported: false, reason: `Unsupported platform: ${platform}` };
}

export function shouldSendOsNotification(
  config: NotificationConfig | undefined,
  kind: "completion" | "attention",
  context: { outcome?: TaskCompletionOutcome; background: boolean },
): boolean {
  const mode = config?.mode ?? "off";
  if (mode === "off") return false;
  if (mode === "background" && !context.background) return false;
  if (kind === "attention") {
    return context.background && (config?.notifyOnAttention ?? true);
  }
  if (context.outcome === "failure" && config?.notifyOnFailure === false) {
    return false;
  }
  return true;
}

/** Privacy-safe notification text: never includes prompts, file paths, commands, or outputs. */
export function formatCompletionNotification(event: TaskCompletionEvent): OsNotificationPayload {
  const subject = event.kind === "turn" ? "Turn" : "Background task";
  const verb = event.outcome === "success"
    ? "completed"
    : event.outcome === "failure"
      ? "failed"
      : "cancelled";
  return {
    title: "Pace",
    body: `${subject} ${verb}.`,
    urgency: event.outcome === "failure" ? "normal" : "low",
  };
}

export function formatAttentionNotification(kind: "approval" | "question"): OsNotificationPayload {
  return {
    title: "Pace",
    body: kind === "approval"
      ? "Approval required in a background conversation."
      : "Question waiting in a background conversation.",
    urgency: "normal",
  };
}

export async function sendOsNotification(
  payload: OsNotificationPayload,
  options?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    commandExists?: (name: string) => boolean;
    exec?: OsExecRunner;
    timeoutMs?: number;
  },
): Promise<OsNotificationResult> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const support = detectOsNotificationSupport({
    env,
    platform,
    commandExists: options?.commandExists,
  });
  if (!support.supported || !support.backend) {
    return { ok: false, reason: support.reason ?? "Notifications unavailable" };
  }
  const exec = options?.exec ?? defaultExec;
  const timeout = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const title = payload.title.slice(0, 80);
  const body = payload.body.slice(0, 200);
  try {
    if (support.backend === "notify-send") {
      const urgency = payload.urgency ?? "normal";
      await exec(
        "notify-send",
        ["--app-name=Pace", `--urgency=${urgency}`, "--", title, body],
        { timeout, env },
      );
      return { ok: true, backend: "notify-send" };
    }
    if (support.backend === "osascript") {
      await exec(
        "osascript",
        [
          "-e", "on run argv",
          "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e", "end run",
          "--", title, body,
        ],
        { timeout, env },
      );
      return { ok: true, backend: "osascript" };
    }
    const command = (options?.commandExists?.("pwsh.exe") ?? hasBinary("pwsh.exe", env, platform))
      ? "pwsh.exe"
      : "powershell.exe";
    const psScript = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$nodes = $t.GetElementsByTagName('text')",
      "$nodes.Item(0).AppendChild($t.CreateTextNode($env:PACE_NOTIFY_TITLE)) > $null",
      "$nodes.Item(1).AppendChild($t.CreateTextNode($env:PACE_NOTIFY_BODY)) > $null",
      "$n = [Windows.UI.Notifications.ToastNotification]::new($t)",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Pace').Show($n)",
    ].join("; ");
    await exec(
      command,
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { timeout, env: { ...env, PACE_NOTIFY_TITLE: title, PACE_NOTIFY_BODY: body } },
    );
    return { ok: true, backend: "powershell" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, backend: support.backend, reason: message || "Notification delivery failed" };
  }
}
