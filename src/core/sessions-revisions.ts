import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../shared/config.js";

export const keyedRecords = new Set(["attempts", "sideAnswers", "controlDecisions", "steeringRecords", "dispatchedOperations"]);

export class SessionConflictError extends Error {
  constructor(readonly field: string) {
    super(`Session changed concurrently (${field}); reload and reapply the intended change`);
    this.name = "SessionConflictError";
  }
}

function turnBranch(base: unknown[], branch: unknown[]): { turns: Map<string, Record<string, unknown>>; additions: Record<string, unknown>[]; dropped: number } | undefined {
  const indexed = (items: unknown[]) => {
    const byAt = new Map<string, Record<string, unknown>>();
    for (const item of items) {
      if (!isRecord(item) || typeof item.at !== "string" || byAt.has(item.at)) return undefined;
      byAt.set(item.at, item);
    }
    return byAt;
  };
  const before = indexed(base), after = indexed(branch);
  if (!before || !after) return undefined;
  const retained = branch.filter(item => isRecord(item) && typeof item.at === "string" && before.has(item.at));
  const additions = [...after.values()].filter(item => !before.has(item.at as string));
  const dropped = base.length - retained.length;
  // Removing retained history conflicts with concurrent edits or appends.
  if (dropped !== 0) return undefined;
  const expectedRetained = base.slice(dropped);
  if (retained.length !== expectedRetained.length || retained.some((item, index) =>
    !isRecord(item) || !isRecord(expectedRetained[index]) || item.at !== expectedRetained[index]!.at)) return undefined;
  const firstAddition = branch.findIndex(item => isRecord(item) && typeof item.at === "string" && !before.has(item.at));
  if (firstAddition >= 0 && branch.slice(firstAddition).some(item => !isRecord(item) || typeof item.at !== "string" || before.has(item.at))) return undefined;
  return { turns: after, additions, dropped };
}

function mergeObservation(base: unknown, desired: unknown, latest: unknown, field: string): unknown {
  if (isDeepStrictEqual(base, desired)) return structuredClone(latest);
  if (isDeepStrictEqual(base, latest) || isDeepStrictEqual(desired, latest)) return structuredClone(desired);
  if (isRecord(desired) && isRecord(latest) && desired.kind === latest.kind &&
      (base !== undefined || typeof desired.eventId === "string" && desired.eventId === latest.eventId) &&
      (!(typeof desired.eventId === "string" && typeof latest.eventId === "string") || desired.eventId === latest.eventId) &&
      typeof desired.text === "string" && typeof latest.text === "string") {
    if (desired.text.startsWith(latest.text)) return structuredClone(desired);
    if (latest.text.startsWith(desired.text)) return structuredClone(latest);
  }
  throw new SessionConflictError(field);
}

/** Merge append-only observation events and monotonic text updates without dropping a writer's progress. */
function mergeObservations(base: unknown[], desired: unknown[], latest: unknown[], field: string,
  indexes?: { desired: Map<number, number>; latest: Map<number, number> }): unknown[] {
  if (desired.length < base.length || latest.length < base.length) throw new SessionConflictError(field);
  if (isDeepStrictEqual(desired, latest)) {
    for (let index = 0; index < desired.length; index++) {
      indexes?.desired.set(index, index);
      indexes?.latest.set(index, index);
    }
    return structuredClone(desired);
  }
  const result = base.map((item, index) => mergeObservation(item, desired[index], latest[index], `${field}.${index}`));
  for (let index = 0; index < base.length; index++) {
    indexes?.desired.set(index, index);
    indexes?.latest.set(index, index);
  }
  const eventIndexes = new Map<string, number>();
  for (let index = 0; index < result.length; index++) {
    const item = result[index];
    if (isRecord(item) && typeof item.eventId === "string") eventIndexes.set(item.eventId, index);
  }
  const baseByEventId = new Map<string, unknown>();
  for (const item of base) if (isRecord(item) && typeof item.eventId === "string") baseByEventId.set(item.eventId, item);
  for (const [branch, positions] of [[latest, indexes?.latest], [desired, indexes?.desired]] as const) {
    for (let index = base.length; index < branch.length; index++) {
      const item = branch[index];
      if (!isRecord(item) || typeof item.eventId !== "string") {
        positions?.set(index, result.length);
        result.push(structuredClone(item));
        continue;
      }
      const existingIndex = eventIndexes.get(item.eventId);
      positions?.set(index, existingIndex ?? result.length);
      if (existingIndex === undefined) {
        eventIndexes.set(item.eventId, result.length);
        result.push(structuredClone(item));
      } else {
        result[existingIndex] = mergeObservation(baseByEventId.get(item.eventId), item, result[existingIndex], `${field}.${item.eventId}`);
      }
    }
  }
  return result;
}

