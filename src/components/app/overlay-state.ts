export type OverlayFlags = {
  helpOpen: boolean;
  contextOpen?: boolean;
  inlineDetailsOpen: boolean;
  settingsOpen: boolean;
  modelsOpen: boolean;
  themeOpen: boolean;
  agentsOpen: boolean;
  diffOpen: boolean;
  planReaderTarget?: unknown;
  previewAttachment?: unknown;
  mcpOpen: boolean;
  memoryOpen: boolean;
  rulesOpen: boolean;
  hasSession: boolean;
};

/** Single source of truth for whether a modal/manager overlay owns the screen. */
export function isAnyOverlayOpen(flags: OverlayFlags): boolean {
  return (
    flags.helpOpen ||
    Boolean(flags.contextOpen) ||
    flags.inlineDetailsOpen ||
    flags.settingsOpen ||
    flags.modelsOpen ||
    flags.themeOpen ||
    flags.agentsOpen ||
    flags.diffOpen ||
    Boolean(flags.planReaderTarget) ||
    Boolean(flags.previewAttachment) ||
    flags.mcpOpen ||
    flags.memoryOpen ||
    flags.rulesOpen
  );
}

/** Single source of truth for whether the active view replaces the chat frame. */
export function isFullscreenManagerActive(flags: OverlayFlags, tooSmall = false): boolean {
  return (
    tooSmall ||
    flags.helpOpen ||
    flags.inlineDetailsOpen ||
    flags.settingsOpen ||
    flags.modelsOpen ||
    flags.themeOpen ||
    flags.agentsOpen ||
    (flags.hasSession && (
      flags.diffOpen ||
      Boolean(flags.planReaderTarget) ||
      Boolean(flags.previewAttachment) ||
      flags.mcpOpen ||
      flags.memoryOpen ||
      flags.rulesOpen
    ))
  );
}
