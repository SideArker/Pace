import type { UiMode } from "../shared/types.js";

export function resolveInteractiveMaxFps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PACE_MAX_FPS?.trim();
  if (!raw) return 60;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 60;
  return Math.max(10, Math.min(120, Math.round(parsed)));
}

// Some terminals print the reply to Ink's Kitty support query into the UI.
export const interactiveInkOptions = {
  kittyKeyboard: { mode: process.platform === "linux" ? "disabled" : "auto" },
  exitOnCtrlC: false,
  maxFps: resolveInteractiveMaxFps(),
} as const;

export type ParsedLaunchFlags = {
  altScreenFlag?: boolean;
  setup: boolean;
  remainingArgs: string[];
  conflict?: string;
};

export function parseLaunchFlags(args: readonly string[]): ParsedLaunchFlags {
  let hasAlt = false;
  let hasNoAlt = false;
  let setup = false;
  const remainingArgs: string[] = [];

  for (const arg of args) {
    if (arg === "--alt-screen") hasAlt = true;
    else if (arg === "--no-alt-screen") hasNoAlt = true;
    else if (arg === "--setup") setup = true;
    else remainingArgs.push(arg);
  }

  if (hasAlt && hasNoAlt) {
    return { setup, remainingArgs, conflict: "Cannot combine --alt-screen and --no-alt-screen." };
  }
  return {
    altScreenFlag: hasAlt ? true : hasNoAlt ? false : undefined,
    setup,
    remainingArgs,
  };
}

export function resolveLaunchMode(options: {
  altScreenFlag?: boolean;
  configUiMode?: UiMode;
  isTTY: boolean;
}): { mode: UiMode; alternateScreen: boolean } {
  if (!options.isTTY) {
    return { mode: "inline", alternateScreen: false };
  }
  if (options.altScreenFlag === false) {
    return { mode: "inline", alternateScreen: false };
  }
  if (options.altScreenFlag === true) {
    return { mode: "fullscreen", alternateScreen: true };
  }
  const mode = options.configUiMode ?? "fullscreen";
  return { mode, alternateScreen: mode === "fullscreen" };
}
