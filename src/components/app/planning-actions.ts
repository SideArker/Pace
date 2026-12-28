import type { Dispatch, SetStateAction, RefObject } from "react";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Config, Session } from "../../shared/types.js";
import { newSession, type PaceStore } from "../../core/sessions.js";
import { artifactDirectory, artifactLabel, artifactPath, inspectArtifactSync, resolveArtifactId, savePlanArtifact } from "../../core/system/artifacts.js";
import { isExplicitPlanReference, preparePlanExecution, operation } from "../../core/operations.js";
import { tryReadPlanFile, verifyPlanPrompt } from "../../core/orchestrator-helpers.js";
import type { PromptQueue } from "../../core/prompt-queue.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import type { createTurnRunner, TurnJob } from "../turn-runner.js";
import type { Line } from "../Transcript.js";
import type { AddLineOptions } from "./transcript-actions.js";

type Setter<T> = Dispatch<SetStateAction<T>>;
type PlanningOptions = {
  session: Session | undefined;
  config: Config | undefined;
  store: PaceStore;
  project: string;
  thisPaceIds: RefObject<Set<string>>;
  switchingSession: RefObject<boolean>;
  activeSessionId: RefObject<string | undefined>;
  sessionDrafts: RefObject<Map<string, string>>;
  sessionLines: RefObject<Map<string, Line[]>>;
  runTurnRef: RefObject<ReturnType<typeof createTurnRunner> | undefined>;
  jobs: RefObject<Map<string, TurnJob>>;
  promptQueue: RefObject<PromptQueue>;
  onClear: () => void;
  rememberSession: (session: Session) => void;
  showFreshSession: (session: Session, status: string) => void;
  add: (role: Line["role"], text: string, options?: AddLineOptions) => void;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
  setSession: Setter<Session | undefined>;
  setLines: Setter<Line[]>;
  setQueueVersion: Setter<number>;
};

