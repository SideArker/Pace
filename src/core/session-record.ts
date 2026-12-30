import { migrateCodexRoute } from "../shared/config.js";
import { isPromptTrace } from "./prompt-trace.js";
import { isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { isRoute, isAgentIdentity, isNativeSettings, isRecord } from "../shared/config.js";
import type { OperationIntent, QueuedOperation, Session } from "../shared/types.js";
import type { Usage } from "../shared/types.js";
import { parseCheckpoint } from "./checkpoint.js";
import { validOperation } from "./operations.js";
import { validImageAttachment } from "../shared/attachments.js";

function isUsage(value: unknown): value is Usage {
  if (!isRecord(value)) return false;
  const record = value;
  return ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"].every(key => typeof record[key] === "number" && Number.isFinite(record[key]) && (record[key] as number) >= 0);
}
const nonnegative = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const integer = (value: unknown) => nonnegative(value) && Number.isInteger(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const oneOf = (value: unknown, choices: readonly string[]) => typeof value === "string" && choices.includes(value);
const role = (value: unknown) => oneOf(value, ["main", "scout", "verifier", "aside", "status"]);
const assessment = (value: unknown) => oneOf(value, ["closed", "partial", "unknown"]);
function isIntent(value: unknown): value is OperationIntent {
  return oneOf(value, ["verify_plan", "execute_plan", "revise_plan", "continue_verify", "aside", "adopt_side"]);
}
function isTask(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && value.id.length <= 100 &&
    typeof value.text === "string" && value.text.length <= 500 && typeof value.completed === "boolean" &&
    oneOf(value.source, ["user", "agent"]);
}
function isObservation(value: unknown): boolean {
  return isRecord(value) && oneOf(value.kind, ["activity", "tasks", "answer", "artifacts"]) && optionalText(value.text) &&
    (value.eventId === undefined || text(value.eventId)) &&
    (value.items === undefined || (Array.isArray(value.items) && value.items.every(item =>
      isRecord(item) && typeof item.text === "string" && typeof item.completed === "boolean"))) &&
    (value.paths === undefined || (Array.isArray(value.paths) && value.paths.every(path => typeof path === "string")));
}
function isCriterion(value: unknown): boolean {
  return isRecord(value) && text(value.id) && text(value.text) && typeof value.required === "boolean";
}
function isCompletionAssessment(value: unknown, attempt: Record<string, unknown>): boolean {
  if (!isRecord(value) || !assessment(value.value) || !integer(value.evidence) || !text(value.decisionId)) return false;
  if (value.version === undefined) return value.criteria === undefined && value.evidenceCatalog === undefined;
  if (value.version !== 1 || (value.proposedValue !== undefined && !assessment(value.proposedValue)) ||
      !Array.isArray(value.criteria) || !Array.isArray(value.evidenceCatalog) ||
      !Array.isArray(value.limitations) || !value.limitations.every(text)) return false;
  const observations = attempt.observations as Record<string, unknown>[];
  const ids = new Set<string>();
  for (const entry of value.evidenceCatalog) {
    if (!isRecord(entry) || !integer(entry.observationIndex) || entry.attemptId !== attempt.id ||
        entry.id !== `${attempt.id}:observation:${entry.observationIndex}` || ids.has(entry.id as string) ||
        entry.verification !== "reported") return false;
    const observation = observations[entry.observationIndex as number];
    if (!observation || entry.source !== observation.kind || JSON.stringify(entry.paths) !== JSON.stringify(observation.paths)) return false;
    ids.add(entry.id as string);
  }
  const criterionIds = new Set<string>();
  for (const row of value.criteria) {
    if (!isRecord(row) || !text(row.id) || criterionIds.has(row.id) || !text(row.criterion) || typeof row.required !== "boolean" ||
        !oneOf(row.status, ["satisfied", "partial", "unknown"]) || !Array.isArray(row.evidenceIds) ||
        !row.evidenceIds.every(id => typeof id === "string" && ids.has(id)) ||
        !Array.isArray(row.missing) || !row.missing.every(text) || !Array.isArray(row.uncertainty) || !row.uncertainty.every(text) ||
        (row.status === "satisfied" && (!row.evidenceIds.length || row.missing.length || row.uncertainty.length))) return false;
    criterionIds.add(row.id);
  }
  const rows = value.criteria as Record<string, unknown>[];
  if (Array.isArray(attempt.taskCriteria) && (attempt.taskCriteria.length !== value.criteria.length || attempt.taskCriteria.some(criterion =>
    !rows.some((row: Record<string, unknown>) => row.id === criterion.id && row.criterion === criterion.text && row.required === criterion.required)))) return false;
  return value.value !== "closed" || (value.criteria.some(row => row.required) && value.criteria.every(row => !row.required || row.status === "satisfied"));
}
function isDispatchedOperation(value: unknown): boolean {
  return isRecord(value) &&
    text(value.id) &&
    validOperation(value.operation) &&
    value.id === value.operation.id &&
    oneOf(value.state, ["waiting", "dispatched", "delivered", "completed", "interrupted"]) &&
    text(value.claimedAt) &&
    ["dispatchedAt", "deliveredAt", "completedAt", "attemptId", "error"].every(key => optionalText(value[key])) &&
    (value.outcome === undefined || oneOf(value.outcome, ["succeeded", "failed", "cancelled", "deferred", "uncertain"]));
}
function isSteering(value: unknown): boolean {
  return isRecord(value) && value.version === 1 && text(value.id) && text(value.sessionId) && optionalText(value.taskId) &&
    (value.inactive === undefined || typeof value.inactive === "boolean") && text(value.turnKey) && optionalText(value.attemptId) && optionalText(value.threadId) && role(value.role) && text(value.text) &&
    oneOf(value.state, ["pending", "delivered", "unknown"]) && text(value.createdAt) && optionalText(value.deliveredAt) && optionalText(value.error) &&
    (value.state !== "delivered" || text(value.deliveredAt));
}
function isPromptProfile(value: unknown): boolean {
  return value === "unknown" || (isRecord(value) && value.schemaVersion === 1 && text(value.profileId) && text(value.profileVersion) &&
    typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint));
}
function isDecisionAttempt(value: unknown): boolean {
  return isRecord(value) && integer(value.attempt) && (value.attempt as number) > 0 && typeof value.retry === "boolean" &&
    value.retry === ((value.attempt as number) > 1) && nonnegative(value.durationMs) && oneOf(value.status, ["success", "error", "cancelled"]) && optionalText(value.error);
}
function isProjection(value: unknown): boolean {
  return isRecord(value) && value.version === 1 && typeof value.truncated === "boolean" &&
    ["originalBytes", "finalBytes", "maxBytes"].every(key => integer(value[key])) &&
    typeof value.requiredEvidenceOmitted === "boolean" && Array.isArray(value.omittedClasses) && value.omittedClasses.every(text);
}
function isPublicTranscript(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => isRecord(item) && text(item.id) && typeof item.at === "string" && role(item.role) &&
    ["message", "user", "activity", "question", "system"].includes(String(item.kind)) && typeof item.text === "string" && optionalText(item.attemptId) &&
    (item.attachments === undefined || (Array.isArray(item.attachments) && item.attachments.every(validImageAttachment))) &&
    (item.streaming === undefined || typeof item.streaming === "boolean") && (item.activity === undefined || isRecord(item.activity) &&
      ["thinking", "command", "files", "tool", "search", "plan"].includes(String(item.activity.category)) && typeof item.activity.text === "string" && optionalText(item.activity.toolKind) && optionalText(item.activity.detail) &&
      (item.activity.outcome === undefined || ["success", "failure"].includes(String(item.activity.outcome))) &&
      (item.activity.durationMs === undefined || nonnegative(item.activity.durationMs)) && (item.activity.tokens === undefined || nonnegative(item.activity.tokens))));
}
function isAttempt(value: unknown): boolean {
  return isRecord(value) && (value.publicTranscript === undefined || isPublicTranscript(value.publicTranscript)) && optionalText(value.publicTurnAt) && (value.publicInactive === undefined || typeof value.publicInactive === "boolean") &&
    (value.publicRequest === undefined || isRecord(value.publicRequest) && text(value.publicRequest.id) && typeof value.publicRequest.text === "string" && (value.publicRequest.display === undefined || typeof value.publicRequest.display === "boolean")) && (value.taskCriteria === undefined || (Array.isArray(value.taskCriteria) && value.taskCriteria.every(isCriterion))) && text(value.id) && text(value.taskId) && integer(value.generation) && text(value.stage) && role(value.role) &&
    (value.memoryProvenance === undefined || (isRecord(value.memoryProvenance) && text(value.memoryProvenance.projectId) && optionalText(value.memoryProvenance.branch) && optionalText(value.memoryProvenance.commit))) &&
    (value.pricing === undefined || (isRecord(value.pricing) && text(value.pricing.checkedAt) && text(value.pricing.source) && value.pricing.processing === "standard" && text(value.pricing.context) && isRecord(value.pricing.rates) && Object.values(value.pricing.rates).every(rates => isRecord(rates) && ["input", "cachedInput", "cacheWriteInput", "output"].every(key => nonnegative(rates[key]))))) &&
    oneOf(value.status, ["pending", "running", "completed", "failed", "cancelled", "awaiting_user"]) &&
    isRoute(value.route) && typeof value.startedAt === "string" &&
    ["threadId", "turnId", "finishedAt", "result", "error", "handoff"].every(key => optionalText(value[key])) &&
    ["durationMs", "estimatedCostUsd", "knownCostUsd"].every(key => value[key] === undefined || nonnegative(value[key])) &&
    ["usage", "knownUsage"].every(key => value[key] === undefined || isUsage(value[key])) &&
    (value.usageComplete === undefined || typeof value.usageComplete === "boolean") &&
    Array.isArray(value.observations) && value.observations.every(isObservation) &&
    (value.assessment === undefined || isCompletionAssessment(value.assessment, value));
}
function isControl(value: unknown): boolean {
  return isRecord(value) && (value.promptProfile === undefined || isPromptProfile(value.promptProfile)) &&
    (value.requestAttempts === undefined || (Array.isArray(value.requestAttempts) && value.requestAttempts.every(isDecisionAttempt))) &&
    (value.projection === undefined || isProjection(value.projection)) &&
    (value.usage === undefined || value.usage === "unknown") && (value.costUsd === undefined || value.costUsd === "unknown") &&
    text(value.id) && ["taskId", "attemptId", "stage"].every(key => optionalText(value[key])) &&
    (value.requests === undefined || (integer(value.requests) && (value.requests as number) >= 0)) &&
    (value.failed === undefined || typeof value.failed === "boolean") && optionalText(value.error) &&
    role(value.role) && text(value.objective) && text(value.choice) && nonnegative(value.confidence) &&
    (value.confidence as number) <= 1 && isRecord(value.probabilities) &&
    Object.values(value.probabilities).every(probability => nonnegative(probability) && (probability as number) <= 1) &&
    nonnegative(value.durationMs) && typeof value.at === "string" && oneOf(value.source, ["vex", "user", "policy"]) && value.contextAction === "continue";
}
function isSide(value: unknown): boolean {
  return isRecord(value) && text(value.id) && optionalText(value.taskId) && text(value.attemptId) &&
    typeof value.question === "string" && typeof value.snapshotAt === "string" && isRoute(value.route) &&
    ["result", "error", "threadId"].every(key => optionalText(value[key])) &&
    (value.adopted === undefined || typeof value.adopted === "boolean");
}
function isWorkflow(value: unknown): boolean {
  return isRecord(value) && value.version === 1 && integer(value.generation) &&
    oneOf(value.shape, ["single", "scout", "plan", "scout_plan"]) &&
    oneOf(value.stage, ["scout", "plan", "final"]) &&
    (value.status === undefined || oneOf(value.status, ["pending", "running", "completed", "failed", "cancelled", "awaiting_user"])) &&
    (value.mainRoute === undefined || isRoute(value.mainRoute)) && optionalText(value.mainThreadId) && optionalText(value.scoutHandoff) &&
    oneOf(value.source, ["vex", "user", "policy"]) && (value.needsAssessment === undefined || typeof value.needsAssessment === "boolean");
}
function hasDeferredAttachments(value: Record<string, unknown>): boolean {
  if (Array.isArray(value.attachments) && value.attachments.length > 0 && value.attachments.every(validImageAttachment)) return true;
  return isRecord(value.operation) && validOperation(value.operation)
    && Array.isArray(value.operation.attachments) && value.operation.attachments.length > 0;
}
function isDeferred(value: unknown): boolean {
  return isRecord(value) && typeof value.prompt === "string" && (!!value.prompt.trim() || hasDeferredAttachments(value)) &&
    typeof value.retryAt === "string" && Number.isFinite(Date.parse(value.retryAt)) && integer(value.attempt) && (value.attempt as number) >= 1 &&
    (value.reason === undefined || oneOf(value.reason, ["usage", "network", "capacity"])) &&
    (value.intent === undefined || isIntent(value.intent)) && optionalText(value.displayPrompt) &&
    (value.attachments === undefined || (Array.isArray(value.attachments) && value.attachments.every(validImageAttachment))) &&
    (value.operation === undefined || validOperation(value.operation));
}
function validNewFields(value: Record<string, unknown>): boolean {
  if (value.legacySourceId !== undefined && (typeof value.legacySourceId !== "string" || !/^[0-9a-f-]{36}$/.test(value.legacySourceId))) return false;
  const editId = (id: string) => /^[0-9a-f-]{36}$/.test(id);
  const reviewDecision = (decision: unknown) => oneOf(decision, ["accepted", "rejected"]);
  if (value.fileReviews !== undefined && (!isRecord(value.fileReviews) ||
    !Object.entries(value.fileReviews).every(([id, decisions]) => editId(id) && isRecord(decisions) &&
      Object.entries(decisions).every(([path, decision]) => text(path) && reviewDecision(decision))))) return false;
  if (value.lastFileReview !== undefined) {
    const last = value.lastFileReview;
    const records = isRecord(last) && Array.isArray(last.records) ? last.records : [last];
    if (!records.length) return false;
    const ids = new Set<string>();
    for (const record of records) {
      if (!isRecord(record) || typeof record.fileEdits !== "string" || !editId(record.fileEdits)) return false;
      if (ids.has(record.fileEdits)) return false;
      ids.add(record.fileEdits);
      const previous = record.previous;
      if (!Array.isArray(previous) || !previous.length || previous.length > 10_000 ||
        !previous.every(item => isRecord(item) && text(item.path) && (item.decision === undefined || reviewDecision(item.decision)))) return false;
      const paths = new Set(previous.map(item => item.path));
      if (paths.size !== previous.length ||
        !Array.isArray(record.restoredPaths) || !record.restoredPaths.every(path => text(path) && paths.has(path)) ||
        new Set(record.restoredPaths).size !== record.restoredPaths.length) return false;
    }
  }
  if (!optionalText(value.memoryRevision)) return false;
  if (value.memoryRetractedAttempts !== undefined && (!Array.isArray(value.memoryRetractedAttempts) || !value.memoryRetractedAttempts.every(text))) return false;
  const records = (field: string, validate: (item: unknown) => boolean) => value[field] === undefined ||
    (Array.isArray(value[field]) && value[field].every(validate) &&
      new Set((value[field] as Record<string, unknown>[]).map(item => item.id)).size === value[field].length);
  return (value.revision === undefined || integer(value.revision)) &&
    (value.accountingIncomplete === undefined || typeof value.accountingIncomplete === "boolean") &&
    (value.deferredTurn === undefined || isDeferred(value.deferredTurn)) && records("attempts", isAttempt) &&
    records("controlDecisions", isControl) && records("sideAnswers", isSide) && records("steeringRecords", isSteering) &&
    records("dispatchedOperations", isDispatchedOperation) &&
    (value.steeringRecords === undefined || (value.steeringRecords as Record<string, unknown>[]).every(record => record.sessionId === value.id)) &&
    (value.activeTask === undefined || (isRecord(value.activeTask) && optionalText(value.activeTask.id) &&
      (value.activeTask.criteria === undefined || (Array.isArray(value.activeTask.criteria) && value.activeTask.criteria.every(isCriterion) && new Set(value.activeTask.criteria.map(item => item.id)).size === value.activeTask.criteria.length)) &&
      (value.activeTask.constraints === undefined || (Array.isArray(value.activeTask.constraints) && value.activeTask.constraints.every(text))) &&
      (value.activeTask.workflow === undefined || isWorkflow(value.activeTask.workflow)) &&
      (value.activeTask.assessment === undefined || assessment(value.activeTask.assessment)))) &&
    (value.verifier === undefined || (isRecord(value.verifier) && isRoute(value.verifier.route) && optionalText(value.verifier.threadId) &&
      (value.verifier.threadTurnCount === undefined || integer(value.verifier.threadTurnCount)) &&
      (value.verifier.context === undefined || isContextMeasurement(value.verifier.context)) &&
      (value.verifier.tasks === undefined || (Array.isArray(value.verifier.tasks) && value.verifier.tasks.length <= 100 && value.verifier.tasks.every(isTask))))) &&
    (value.executionSource === undefined || (isRecord(value.executionSource) && text(value.executionSource.sessionId) &&
      optionalText(value.executionSource.taskId) && optionalText(value.executionSource.artifact) && optionalText(value.executionSource.operationId) && optionalText(value.executionSource.prompt) && typeof value.executionSource.plan === "string")) &&
    (value.queuedPrompts === undefined || (Array.isArray(value.queuedPrompts) &&
      value.queuedPrompts.every(item => typeof item === "string" || validOperation(item))));
}
/** Legacy text entries acquire deterministic IDs, preserving identity across repeated reads. */
function queuedOperations(
  value: unknown,
  sessionId: string,
  steering: unknown = [],
  dispatched: unknown = [],
  deferredTurn: unknown = undefined,
  turns: unknown = [],
): QueuedOperation[] {
  const excluded = new Set<string>();
  if (Array.isArray(steering)) {
    for (const record of steering) {
      if (isRecord(record) && record.state === "delivered" && record.sessionId === sessionId && typeof record.id === "string") {
        excluded.add(record.id);
      }
    }
  }
  if (Array.isArray(dispatched)) {
    for (const record of dispatched) {
      if (isRecord(record) && record.state !== "waiting" && typeof record.id === "string") {
        excluded.add(record.id);
      }
    }
  }
  if (isRecord(deferredTurn) && isRecord(deferredTurn.operation) && typeof deferredTurn.operation.id === "string") {
    excluded.add(deferredTurn.operation.id);
  }
  if (Array.isArray(turns)) {
    for (const turn of turns) {
      if (isRecord(turn) && !turn.failed && isRecord(turn.operation) && typeof turn.operation.id === "string") {
        excluded.add(turn.operation.id);
      }
    }
  }
  return Array.isArray(value) ? value.map((item, index) => {
    if (typeof item !== "string") return structuredClone(item as QueuedOperation);
    const digest = createHash("sha256").update(JSON.stringify([sessionId, index, item])).digest("hex");
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    return { id, text: item, sessionId, role: "main" as const };
  }).filter(item => !excluded.has(item.id)) : [];
}

