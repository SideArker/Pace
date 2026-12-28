import { createContext, useContext } from "react";
import type { SessionKind } from "./types.js";

export type ThemePalette = {
  // Legacy / compatibility aliases
  primary: string | undefined;
  secondary: string | undefined;
  accent: string | undefined;
  dim: string | undefined;
  muted: string | undefined;
  border: string | undefined;
  // Surface & typography semantic tokens
  background: string | undefined;
  panel: string | undefined;
  elevated: string | undefined;
  codeBg: string | undefined;
  codeKeyword: string | undefined;
  codeString: string | undefined;
  codeNumber: string | undefined;
  codeFunction: string | undefined;
  codeType: string | undefined;
  codeComment: string | undefined;
  foreground: string | undefined;
  subtle: string | undefined;
  // Interactive & focus semantic tokens
  focus: string | undefined;
  selection: string | undefined;
  borderFocus: string | undefined;
  badgeBg: string | undefined;
  badgeText: string | undefined;
  // Status semantic tokens
  success: string | undefined;
  warning: string | undefined;
  error: string | undefined;
  // Diff & role semantic tokens
  diffAdd: string | undefined;
  diffRemove: string | undefined;
  diffAddBg: string | undefined;
  diffRemoveBg: string | undefined;
  user: string | undefined;
  agent: string | undefined;
};

/** Canonical PACE header gradient stops (emerald -> teal -> sky) owned by the theme token layer. */
export const DEFAULT_LOGO_GRADIENT = ["#59E6A7", "#4ADE80", "#2DD4BF", "#38BDF8"] as const;

export const GlobalColors = {
  default: {
    primary: "#38BDF8",
    secondary: "#59E6A7",
    accent: "#818CF8",
    success: "#34D399",
    warning: "#FBBF24",
    error: "#F87171",
    dim: "#64748B",
    muted: "#94A3B8",
    border: "#334155",
    background: undefined,
    panel: "#181C24",
    elevated: "#1E293B",
    codeBg: "#1E293B",
    codeKeyword: "#C0A4F5",
    codeString: "#86EFAC",
    codeNumber: "#F6A975",
    codeFunction: "#79B8FF",
    codeType: "#D8A6F2",
    codeComment: "#8B9BB4",
    foreground: "#E2E8F0",
    subtle: "#64748B",
    focus: "#38BDF8",
    selection: "#1E293B",
    borderFocus: "#38BDF8",
    badgeBg: "#0369A1",
    badgeText: "#E0F2FE",
    diffAdd: "#34D399",
    diffRemove: "#F87171",
    diffAddBg: "#064E3B",
    diffRemoveBg: "#7F1D1D",
    user: "#38BDF8",
    agent: "#59E6A7",
  } satisfies ThemePalette,

  planningAccent: {
    primary: "#C084FC",
    secondary: "#E879F9",
    accent: "#A855F7",
    focus: "#C084FC",
    borderFocus: "#A855F7",
    badgeBg: "#581C87",
    badgeText: "#F3E8FF",
    agent: "#C084FC",
  },
};

const MONO_PALETTE: ThemePalette = {
  primary: undefined,
  secondary: undefined,
  accent: undefined,
  dim: undefined,
  muted: undefined,
  border: undefined,
  background: undefined,
  panel: undefined,
  elevated: undefined,
  codeBg: undefined,
  codeKeyword: undefined,
  codeString: undefined,
  codeNumber: undefined,
  codeFunction: undefined,
  codeType: undefined,
  codeComment: undefined,
  foreground: undefined,
  subtle: undefined,
  focus: undefined,
  selection: undefined,
  borderFocus: undefined,
  badgeBg: undefined,
  badgeText: undefined,
  success: undefined,
  warning: undefined,
  error: undefined,
  diffAdd: undefined,
  diffRemove: undefined,
  diffAddBg: undefined,
  diffRemoveBg: undefined,
  user: undefined,
  agent: undefined,
};

export const COLOR_SCHEMES = ["default", "ocean", "warm", "forest", "rose", "violet", "amber", "slate", "christmas", "mono"] as const;
export type ColorScheme = typeof COLOR_SCHEMES[number];
export const ColorSchemeContext = createContext<ColorScheme>("default");

