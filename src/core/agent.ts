import type { ApprovalMode, NoticeDurability, Route, SystemNoticeIntent, Task, Usage } from "../shared/types.js";
import type { ContextMeasurement } from "../shared/types.js";
import type {
  AcpConnectionState,
  AcpFailureMetadata,
  AcpSessionState,
  AgentCapabilities,
  CapabilityStatus,
  RunnerMode,
} from "../shared/acp-contracts.js";

export type { CapabilityStatus, AgentCapabilities, RunnerMode, AcpConnectionState, AcpFailureMetadata };
export type ApprovalDecision = "accept" | "decline" | { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
export type CompactionResult = {
  threadId: string; agentSession?: import("../shared/types.js").AgentSessionRef;
  outcome: "completed" | "failed" | "cancelled"; durationMs: number;
  usage?: Usage; error?: string; turnId?: string; route: Route; knownUsage?: Usage; usageComplete: boolean;
};
export type UserQuestion = { id: string; header: string; question: string; description?: string; required?: boolean; multiple?: boolean; schema?: Record<string, unknown>; options: { label: string; value?: string; description: string }[]; isOther: boolean; isSecret: boolean; noteField?: UserQuestion };
export type UserAnswers = Record<string, { answers: string[] }>;
export type Progress = (
  | { kind: "acpState"; sessionId: string; state: AcpSessionState; removedPlanIds?: string[]; merge?: boolean }
  | { kind: "connection"; state: AcpConnectionState; detail?: string; attempt?: number; maxAttempts?: number }
  | { kind: "auth"; state: string; accounts: import("@agentclientprotocol/sdk/unstable").AuthAccount[]; agent?: string }
  | { kind: "mcpSession"; sessionId: string; agent: import("../shared/usage.js").AgentName; lifecycle: import("./mcp/types.js").McpSessionLifecycle; servers: import("./mcp/types.js").McpSessionServerEntry[] }
  | { kind: "userMessage"; id: string; text: string; content: unknown[] }
  | { kind: "process"; pid: number; worker?: "acp" }
  | { kind: "prompt"; threadId: string; input: unknown[] }
  | { kind: "handoff"; text: string }
  | { kind: "steering"; steer?: (prompt: string) => Promise<void> }
  | { kind: "status" | "error" | "thread" | "system"; text: string; severity?: string; intent?: SystemNoticeIntent; noticeType?: "routing"; durability?: NoticeDurability; dedupeKey?: string }
  | { kind: "message"; text: string; id?: string; completed?: boolean; content?: unknown[] }
  | { kind: "route"; route: Route }
  | { kind: "usage"; usage: Usage }
  | { kind: "activity"; id: string; category: "thinking" | "command" | "files" | "tool" | "search" | "plan"; title: string; toolKind?: string; owner?: "acp_tool" | "pace_shell"; data?: unknown; detail?: string; completed: boolean; outcome?: "success" | "failure" }
  | { kind: "tasks"; items: (Pick<Task, "text" | "completed"> & Pick<Partial<Task>, "priority" | "status">)[] }
  | { kind: "question"; id: string; message?: string; questions: UserQuestion[]; respond: (answers: UserAnswers) => void }
  | { kind: "questionResolved"; id: string }
  | { kind: "approval"; id: string; command: string; cwd?: string; reason?: string; toolCall?: unknown; network?: boolean; options?: { optionId: string; name: string; kind: string }[]; respond: (decision: ApprovalDecision) => void })
 & { taskId?: string; role?: import("../shared/types.js").AgentRole; attemptId?: string };
export type Execution = {
  agentSession?: import("../shared/types.js").AgentSessionRef;
  threadId?: string;
  result: string;
  completed: boolean;
  stopReason?: string;
  turnId?: string;
  route?: Route;
  knownUsage?: Usage;
  usageComplete?: boolean;
  usage?: Usage;
  context?: ContextMeasurement;
};
export class AgentRunError extends Error {
  constructor(
    message: string,
    readonly usage?: Usage,
    readonly context?: ContextMeasurement,
    readonly accounting?: { agentSession?: import("../shared/types.js").AgentSessionRef; threadId?: string; turnId?: string; route: Route; stopReason?: string; knownUsage?: Usage; usageComplete: boolean },
    readonly failure?: AcpFailureMetadata,
  ) {
    super(message);
    this.name = "Error";
  }
}
export class SteeringNotInjectedError extends Error {}
export interface AgentRunner {
  readonly identity?: import("../shared/types.js").AgentIdentity;
  readonly capabilities?: AgentCapabilities;
  checkCompatibility?(agent: string, signal?: AbortSignal): Promise<{ compatible: boolean; reason?: string }>;
  readUsage?(project?: string): Promise<readonly import("../shared/usage.js").AgentUsage[]>;
  resumeReference?(ref: import("../shared/types.js").AgentSessionRef, route: Route): import("../shared/types.js").AgentSessionRef | undefined;
  compact?(threadId: string, project: string, route: Route, onProgress: (progress: Progress) => void | Promise<void>, signal?: AbortSignal): Promise<CompactionResult>;
  run(
    prompt: string,
    project: string,
    route: Route,
    threadId: string | undefined,
    onProgress: (progress: Progress) => void | Promise<void>,
    signal?: AbortSignal,
    mode?: RunnerMode,
    artifactWritableRoots?: string[],
    approvalMode?: ApprovalMode,
    artifactDirectory?: string,
    memory?: { resolved?: import("./memory/resolved.js").ResolvedMemory; scope?: import('./memory/access.js').MemoryScope; global?: import('./memory/global.js').GlobalMemory; recallQuery?: string; disabled?: boolean },
    approvalPolicy?: import("../shared/types.js").AcpApprovalPolicy,
    attachments?: readonly import("../shared/attachments.js").ImageAttachment[],
  ): Promise<Execution>;
}
