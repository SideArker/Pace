import { publicText } from "../../core/public-transcript.js";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { Progress } from "../../core/agent.js";
import type { NoticeDurability, Session, SystemNoticeIntent } from "../../shared/types.js";
import type { PaceStore } from "../../core/sessions.js";
import { artifactLabel, inspectArtifactSync, type ArtifactCardMeta } from "../../core/system/artifacts.js";
import { isRedundantSystemNotice, linesFromSession } from "../session-transcript.js";
import { formatCommandActivity } from "../shell-runner.js";
import { updateProcesses, type RunningProcess } from "../../ui/features/live-tasks.js";
import { settleTurnActivities, type Line } from "../Transcript.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";

export type AddLineOptions = Pick<Line, "sourceId" | "streaming" | "content" | "detail" | "artifact" | "attachments"> & {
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
  lineSourceIndexes?: RefObject<Map<string, { lines: Line[]; indexes: Map<string, number> }>>;
  preSessionLines: RefObject<Line[]>;
  lastReasoningTokens: RefObject<Map<string, number>>;
  setLines: (action: SetStateAction<Line[]>, changedFrom?: number) => void;
  setProcesses: Dispatch<SetStateAction<RunningProcess[]>>;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
};

export function createTranscriptActions({
  store, nextId, activeSessionId, sessionLines, lineSourceIndexes, hydratedTranscripts, systemDedupeKeys, preSessionLines, lastReasoningTokens, setLines, setProcesses, notify,
}: TranscriptOptions) {
  const hydrated = hydratedTranscripts?.current ?? new Set<string>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledSessionId: string | undefined;
  let scheduledChangedFrom: number | undefined;
  const publishLines = (sessionId: string, immediate = false, changedFrom = 0) => {
    if (immediate) {
      const publishFrom = scheduledSessionId === sessionId ? Math.min(scheduledChangedFrom ?? changedFrom, changedFrom) : changedFrom;
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = undefined;
      scheduledSessionId = undefined;
      scheduledChangedFrom = undefined;
      if (activeSessionId.current === sessionId) setLines([...(sessionLines.current.get(sessionId) ?? [])], publishFrom);
      return;
    }
    scheduledChangedFrom = scheduledSessionId === sessionId
      ? Math.min(scheduledChangedFrom ?? changedFrom, changedFrom)
      : changedFrom;
    scheduledSessionId = sessionId;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      const currentSessionId = scheduledSessionId;
      const currentChangedFrom = scheduledChangedFrom ?? 0;
      scheduledSessionId = undefined;
      scheduledChangedFrom = undefined;
      if (currentSessionId && activeSessionId.current === currentSessionId)
        setLines([...(sessionLines.current.get(currentSessionId) ?? [])], currentChangedFrom);
    }, 40);
  };
  const indexFor = (sessionId: string, lines: Line[], sourceId: string): number => {
    const cache = lineSourceIndexes?.current.get(sessionId);
    if (!cache || cache.lines !== lines) {
      const indexes = new Map<string, number>();
      lines.forEach((line, index) => { if (line.sourceId) indexes.set(line.sourceId, index); });
      lineSourceIndexes?.current.set(sessionId, { lines, indexes });
      return indexes.get(sourceId) ?? -1;
    }
    return cache.indexes.get(sourceId) ?? -1;
  };
  const rememberIndex = (sessionId: string, lines: Line[], line: Line, index: number) => {
    const cache = lineSourceIndexes?.current.get(sessionId);
    if (cache?.lines === lines && line.sourceId) cache.indexes.set(line.sourceId, index);
  };
  const addFor = (sessionId: string, role: Line["role"], text: string, options?: AddLineOptions) => {
    text = publicText({ id: sessionId }, text);
    if (role === "system" && options?.durability === "transient") {
      notify?.("info", text, sessionId);
      return;
    }
    if (role === "system" && isRedundantSystemNotice(text, options?.intent, undefined, options?.noticeType)) {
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
    const index = options?.sourceId ? indexFor(sessionId, old, options.sourceId) : -1;
    const noticeProps = options?.dedupeKey ? { noticeKey: options.dedupeKey } : {};
    const prevRole = old.at(-1)?.role;
    const spaceBefore =
      (role === "you" && old.length > 0) ||
      ((role === "codex" || role === "error") && (prevRole === "you" || prevRole === "activity" || prevRole === "system"));
    if (index >= 0) {
      old[index] = { ...old[index]!, text, ...options, ...noticeProps };
      rememberIndex(sessionId, old, old[index]!, index);
    } else {
      const line: Line = {
        id: nextId.current++, role, text,
        spaceBefore,
        ...options,
        ...noticeProps,
      };
      old.push(line);
      rememberIndex(sessionId, old, line, old.length - 1);
    }
    const updated = old;
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) publishLines(sessionId, !options?.streaming || index < 0, index < 0 ? old.length - 1 : index);
  };
  const add = (role: Line["role"], text: string, options?: AddLineOptions) => {
    if (activeSessionId.current) addFor(activeSessionId.current, role, text, options);
    else {
      const old = preSessionLines.current;
      const updated: Line[] = [...old, { id: nextId.current++, role, text, spaceBefore: role === "you" && old.length > 0, ...options }];
      preSessionLines.current = updated;
      setLines(updated);
    }
  };
  const activityFor = (sessionId: string, event: Extract<Progress, { kind: "activity" }>) => {
    const old = sessionLines.current.get(sessionId) ?? [];
    const sourceId = event.id;
    const index = indexFor(sessionId, old, sourceId);
    const previous = index >= 0 ? old[index] : undefined;
    const startedAt = previous?.activity?.startedAt ?? Date.now();
    const display = event.category === "command" && !event.toolKind && event.owner !== "pace_shell" ? formatCommandActivity(event.title, event.detail) : { title: event.title, detail: event.detail };
    if (event.category === "command") setProcesses(old => updateProcesses(old, sessionId, event, Date.now()));
    const update = { text: display.title, activity: {
      data: event.data, category: event.category, toolKind: event.toolKind, detail: display.detail, completed: event.completed,
      outcome: event.outcome ?? (event.completed && /^(?:Failed|Failed to edit):?\b/.test(event.title) ? "failure" : undefined),
      startedAt, durationMs: event.completed ? Date.now() - startedAt : undefined,
      tokens: previous?.activity?.tokens,
    } };
    if (index < 0) {
      const line: Line = { id: nextId.current++, role: "activity", sourceId, spaceBefore: old.at(-1)?.role === "you", ...update };
      old.push(line);
      rememberIndex(sessionId, old, line, old.length - 1);
    } else {
      old[index] = { ...old[index]!, ...update };
      rememberIndex(sessionId, old, old[index]!, index);
    }
    const updated = old;
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) publishLines(sessionId, event.completed || index < 0, index < 0 ? old.length - 1 : index);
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
    old[index] = { ...old[index]!, activity: { ...old[index]!.activity!, tokens: (old[index]!.activity?.tokens ?? 0) + delta } };
    sessionLines.current.set(sessionId, old);
    if (activeSessionId.current === sessionId) publishLines(sessionId, false, index);
  };
  const finishTurnActivities = (sessionId: string, turnId: number) => {
    const old = sessionLines.current.get(sessionId) ?? [];
    const updated = settleTurnActivities(old, turnId);
    if (updated.every((line, index) => line === old[index])) return;
    sessionLines.current.set(sessionId, updated);
    if (activeSessionId.current === sessionId) publishLines(sessionId, true);
  };
  const updateArtifactMeta = (sessionId: string, reference: string, meta: ArtifactCardMeta) => {
    const old = sessionLines.current.get(sessionId);
    if (!old?.length) return;
    let changedFrom = -1;
    for (let index = 0; index < old.length; index += 1) {
      const line = old[index]!;
      if (line.role !== "artifact") continue;
      if (line.artifact?.reference === reference || (meta.id && line.artifact?.id === meta.id)) {
        old[index] = { ...line, artifact: meta };
        if (changedFrom < 0) changedFrom = index;
      }
    }
    if (changedFrom < 0) return;
    if (activeSessionId.current === sessionId) publishLines(sessionId, true, changedFrom);
  };
  const renderSessionTurns = (targetSession: Session, options?: { initialize?: boolean }) => {
    if (options?.initialize && hydrated.has(targetSession.id) && sessionLines.current.has(targetSession.id)) return;
    // A background load error can create display rows before saved history is
    // available. Keep those rows when initializing, without mistaking them for
    // a fully reconstructed transcript.
    const pending = options?.initialize ? sessionLines.current.get(targetSession.id) ?? [] : [];
    const { lines: newLines, nextId: id } = linesFromSession(
      targetSession,
      nextId.current,
      reference => artifactLabel(store, targetSession, reference),
      reference => inspectArtifactSync(store, targetSession, reference),
    );
    nextId.current = id;
    const updated = [...newLines, ...pending];
    sessionLines.current.set(targetSession.id, updated);
    hydrated.add(targetSession.id);
    if (activeSessionId.current === targetSession.id) publishLines(targetSession.id, true);
  };
  return {
    addFor, add, activityFor, activity, recordThoughtUsage, finishTurnActivities, updateArtifactMeta, renderSessionTurns,
    dispose: () => { if (flushTimer) clearTimeout(flushTimer); flushTimer = undefined; scheduledSessionId = undefined; scheduledChangedFrom = undefined; },
  };
}
