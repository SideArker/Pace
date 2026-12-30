import { COLOR_SCHEMES, type ColorScheme } from "../../shared/colors.js";
import { formatAttachmentSummary, imageToken, samePromptRequest } from "../../shared/attachments.js";
import type { ApprovalMode, DockMode, UiMode, UsageDisplayConfig } from "../../shared/types.js";
import { selectUsageBars, sessionUsageRoute, type AgentUsage } from "../../integrations/usage.js";
import { retryableTurn } from "../../core/sessions.js";
import { isDebugBuild } from "../../core/build-mode.js";
import { retiredOperation, operation } from "../../core/operations.js";
import { enabledSkills, skillCommand, skillOption, skillRequest } from "../../core/system/skills.js";
import { oneOffShellCommand } from "../shell-runner.js";
import { queuedOperationBlockReason, steerQueuedPrompt } from "../queue-steering.js";
import { SETTINGS_CATEGORIES, type SettingsCategoryId } from "../SettingsManager.js";
import { canRunWhileBusy, commands, isRegisteredCommand, normalizeNewCommand } from "./commands.js";
import { infoCommands, showCommandInfo } from "./info-commands.js";
import { configureRouting } from "./routing-commands.js";
import { configureCommand } from "./configuration-commands.js";
import { store } from "./runtime.js";
import type { useModelRouting } from "./useModelRouting.js";
import type { createCommandCompletion } from "./command-completion.js";
import type { useSessionActions } from "./useSessionActions.js";
import type { createPlanningActions } from "./planning-actions.js";
import type { createExecutionActions } from "./execution-actions.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";

