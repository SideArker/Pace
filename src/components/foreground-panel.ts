export function foregroundPanel(state: {
  approval?: unknown; question?: unknown; pickerFocused?: boolean; modelMenu?: unknown;
  approvalMenu?: boolean; usageMenu?: boolean; manualMenu?: boolean; resumeMenu?: boolean; convoMenu?: boolean; queueMenu?: boolean;
  token?: unknown; outputsExpanded?: boolean;
}) {
  // The explicitly focused picker lets a pending question's Shift+Tab reach other conversations.
  if (state.pickerFocused) return 'picker';
  if (state.approval) return 'approval';
  if (state.question) return 'question';
  if (state.modelMenu) return 'model';
  if (state.approvalMenu) return 'approvalMode';
  if (state.usageMenu) return 'usage';
  if (state.manualMenu) return 'manual';
  if (state.resumeMenu) return 'resume';
  if (state.convoMenu) return 'conversation';
  if (state.queueMenu) return 'queue';
  if (state.token) return 'search';
  return 'passive';
}

export function foregroundShowsChat(foreground: string): boolean {
  return foreground === 'passive' || foreground === 'picker' || foreground === 'search' || foreground === 'question';
}

/** Ink may rebind a listener during the same synchronous input dispatch. */
export function consumePanelInput(consumed?: { current: boolean }) {
  if (!consumed) return;
  consumed.current = true;
  queueMicrotask(() => { consumed.current = false; });
}
