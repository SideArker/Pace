import type { ImageAttachment } from "./attachments.js";
export type { AttachmentKind, ImageAttachment, ImageMimeType } from "./attachments.js";
import type {
  AcpFailureMetadata,
  AcpSessionState,
  AgentCapabilities,
  LockOwner,
  PriceSnapshot,
  PromptSection,
  RunnerMode,
} from "./acp-contracts.js";
export type StageRecord = {
  objective: string;
  route: Route;
  durationMs: number;
  usage?: Usage;
  estimatedCostUsd?: number;
  handoff?: string;
};
export type RoutingRecord = {
  objective: string;
  choice: string;
  choiceLabel?: string;
  confidence: number;
  probabilities: Record<string, number>;
  attempts: number;
};
export type PromptTrace = {
  version: 1;
  request: string;
  workflow?: string;
  sections: PromptSection[];
  calls: { mode: RunnerMode; route: Route; assembledPrompt: string; resumedThreadId?: string; threadId?: string; input?: unknown[] }[];
  vex: { objective: string; request: unknown; decision?: unknown; error?: string }[];
};
export type Effort = string;
export type Usage = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
};
export type AgentIdentity = { agent: string; backend: string };
export type NativeSettings = { options?: Record<string, string | boolean>; modeId?: string; profileId?: string };
export type AgentSessionRef = AgentIdentity & { id: string };
export type AgentSessionState = { ref: AgentSessionRef; settings?: NativeSettings; syncedThrough?: string; syncedAttempts?: string[] };
export type ModelOption = AgentIdentity & {
  capabilities?: AgentCapabilities;
  settings?: Record<string, { id: string; values: string[]; default?: string }>;
  model: string;
  efforts: Effort[];
  defaultEffort?: Effort;
  enabled?: boolean;
};
export type Route = AgentIdentity & { model?: string; effort?: Effort; settings?: NativeSettings; selection?: "vex" };
export type ManualWorkflow = {
  shape: "single" | "scout" | "plan" | "scout_plan" | "plan_execute" | "scout_plan_execute" | "plan_verify";
  routes: Partial<Record<"scout" | "plan" | "final", Route | "vex">>;
};
/** Transitional permissions for native Codex and Pace Bash, not a shared agent sandbox policy. */
export type ApprovalMode = "full-access" | "request-approval" | "limited";
export type AcpApprovalPolicy = {
  byAgent?: Record<string, string>;
  byModel?: Record<string, string>;
};
export type Task = { status?: string; priority?: string; id: string; text: string; completed: boolean; source: "user" | "agent" };
export type TurnActivity = {
  data?: unknown;
  category: "thinking" | "command" | "files" | "tool" | "search" | "plan";
  toolKind?: string;
  text: string;
  detail?: string;
  outcome?: "success" | "failure";
  durationMs?: number;
  tokens?: number;
};
export type ContextMeasurement = {
  tokens: number;
  windowTokens: number;
  cost?: import("@agentclientprotocol/sdk/unstable").Cost | null;
  model?: string;
};
export type UsageDisplayMode = "smart" | "pinned" | "off";
export type UsageDisplayConfig = {
  mode: UsageDisplayMode;
  pinned?: string[];
  maxBars?: number;
};
export type UiMode = "fullscreen" | "inline";
export type DockMode = "auto" | "right" | "bottom" | "hidden";
export type NotificationMode = "off" | "always";
export type NotificationConfig = {
  mode: NotificationMode;
  notifyOnFailure?: boolean;
  notifyOnAttention?: boolean;
};
export type TranscriptConfig = {
  expandOutputs?: boolean;
  copyOnSelect?: boolean;
  imagePreview?: "auto" | "text";
};
export type SystemNoticeIntent = "routing" | "diagnostic" | "notice" | "memory" | "mcp" | "auth" | "session" | "transient";
export type NoticeDurability = "durable" | "transient";
export type Config = {
  schemaVersion: 2;
  setupVersion?: number;
  uiMode?: UiMode;
  dockMode?: DockMode;
  colorScheme?: import("./colors.js").ColorScheme;
  seasonalThemeApplied?: string;
  models: ModelOption[];
  defaultRoute: Route;
  routingMode: "auto" | "manual";
  approvalMode?: ApprovalMode;
  acpApprovalPolicy?: AcpApprovalPolicy;
  skillFolder?: string | null;
  disabledSkills?: string[];
  autoLaunchSkills?: string[];
  usageDisplay?: UsageDisplayConfig;
  notifications?: NotificationConfig;
  transcript?: TranscriptConfig;
};
export type PublicEntry = {
  id: string; at: string; attemptId?: string; role: AgentRole;
  kind: "message" | "user" | "activity" | "question" | "system";
  severity?: string;
  intent?: SystemNoticeIntent;
  noticeType?: "routing";
  durability?: NoticeDurability;
  dedupeKey?: string;
  text: string; content?: unknown[]; attachments?: ImageAttachment[]; activity?: TurnActivity; streaming?: boolean;
};
export type TurnSummary = {
  publicTranscript?: PublicEntry[];
  attemptIds?: string[];
  memoryAttemptId?: string;
  memoryAttemptIds?: string[];
  scoutHandoff?: string;
  promptTrace?: PromptTrace;
  operation?: QueuedOperation;
  steeringPrompts?: string[];
  steeringRecordIds?: string[];
  /** A saved file edit record, or "none" when a snapshot found no changes. */
  fileEdits?: string;
  prompt: string;
  displayPrompt?: string;
  attachments?: ImageAttachment[];
  intent?: OperationIntent;
  result: string;
  at: string;
  route?: Route;
  routeNote?: string;
  systemMessages?: string[];
  activities?: TurnActivity[];
  questions?: { question: string; answer: string }[];
  durationMs?: number;
  artifacts?: string[];
  usage?: Usage;
  stages?: StageRecord[];
  routing?: RoutingRecord[];
  estimatedCostUsd?: number;
  failed?: boolean;
  cancelled?: boolean;
};
export type CompactionRecord = {
  attemptId?: string;
  knownUsage?: Usage;
  usageComplete?: boolean;
  knownCostUsd?: number;
  at: string;
  agentSession?: AgentSessionRef;
  threadId: string;
  route: Route;
  durationMs: number;
  outcome: "completed" | "failed" | "cancelled";
  usage?: Usage;
  estimatedCostUsd?: number;
  error?: string;
};
export type CheckpointNote = {
  complete: true;
  goal: string;
  constraints: string[];
  findings: { detail: string; file?: string }[];
  changes: { detail: string; file?: string }[];
  checks: { command: string; outcome: string }[];
  unfinished: string[];
  questions: string[];
  risks: string[];
};
export type CheckpointRecord = {
  createdAt: string;
  sourceTurnAt: string;
  agentSession?: AgentSessionRef;
  threadId: string;
  route: Route;
  note: CheckpointNote;
  durationMs: number;
  usage?: Usage;
  estimatedCostUsd?: number;
};
export type CheckpointGeneration = {
  at: string;
  sourceTurnAt: string;
  agentSession?: AgentSessionRef;
  threadId: string;
  route: Route;
  durationMs: number;
  outcome: "valid" | "invalid" | "failed" | "cancelled";
  usage?: Usage;
  estimatedCostUsd?: number;
  error?: string;
};
export type SessionKind = "normal" | "planning";
export type OperationIntent = "verify_plan" | "execute_plan" | "revise_plan" | "continue_verify" | "aside" | "adopt_side";
export type AgentRole = "main" | "scout" | "verifier" | "aside" | "status";
export type QueuedOperation = {
  id: string; text: string; intent?: OperationIntent;
  sessionId: string; taskId?: string; role: AgentRole; sourceSideId?: string;
  attachments?: ImageAttachment[];
};
export type QueuedOperationLifecycleState =
  | "waiting"
  | "dispatched"
  | "delivered"
  | "completed"
  | "interrupted";
