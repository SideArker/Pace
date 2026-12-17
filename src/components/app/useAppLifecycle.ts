import { useStdout } from "ink";
import { supportsAnimation } from "../../shared/colors.js";
import { useEffect } from "react";
import { PaceStore, newSession } from "../../core/sessions.js";
import { configuredSkills } from "../../core/system/skills.js";
import { newerPaceVersion } from "../../core/routing/pricing.js";
import { latestNpmVersion } from "../../core/npm-version.js";
import { loadResumeChoices } from "../resume-choices.js";
import { useUsage } from "./useUsage.js";
import { project, installedVersion, vex } from "./runtime.js";
import type { AppState } from "./useAppState.js";
import type { createTranscriptActions } from "./transcript-actions.js";
import type { usePromptQueue } from "./usePromptQueue.js";

export function useAppLifecycle({ state, transcript, queue }: {
  state: AppState;
  transcript: ReturnType<typeof createTranscriptActions>;
  queue: ReturnType<typeof usePromptQueue>;
}) {
  const { runningIds, shellJobs, processes, lines, setTick, remoteHost, pendingApprovals,
    pendingQuestions, jobs, titleAborts, shells, setVexState, setConfig, latestConfig, setSkills,
    sessionRecords, thisPaceIds, activeSessionId, sessionLines, hydratedTranscripts, preSessionLines, setSession,
    setOpenSessions, setMissingProjectPaths, setStatus } = state;
  const { stdout } = useStdout();
  const animate = supportsAnimation(stdout, process.env, state.config?.colorScheme);
  const activeThinking = lines.some(line => line.activity?.category === "thinking" && !line.activity.completed);
  const waitingForCodex = state.questionAnsweredAt.current.size > 0;
  const { add } = transcript;
  const { promptQueue } = queue;
  useEffect(() => {
    let active = true;
    void latestNpmVersion(fetch, installedVersion.includes("-") ? "dev" : "latest").then(latest => {
      if (active && latest && newerPaceVersion(installedVersion, latest))
        add("meta", `Pace ${latest} is available on npm. Run npm install -g @sidearker/pace to update.`);
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!runningIds.length && !shellJobs && !processes.length && !activeThinking) return;
    if (!animate && !shellJobs && !processes.length && !activeThinking && !waitingForCodex) return;
    const timer = setInterval(() => setTick((value) => value + 1), activeThinking ? 100 : animate && !waitingForCodex ? 40 : 1000);
    return () => clearInterval(timer);
  }, [runningIds.length, shellJobs, processes.length, animate, activeThinking, waitingForCodex]);
  useEffect(
    () => () => {
      void remoteHost.current?.close();
      for (const pending of pendingApprovals.current.values()) pending.respond("decline");
      for (const pending of pendingQuestions.current.values()) pending.respond({});
      for (const job of jobs.current.values()) {
        job.controller.abort();
      }
      for (const controller of titleAborts.current.values()) controller.abort();
      for (const child of shells.current) child.kill();
    },
    [],
  );
  useEffect(() => {
    void vex
      .start()
      .then(() => setVexState("connected"))
      .catch((error) => {
        setVexState("failed");
        add(
          "error",
          `Vex MCP connection failed: ${String(error)}. Auto routing is unavailable; manual turns remain available.`,
        );
      });
    return () => {
      void vex.close();
    };
  }, []);
  const { usageProviders, usageWarning, refreshUsage } = useUsage(state.session?.projectPath);
  useEffect(() => {
    if (typeof performance === "undefined") return;
    const clear = () => {
      try {
        if (typeof performance.clearMeasures === "function") performance.clearMeasures();
        if (typeof performance.clearMarks === "function") performance.clearMarks();
      } catch {
        // no-op
      }
    };
    clear();
    const timer = setInterval(clear, 10_000);
    return () => {
      clearInterval(timer);
      clear();
    };
  }, []);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const notices: string[] = [];
      const localStore = new PaceStore(undefined, (message) =>
        notices.push(message),
      );
      const loaded = await localStore.loadConfig();
      if (!active) return;
      setConfig(loaded);
      latestConfig.current = loaded;
      try { setSkills(await configuredSkills(loaded)); }
      catch (error) { add("error", `Could not discover skills: ${String(error)}`); }
      const fresh = newSession(project, loaded.routingMode, undefined, loaded.autoLaunchSkills);
      sessionRecords.current.set(fresh.id, fresh);
      thisPaceIds.current.add(fresh.id);
      activeSessionId.current = fresh.id;
      sessionLines.current.set(fresh.id, preSessionLines.current);
      hydratedTranscripts.current.add(fresh.id);
      setSession(fresh);
      const loadedChoices = await loadResumeChoices(localStore, [fresh], []);
      const historyKeys: string[] = [];
      for (const saved of loadedChoices.sessions) {
        promptQueue.current.restore(saved.id, saved.queuedPrompts ?? []);
        for (const turn of saved.turns) {
          historyKeys.push(`${saved.id}:turn:${turn.at}`);
          for (const attemptId of turn.attemptIds ?? []) historyKeys.push(`${saved.id}:attempt:${attemptId}`);
        }
        for (const attempt of saved.attempts ?? []) historyKeys.push(`${saved.id}:attempt:${attempt.id}`);
      }
      state.completionNotifier.current.seedKeys(historyKeys);
      setOpenSessions(loadedChoices.sessions);
      setMissingProjectPaths(loadedChoices.missingProjectPaths);
      const waiting = loadedChoices.sessions.filter(item => item.deferredTurn);
      if (waiting.length) add("info", `${waiting.length} saved conversation${waiting.length === 1 ? "" : "s"} waiting for automatic retry. Pace will resume pending requests when ready.`);
      for (const notice of notices) add("error", notice);
      setStatus("Ready");
    };
    void load().catch((error) => {
      add(
        "error",
        `Could not load Pace configuration or sessions: ${String(error)}`,
      );
      setStatus("Storage unavailable; fix configuration and restart Pace");
    });
    return () => {
      active = false;
    };
  }, []);

  return { usageProviders, usageWarning, refreshUsage };
}