export function getTheme(kind?: SessionKind, scheme: ColorScheme = "default"): ThemePalette {
  if (scheme === "mono") return MONO_PALETTE;
  const base = GlobalColors.default;
  let resolved: ThemePalette = base;
  if (scheme === "ocean") resolved = { ...base, primary: "#22D3EE", secondary: "#60A5FA", accent: "#A78BFA", focus: "#22D3EE", borderFocus: "#22D3EE", border: "#155E75", badgeBg: "#164E63", badgeText: "#ECFEFF", user: "#60A5FA", agent: "#22D3EE" };
  else if (scheme === "warm") resolved = { ...base, primary: "#FDBA74", secondary: "#FCD34D", accent: "#F9A8D4", focus: "#FDBA74", borderFocus: "#FDBA74", border: "#78350F", badgeBg: "#7C2D12", badgeText: "#FFF7ED", user: "#FCD34D", agent: "#FDBA74" };
  else if (scheme === "forest") resolved = { ...base, primary: "#4ADE80", secondary: "#A3E635", accent: "#2DD4BF", focus: "#4ADE80", borderFocus: "#4ADE80", border: "#166534", badgeBg: "#14532D", badgeText: "#F0FDF4", user: "#2DD4BF", agent: "#4ADE80" };
  else if (scheme === "rose") resolved = { ...base, primary: "#FB7185", secondary: "#F9A8D4", accent: "#E879F9", focus: "#FB7185", borderFocus: "#FB7185", border: "#9F1239", badgeBg: "#881337", badgeText: "#FFF1F2", user: "#F9A8D4", agent: "#FB7185" };
  else if (scheme === "violet") resolved = { ...base, primary: "#A78BFA", secondary: "#C4B5FD", accent: "#F0ABFC", background: "#101114", panel: "#1C1E25", elevated: "#242631", selection: "#302B41", foreground: "#E1E3E9", muted: "#858995", border: "#5B21B6", focus: "#BFAFFF", borderFocus: "#A78BFA", badgeBg: "#4C1D95", badgeText: "#F5F3FF", user: "#91C5FF", agent: "#BFAFFF" };
  else if (scheme === "amber") resolved = { ...base, primary: "#FBBF24", secondary: "#FDE68A", accent: "#FB923C", focus: "#FBBF24", borderFocus: "#FBBF24", border: "#92400E", badgeBg: "#78350F", badgeText: "#FFFBEB", user: "#FDE68A", agent: "#FBBF24" };
  else if (scheme === "slate") resolved = { ...base, primary: "#CBD5E1", secondary: "#E2E8F0", accent: "#93C5FD", focus: "#93C5FD", borderFocus: "#93C5FD", border: "#475569", badgeBg: "#334155", badgeText: "#F8FAFC", user: "#93C5FD", agent: "#CBD5E1" };
  else if (scheme === "christmas") resolved = { ...base, primary: "#F87171", secondary: "#F8FAFC", accent: "#FDE68A", dim: "#94A3B8", subtle: "#94A3B8", muted: "#E2E8F0", border: "#7F1D1D", focus: "#F87171", borderFocus: "#F87171", codeBg: "#1F1215", badgeBg: "#991B1B", badgeText: "#FFFFFF", user: "#F8FAFC", agent: "#FDE68A" };

  if (kind === "planning") {
    return { ...resolved, ...GlobalColors.planningAccent };
  }
  return resolved;
}

export function useTheme(kind?: SessionKind): ThemePalette {
  return getTheme(kind, useContext(ColorSchemeContext));
}

export type ColorCapability = "mono" | "basic" | "256" | "truecolor";

export function colorCapability(stream: { isTTY?: boolean; getColorDepth?: () => number }, env = process.env, scheme: ColorScheme = "default"): ColorCapability {
  if (scheme === "mono" || !stream.isTTY || env.NO_COLOR !== undefined || env.FORCE_COLOR === "0" || env.TERM === "dumb") return "mono";
  const depth = stream.getColorDepth?.();
  if (depth !== undefined) return depth >= 24 ? "truecolor" : depth >= 8 ? "256" : "basic";
  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  if (colorTerm === "truecolor" || colorTerm === "24bit") return "truecolor";
  return /256color/i.test(env.TERM ?? "") ? "256" : "basic";
}

export function supportsAnimation(stream: { isTTY?: boolean }, env = process.env, scheme: ColorScheme = "default"): boolean {
  const reducedMotion = env.PACE_REDUCED_MOTION?.toLowerCase();
  if (reducedMotion === "1" || reducedMotion === "true" || env.REDUCE_MOTION === "1") return false;
  return !!stream.isTTY && env.NO_COLOR === undefined && env.FORCE_COLOR !== "0" && env.TERM !== "dumb" && scheme !== "mono";
}