function isStage(value: unknown): boolean {
  return isRecord(value) && typeof value.objective === 'string' && isRecord(value.route) &&
    (value.route.model === undefined || typeof value.route.model === 'string') &&
    (value.route.effort === undefined || (typeof value.route.effort === "string")) &&
    nonnegative(value.durationMs) && (value.usage === undefined || isUsage(value.usage)) &&
    (value.estimatedCostUsd === undefined || nonnegative(value.estimatedCostUsd)) &&
    (value.handoff === undefined || (typeof value.handoff === 'string'));
}
function isRouting(value: unknown): boolean {
  return isRecord(value) && typeof value.objective === 'string' && typeof value.choice === 'string' &&
    (value.choiceLabel === undefined || (typeof value.choiceLabel === 'string')) &&
    nonnegative(value.confidence) && (value.confidence as number) <= 1 && isRecord(value.probabilities) &&
    Object.values(value.probabilities).every(probability => nonnegative(probability) && (probability as number) <= 1) &&
    Number.isInteger(value.attempts) && (value.attempts as number) >= 0;
}
function isContextMeasurement(value: unknown): boolean {
  return isRecord(value) && nonnegative(value.tokens) &&
    nonnegative(value.windowTokens) && (value.windowTokens as number) > 0 &&
    (value.model === undefined || typeof value.model === "string");
}
function isManualWorkflow(value: unknown): boolean {
  if (!isRecord(value) || !["single", "scout", "plan", "scout_plan", "plan_execute", "scout_plan_execute", "plan_verify"].includes(String(value.shape)) || !isRecord(value.routes)) return false;
  const routes = value.routes;
  const planning = ["plan", "scout_plan", "plan_execute", "scout_plan_execute", "plan_verify"].includes(String(value.shape));
  const scouting = ["scout", "scout_plan", "scout_plan_execute"].includes(String(value.shape));
  const allowed = ["final", ...(planning ? ["plan"] : []), ...(scouting ? ["scout"] : [])];
  if ((routes.final ?? (planning ? routes.plan : undefined)) === undefined || scouting && routes.scout === undefined) return false;
  return Object.entries(routes).every(([stage, route]) =>
    allowed.includes(stage) && (route === "vex" || isRoute(route)));
}
function isCompaction(value: unknown): boolean {
  return isRecord(value) && typeof value.at === "string" &&
    typeof value.threadId === "string" && isRecord(value.route) &&
    (value.route.model === undefined || typeof value.route.model === "string") &&
    (value.route.effort === undefined || (typeof value.route.effort === "string")) &&
    nonnegative(value.durationMs) &&
    ["completed", "failed", "cancelled"].includes(String(value.outcome)) &&
    (value.usage === undefined || isUsage(value.usage)) &&
    (value.estimatedCostUsd === undefined || nonnegative(value.estimatedCostUsd)) &&
    (value.knownUsage === undefined || isUsage(value.knownUsage)) &&
    (value.usageComplete === undefined || typeof value.usageComplete === "boolean") &&
    (value.knownCostUsd === undefined || nonnegative(value.knownCostUsd)) && optionalText(value.attemptId) &&
    (value.error === undefined || typeof value.error === "string");
}
function isCheckpoint(value: unknown): boolean {
  if (!isRecord(value) || typeof value.createdAt !== "string" || typeof value.sourceTurnAt !== "string" ||
    typeof value.threadId !== "string" || !isRecord(value.route) ||
    (value.route.model !== undefined && typeof value.route.model !== "string") ||
    (value.route.effort !== undefined && !(typeof value.route.effort === "string")) ||
    !isRecord(value.note) || !nonnegative(value.durationMs) || (value.usage !== undefined && !isUsage(value.usage)) ||
    (value.estimatedCostUsd !== undefined && !nonnegative(value.estimatedCostUsd))) return false;
  try { parseCheckpoint(JSON.stringify(value.note)); return true; } catch { return false; }
}
function isCheckpointGeneration(value: unknown): boolean {
  return isRecord(value) && typeof value.at === "string" && typeof value.sourceTurnAt === "string" &&
    typeof value.threadId === "string" && isRecord(value.route) &&
    (value.route.model === undefined || typeof value.route.model === "string") &&
    (value.route.effort === undefined || (typeof value.route.effort === "string")) &&
    nonnegative(value.durationMs) && ["valid", "invalid", "failed", "cancelled"].includes(String(value.outcome)) &&
    (value.usage === undefined || isUsage(value.usage)) &&
    (value.estimatedCostUsd === undefined || nonnegative(value.estimatedCostUsd)) &&
    (value.error === undefined || typeof value.error === "string");
}

