import type { Key } from "ink";

export type KeybindingScope =
  | "global"
  | "composer"
  | "transcript"
  | "dock"
  | "review"
  | "modal"
  | "manager"
  | "setup";

export type FunctionKeyName =
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";

export interface ScopedKey extends Key {
  f1?: boolean;
  f6?: boolean;
  fn?: FunctionKeyName;
}

export interface KeyChord {
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  label?: string;
}

export interface KeybindingDefinition {
  id: string;
  scope: KeybindingScope;
  chords: readonly KeyChord[];
  label: string;
  description: string;
  category: string;
  allowInTextInput?: boolean;
}

export interface KeybindingConflict {
  scope: KeybindingScope;
  chord: string;
  bindingIds: [string, string];
}

export const KEYBINDING_SCOPE_LABELS: Record<KeybindingScope, string> = {
  global: "Global",
  composer: "Composer",
  transcript: "Transcript",
  dock: "Dock & Picker",
  review: "Approvals & Questions",
  modal: "Modals & Menus",
  manager: "Full-Screen Managers",
  setup: "Startup Setup",
};

export const DEFAULT_KEYBINDINGS: readonly KeybindingDefinition[] = [
  // Global
  {
    id: "help.toggle",
    scope: "global",
    chords: [{ key: "f1", label: "F1" }],
    label: "F1",
    description: "Toggle keyboard shortcut help",
    category: "Navigation",
    allowInTextInput: true,
  },
  {
    id: "focus.cycle",
    scope: "global",
    chords: [{ key: "f6", label: "F6" }],
    label: "F6",
    description: "Cycle focus between composer and conversation dock",
    category: "Navigation",
    allowInTextInput: true,
  },
  {
    id: "app.interrupt",
    scope: "global",
    chords: [{ key: "c", ctrl: true, label: "Ctrl+C" }],
    label: "Ctrl+C",
    description: "Clear draft or exit Pace cleanly",
    category: "Session",
    allowInTextInput: true,
  },
  {
    id: "turn.cancel",
    scope: "global",
    chords: [{ key: "escape", label: "Esc ×2" }],
    label: "Esc ×2",
    description: "Cancel active turn or deferred retry",
    category: "Session",
  },
  {
    id: "status.stopShell",
    scope: "global",
    chords: [{ key: "x", meta: true, label: "Alt+X" }],
    label: "Alt+X",
    description: "Stop selected Pace shell job when live task details are focused",
    category: "Session",
    allowInTextInput: true,
  },
  {
    id: "notice.dismiss",
    scope: "global",
    chords: [{ key: "n", meta: true, label: "Alt+N" }],
    label: "Alt+N",
    description: "Dismiss active toast or persistent error banner",
    category: "Session",
    allowInTextInput: true,
  },
  {
    id: "dock.cycleMode",
    scope: "global",
    chords: [{ key: "d", meta: true, label: "Alt+D" }],
    label: "Alt+D",
    description: "Cycle dock layout (auto, right, bottom, hidden) or restore hidden dock",
    category: "Session",
    allowInTextInput: true,
  },
  {
    id: "context.inspect",
    scope: "global",
    chords: [{ key: "c", meta: true, label: "Alt+C" }],
    label: "Alt+C",
    description: "Toggle context window inspector",
    category: "Navigation",
    allowInTextInput: true,
  },
  {
    id: "session.togglePlan",
    scope: "global",
    chords: [
      { key: "p", ctrl: true, label: "Ctrl+P" },
      { key: "p", meta: true, label: "Alt+P" },
    ],
    label: "Ctrl+P / Alt+P",
    description: "Enter or exit planning mode",
    category: "Planning",
    allowInTextInput: true,
  },
  {
    id: "plan.execute",
    scope: "global",
    chords: [
      { key: "e", ctrl: true, label: "Ctrl+E" },
      { key: "e", meta: true, label: "Alt+E" },
    ],
    label: "Ctrl+E / Alt+E",
    description: "Execute active plan",
    category: "Planning",
    allowInTextInput: true,
  },
  {
    id: "plan.reader",
    scope: "global",
    chords: [
      { key: "r", ctrl: true, label: "Ctrl+R" },
      { key: "r", meta: true, label: "Alt+R" },
    ],
    label: "Ctrl+R / Alt+R",
    description: "Open plan reader",
    category: "Planning",
    allowInTextInput: true,
  },
  {
    id: "plan.applyVerification",
    scope: "global",
    chords: [{ key: "a", label: "a" }],
    label: "a (empty draft)",
    description: "Apply fixes from finished plan verification",
    category: "Planning",
  },

  // Transcript
  {
    id: "transcript.toggleOutputs",
    scope: "transcript",
    chords: [{ key: "o", ctrl: true, label: "Ctrl+O" }],
    label: "Ctrl+O",
    description: "Expand or collapse tool outputs and details",
    category: "Transcript",
    allowInTextInput: true,
  },
  {
    id: "transcript.inlineDetails",
    scope: "transcript",
    chords: [{ key: "o", meta: true, label: "Alt+O" }],
    label: "Alt+O",
    description: "Open activity group details panel",
    category: "Transcript",
    allowInTextInput: true,
  },
  {
    id: "transcript.scrollUp",
    scope: "transcript",
    chords: [{ key: "pageUp", label: "PgUp" }],
    label: "PgUp / PgDn",
    description: "Scroll transcript viewport up or down",
    category: "Transcript",
    allowInTextInput: true,
  },
  {
    id: "transcript.scrollDown",
    scope: "transcript",
    chords: [{ key: "pageDown", label: "PgDn" }],
    label: "PgDn",
    description: "Scroll transcript viewport down",
    category: "Transcript",
    allowInTextInput: true,
  },
  {
    id: "transcript.jumpLatest",
    scope: "transcript",
    chords: [{ key: "end", label: "End" }],
    label: "End",
    description: "Jump to latest transcript output",
    category: "Transcript",
  },
  {
    id: "transcript.search",
    scope: "transcript",
    chords: [{ key: "f", ctrl: true, label: "Ctrl+F" }],
    label: "Ctrl+F",
    description: "Search conversation transcript",
    category: "Transcript",
    allowInTextInput: true,
  },
  {
    id: "transcript.expandGroup",
    scope: "transcript",
    chords: [
      { key: "return", label: "Enter" },
      { key: " ", label: "Space" },
    ],
    label: "Enter / Space",
    description: "Expand or collapse focused activity group or detail",
    category: "Transcript",
  },
  {
    id: "transcript.copy",
    scope: "transcript",
    chords: [{ key: "y", label: "y" }],
    label: "y / Ctrl+C (selection)",
    description: "Copy selected text or focused message/block without ANSI escapes",
    category: "Transcript",
  },

  // Composer
  {
    id: "composer.submit",
    scope: "composer",
    chords: [{ key: "return", label: "Enter" }],
    label: "Enter",
    description: "Send prompt or accept slash command completion",
    category: "Composer",
  },
  {
    id: "composer.newline",
    scope: "composer",
    chords: [
      { key: "return", shift: true, label: "Shift+Enter" },
      { key: "j", ctrl: true, label: "Ctrl+J" },
    ],
    label: "Shift+Enter / Ctrl+J",
    description: "Insert newline without sending",
    category: "Composer",
  },
  {
    id: "composer.complete",
    scope: "composer",
    chords: [{ key: "tab", label: "Tab" }],
    label: "Tab",
    description: "Complete highlighted slash command or skill",
    category: "Composer",
  },
  {
    id: "composer.historyPrev",
    scope: "composer",
    chords: [{ key: "up", label: "↑" }],
    label: "↑ / ↓",
    description: "Move cursor or browse prompt / command history",
    category: "Composer",
  },
  {
    id: "composer.historyNext",
    scope: "composer",
    chords: [{ key: "down", label: "↓" }],
    label: "↓",
    description: "Next line / history item or focus conversation dock",
    category: "Composer",
  },
  {
    id: "composer.pasteImage",
    scope: "composer",
    chords: [{ key: "v", ctrl: true, label: "Ctrl+V" }],
    label: "Ctrl+V",
    description: "Paste clipboard image or text into composer",
    category: "Composer",
  },
  {
    id: "composer.focusAttachments",
    scope: "composer",
    chords: [{ key: "i", meta: true, label: "Alt+I" }],
    label: "Alt+I",
    description: "Focus draft image attachments to preview or remove",
    category: "Composer",
  },
  {
    id: "composer.steer",
    scope: "composer",
    chords: [
      { key: "m", ctrl: true, label: "Ctrl+M" },
      { key: "return", meta: true, label: "Alt+Enter" },
    ],
    label: "Ctrl+M / Alt+Enter",
    description: "Send prompt as mid-turn steering",
    category: "Composer",
  },
  {
    id: "composer.openReview",
    scope: "composer",
    chords: [{ key: "left", label: "←" }],
    label: "← (at start)",
    description: "Open git diff & review panel",
    category: "Composer",
  },
  {
    id: "composer.focusQueue",
    scope: "composer",
    chords: [{ key: "right", label: "→" }],
    label: "→ (empty)",
    description: "Open queued prompts menu",
    category: "Composer",
  },
  {
    id: "composer.deleteQueued",
    scope: "composer",
    chords: [{ key: "delete", meta: true, label: "Alt+Delete" }],
    label: "Alt+Delete",
    description: "Delete word forward or remove last queued prompt",
    category: "Composer",
  },
  {
    id: "composer.autoLaunchSkill",
    scope: "composer",
    chords: [{ key: "a", meta: true, label: "Alt+A" }],
    label: "Alt+A",
    description: "Toggle skill auto-launch during command search",
    category: "Composer",
  },
  {
    id: "composer.clearDraft",
    scope: "composer",
    chords: [{ key: "c", ctrl: true, label: "Ctrl+C" }],
    label: "Ctrl+C",
    description: "Clear non-empty draft",
    category: "Composer",
  },

  // Dock & Picker
  {
    id: "dock.prev",
    scope: "dock",
    chords: [{ key: "up", label: "↑" }],
    label: "↑ / ↓",
    description: "Move between open conversations",
    category: "Dock & Picker",
  },
  {
    id: "dock.next",
    scope: "dock",
    chords: [{ key: "down", label: "↓" }],
    label: "↓",
    description: "Select next conversation",
    category: "Dock & Picker",
  },
  {
    id: "dock.switchPanel",
    scope: "dock",
    chords: [
      { key: "left", label: "←" },
      { key: "right", label: "→" },
    ],
    label: "← / →",
    description: "Switch active dock panel (Conversations, Tasks, Queue, Usage)",
    category: "Dock & Picker",
  },
  {
    id: "dock.select",
    scope: "dock",
    chords: [{ key: "return", label: "Enter" }],
    label: "Enter",
    description: "Switch to selected conversation",
    category: "Dock & Picker",
  },
  {
    id: "dock.back",
    scope: "dock",
    chords: [
      { key: "escape", label: "Esc" },
      { key: "tab", label: "Tab" },
    ],
    label: "Esc / Tab",
    description: "Clear filter or return focus to composer",
    category: "Dock & Picker",
  },

  // Approvals & Questions
  {
    id: "review.approve",
    scope: "review",
    chords: [{ key: "y", label: "y" }],
    label: "y / 1-9",
    description: "Approve current command (or pick numbered option)",
    category: "Approvals & Questions",
  },
  {
    id: "review.decline",
    scope: "review",
    chords: [{ key: "n", label: "n" }],
    label: "n",
    description: "Decline current approval request",
    category: "Approvals & Questions",
  },
  {
    id: "review.switchQuestion",
    scope: "review",
    chords: [{ key: "tab", shift: true, label: "Shift+Tab" }],
    label: "Shift+Tab",
    description: "Switch focus to background pending questions",
    category: "Approvals & Questions",
  },
  {
    id: "review.switchApproval",
    scope: "review",
    chords: [{ key: "tab", label: "Tab" }],
    label: "Tab",
    description: "Move focus to conversation dock during approval",
    category: "Approvals & Questions",
  },

  // Modals & Menus
  {
    id: "modal.close",
    scope: "modal",
    chords: [
      { key: "escape", label: "Esc" },
      { key: "c", ctrl: true, label: "Ctrl+C" },
    ],
    label: "Esc / Ctrl+C",
    description: "Close active modal or menu and restore focus",
    category: "Modals & Menus",
  },
  {
    id: "modal.helpClose",
    scope: "modal",
    chords: [{ key: "f1", label: "F1" }],
    label: "F1",
    description: "Close shortcut help modal",
    category: "Modals & Menus",
  },
  {
    id: "modal.confirm",
    scope: "modal",
    chords: [{ key: "return", label: "Enter" }],
    label: "Enter",
    description: "Confirm selection in active menu",
    category: "Modals & Menus",
  },
  {
    id: "modal.scopeCycle",
    scope: "modal",
    chords: [
      { key: "tab", label: "Tab" },
      { key: "tab", shift: true, label: "Shift+Tab" },
    ],
    label: "Tab",
    description: "Cycle scope filter in shortcut help",
    category: "Modals & Menus",
  },
  {
    id: "queue.edit",
    scope: "modal",
    chords: [
      { key: "e", label: "e" },
      { key: "right", label: "→" },
    ],
    label: "e / → / Enter",
    description: "Edit selected queued prompt in place",
    category: "Modals & Menus",
  },
  {
    id: "queue.moveUp",
    scope: "modal",
    chords: [
      { key: "up", shift: true, label: "Shift+↑" },
      { key: "k", shift: true, label: "K" },
      { key: "[", label: "[" },
    ],
    label: "Shift+↑ / K / [",
    description: "Move selected queued prompt up",
    category: "Modals & Menus",
  },
  {
    id: "queue.moveDown",
    scope: "modal",
    chords: [
      { key: "down", shift: true, label: "Shift+↓" },
      { key: "j", shift: true, label: "J" },
      { key: "]", label: "]" },
    ],
    label: "Shift+↓ / J / ]",
    description: "Move selected queued prompt down",
    category: "Modals & Menus",
  },
  {
    id: "queue.steer",
    scope: "modal",
    chords: [{ key: "s", label: "s" }],
    label: "s / Alt+M",
    description: "Send selected queued prompt as mid-turn steering",
    category: "Modals & Menus",
  },
  {
    id: "queue.delete",
    scope: "modal",
    chords: [
      { key: "d", label: "d" },
      { key: "backspace", label: "Backspace" },
      { key: "delete", label: "Delete" },
      { key: "delete", meta: true, label: "Alt+Delete" },
    ],
    label: "d / Backspace / Alt+Del",
    description: "Delete selected queued prompt",
    category: "Modals & Menus",
  },

  // Full-screen managers (Diff, Plan reader, Rules, Theme, MCP, Memory)
  {
    id: "manager.close",
    scope: "manager",
    chords: [
      { key: "escape", label: "Esc" },
      { key: "c", ctrl: true, label: "Ctrl+C" },
    ],
    label: "Esc / Ctrl+C",
    description: "Return to previous view or close manager",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.save",
    scope: "manager",
    chords: [{ key: "s", ctrl: true, label: "Ctrl+S" }],
    label: "Ctrl+S",
    description: "Save edits in Rules editor",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.comment",
    scope: "manager",
    chords: [{ key: "c", label: "c" }],
    label: "c",
    description: "Attach inline comment in Diff or Plan reader",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.diffAccept",
    scope: "manager",
    chords: [{ key: "a", label: "a" }],
    label: "a",
    description: "Accept current file change in Diff review",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.diffReject",
    scope: "manager",
    chords: [{ key: "r", label: "r" }],
    label: "r",
    description: "Reject current file change in Diff review",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.diffAcceptAll",
    scope: "manager",
    chords: [{ key: "a", shift: true, label: "Shift+A" }],
    label: "Shift+A",
    description: "Accept all pending changes for the selected file",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.diffRejectAll",
    scope: "manager",
    chords: [{ key: "r", shift: true, label: "Shift+R" }],
    label: "Shift+R",
    description: "Reject all pending changes for the selected file",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.diffUndo",
    scope: "manager",
    chords: [{ key: "u", label: "u" }],
    label: "u",
    description: "Undo last review decision in Diff review",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.planExecute",
    scope: "manager",
    chords: [{ key: "e", label: "e" }],
    label: "e",
    description: "Execute plan from Plan reader",
    category: "Full-Screen Managers",
  },
  {
    id: "manager.planVerify",
    scope: "manager",
    chords: [{ key: "v", label: "v" }],
    label: "v",
    description: "Verify plan from Plan reader",
    category: "Full-Screen Managers",
  },

  // Startup Setup
  {
    id: "setup.cancel",
    scope: "setup",
    chords: [
      { key: "escape", label: "Esc" },
      { key: "c", ctrl: true, label: "Ctrl+C" },
    ],
    label: "Esc / Ctrl+C",
    description: "Cancel startup setup",
    category: "Startup Setup",
  },
  {
    id: "setup.back",
    scope: "setup",
    chords: [{ key: "b", ctrl: true, label: "Ctrl+B" }],
    label: "Ctrl+B",
    description: "Go back from API key step",
    category: "Startup Setup",
  },
];