export type DispatchedOperationRecord = {
  id: string;
  operation: QueuedOperation;
  state: QueuedOperationLifecycleState;
  claimedAt: string;
  dispatchedAt?: string;
  deliveredAt?: string;
  completedAt?: string;
  attemptId?: string;
  outcome?: "succeeded" | "failed" | "cancelled" | "deferred" | "uncertain";
  error?: string;
};
export type WorkflowShape = "single" | "scout" | "plan" | "scout_plan";
export type TaskAssessment = "closed" | "partial" | "unknown";
export type WorkflowState = {
  version: 1; generation: number; shape: WorkflowShape; stage: "scout" | "plan" | "final";
  status?: StageAttempt["status"];
  mainRoute?: Route; mainAgentSession?: AgentSessionRef; mainThreadId?: string; scoutHandoff?: string;
  source: "vex" | "user" | "policy"; needsAssessment?: boolean;
};
export type AttemptObservation = {
  kind: "activity" | "tasks" | "answer" | "artifacts";
  /** Stable ACP event identity when the observation came from a streamed event. */
  eventId?: string;
  text?: string; items?: Pick<Task, "text" | "completed">[]; paths?: string[];
};
export type SteeringRecord = {
  version: 1; id: string; sessionId: string; taskId?: string;
  turnKey: string; attemptId?: string; agentSession?: AgentSessionRef; threadId?: string; role: AgentRole;
  text: string; state: "pending" | "delivered" | "unknown";
  createdAt: string; deliveredAt?: string; error?: string;
  inactive?: boolean;
};
export type AssessmentEvidence = {
  id: string; attemptId: string; observationIndex: number;
  source: AttemptObservation["kind"]; paths?: string[];
  verification: "reported";
};
export type CriterionAssessment = {
  id: string; criterion: string; required: boolean;
  status: "satisfied" | "partial" | "unknown";
  evidenceIds: string[]; missing: string[]; uncertainty: string[];
};
export type CompletionAssessment = {
  value: TaskAssessment; evidence: number; decisionId: string;
  version?: 1; proposedValue?: TaskAssessment; criteria?: CriterionAssessment[];
  evidenceCatalog?: AssessmentEvidence[]; limitations?: string[];
};
export type PromptProfile = {
  schemaVersion: 1; profileId: string; profileVersion: string; fingerprint: string;
};
export type DecisionAttempt = {
  attempt: number; retry: boolean; durationMs: number;
  status: "success" | "error" | "cancelled"; error?: string;
};
export type VexProjection = {
  version: 1; truncated: boolean; originalBytes: number; finalBytes: number;
  maxBytes: number; omittedClasses: string[]; requiredEvidenceOmitted: boolean;
};
export type StageAttempt = {
  publicTranscript?: PublicEntry[];
  publicTurnAt?: string;
  publicInactive?: boolean;
  publicRequest?: { id: string; text: string; display?: boolean };
  owner?: LockOwner;
  memoryProvenance?: { projectId: string; branch?: string; commit?: string };
  taskCriteria?: { id: string; text: string; required: boolean }[];
  pricing?: PriceSnapshot;
  id: string; taskId: string; generation: number; stage: string; role: AgentRole;
  status: "pending" | "running" | "completed" | "failed" | "cancelled" | "awaiting_user";
  route: Route; agentSession?: AgentSessionRef; threadId?: string; turnId?: string; stopReason?: string; startedAt: string; finishedAt?: string;
  durationMs?: number; result?: string; error?: string; handoff?: string; acpFailure?: AcpFailureMetadata;
  usage?: Usage; knownUsage?: Usage; usageComplete?: boolean; estimatedCostUsd?: number; knownCostUsd?: number;
  observations: AttemptObservation[];
  assessment?: CompletionAssessment;
};
export type ControlRecord = {
  requests?: number; failed?: boolean; error?: string;
  promptProfile?: PromptProfile | "unknown"; requestAttempts?: DecisionAttempt[];
  projection?: VexProjection; usage?: "unknown"; costUsd?: "unknown";
  id: string; taskId?: string; attemptId?: string; stage?: string; role: AgentRole;
  objective: string; choice: string; confidence: number; probabilities: Record<string, number>;
  durationMs: number; at: string; source: "vex" | "user" | "policy"; contextAction: "continue";
};
export type SideAnswer = {
  id: string; taskId?: string; attemptId: string; question: string; snapshotAt: string;
  result?: string; error?: string; route: Route; agentSession?: AgentSessionRef; threadId?: string; adopted?: boolean;
};
export type RoleState = { route: Route; agentSession?: AgentSessionRef; threadId?: string; threadTurnCount?: number; context?: ContextMeasurement; tasks?: Task[] };
export type ActiveTask = {
  criteria?: { id: string; text: string; required: boolean }[];
  constraints?: string[];
  originalRequest: string; instructions: string[]; latestOutcome?: string; failed?: boolean;
  id?: string; workflow?: WorkflowState; assessment?: TaskAssessment;
};
export type FileReviewRecord = {
  fileEdits: string;
  previous: { path: string; decision?: "accepted" | "rejected" }[];
  restoredPaths: string[];
};
export type Session = {
  acpSessions?: Record<string, AcpSessionState>;
  schemaVersion: 2;
  legacySourceId?: string;
  agentSessions?: Partial<Record<AgentRole, AgentSessionState[]>>;
  /** Picker/recovery metadata is not a writable conversation snapshot. */
  metadataOnly?: true;
  memoryRevision?: string;
  memoryRetractedAttempts?: string[];
  steeringRecords?: SteeringRecord[];
  accountingIncomplete?: boolean;
  revision?: number;
  attempts?: StageAttempt[];
  controlDecisions?: ControlRecord[];
  sideAnswers?: SideAnswer[];
  verifier?: RoleState;
  executionSource?: { sessionId: string; taskId?: string; artifact?: string; plan: string; prompt?: string; operationId?: string };
  id: string;
  kind?: SessionKind;
  plan?: string;
  planArtifact?: string;
  pendingPlanArtifact?: string;
  planRoute?: Route;
  verifierThreadId?: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  projectPath: string;
  agentSession?: AgentSessionRef;
  threadId?: string;
  threadTurnCount?: number;
  contextByThread?: Record<string, ContextMeasurement>;
  createdAt: string;
  updatedAt: string;
  routingMode: "auto" | "manual";
  route: Route;
  manualWorkflow?: ManualWorkflow;
  activeSkills?: string[];
  autoLaunchSkills?: string[];
  autoLaunchThreadId?: string;
  tasks?: Task[];
  activeTask?: ActiveTask;
  deferredTurn?: { operation?: QueuedOperation; prompt: string; retryAt: string; attempt: number; reason?: "usage" | "network" | "capacity"; intent?: OperationIntent; displayPrompt?: string; attachments?: ImageAttachment[] };
  queuedPrompts?: (string | QueuedOperation)[];
  dispatchedOperations?: DispatchedOperationRecord[];
  skillOptions?: Record<string, string>;
  turns: TurnSummary[];
  undoneTurns?: TurnSummary[];
  fileReviews?: Record<string, Record<string, "accepted" | "rejected">>;
  lastFileReview?: FileReviewRecord | { records: FileReviewRecord[] };
  compactions?: CompactionRecord[];
  checkpoint?: CheckpointRecord;
  checkpointGenerations?: CheckpointGeneration[];
};
export type Notice = (message: string) => void;