function isTurn(turn: unknown): boolean {
  return isRecord(turn) && (turn.publicTranscript === undefined || isPublicTranscript(turn.publicTranscript)) &&
    (turn.attemptIds === undefined || Array.isArray(turn.attemptIds) && turn.attemptIds.every(text)) && (turn.promptTrace === undefined || isPromptTrace(turn.promptTrace)) && optionalText(turn.scoutHandoff) &&
        optionalText(turn.memoryAttemptId) &&
        (turn.memoryAttemptIds === undefined || Array.isArray(turn.memoryAttemptIds) && turn.memoryAttemptIds.every(text)) &&
        (turn.fileEdits === undefined || turn.fileEdits === "none" || (typeof turn.fileEdits === "string" && /^[0-9a-f-]{36}$/.test(turn.fileEdits))) &&
        (turn.steeringRecordIds === undefined || (Array.isArray(turn.steeringRecordIds) && turn.steeringRecordIds.every(text))) &&
        (turn.steeringPrompts === undefined || (Array.isArray(turn.steeringPrompts) && turn.steeringPrompts.every(text))) &&
        typeof turn.prompt === "string" &&
        (turn.displayPrompt === undefined || typeof turn.displayPrompt === "string") &&
        (turn.attachments === undefined || (Array.isArray(turn.attachments) && turn.attachments.every(validImageAttachment))) &&
        (turn.intent === undefined || isIntent(turn.intent)) &&
        (turn.operation === undefined || validOperation(turn.operation)) &&
        typeof turn.result === "string" &&
        typeof turn.at === "string" &&
        (turn.route === undefined || (isRecord(turn.route) && (turn.route.model === undefined || typeof turn.route.model === "string") && (turn.route.effort === undefined || (typeof turn.route.effort === "string")))) &&
        (turn.routeNote === undefined || typeof turn.routeNote === "string") &&
        (turn.activities === undefined || (Array.isArray(turn.activities) && turn.activities.length <= 200 && turn.activities.every((activity: unknown) =>
          isRecord(activity) && ["thinking", "command", "files", "tool", "search", "plan"].includes(String(activity.category)) &&
          optionalText(activity.toolKind) && typeof activity.text === "string" && activity.text.length <= 2000 &&
          (activity.detail === undefined || (typeof activity.detail === "string" && activity.detail.length <= 12000)) &&
          (activity.outcome === undefined || activity.outcome === "success" || activity.outcome === "failure") &&
          (activity.durationMs === undefined || nonnegative(activity.durationMs)) &&
          (activity.tokens === undefined || nonnegative(activity.tokens))))) &&
        (turn.durationMs === undefined || (typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) && turn.durationMs >= 0)) &&
        (turn.usage === undefined || isUsage(turn.usage)) &&
        (turn.estimatedCostUsd === undefined || nonnegative(turn.estimatedCostUsd)) &&
        (turn.stages === undefined || (Array.isArray(turn.stages) && turn.stages.every(isStage))) &&
        (turn.routing === undefined || (Array.isArray(turn.routing) && turn.routing.every(isRouting))) &&
        (turn.artifacts === undefined || (Array.isArray(turn.artifacts) && turn.artifacts.every((artifact: unknown) => typeof artifact === "string" && (isAbsolute(artifact) || /^(?:\.pace\/)?artifacts\/[^/\\]+\.md$/.test(artifact))))) &&
        (turn.failed === undefined || typeof turn.failed === "boolean") &&
        (turn.cancelled === undefined || typeof turn.cancelled === "boolean");
}