export function createPlanningActions({
  session, config, store, project, thisPaceIds, switchingSession, activeSessionId, sessionDrafts, sessionLines, runTurnRef, jobs, promptQueue, onClear, rememberSession, showFreshSession, add, notify, setSession, setLines, setQueueVersion
}: PlanningOptions) {
  const showModeNotice = (severity: TransientNotice["severity"], text: string) => {
    if (notify) notify(severity, text, session?.id);
    else add("info", text);
  };
  const startOrTogglePlanning = async (promptText?: string) => {
    if (!session) return;
    const planFile = promptText ? tryReadPlanFile(promptText.replace(/^load\s+/i, ""), session.projectPath) : undefined;
    const loadedPlan = planFile?.content;
    const planPath = planFile?.path;
    const planTitle = planPath ? `Plan: ${basename(planPath)}` : undefined;

    if (session.kind === "planning" && !promptText) {
      const updated: Session = {
        ...session,
        kind: undefined,
        threadId: undefined,
        threadTurnCount: undefined,
        autoLaunchThreadId: undefined,
        activeTask: session.activeTask?.workflow ? {
          ...session.activeTask,
          workflow: {
            ...session.activeTask.workflow,
            generation: session.activeTask.workflow.generation + 1,
            shape: "single",
            stage: "final",
            status: "pending",
            mainRoute: undefined,
            mainThreadId: undefined,
            scoutHandoff: undefined,
          },
        } : session.activeTask,
      };
      try {
        await store.saveChanges(updated);
        setSession(updated);
        rememberSession(updated);
        showModeNotice("info", "◈ Planning mode disabled. The next turn can work in the project workspace.");
      } catch (error) {
        add("error", `Could not update session mode: ${String(error)}`);
      }
      return;
    }

    if (!promptText || (!session.turns.length && !session.title)) {
      const updated: Session = {
        ...session,
        kind: "planning",
        threadId: undefined,
        threadTurnCount: undefined,
        autoLaunchThreadId: undefined,
        activeTask: session.activeTask?.workflow ? {
          ...session.activeTask,
          workflow: {
            ...session.activeTask.workflow,
            generation: session.activeTask.workflow.generation + 1,
            shape: "plan",
            stage: "plan",
            status: "pending",
            mainRoute: undefined,
            mainThreadId: undefined,
            scoutHandoff: undefined,
          },
        } : session.activeTask,
        ...(loadedPlan ? { plan: loadedPlan, title: planTitle } : {}),
      };
      try {
        if (loadedPlan) updated.planArtifact = await savePlanArtifact(artifactDirectory(store, updated), updated.id, "imported plan", loadedPlan, updated.planArtifact);
        await store.saveChanges(updated);
        setSession(updated);
        rememberSession(updated);
        if (loadedPlan && planPath) {
          add("info", `◈ Loaded plan from ${basename(planPath)} (${loadedPlan.split("\n").length} lines). Project files remain read-only; use /verify or /execute.`);
          add("artifact", artifactLabel(store, updated, updated.planArtifact!), { artifact: inspectArtifactSync(store, updated, updated.planArtifact!) });
        } else {
          showModeNotice("info", "◈ Planning mode active (purple plan). Explore and draft a plan in conversation artifacts.");
          if (promptText && config) void runTurnRef.current?.(promptText, updated, config);
        }
      } catch (error) {
        add("error", `Could not update session mode: ${String(error)}`);
      }
      return;
    }
    const fresh = newSession(project, session.routingMode, "planning", config?.autoLaunchSkills);
    if (loadedPlan) {
      fresh.plan = loadedPlan;
      if (planTitle) fresh.title = planTitle;
    }
    thisPaceIds.current.add(fresh.id);
    switchingSession.current = true;
    const previousId = activeSessionId.current;
    if (previousId) {
      sessionDrafts.current.set(previousId, "");
      session.updatedAt = new Date().toISOString();
      void store.saveChanges(session).catch(() => {});
    }
    activeSessionId.current = fresh.id;
    try {
      if (loadedPlan) fresh.planArtifact = await savePlanArtifact(artifactDirectory(store, fresh), fresh.id, "imported plan", loadedPlan);
      await store.saveChanges(fresh);
      onClear();
      showFreshSession(fresh, "Ready");
      if (loadedPlan && planPath) {
        add("info", `◈ Started planning session with ${basename(planPath)} (${loadedPlan.split("\n").length} lines). Plan artifacts are writable; use /verify or /execute.`);
        add("artifact", artifactLabel(store, fresh, fresh.planArtifact!), { artifact: inspectArtifactSync(store, fresh, fresh.planArtifact!) });
      } else {
        add("info", "◈ Started fresh planning session (purple plan). Explore and draft a plan in conversation artifacts.");
        if (promptText && config) void runTurnRef.current?.(promptText, fresh, config);
      }
    } catch (error) {
      activeSessionId.current = previousId;
      if (previousId) setLines([...(sessionLines.current.get(previousId) ?? [])]);
      add("error", `Could not create planning conversation: ${String(error)}`);
    } finally {
      switchingSession.current = false;
    }
  };
  const handleExecutePlan = async (arg?: string, options?: { explicitTarget?: boolean; expectedSessionId?: string }) => {
    if (!session || !config) return;
    const targetSession = session;
    const expectedSessionId = options?.expectedSessionId ?? targetSession.id;
    if (activeSessionId.current && activeSessionId.current !== expectedSessionId) return;
    let execution: Awaited<ReturnType<typeof preparePlanExecution>>;
    try { execution = await preparePlanExecution(store, targetSession, config, arg, undefined, { explicitTarget: options?.explicitTarget }); }
    catch (error) {
      if (!activeSessionId.current || activeSessionId.current === expectedSessionId) {
        add("error", `Could not dispatch plan: ${String(error)}`);
      }
      return;
    }
    if ((activeSessionId.current && activeSessionId.current !== expectedSessionId) || switchingSession.current) {
      if (notify) notify("info", "Conversation changed before plan execution started; current conversation unchanged.");
      return;
    }
    const fresh = execution.session;
    add("info", "◈ Dispatching latest saved plan to a fresh execution session via Vex...");
    thisPaceIds.current.add(fresh.id);
    switchingSession.current = true;
    const previousId = activeSessionId.current;
    if (previousId) {
      sessionDrafts.current.set(previousId, "");
      targetSession.updatedAt = new Date().toISOString();
      void store.saveChanges(targetSession).catch(() => {});
    }
    activeSessionId.current = fresh.id;
    try {
      await store.saveChanges(fresh);
      if (activeSessionId.current !== fresh.id) return;
      onClear();
      showFreshSession(fresh, "Starting…");
      void runTurnRef.current?.(execution.prompt, fresh, config, "execute_plan", "Executing saved plan in a fresh agent session.");
    } catch (error) {
      if (activeSessionId.current === fresh.id) {
        activeSessionId.current = previousId;
        if (previousId) setLines([...(sessionLines.current.get(previousId) ?? [])]);
        add("error", `Could not dispatch plan: ${String(error)}`);
      }
    } finally {
      switchingSession.current = false;
    }
  };
  const handleVerifyPlan = async (args?: string, options?: { explicitTarget?: boolean; expectedSessionId?: string }) => {
    if (!session) return;
    const targetSession = session;
    const expectedSessionId = options?.expectedSessionId ?? targetSession.id;
    if (activeSessionId.current && activeSessionId.current !== expectedSessionId) return;
    const trimmed = args?.trim() ?? "";
    const firstSpace = trimmed.search(/\s/);
    const firstToken = firstSpace < 0 ? trimmed : trimmed.slice(0, firstSpace);
    let planFile: { path: string; content: string } | undefined;
    let reviewPrompt: string | undefined;
    if (firstToken && /^a-/i.test(firstToken)) {
      try {
        const resolvedPath = await resolveArtifactId(store, targetSession, firstToken);
        const content = await readFile(resolvedPath, "utf8");
        if (activeSessionId.current && activeSessionId.current !== expectedSessionId) return;
        planFile = { path: resolvedPath, content };
        reviewPrompt = trimmed.slice(firstSpace < 0 ? trimmed.length : firstSpace).trim() || undefined;
      } catch (error) {
        if (!activeSessionId.current || activeSessionId.current === expectedSessionId) {
          add("error", `Selected plan artifact not found or unreadable: ${String(error)}`);
        }
        return;
      }
    } else {
      const wholeFile = trimmed ? tryReadPlanFile(trimmed, targetSession.projectPath) : undefined;
      planFile = wholeFile ?? (firstToken ? tryReadPlanFile(firstToken, targetSession.projectPath) : undefined);
      reviewPrompt = wholeFile
        ? undefined
        : trimmed && planFile
          ? trimmed.slice(firstSpace).trim() || undefined
          : trimmed || undefined;
      if (!planFile && (options?.explicitTarget || (firstToken && isExplicitPlanReference(firstToken)))) {
        add("error", `Selected plan artifact not found or unreadable: ${firstToken || trimmed}`);
        return;
      }
    }
    if (activeSessionId.current && activeSessionId.current !== expectedSessionId) return;
    const targetPlan = planFile?.content ?? (options?.explicitTarget ? undefined : (targetSession.planArtifact
      ? tryReadPlanFile(artifactPath(store, targetSession, targetSession.planArtifact), targetSession.projectPath)?.content
      : targetSession.plan));
    if (!targetPlan) {
      add("error", options?.explicitTarget
        ? "Selected plan artifact is empty or no longer available."
        : "No plan found to verify. Use /verify [file] [prompt], or create a plan with /plan.");
      return;
    }
    if (planFile) {
      add("info", `◈ Loaded plan from ${basename(planFile.path)} for verification.`);
    }
    const goal = targetSession.turns[0]?.prompt;
    targetSession.planRoute ??= { ...targetSession.route };
    add("info", "◈ Verifying plan in read-only mode with a fresh agent. Use /verify <focus> to guide review...");
    if (config) void runTurnRef.current?.(verifyPlanPrompt(targetPlan, goal, reviewPrompt), targetSession, config, "verify_plan");
  };
  const applyVerification = () => {
    if (!session || !config || jobs.current.has(session.id)) return;
    const report = session.turns.at(-1);
    if (!report || report.intent !== "verify_plan" || report.failed) return;
    const prompt = `Apply the following accepted verification findings to the existing implementation plan. Inspect the saved plan and repository. Revise the saved plan artifact in place. Preserve correct content and incorporate only concrete findings below. Do not implement code.\n\nVerification findings:\n${report.result}`;
    add("info", "◈ Sending verification findings to planner for plan revision...");
    void runTurnRef.current?.(prompt, session, config, "revise_plan", "Applying verification findings to the saved plan with the planner.");
  };
  const continueVerifier = (message: string) => {
    if (!session || !config || !session.verifierThreadId || !message.trim()) return;
    const item = { ...operation(message, session.id, session.activeTask?.id), intent: "continue_verify" as const, role: "verifier" as const };
    if (jobs.current.has(session.id)) {
      promptQueue.current.add(session.id, item); setQueueVersion(value => value + 1); return;
    }
    void runTurnRef.current?.(message, session, config, "continue_verify", undefined, false, item);
  };
  return { startOrTogglePlanning, handleExecutePlan, handleVerifyPlan, applyVerification, continueVerifier };
}