/** Evidence indexes and criterion links belong to the same observation snapshot. */
function remapAssessment(value: unknown, indexes: Map<number, number>, field: string): unknown {
  if (!isRecord(value) || !Array.isArray(value.evidenceCatalog)) return value;
  const ids = new Map<string, string>();
  const evidenceCatalog = value.evidenceCatalog.map(entry => {
    if (!isRecord(entry) || entry.id !== `${entry.attemptId}:observation:${entry.observationIndex}`) throw new SessionConflictError(field);
    const observationIndex = indexes.get(entry.observationIndex as number);
    if (observationIndex === undefined) throw new SessionConflictError(field);
    const id = `${entry.attemptId}:observation:${observationIndex}`;
    ids.set(entry.id as string, id);
    return { ...entry, id, observationIndex };
  });
  return { ...value, evidenceCatalog, criteria: Array.isArray(value.criteria) ? value.criteria.map(row => {
    if (!isRecord(row) || !Array.isArray(row.evidenceIds)) throw new SessionConflictError(field);
    return { ...row, evidenceIds: row.evidenceIds.map(id => {
      const mapped = ids.get(id as string);
      if (mapped === undefined) throw new SessionConflictError(field);
      return mapped;
    }) };
  }) : value.criteria };
}

/** Apply only the caller's changes; concurrent edits to the same value fail closed. */
export function reapplyChanges(base: unknown, desired: unknown, latest: unknown, field: string): unknown {
  if (isDeepStrictEqual(base, desired)) return structuredClone(latest);
  if (isDeepStrictEqual(base, latest) || isDeepStrictEqual(desired, latest)) return structuredClone(desired);
  if (field === "agentSessions" && base === undefined && isRecord(desired) && isRecord(latest))
    return reapplyChanges({}, desired, latest, field);
  if (/^agentSessions\.[a-z]+$/.test(field) && (base === undefined || Array.isArray(base)) && Array.isArray(desired) && Array.isArray(latest)) {
    const byHarness = (items: unknown[]) => {
      const entries = items.map(item => {
        if (!isRecord(item) || !isRecord(item.ref)) throw new SessionConflictError(field);
        return [JSON.stringify([item.ref.agent, item.ref.backend]), item] as const;
      });
      if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new SessionConflictError(field);
      return Object.fromEntries(entries);
    };
    return Object.values(reapplyChanges(byHarness(base ?? []), byHarness(desired), byHarness(latest), field) as Record<string, unknown>);
  }
  if (field === "turns" && Array.isArray(base) && Array.isArray(desired) && Array.isArray(latest)) {
    const desiredBranch = turnBranch(base, desired), latestBranch = turnBranch(base, latest);
    if (desiredBranch && latestBranch) {
      const retained = base.slice(Math.max(desiredBranch.dropped, latestBranch.dropped)).map(item => {
        const at = (item as { at: string }).at;
        return reapplyChanges(item, desiredBranch.turns.get(at), latestBranch.turns.get(at), `turns.${at}`);
      });
      const additions = new Map<string, unknown>();
      for (const item of [...latestBranch.additions, ...desiredBranch.additions]) {
        const at = (item as { at: string }).at;
        const existing = additions.get(at);
        additions.set(at, existing
          ? reapplyChanges({}, item, existing, `turns.${at}`)
          : structuredClone(item));
      }
      return [...retained, ...[...additions.values()].sort((a, b) =>
        (a as { at: string }).at.localeCompare((b as { at: string }).at))];
    }
  }
  if (/^attempts\.[^.]+\.observations$/.test(field) && Array.isArray(base) && Array.isArray(desired) && Array.isArray(latest))
    return mergeObservations(base, desired, latest, field);
  if (field === "queuedPrompts" && (base === undefined || Array.isArray(base)) &&
      Array.isArray(desired) && Array.isArray(latest)) {
    const queueMap = (items: unknown[]): Map<string, Record<string, unknown>> | undefined => {
      const map = new Map<string, Record<string, unknown>>();
      for (const item of items) {
        if (!isRecord(item) || typeof item.id !== "string" || map.has(item.id)) return undefined;
        map.set(item.id, item);
      }
      return map;
    };
    const before = queueMap(base ?? []);
    const after = queueMap(desired);
    const current = queueMap(latest);
    if (before && after && current) {
      const beforeOrder = [...before.keys()].filter(id => after.has(id) && current.has(id));
      const desiredOrder = [...after.keys()].filter(id => before.has(id) && current.has(id));
      const latestOrder = [...current.keys()].filter(id => before.has(id) && after.has(id));
      const desiredReordered = !isDeepStrictEqual(beforeOrder, desiredOrder);
      const latestReordered = !isDeepStrictEqual(beforeOrder, latestOrder);
      if (desiredReordered && latestReordered && !isDeepStrictEqual(desiredOrder, latestOrder)) {
        throw new SessionConflictError(field);
      }
      const merged = new Map<string, Record<string, unknown>>();
      for (const [id, item] of current) merged.set(id, structuredClone(item));
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (isDeepStrictEqual(before.get(id), after.get(id))) continue;
        const baseItem = before.get(id);
        const desiredItem = after.get(id);
        const latestItem = current.get(id);
        if (!isDeepStrictEqual(baseItem, latestItem) && !isDeepStrictEqual(desiredItem, latestItem)) {
          throw new SessionConflictError(`${field}.${id}`);
        }
        if (after.has(id)) merged.set(id, structuredClone(desiredItem!));
        else merged.delete(id);
      }
      if (desiredReordered && !latestReordered) {
        const result: Record<string, unknown>[] = [];
        for (const id of after.keys()) {
          const item = merged.get(id);
          if (item) { result.push(item); merged.delete(id); }
        }
        for (const item of merged.values()) result.push(item);
        return result;
      }
      return [...merged.values()];
    }
  }
  if (keyedRecords.has(field) && (base === undefined || Array.isArray(base)) &&
      Array.isArray(desired) && Array.isArray(latest)) {
    const records = (items: unknown[]): Map<string, unknown> => {
      const result = new Map<string, unknown>();
      for (const item of items) {
        if (!isRecord(item) || typeof item.id !== "string" || result.has(item.id)) throw new SessionConflictError(field);
        result.set(item.id, item);
      }
      return result;
    };
    const before = records(base ?? []), after = records(desired), current = records(latest);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (isDeepStrictEqual(before.get(id), after.get(id))) continue;
      const baseRecord = before.get(id), desiredRecord = after.get(id), latestRecord = current.get(id);
      if (!isDeepStrictEqual(baseRecord, latestRecord) && !isDeepStrictEqual(desiredRecord, latestRecord)) {
        if (baseRecord !== undefined && desiredRecord !== undefined && latestRecord !== undefined)
          current.set(id, reapplyChanges(baseRecord, desiredRecord, latestRecord, `${field}.${id}`));
        else throw new SessionConflictError(`${field}.${id}`);
      } else if (after.has(id)) current.set(id, structuredClone(desiredRecord));
      else current.delete(id);
    }
    return [...current.values()];
  }
  if (isRecord(base) && isRecord(desired) && isRecord(latest)) {
    const result = { ...latest };
    const keys = new Set([...Object.keys(base), ...Object.keys(desired)]);
    const indexes = { desired: new Map<number, number>(), latest: new Map<number, number>() };
    const observations = /^attempts\.[^.]+$/.test(field) && Array.isArray(base.observations) &&
      Array.isArray(desired.observations) && Array.isArray(latest.observations)
      ? mergeObservations(base.observations, desired.observations, latest.observations, `${field}.observations`, indexes)
      : undefined;
    // Finalizing a turn moves its transcript from the attempt onto the turn.
    // A delayed progress checkpoint from an older snapshot must not conflict
    // with, or restore, the transcript that has already been transferred.
    const transcriptTransferred = field.startsWith("attempts.") &&
      field.split(".").length === 2 && typeof latest.publicTurnAt === "string" &&
      latest.publicTranscript === undefined && latest.publicTurnAt !== base.publicTurnAt &&
      desired.publicTurnAt === base.publicTurnAt;
    for (const key of keys) {
      if (key === "publicTranscript" && transcriptTransferred) continue;
      const value = key === "observations" && observations ? observations
        : key === "assessment" && observations
          ? reapplyChanges(base[key], remapAssessment(desired[key], indexes.desired, `${field}.assessment`),
            remapAssessment(latest[key], indexes.latest, `${field}.assessment`), `${field}.assessment`)
          : reapplyChanges(base[key], desired[key], latest[key], field ? `${field}.${key}` : key);
      if (value === undefined) delete result[key];
      else result[key] = value;
    }
    // Recursive branches already own their copies; clone only disk-only keys.
    for (const key of Object.keys(latest)) if (!keys.has(key)) result[key] = structuredClone(latest[key]);
    return result;
  }
  throw new SessionConflictError(field);
}