export function createSubmit({ state, transcript, queue, routing, completion, sessions, planning, execution, openPlanReader, exit, onClear, saveTheme, saveUsageDisplay, refreshUsage, usageProviders }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
  routing: ReturnType<typeof useModelRouting>;
  completion: ReturnType<typeof createCommandCompletion>;
  sessions: ReturnType<typeof useSessionActions>;
  planning: ReturnType<typeof createPlanningActions>;
  execution: ReturnType<typeof createExecutionActions>;
  openPlanReader: (path?: string) => void;
  exit: () => void;
  onClear: () => void;
  saveTheme: (scheme: ColorScheme) => Promise<void>;
  saveUsageDisplay: (display: UsageDisplayConfig) => Promise<void>;
  refreshUsage: () => void;
  usageProviders?: AgentUsage[];
}) {
  const { historyBusy, switchingSession, session, config, setDraft, shellMode, setHistory,
    setShellMode, jobs, setQueueVersion, skills, setSelection, runTurnRef, setMcpOpen, setAgentsOpen,
    setApprovalMenu, setApprovalMenuStep, setConfig, latestConfig, setConvoMenu, vexState,
    setQueueMenu, activeSessionId, notify, editingQueueItem, setEditingQueueItem,
    draftAttachments, draftAttachmentsRef, setDraftAttachments, sessionAttachments, setAttachmentsFocused, draftVersion } = state;
  const { add, addFor } = transcript;
  const { promptQueue } = queue;
  const { enabledModels, availableWorkflows, saveRouting, saveWorkflow,
    setWorkflowOnly, setManualWizard, setManualMenu, setMenuIndex, setModelMenu, refreshModelCatalog } = routing;
  const { registeredCommands, nativeCommands = [], changeAutoLaunch } = completion;
  const { startNewConversation, cancelRetry } = sessions;
  const { continueVerifier, startOrTogglePlanning, handleExecutePlan, handleVerifyPlan } = planning;
  const { runTurn, shell, compact } = execution;
  const { setSkills } = state;
  const commitQueueEdit = (raw: string): boolean => {
    if (!session || !editingQueueItem || editingQueueItem.sessionId !== session.id) return false;
    const text = shellMode ? raw.trim() : normalizeNewCommand(raw);
    const restoreOriginalDraft = () => {
      const restored = editingQueueItem.originalAttachments?.map(att => ({ ...att })) ?? [];
      setDraft(editingQueueItem.originalDraft);
      if (draftAttachmentsRef) draftAttachmentsRef.current = restored;
      setDraftAttachments?.(restored);
      if (sessionAttachments) {
        if (restored.length) sessionAttachments.current.set(session.id, restored);
        else sessionAttachments.current.delete(session.id);
      }
      setAttachmentsFocused?.(false);
      if (draftVersion) draftVersion.current += 1;
    };
    const currentAttachments = draftAttachmentsRef?.current ?? draftAttachments ?? [];
    if (!text && (shellMode || !currentAttachments.length)) {
      restoreOriginalDraft();
      setEditingQueueItem(undefined);
      notify("info", "Cancelled queued edit; original item preserved.", session.id);
      return true;
    }
    const ops = promptQueue.current.operations(session.id);
    const idx = ops.findIndex(op => op.id === editingQueueItem.operationId);
    const targetOp = idx >= 0 ? ops[idx] : undefined;
    const blockedReason = targetOp
      ? queuedOperationBlockReason(targetOp, session, jobs.current.get(session.id))
      : "Original queued operation already started or was removed.";
    setEditingQueueItem(undefined);
    if (draftVersion) draftVersion.current += 1;
    if (blockedReason || !targetOp || idx < 0) {
      setDraft(raw);
      notify("info", `${blockedReason} Your edited draft${currentAttachments.length ? " and attachments were" : " was"} kept in the composer; press Enter to send as a new prompt.`, session.id);
      return true;
    }
    const updatedAttachments = currentAttachments
      .filter(att => {
        const tok = imageToken(att.number);
        return !targetOp.text.includes(tok) || text.includes(tok);
      })
      .map(att => ({ ...att }));
    promptQueue.current.editById(session.id, targetOp.id, text, updatedAttachments);
    setQueueVersion(value => value + 1);
    restoreOriginalDraft();
    notify("success", `Updated queued prompt #${idx + 1} in place.`, session.id);
    return true;
  };
  const submit = async (raw: string, options?: { steer?: boolean }) => {
    if (historyBusy.current) { notify("info", "Wait for file history to finish saving.", session?.id); return; }
    if (switchingSession.current) return;
    if (!session || !config) return;
    if (commitQueueEdit(raw)) return;
    if (!shellMode && !raw.trimStart().startsWith("/") && routing.pendingRoutePreview?.sessionId === session.id) {
      notify("info", "Model selection is still saving. Wait for it to finish before sending this prompt.", session.id);
      return;
    }
    const directVerifier = !shellMode && /^v\s+([\s\S]+)$/i.exec(raw.trim());
    if (directVerifier && session.verifierThreadId) {
      continueVerifier(directVerifier[1]!);
      setDraft("");
      return;
    }
    const activeAttachments = draftAttachmentsRef?.current ?? draftAttachments ?? [];
    const text = shellMode ? raw.trim() : normalizeNewCommand(raw);
    if (!text && (shellMode || !activeAttachments.length)) return;
    if (raw.trim() || (!shellMode && activeAttachments.length)) {
      setHistory(old => [...old.slice(-99), {
        text: raw,
        ...(!shellMode && activeAttachments.length ? { attachments: activeAttachments.map(item => ({ ...item })) } : {}),
      }]);
    }
    if (text === "!") {
      setShellMode((value) => !value);
      setDraft("");
      notify(
        "info",
        shellMode
          ? "Bash mode off."
          : "Bash mode on. Output streams below each command. Ctrl+C stops running Bash commands; type ! to return to Pace.",
        session.id,
      );
      return;
    }
    if (shellMode) {
      setDraft("");
      shell(text);
      return;
    }
    const shellCommand = oneOffShellCommand(text);
    if (shellCommand !== undefined) {
      setDraft("");
      shell(shellCommand);
      return;
    }
    if (!isDebugBuild && /^\/feedback(?:\s|$)/.test(text)) {
      setDraft("");
      add("error", `${text.split(/\s/)[0]} is available only in a debug build of Pace.`);
      return;
    }
    if (/^\/memory(?:\s|$)/.test(text)) { setDraft(''); if (text !== '/memory') add('error', 'Type /memory without arguments.'); else state.setMemoryOpen(true); return; }
    if (/^\/rules(?:\s|$)/.test(text)) { setDraft(''); if (text !== '/rules') add('error', 'Type /rules without arguments.'); else if (session?.route.agent !== 'codex') notify('info', 'AGY manages its own rules and customizations; the Pace rules editor currently supports Codex.', session.id); else state.setRulesOpen(true); return; }
    const retired = retiredOperation(text);
    if (retired) { setDraft(""); add("error", retired); return; }
    const commandOperation = operation(text, session.id, session.activeTask?.id, !shellMode && activeAttachments.length ? activeAttachments : undefined);
    const submitAttachments = commandOperation.attachments;
    const isOrdinaryPrompt = !shellMode && !(text.startsWith("/") && isRegisteredCommand(text, registeredCommands) && !nativeCommands.includes(text.split(/\s+/)[0]!));
    if (submitAttachments?.length && isOrdinaryPrompt && session.route.backend === "acp") {
      const setup = routing.agentSetups.find(item => item.agent === session.route.agent);
      const imageCap = setup?.capabilities?.images?.status;
      if (imageCap === "unavailable") {
        notify("error", `${session.route.agent} does not support image input. Remove image attachments (Alt+I) or switch to an image-capable agent.`, session.id);
        return;
      }
    }
    const clearDraftAttachments = () => {
      if (draftVersion) draftVersion.current += 1;
      if ((draftAttachmentsRef?.current ?? draftAttachments ?? []).length) {
        if (draftAttachmentsRef) draftAttachmentsRef.current = [];
        setDraftAttachments?.([]);
        sessionAttachments?.current.delete(session.id);
        setAttachmentsFocused?.(false);
      }
    };
    const queuedCommand = /^\/(verify|execute)(?:\s+([\s\S]*))?$/.exec(text);
    if (queuedCommand) {
      commandOperation.intent = queuedCommand[1] === "verify" ? "verify_plan" : "execute_plan";
      commandOperation.role = commandOperation.intent === "verify_plan" ? "verifier" : "main";

    }
    if ((jobs.current.has(session.id) || !!session.deferredTurn) && queuedCommand) {
      const position = promptQueue.current.add(session.id, commandOperation);
      setQueueVersion(value => value + 1); setDraft(""); clearDraftAttachments();
      notify("info", `Queued operation ${position}: ${text}`, session.id); return;
    }
    if (jobs.current.has(session.id) && !canRunWhileBusy(text)) {
      if (isRegisteredCommand(text, registeredCommands) && !nativeCommands.includes(text.split(/\s+/)[0]!) && !skillCommand(text, enabledSkills(skills, config))) {
        notify("info", "This conversation is working. Use /new or the conversation picker to switch conversations.", session.id);
        return;
      }
      const position = promptQueue.current.add(session.id, commandOperation);
      setQueueVersion(value => value + 1);
      setDraft("");
      clearDraftAttachments();
      if (options?.steer) {
        void steerQueuedPrompt(session.id, commandOperation.id, jobs.current, promptQueue.current).then(prompt => {
          addFor(session.id, "you", `Steering: ${prompt}`);
          setQueueVersion(value => value + 1);
          if (activeSessionId.current === session.id) setQueueMenu(false);
        }).catch(error => {
          addFor(session.id, "error", `Could not steer: ${error instanceof Error ? error.message : String(error)}`);
        });
        return;
      }
      const queuedSummary = formatAttachmentSummary(commandOperation.attachments);
      const queuedLabel = [text.replace(/\s+/g, " ").trim(), queuedSummary && !text.includes(queuedSummary) ? queuedSummary : ""].filter(Boolean).join(" ").slice(0, 100);
      notify("info", `Queued prompt ${position}: ${queuedLabel}`, session.id);
      return;
    }
    if (text.startsWith("/") && isRegisteredCommand(text, registeredCommands) && !nativeCommands.includes(text.split(/\s+/)[0]!)) {
      const [command, ...parts] = text.split(/\s+/);
      if (!commands.includes(command) && !skillCommand(text, enabledSkills(skills, config))) {
        add("error", `Unknown command ${command}. Type / to browse commands.`);
        return;
      }
      setDraft("");
      clearDraftAttachments();
      setSelection(0);
      if (command === "/clear" || command === "/new") {
        if (parts.length) {
          add("error", `Type ${command} without arguments.`);
          return;
        }
        await startNewConversation();
        return;
      }
      if (command === "/plan") {
        if (parts.length === 1 && /^(?:view|read)$/i.test(parts[0]!)) {
          openPlanReader();
          return;
        }
        const promptText = parts.join(" ").trim();
        await startOrTogglePlanning(promptText || undefined);
        return;
      }
      if (command === "/execute") {
        const extraPrompt = parts.join(" ").trim();
        await handleExecutePlan(extraPrompt || undefined);
        return;
      }
      if (command === "/verify") {
        const arg = text.replace(/^\/verify\s*/, "").trim();
        await handleVerifyPlan(arg || undefined);
        return;
      }
      if (command === "/exit") {
        exit();
        return;
      }
      if (command === "/feedback") {
        const comment = parts.join(" ").trim();
        try {
          const path = await store.saveFeedback(session, comment);
          add("info", `Feedback saved locally: ${path}`);
        } catch (error) {
          add("error", `Could not save feedback: ${String(error)}`);
        }
        return;
      }
      if (infoCommands.includes(command)) {
        await showCommandInfo(command, parts, { session, setMcpOpen, setAgentsOpen, refreshModelCatalog, add, notify });
        return;
      }
      if (command === "/auto" || command === "/workflow" || command === "/manual") {
        await configureRouting(command, parts, {
          config, session, enabledModels, availableWorkflows, saveRouting, saveWorkflow, setWorkflowOnly, setManualWizard, setManualMenu, setMenuIndex, add, notify,
        });
        return;
      }
      if (command === "/settings") {
        if (parts.length > 1) {
          add("error", `Use /settings [${SETTINGS_CATEGORIES.map(cat => cat.id).join("|")}].`);
          return;
        }
        if (parts.length === 1) {
          const requested = parts[0]!.toLowerCase();
          const match = SETTINGS_CATEGORIES.find(cat => cat.id === requested || cat.label.toLowerCase().startsWith(requested));
          if (!match) {
            add("error", `Unknown settings category '${parts[0]}'. Choose: ${SETTINGS_CATEGORIES.map(cat => cat.id).join(", ")}.`);
            return;
          }
          state.setSettingsCategory(match.id as SettingsCategoryId);
        } else {
          state.setSettingsCategory("appearance");
        }
        state.setSettingsOpen(true);
        onClear();
        return;
      }
      if (command === "/theme") {
        const scheme = parts[0] as ColorScheme | undefined;
        if (!scheme) { state.setThemeOpen(true); onClear(); return; }
        if (parts.length !== 1 || !COLOR_SCHEMES.includes(scheme)) { add("error", `Use /theme ${COLOR_SCHEMES.join(" | ")}.`); return; }
        try {
          await saveTheme(scheme);
          onClear();
          state.setTranscriptRevision(value => value + 1);
          notify("success", `Color scheme: ${scheme}.`, session.id);
        } catch (error) { add("error", `Could not save color scheme: ${String(error)}`); }
        return;
      }
      if (command === "/ui") {
        const arg = parts[0]?.toLowerCase() as UiMode | undefined;
        if (!arg) {
          const configured = config.uiMode ?? "fullscreen";
          notify("info", `UI mode: ${state.uiMode} (configured default: ${configured}). Use /ui fullscreen|inline.`, session.id);
          return;
        }
        if (parts.length !== 1 || (arg !== "fullscreen" && arg !== "inline")) {
          add("error", "Use /ui fullscreen | inline.");
          return;
        }
        try {
          const updated = { ...config, uiMode: arg };
          await store.saveConfig(updated);
          setConfig(updated);
          latestConfig.current = updated;
          notify("success", `UI mode saved: ${arg}. Applies on next interactive launch (--alt-screen / --no-alt-screen override per launch).`, session.id);
        } catch (error) { add("error", `Could not save UI mode: ${String(error)}`); }
        return;
      }
      if (command === "/dock") {
        const arg = parts[0]?.toLowerCase() as DockMode | undefined;
        if (!arg) {
          notify("info", `Dock layout: ${config.dockMode ?? "auto"}. Use /dock auto|right|bottom|hidden.`, session.id);
          return;
        }
        if (parts.length !== 1 || !["auto", "right", "bottom", "hidden"].includes(arg)) {
          add("error", "Use /dock auto | right | bottom | hidden.");
          return;
        }
        try {
          const updated = { ...config, dockMode: arg };
          await store.saveConfig(updated);
          setConfig(updated);
          latestConfig.current = updated;
          onClear();
          state.setTranscriptRevision(value => value + 1);
          notify("success", `Dock layout: ${arg}.`, session.id);
        } catch (error) { add("error", `Could not save dock layout: ${String(error)}`); }
        return;
      }
      if (command === "/usage") {
        const arg = parts[0]?.toLowerCase();
        if (!arg) {
          refreshUsage();
          setMenuIndex(0);
          state.setUsageMenu(true);
          return;
        }
        if (parts.length !== 1 || !["smart", "pinned", "off", "refresh"].includes(arg)) {
          add("error", "Use /usage [smart|pinned|off|refresh].");
          return;
        }
        if (arg === "refresh") {
          refreshUsage();
          notify("info", "Refreshing usage quotas…", session.id);
          return;
        }
        const current = config.usageDisplay;
        const pinned = current?.pinned?.length
          ? current.pinned
          : arg === "pinned"
            ? selectUsageBars(usageProviders, {
                display: { mode: "smart" },
                activeRoute: sessionUsageRoute(session),
              }).bars.map(bar => bar.key)
            : undefined;
        const next: UsageDisplayConfig = {
          mode: arg as UsageDisplayConfig["mode"],
          ...(pinned?.length ? { pinned } : {}),
        };
        try {
          await saveUsageDisplay(next);
          if (arg === "smart") notify("info", `Usage dock: smart (fits available space, follows active conversation + low quotas).`, session.id);
          else if (arg === "off") notify("info", "Usage dock hidden. Run /usage or /usage smart anytime.", session.id);
          else notify("success", `Usage dock: pinned (${pinned?.length ?? 0} bar${pinned?.length === 1 ? "" : "s"}). Run /usage to choose bars.`, session.id);
        } catch (error) { add("error", `Could not save usage display: ${String(error)}`); }
        return;
      }
      if (command === "/approval" && session.route.backend === "acp" && parts[0] !== "bash") {
        if (parts[0] === "status") {
          const setup = routing.agentSetups.find(item => item.agent === session.route.agent);
          const { confirmedAcpModeId, resolvePermissionStatus } = await import("../../integrations/acp-permissions.js");
          const observedModeId = confirmedAcpModeId(
            routing.sessionAgentState?.modes.currentModeId,
            routing.sessionAgentState?.modes.source,
            state.connectionBySession[session.id]?.state,
          );
          const status = resolvePermissionStatus(session.route, config.approvalMode ?? "request-approval", config.acpApprovalPolicy, setup?.modes ?? [], {
            observedModeId,
            turnActive: jobs.current.has(session.id),
            routingMode: session.routingMode,
          });
          add("info", [`Approval status: ${status.label}`, ...status.details].join("\n"));
          return;
        }
        if (jobs.current.has(session.id)) { add("error", "Wait for the active turn before changing its mode."); return; }
        if (parts[0]) {
          const setup = routing.agentSetups.find(item => item.agent === session.route.agent);
          if (!setup?.modes.some(item => item.id === parts[0]) || parts.length !== 1) { add("error", "Choose a native mode ID shown in /models Functions."); return; }
          await routing.saveNativeMode(parts[0]);
          notify("success", `${session.route.agent} mode: ${parts[0]}.`, session.id);
        } else { setApprovalMenuStep("scope"); setApprovalMenu(true); setMenuIndex(0); }
        return;
      }
      if (command === "/approval") {
        const approvalParts = parts[0] === "bash" ? parts.slice(1) : parts;
        const mode = approvalParts[0] as ApprovalMode | undefined;
        if (!mode) {
          setApprovalMenuStep("scope");
          setApprovalMenu(true);
          setMenuIndex(0);
          return;
        }
        if (approvalParts.length !== 1 || !["full-access", "request-approval", "limited"].includes(mode)) { add("error", "Use /approval full-access, /approval request-approval, or /approval limited."); return; }
        try {
          const updated = { ...config, approvalMode: mode };
          await store.saveConfig(updated);
          setConfig(updated);
          latestConfig.current = updated;
          notify("success", `Approval mode: ${mode}. Active turns keep their starting mode.`, session.id);
        } catch (error) { add("error", `Could not save approval mode: ${String(error)}`); }
        return;
      }
      if (command === "/compact") {
        if (parts.length) { add("error", "Type /compact without arguments."); return; }
        if (!session.threadId) { add("error", "This conversation has no agent session to compact."); return; }
        if (jobs.current.has(session.id)) { add("error", "Wait for this conversation to finish before compacting."); return; }
        compact();
        return;
      }
      if (command === "/models") {
        if (parts.length === 1 && parts[0]?.toLowerCase() === "manager") {
          state.setModelsOpen(true);
          onClear();
          return;
        }
        if (parts.length) {
          add("error", "Type /models to open the menu, or /models manager for the full view.");
          return;
        }
        setModelMenu("models");
        setMenuIndex(0);
        return;
      }
      if (command === "/skills") {
        await configureCommand(command, parts, { config, skills, store, setConfig, setSkills, changeAutoLaunch, add, notify, sessionId: session.id });
        return;
      }
      if (command === "/retry") {
        if (parts.length) { add("error", "Type /retry without arguments."); return; }
        const pending = session.deferredTurn;
        const failed = pending ? undefined : retryableTurn(session);
        if (!pending && !failed) { notify("info", "No failed request to retry.", session.id); return; }
        add("meta", "Retrying saved request. Existing file changes remain in place.");
        const retryOperation = pending?.operation ?? failed?.operation;
        const retryAttachments = pending?.attachments?.length
          ? pending.attachments
          : failed?.attachments?.length
            ? failed.attachments
            : retryOperation?.attachments;
        void runTurn(
          pending?.prompt ?? failed!.prompt,
          session,
          config,
          pending?.intent ?? failed?.intent,
          pending?.displayPrompt ?? failed?.displayPrompt,
          false,
          retryOperation,
          false,
          retryAttachments,
        );
        return;
      }
      if (command === "/cancelretry") {
        if (parts.length) { add("error", "Type /cancelretry without arguments."); return; }
        if (!session.deferredTurn) { notify("info", "No automatic retry is scheduled.", session.id); return; }
        await cancelRetry();
        return;
      }
      if (command === "/convo") {
        if (!session.turns.length) {
          notify("info", "No messages in conversation yet.", session.id);
          return;
        }
        setConvoMenu(true);
        setMenuIndex(session.turns.length - 1);
        return;
      }
      if (!skillCommand(text, enabledSkills(skills, config)) || commands.includes(command)) {
        add("error", `Unknown command ${command}. Type / to browse commands.`);
        return;
      }
    }
    const invokedSkill = skillCommand(text, enabledSkills(skills, config));
    const skillArgument = invokedSkill ? skillRequest(text, invokedSkill) : undefined;
    const localSkillCommand = invokedSkill && (!skillArgument || skillArgument === "off" || !!skillOption(invokedSkill, skillArgument));
    const stopCaveman = /^(?:stop caveman|normal mode)$/i.test(text) && session.activeSkills?.includes("caveman");
    if (session.deferredTurn && !localSkillCommand && !stopCaveman) {
      const deferredAttachments = session.deferredTurn.attachments ?? session.deferredTurn.operation?.attachments;
      if (samePromptRequest(
        { prompt: session.deferredTurn.prompt, intent: session.deferredTurn.intent, attachments: deferredAttachments },
        { prompt: text, intent: commandOperation.intent, attachments: submitAttachments },
      )) {
        add("info", "That request is already saved for automatic retry.");
        return;
      }
      setDraft("");
      clearDraftAttachments();
      setSelection(0);
      const position = promptQueue.current.add(session.id, commandOperation);
      setQueueVersion(value => value + 1);
      add("info", `Queued prompt ${position} until the automatic retry finishes.`);
      return;
    }
    if (vexState !== "connected" && session.routingMode === "auto" && !localSkillCommand && !stopCaveman) {
      add(
        "error",
        "Vex MCP is unavailable. Auto routing is blocked. Choose a model in /models for manual turns, or restart Pace after fixing Vex.",
      );
      return;
    }
    setDraft("");
    clearDraftAttachments();
    setSelection(0);
    void runTurn(text, session, config, undefined, undefined, false, undefined, false, submitAttachments);
  };

  const submitReviewComment = async (raw: string) => {
    if (!session || !config || switchingSession.current) throw new Error("No active conversation.");
    if (historyBusy.current) throw new Error("Wait for file history to finish saving.");
    const text = raw.trim();
    if (!text) return;
    if (jobs.current.has(session.id)) {
      const position = promptQueue.current.add(session.id, operation(text, session.id, session.activeTask?.id));
      const id = promptQueue.current.operations(session.id)[position - 1]!.id;
      setQueueVersion(value => value + 1);
      try {
        await state.queueSaves.current.get(session.id);
        const index = promptQueue.current.operations(session.id).findIndex(item => item.id === id);
        const prompt = await steerQueuedPrompt(session.id, index, jobs.current, promptQueue.current);
        addFor(session.id, "you", `Steering: ${prompt}`);
      } catch (error) {
        addFor(session.id, "error", `Could not steer: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally { setQueueVersion(value => value + 1); }
      return;
    }
    if (vexState !== "connected" && session.routingMode === "auto")
      throw new Error("Vex MCP is unavailable. Choose a model in /models for manual turns.");
    void runTurn(text, session, config);
  };

  return { submit, submitReviewComment };
}