export function normalizeChordSignature(chord: KeyChord): string {
  const parts: string[] = [];
  if (chord.ctrl) parts.push("ctrl");
  if (chord.meta) parts.push("meta");
  if (chord.shift) parts.push("shift");
  parts.push(chord.key.toLowerCase());
  return parts.join("+");
}

export function detectKeybindingConflicts(
  bindings: readonly KeybindingDefinition[] = DEFAULT_KEYBINDINGS,
): KeybindingConflict[] {
  const seen = new Map<string, { scope: KeybindingScope; chord: string; id: string }>();
  const conflicts: KeybindingConflict[] = [];
  for (const binding of bindings) {
    for (const chord of binding.chords) {
      const sig = normalizeChordSignature(chord);
      const mapKey = `${binding.scope}:${sig}`;
      const existing = seen.get(mapKey);
      if (existing) {
        conflicts.push({
          scope: binding.scope,
          chord: sig,
          bindingIds: [existing.id, binding.id],
        });
      } else {
        seen.set(mapKey, { scope: binding.scope, chord: sig, id: binding.id });
      }
    }
  }
  return conflicts;
}

const FUNCTION_KEY_PATTERNS: readonly { pattern: RegExp; fn: FunctionKeyName }[] = [
  { pattern: /^\x1b+(?:OP|\[P|\[11~|\[\[A|\[1;\d+(?::\d+)?P|\[11;\d+(?::\d+)?~)$/, fn: "f1" },
  { pattern: /^\x1b+(?:OQ|\[Q|\[12~|\[\[B|\[1;\d+(?::\d+)?Q|\[12;\d+(?::\d+)?~)$/, fn: "f2" },
  { pattern: /^\x1b+(?:OR|\[R|\[13~|\[\[C|\[1;\d+(?::\d+)?R|\[13;\d+(?::\d+)?~)$/, fn: "f3" },
  { pattern: /^\x1b+(?:OS|\[S|\[14~|\[\[D|\[1;\d+(?::\d+)?S|\[14;\d+(?::\d+)?~)$/, fn: "f4" },
  { pattern: /^\x1b+(?:\[15~|\[\[E|\[15;\d+(?::\d+)?~)$/, fn: "f5" },
  { pattern: /^\x1b+(?:\[17~|\[17;\d+(?::\d+)?~)$/, fn: "f6" },
  { pattern: /^\x1b+(?:\[18~|\[18;\d+(?::\d+)?~)$/, fn: "f7" },
  { pattern: /^\x1b+(?:\[19~|\[19;\d+(?::\d+)?~)$/, fn: "f8" },
  { pattern: /^\x1b+(?:\[20~|\[20;\d+(?::\d+)?~)$/, fn: "f9" },
  { pattern: /^\x1b+(?:\[21~|\[21;\d+(?::\d+)?~)$/, fn: "f10" },
  { pattern: /^\x1b+(?:\[23~|\[23;\d+(?::\d+)?~)$/, fn: "f11" },
  { pattern: /^\x1b+(?:\[24~|\[24;\d+(?::\d+)?~)$/, fn: "f12" },
];

export function parseRawFunctionKey(data: string): Pick<ScopedKey, "f1" | "f6" | "fn"> | undefined {
  for (const entry of FUNCTION_KEY_PATTERNS) {
    if (entry.pattern.test(data)) {
      return {
        fn: entry.fn,
        ...(entry.fn === "f1" ? { f1: true } : {}),
        ...(entry.fn === "f6" ? { f6: true } : {}),
      };
    }
  }
  return undefined;
}

function normalizeControlLetter(input: string, key: ScopedKey): string {
  // Some terminals/mocks deliver Ctrl+A..Z as raw ASCII 0x01..0x1A alongside key.ctrl.
  if (key.ctrl && input.length === 1) {
    const code = input.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      return String.fromCharCode(96 + code);
    }
  }
  return input.toLowerCase();
}

export function matchesKeyChord(input: string, key: ScopedKey, chord: KeyChord): boolean {
  if (Boolean(chord.ctrl) !== Boolean(key.ctrl)) return false;
  if (Boolean(chord.meta) !== Boolean(key.meta)) return false;
  const target = chord.key.toLowerCase();
  const isUppercaseAlphaShift = Boolean(chord.shift)
    && /^[a-z]$/.test(target)
    && !key.ctrl
    && !key.meta
    && input === target.toUpperCase();
  if (Boolean(chord.shift) !== Boolean(key.shift) && !isUppercaseAlphaShift) return false;
  if (target === "f1") return Boolean(key.f1 || key.fn === "f1");
  if (target === "f6") return Boolean(key.f6 || key.fn === "f6");
  if (/^f\d+$/.test(target)) return key.fn === target;
  if (target === "escape") return Boolean(key.escape);
  if (target === "return") return Boolean(key.return);
  if (target === "tab") return Boolean(key.tab);
  if (target === "up") return Boolean(key.upArrow);
  if (target === "down") return Boolean(key.downArrow);
  if (target === "left") return Boolean(key.leftArrow);
  if (target === "right") return Boolean(key.rightArrow);
  if (target === "backspace") return Boolean(key.backspace);
  if (target === "delete") return Boolean(key.delete);
  if (target === "home") return Boolean(key.home);
  if (target === "end") return Boolean(key.end);
  if (target === "pageup") return Boolean(key.pageUp);
  if (target === "pagedown") return Boolean(key.pageDown);
  return normalizeControlLetter(input, key) === target;
}

export function matchesKeybinding(
  id: string,
  input: string,
  key: ScopedKey,
  bindings: readonly KeybindingDefinition[] = DEFAULT_KEYBINDINGS,
): boolean {
  const def = bindings.find(item => item.id === id);
  if (!def) return false;
  return def.chords.some(chord => matchesKeyChord(input, key, chord));
}

export function keybindingLabel(
  id: string,
  bindings: readonly KeybindingDefinition[] = DEFAULT_KEYBINDINGS,
): string {
  return bindings.find(item => item.id === id)?.label ?? "";
}

export function keybindingsForScope(
  scope: KeybindingScope,
  bindings: readonly KeybindingDefinition[] = DEFAULT_KEYBINDINGS,
): KeybindingDefinition[] {
  return bindings.filter(binding => binding.scope === scope);
}

export function searchKeybindings(
  query: string,
  scopeFilter: KeybindingScope | "all" = "all",
  bindings: readonly KeybindingDefinition[] = DEFAULT_KEYBINDINGS,
): KeybindingDefinition[] {
  const normalized = query.trim().toLowerCase();
  return bindings.filter(binding => {
    if (scopeFilter !== "all" && binding.scope !== scopeFilter) return false;
    if (!normalized) return true;
    return (
      binding.label.toLowerCase().includes(normalized) ||
      binding.description.toLowerCase().includes(normalized) ||
      binding.category.toLowerCase().includes(normalized) ||
      KEYBINDING_SCOPE_LABELS[binding.scope].toLowerCase().includes(normalized)
    );
  });
}