function sessionRef(value: unknown): boolean {
  return isAgentIdentity(value) && typeof value.id === "string" && !!value.id;
}
function agentFields(value: Record<string, unknown>): boolean {
  const row = (item: unknown, current = false): boolean => {
    if (!isRecord(item)) return false;
    for (const key of ["route", "planRoute", "mainRoute"]) if (item[key] !== undefined && !isRoute(item[key])) return false;
    for (const key of ["agentSession", "mainAgentSession"]) if (item[key] !== undefined) {
      const ref = item[key];
      if (!sessionRef(ref)) return false;
      const route = key === "mainAgentSession" ? item.mainRoute : item.route;
      if (!current && isRecord(route) && isRecord(ref) && (route.agent !== ref.agent || route.backend !== ref.backend)) return false;
      if (key === "agentSession" && item.threadId !== undefined && isRecord(ref) && item.threadId !== ref.id) return false;
      if (key === "mainAgentSession" && item.mainThreadId !== undefined && isRecord(ref) && item.mainThreadId !== ref.id) return false;
    }
    return true;
  };
  if (!row(value, true)) return false;
  for (const key of ["attempts", "sideAnswers", "steeringRecords", "turns", "undoneTurns", "compactions", "checkpointGenerations"])
    if (value[key] !== undefined && (!Array.isArray(value[key]) || !(value[key] as unknown[]).every(item => row(item)))) return false;
  for (const turn of [...(Array.isArray(value.turns) ? value.turns : []), ...(Array.isArray(value.undoneTurns) ? value.undoneTurns : [])])
    if (isRecord(turn) && Array.isArray(turn.stages) && !turn.stages.every(item => row(item))) return false;
  if (value.verifier !== undefined && !row(value.verifier, true) || value.checkpoint !== undefined && !row(value.checkpoint)) return false;
  if (isRecord(value.activeTask) && value.activeTask.workflow !== undefined && !row(value.activeTask.workflow, true)) return false;
  if (isRecord(value.manualWorkflow) && isRecord(value.manualWorkflow.routes) &&
      !Object.values(value.manualWorkflow.routes).every(route => route === "vex" || isRoute(route))) return false;
  if (value.agentSessions !== undefined) {
    if (!isRecord(value.agentSessions)) return false;
    for (const [key, states] of Object.entries(value.agentSessions)) {
      if (!role(key) || !Array.isArray(states) || !states.every(state => isRecord(state) && sessionRef(state.ref) &&
          (state.settings === undefined || isNativeSettings(state.settings)) && optionalText(state.syncedThrough) &&
          (state.syncedAttempts === undefined || Array.isArray(state.syncedAttempts) && state.syncedAttempts.every(text)))) return false;
      const keys = states.map(state => JSON.stringify([state.ref.agent, state.ref.backend]));
      if (new Set(keys).size !== keys.length) return false;
    }
  }
  return true;
}

