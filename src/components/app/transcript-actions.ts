import { publicText } from "../../core/public-transcript.js";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Progress } from "../../core/agent.js";
import type { NoticeDurability, Session, SystemNoticeIntent } from "../../shared/types.js";
import type { PaceStore } from "../../core/sessions.js";
import { artifactLabel } from "../../core/system/artifacts.js";
import { linesFromSession } from "../session-transcript.js";
import { formatCommandActivity } from "../shell-runner.js";
import { updateProcesses, type RunningProcess } from "../../ui/features/live-tasks.js";
import { settleTurnActivities, type Line } from "../Transcript.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";

export type AddLineOptions = Pick<Line, "sourceId" | "streaming" | "content" | "detail"> & {
  durability?: NoticeDurability;
  intent?: SystemNoticeIntent;
  noticeType?: "routing";
  dedupeKey?: string;
};

type TranscriptOptions = {
  store: PaceStore;
  nextId: RefObject<number>;
  activeSessionId: RefObject<string | undefined>;
  sessionLines: RefObject<Map<string, Line[]>>;
  hydratedTranscripts?: RefObject<Set<string>>;
  systemDedupeKeys?: RefObject<Map<string, Set<string>>>;
  preSessionLines: RefObject<Line[]>;
  lastReasoningTokens: RefObject<Map<string, number>>;
  setLines: Dispatch<SetStateAction<Line[]>>;
  setProcesses: Dispatch<SetStateAction<RunningProcess[]>>;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
};

export function createTranscriptActions({
  store, nextId, activeSessionId, sessionLines, hydratedTranscripts, systemDedupeKeys, preSessionLines, lastReasoningTokens, setLines, setProcesses, notify,
}: TranscriptOptions) {
  const hydrated = hydratedTranscripts?.current ?? new Set<string>();
  const addFor = (sessionId: string, role: Line["role"], text: string, options?: AddLineOptions) => {
    text = publicText({ id: sessionId }, text);
    if (role === "system" && options?.durability === "transient") {
      notify?.("info", text, sessionId);
      return;
    }
    if (role === "system" && options?.dedupeKey) {
      let seen = systemDedupeKeys?.current.get(sessionId);
      if (!seen) {
        seen = new Set<string>();
        systemDedupeKeys?.current.set(sessionId, seen);
      }
      if (seen.has(options.dedupeKey)) return;
      seen.add(options.dedupeKey);
    }
    const old = sessionLines.current.get(sessionId) ?? [];
    const index = options?.sourceId ? old.findIndex(line => line.sourceId === options.sourceId) : -1;
    const noticeProps = options?.dedupeKey ? { noticeKey: options.dedupeKey } : {};
    const prevRole = old.at(-1)?.role;
    const spaceBefore =
      (role === "you" && old.length > 0) ||
      ((role === "codex" || role === "error") && (prevRole === "you" || prevRole === "activity" || prevRole === "system"));
    const updated: Line[] = index >= 0 ? old.map((line, at) => at === index ? { ...line, text, ...options, ...noticeProps } : line) : [...old, {
      id: nextId.current++, role, text,
      spaceBefore,
      ...options,
      ...noticeProps,
    }];
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) setLines(updated);
  };
  const add = (role: Line["role"], text: string) => {
    if (activeSessionId.current) addFor(activeSessionId.current, role, text);
    else {
      const old = preSessionLines.current;
      const updated: Line[] = [...old, { id: nextId.current++, role, text, spaceBefore: role === "you" && old.length > 0 }];
      preSessionLines.current = updated;
      setLines(updated);
    }
  };
  const activityFor = (sessionId: string, event: Extract<Progress, { kind: "activity" }>) => {
    const old = sessionLines.current.get(sessionId) ?? [];
    const sourceId = event.id;
    const previous = old.find(line => line.sourceId === sourceId);
    const startedAt = previous?.activity?.startedAt ?? Date.now();
    const display = event.category === "command" && !event.toolKind && event.owner !== "pace_shell" ? formatCommandActivity(event.title, event.detail) : { title: event.title, detail: event.detail };
    if (event.category === "command") setProcesses(old => updateProcesses(old, sessionId, event, Date.now()));
    const update = { text: display.title, activity: {
      data: event.data, category: event.category, toolKind: event.toolKind, detail: display.detail, completed: event.completed,
      outcome: event.outcome ?? (event.completed && /^(?:Failed|Failed to edit):?\b/.test(event.title) ? "failure" : undefined),
      startedAt, durationMs: event.completed ? Date.now() - startedAt : undefined,
      tokens: previous?.activity?.tokens,
    } };
    const index = old.findIndex(line => line.sourceId === sourceId);
    const updated: Line[] = index < 0
      ? [...old, { id: nextId.current++, role: "activity", sourceId, spaceBefore: old.at(-1)?.role === "you", ...update }]
      : old.map((line, at) => at === index ? { ...line, ...update } : line);
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) setLines(updated);
  };
  const activity = (event: Extract<Progress, { kind: "activity" }>) => {
    if (activeSessionId.current) activityFor(activeSessionId.current, event);
  };
  const recordThoughtUsage = (sessionId: string, turnId: number, total: number) => {
    const previous = lastReasoningTokens.current.get(sessionId) ?? 0;
    lastReasoningTokens.current.set(sessionId, total);
    const delta = total >= previous ? total - previous : total;
    if (delta < 0) return;
    const old = sessionLines.current.get(sessionId) ?? [];
    let index = old.length - 1;
    while (index >= 0 && !(old[index]?.activity?.category === "thinking" && old[index]?.sourceId?.startsWith(`turn-${turnId}-`))) index--;
    if (index < 0) return;
    const updated = old.map((line, at) => at === index ? {
      ...line, activity: { ...line.activity!, tokens: (line.activity?.tokens ?? 0) + delta },
    } : line);
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) setLines(updated);
  };
  const finishTurnActivities = (sessionId: string, turnId: number) => {
    const old = sessionLines.current.get(sessionId) ?? [];
    const updated = settleTurnActivities(old, turnId);
    if (updated.every((line, index) => line === old[index])) return;
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) setLines(updated);
  };
  const renderSessionTurns = (targetSession: Session, options?: { initialize?: boolean }) => {
    if (options?.initialize && hydrated.has(targetSession.id) && sessionLines.current.has(targetSession.id)) return;
    // A background load error can create display rows before saved history is
    // available. Keep those rows when initializing, without mistaking them for
    // a fully reconstructed transcript.
    const pending = options?.initialize ? sessionLines.current.get(targetSession.id) ?? [] : [];
    const { lines: newLines, nextId: id } = linesFromSession(targetSession, nextId.current, reference => artifactLabel(store, targetSession, reference));
    nextId.current = id;
    const updated = [...newLines, ...pending];
    sessionLines.current.set(targetSession.id, updated);
    hydrated.add(targetSession.id);
    if (activeSessionId.current === targetSession.id) setLines(updated);
  };
  return { addFor, add, activityFor, activity, recordThoughtUsage, finishTurnActivities, renderSessionTurns };
}