export function parseSession(value: unknown, project: string): Session | undefined {
  if (
    !isRecord(value) || value.schemaVersion !== 2 ||
    !isRoute(value.route) || !agentFields(value) ||
    typeof value.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(value.id) ||
    (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 120)) ||
    (value.pinned !== undefined && typeof value.pinned !== "boolean") ||
    (value.archived !== undefined && typeof value.archived !== "boolean") ||
    value.projectPath !== project ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !validNewFields(value) ||
    (value.threadId !== undefined && typeof value.threadId !== "string") ||
    (value.threadTurnCount !== undefined && (!Number.isInteger(value.threadTurnCount) || (value.threadTurnCount as number) < 0)) ||
    (value.contextByThread !== undefined && (!isRecord(value.contextByThread) ||
      !Object.entries(value.contextByThread).every(([id, reading]) => !!id && isContextMeasurement(reading)))) ||
    (value.compactions !== undefined && (!Array.isArray(value.compactions) || !value.compactions.every(isCompaction))) ||
    (value.checkpoint !== undefined && !isCheckpoint(value.checkpoint)) ||
    (value.checkpointGenerations !== undefined && (!Array.isArray(value.checkpointGenerations) ||
      !value.checkpointGenerations.every(isCheckpointGeneration))) ||
    !Array.isArray(value.turns) ||
    !value.turns.every(isTurn) ||
    (value.undoneTurns !== undefined && (!Array.isArray(value.undoneTurns) || !value.undoneTurns.every(isTurn))) ||
    !isRecord(value.route) ||
    (value.route.model !== undefined &&
      typeof value.route.model !== "string") ||
    (value.route.effort !== undefined &&
      !(typeof value.route.effort === "string")) ||
    (value.planRoute !== undefined && (!isRecord(value.planRoute) ||
      (value.planRoute.model !== undefined && typeof value.planRoute.model !== "string") ||
      (value.planRoute.effort !== undefined && !(typeof value.planRoute.effort === "string")))) ||
    (value.verifierThreadId !== undefined && (typeof value.verifierThreadId !== "string" || value.verifierThreadId.length > 200)) ||
    (value.activeSkills !== undefined && (!Array.isArray(value.activeSkills) ||
      !value.activeSkills.every((name: unknown) => typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(name)))) ||
    (value.autoLaunchSkills !== undefined && (!Array.isArray(value.autoLaunchSkills) || value.autoLaunchSkills.length > 32 ||
      !value.autoLaunchSkills.every((name: unknown) => typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(name)))) ||
    (value.autoLaunchThreadId !== undefined && (typeof value.autoLaunchThreadId !== "string" || !value.autoLaunchThreadId || value.autoLaunchThreadId.length > 200)) ||
    (value.skillOptions !== undefined && (!isRecord(value.skillOptions) ||
      !Object.entries(value.skillOptions).every(([name, option]) => /^[a-z0-9][a-z0-9_-]*$/i.test(name) && typeof option === "string" && option.length <= 80))) ||
    (value.tasks !== undefined && (!Array.isArray(value.tasks) || value.tasks.length > 100 ||
      !value.tasks.every((task: unknown) => isRecord(task) && typeof task.id === "string" && task.id.length <= 100 &&
        typeof task.text === "string" && task.text.length <= 500 && typeof task.completed === "boolean" &&
        (task.source === "user" || task.source === "agent")))) ||
    (value.activeTask !== undefined && (!isRecord(value.activeTask) ||
      typeof value.activeTask.originalRequest !== "string" || value.activeTask.originalRequest.length > 8000 ||
      !Array.isArray(value.activeTask.instructions) || value.activeTask.instructions.length > 12 ||
      !value.activeTask.instructions.every((item: unknown) => typeof item === "string" && item.length <= 4000) ||
      (value.activeTask.latestOutcome !== undefined &&
        (typeof value.activeTask.latestOutcome !== "string" || value.activeTask.latestOutcome.length > 2000)) ||
      (value.activeTask.failed !== undefined && typeof value.activeTask.failed !== "boolean"))) ||
    (value.deferredTurn !== undefined && (!isRecord(value.deferredTurn) ||
      typeof value.deferredTurn.prompt !== "string" || (!value.deferredTurn.prompt.trim() && !hasDeferredAttachments(value.deferredTurn)) ||
      typeof value.deferredTurn.retryAt !== "string" || !Number.isFinite(Date.parse(value.deferredTurn.retryAt)) ||
      !Number.isInteger(value.deferredTurn.attempt) || (value.deferredTurn.attempt as number) < 1 ||
      (value.deferredTurn.reason !== undefined && !["usage", "network", "capacity"].includes(String(value.deferredTurn.reason))) ||
      (value.deferredTurn.intent !== undefined && !isIntent(value.deferredTurn.intent)) ||
      (value.deferredTurn.displayPrompt !== undefined && typeof value.deferredTurn.displayPrompt !== "string"))) ||
    (value.kind !== undefined && value.kind !== "normal" && value.kind !== "planning") ||
    (value.plan !== undefined && (typeof value.plan !== "string" || value.plan.length > 50000)) ||
    (value.planArtifact !== undefined && (typeof value.planArtifact !== "string" || !(isAbsolute(value.planArtifact) || /^(?:\.pace\/)?artifacts\/[^/\\]+\.pace-plan\.md$/.test(value.planArtifact)))) ||
    (value.pendingPlanArtifact !== undefined && (typeof value.pendingPlanArtifact !== "string" || !/^artifacts\/[^/\\]+\.pace-plan\.md$/.test(value.pendingPlanArtifact))) ||
    (value.routingMode !== "auto" && value.routingMode !== "manual")
    || (value.manualWorkflow !== undefined && !isManualWorkflow(value.manualWorkflow))
  )
    return undefined;
  const session = { ...value, ...(value.accountingIncomplete === undefined && value.attempts === undefined && value.turns.length ? { accountingIncomplete: true } : {}), ...(value.queuedPrompts === undefined ? {} : { queuedPrompts: queuedOperations(value.queuedPrompts, value.id, value.steeringRecords, value.dispatchedOperations, value.deferredTurn, value.turns) }) } as Session;
  session.route = migrateCodexRoute(session.route);
  if (session.planRoute) session.planRoute = migrateCodexRoute(session.planRoute);
  if (session.verifier) session.verifier = { ...session.verifier, route: migrateCodexRoute(session.verifier.route) };
  if (session.activeTask?.workflow?.mainRoute) session.activeTask = { ...session.activeTask, workflow: { ...session.activeTask.workflow, mainRoute: migrateCodexRoute(session.activeTask.workflow.mainRoute) } };
  if (session.manualWorkflow) session.manualWorkflow = { ...session.manualWorkflow, routes: Object.fromEntries(Object.entries(session.manualWorkflow.routes).map(([role, route]) => [role, route === "vex" ? route : migrateCodexRoute(route!)])) };
  // Active native references migrate; historical attempts retain their original author.
  if (session.agentSession) session.agentSession = migrateCodexRoute(session.agentSession);
  if (session.verifier?.agentSession) session.verifier = { ...session.verifier, agentSession: migrateCodexRoute(session.verifier.agentSession) };
  if (session.activeTask?.workflow?.mainAgentSession) session.activeTask = { ...session.activeTask, workflow: { ...session.activeTask.workflow, mainAgentSession: migrateCodexRoute(session.activeTask.workflow.mainAgentSession) } };
  if (session.agentSessions) {
    session.agentSessions = structuredClone(session.agentSessions);
    for (const states of Object.values(session.agentSessions)) {
      const old = states?.find(state => state.ref.agent === "codex" && state.ref.backend === "app-server");
      if (old && !states!.some(state => state.ref.agent === "codex" && state.ref.backend === "acp")) states!.push({ ...old, ref: migrateCodexRoute(old.ref) });
    }
  }
  if (session.contextByThread) {
    session.contextByThread = { ...session.contextByThread };
    for (const [key, context] of Object.entries(session.contextByThread)) {
      try {
        const [agent, backend, id] = JSON.parse(key);
        if (agent === "codex" && backend === "app-server") session.contextByThread[JSON.stringify([agent, "acp", id])] ??= context;
      } catch { /* Older opaque keys remain historical data. */ }
    }
  }
  return session;
}

export function parseSessionSummary(value: unknown, project: string): Session | undefined {
  if (
    !isRecord(value) || value.schemaVersion !== 2 || !isRoute(value.route) || !agentFields(value) ||
    typeof value.id !== "string" ||
    !/^[0-9a-f-]{36}$/.test(value.id) ||
    (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 120)) ||
    (value.pinned !== undefined && typeof value.pinned !== "boolean") ||
    (value.archived !== undefined && typeof value.archived !== "boolean") ||
    value.projectPath !== project ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" || !validNewFields(value)
  ) {
    return undefined;
  }

  return conversationMetadata(value as Session);
}

/** Keep picker fields and pending-work admission state, never execution history. */
export function conversationMetadata(value: Session): Session {

  const firstTurnPrompt = Array.isArray(value.turns) && isRecord(value.turns[0]) && typeof value.turns[0].prompt === "string"
    ? value.turns[0].prompt
    : undefined;

  const route = structuredClone(value.route);

  const deferredTurn = isRecord(value.deferredTurn) &&
    typeof value.deferredTurn.prompt === "string" &&
    typeof value.deferredTurn.retryAt === "string" &&
    typeof value.deferredTurn.attempt === "number"
      ? {
          prompt: value.deferredTurn.prompt,
          retryAt: value.deferredTurn.retryAt,
          attempt: value.deferredTurn.attempt,
          ...(value.deferredTurn.reason === "usage" || value.deferredTurn.reason === "network" || value.deferredTurn.reason === "capacity" ? { reason: value.deferredTurn.reason as "usage" | "network" | "capacity" } : {}),
          ...(isIntent(value.deferredTurn.intent) ? { intent: value.deferredTurn.intent } : {}),
          ...(typeof value.deferredTurn.displayPrompt === "string" ? { displayPrompt: value.deferredTurn.displayPrompt } : {}),
          ...(Array.isArray(value.deferredTurn.attachments) && value.deferredTurn.attachments.every(validImageAttachment) ? { attachments: structuredClone(value.deferredTurn.attachments) } : {}),
          ...(validOperation(value.deferredTurn.operation) ? { operation: structuredClone(value.deferredTurn.operation) } : {}),
        }
      : undefined;

  return {
    schemaVersion: 2,
    metadataOnly: true,
    ...(value.legacySourceId ? { legacySourceId: value.legacySourceId } : {}),
    id: value.id,
    kind: value.kind === "planning" ? "planning" : "normal",
    title: typeof value.title === "string" ? value.title : undefined,
    pinned: value.pinned === true,
    archived: value.archived === true,
    projectPath: value.projectPath,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    routingMode: value.routingMode === "manual" ? "manual" : "auto",
    route,
    ...(value.planRoute ? { planRoute: structuredClone(value.planRoute) } : {}),
    ...(value.manualWorkflow ? { manualWorkflow: structuredClone(value.manualWorkflow) } : {}),
    ...(value.verifier ? { verifier: { ...structuredClone(value.verifier), tasks: undefined } } : {}),
    ...(value.agentSession ? { agentSession: structuredClone(value.agentSession) } : {}),
    ...(value.agentSessions ? { agentSessions: structuredClone(value.agentSessions) } : {}),
    ...(value.activeTask ? { activeTask: structuredClone(value.activeTask) } : {}),
    ...(typeof value.verifierThreadId === "string" ? { verifierThreadId: value.verifierThreadId } : {}),
    deferredTurn,
    queuedPrompts: queuedOperations(value.queuedPrompts, value.id, value.steeringRecords, value.dispatchedOperations, value.deferredTurn, value.turns),
    ...(value.revision === undefined ? {} : { revision: value.revision }),
    ...(value.accountingIncomplete === undefined ? {} : { accountingIncomplete: value.accountingIncomplete }),
    ...((value.attempts ?? []).some(attempt => ["running", "awaiting_user"].includes(attempt.status)) ? {
      attempts: value.attempts!.filter(attempt => ["running", "awaiting_user"].includes(attempt.status)).map(attempt => ({
        id: attempt.id, taskId: attempt.taskId, generation: attempt.generation,
        stage: attempt.stage, role: attempt.role, status: attempt.status,
        route: structuredClone(attempt.route), agentSession: structuredClone(attempt.agentSession), threadId: attempt.threadId, startedAt: attempt.startedAt, observations: [],
      })),
    } : {}),
    turns: firstTurnPrompt ? [{ prompt: firstTurnPrompt, result: "", at: value.createdAt }] : [],
  };
}
