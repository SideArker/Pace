/** Canonical wire contract. Mirror to Pace/src/remote/protocol.ts with scripts/sync-protocol.mjs. */
import { z } from 'zod';

export const VERSION = 2 as const;
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_TEXT_BYTES = 256 * 1024;
export const id = z.uuid();
const text = z.string().min(1).max(32000);
const target = { projectId: z.string().regex(/^[a-f0-9]{64}$/), sessionId: id };
const nativeSettings = z.object({ modeId: z.string().max(200).optional(), profileId: z.string().max(200).optional(), options: z.record(z.string().max(200), z.union([z.string().max(2000), z.boolean()])).optional() }).strict();
export const routeSchema = z.object({ agent: z.string().min(1).max(100), backend: z.string().min(1).max(100), model: z.string().min(1).max(200).optional(), effort: z.string().min(1).max(100).optional(), settings: nativeSettings.optional(), selection: z.literal('vex').optional() }).strict();
const decisionSchema = z.union([z.enum(['accept', 'decline']), z.object({ outcome: z.literal('selected'), optionId: z.string().min(1).max(2000) }).strict(), z.object({ outcome: z.literal('cancelled') }).strict()]);
export const approvalModeSchema = z.enum(['full-access', 'request-approval', 'limited']);
const methods = {
  'projects.list': z.object({}).strict(),
  'sessions.list': z.object({ projectId: target.projectId }).strict(),
  'sessions.create': z.object({ projectId: target.projectId, kind: z.enum(['normal', 'planning']).default('normal') }).strict(),
  'sessions.update': z.object({ ...target, title: z.string().trim().min(1).max(120).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() }).strict(),
  'sessions.delete': z.object({ ...target }).strict(),
  'sessions.search': z.object({ projectId: target.projectId, query: z.string().trim().min(2).max(120) }).strict(),
  'sessions.snapshot': z.object({ ...target, turnOffset: z.number().int().min(0).default(0), latest: z.boolean().optional(), transcriptRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  'sessions.activity': z.object({ ...target, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(40) }).strict(),
  'sessions.activityText': z.object({ ...target, activityId: z.string().min(1).max(300), offset: z.number().int().min(0).default(0) }).strict(),
  'sessions.turnText': z.object({ ...target, turnIndex: z.number().int().min(0), field: z.enum(['prompt', 'displayPrompt', 'result']), offset: z.number().int().min(0).default(0), transcriptRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  'prompts.send': z.object({ ...target, prompt: text, key: id }).strict(),
  'queue.remove': z.object({ ...target, index: z.number().int().min(0).max(99) }).strict(),
  'turn.cancel': z.object({ ...target }).strict(),
  'interaction.answer': z.object({ ...target, interactionId: id, attemptId: z.string().min(1).max(200), requestId: z.string().min(1).max(2000), decision: decisionSchema.optional(), answers: z.record(z.string().max(200), z.object({ answers: z.array(z.string().max(32000)).max(20) }).strict()).optional() }).strict(),
  'routing.set': z.object({ ...target, mode: z.enum(['auto', 'manual']), route: routeSchema }).strict(),
  'approval.set': z.object({ mode: approvalModeSchema }).strict(),
  'agents.list': z.object({}).strict(),
  'modes.set': z.object({ ...target, modeId: z.string().min(1).max(200) }).strict(),
  'models.list': z.object({}).strict(),
  'usage.get': z.object({ agent: z.enum(['codex', 'agy']).default('codex') }).strict(),
  'skills.list': z.object({}).strict(),
  'plan.run': z.object({ ...target, action: z.enum(['verify', 'execute']), key: id }).strict(),
  'task.run': z.object({ ...target, taskId: z.string().max(200), key: id }).strict(),
  'artifacts.list': z.object({ ...target }).strict(),
  'reader.read': z.object({ ...target, path: z.string().min(1).max(1024), offset: z.number().int().min(0).default(0) }).strict(),
  'diff.list': z.object({ ...target, editId: id }).strict(),
  'diff.read': z.object({ ...target, editId: id, path: z.string().min(1).max(1024), offset: z.number().int().min(0).default(0) }).strict(),
  'diff.change': z.object({ ...target, editId: id, path: z.string().min(1).max(1024), direction: z.enum(['undo', 'redo']) }).strict(),
  'devices.list': z.object({}).strict(),
  'devices.revoke': z.object({ deviceId: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  'notifications.register': z.object({ token: z.string().regex(/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{10,200}\]$/) }).strict(),
} as const;
export type Method = keyof typeof methods;
export type Params<M extends Method> = z.input<(typeof methods)[M]>;
export type Request = { [M in Method]: { v: 2; id: string; method: M; params: z.output<(typeof methods)[M]> } }[Method];
const envelope = z.object({ v: z.literal(VERSION), id, method: z.enum(Object.keys(methods) as [Method, ...Method[]]), params: z.unknown() }).strict();
export function parseRequest(input: unknown): Request {
  const request = envelope.parse(input);
  return { ...request, params: methods[request.method].parse(request.params) } as Request;
}
export const pairingSchema = z.object({ v: z.literal(VERSION), address: z.url().max(512), fingerprint: z.string().regex(/^[a-f0-9]{64}$/), token: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int().positive() }).strict();
export type Pairing = z.infer<typeof pairingSchema>;
export type RemoteError = { code: 'INVALID_REQUEST' | 'UNAUTHORIZED' | 'CONFLICT' | 'NOT_FOUND' | 'LIMIT' | 'INTERNAL'; message: string };
export type Response = { v: 2; id: string; ok: true; data: unknown } | { v: 2; id: string; ok: false; error: RemoteError };
export type RemoteEvent = { v: 2; type: 'changed'; cursor: string; projectId: string; sessionId: string };
export type Route = z.infer<typeof routeSchema>;
export type PendingInteraction = {
  id: string; attemptId: string; requestId: string; options?: { optionId: string; name: string; kind: string }[]; kind: 'approval' | 'question'; command?: string; cwd?: string; reason?: string; network?: boolean;
  message?: string; questions?: { id: string; header: string; question: string; description?: string; required?: boolean; multiple?: boolean; schema?: Record<string, unknown>; options: { label: string; value?: string; description: string }[]; isOther: boolean; isSecret: boolean }[];
};
export type Turn = { prompt: string; displayPrompt?: string; result: string; at: string; fileEdits?: string; artifacts?: string[]; failed?: boolean; cancelled?: boolean; route?: Route; durationMs?: number; usage?: Record<string, number> };
export type Session = {
  id: string; title?: string; pinned?: boolean; archived?: boolean; kind?: 'normal' | 'planning'; plan?: string; planArtifact?: string;
  projectPath: string; routingMode: 'auto' | 'manual'; route: Route; updatedAt: string;
  turns: Turn[]; queuedPrompts?: string[]; tasks?: { id: string; text: string; completed: boolean; source: string }[];
  queuedOperations?: { id: string; text: string; intent?: string; sessionId: string; taskId?: string; role: string; sourceSideId?: string }[];
  sideAnswers?: { id: string; taskId?: string; attemptId: string; question: string; snapshotAt: string; route: Route; result?: string; error?: string; adopted?: boolean }[];
  agentSession?: { agent: string; backend: string; id: string };
  contextByThread?: Record<string, { tokens: number; windowTokens: number; model?: string }>; threadId?: string;
};
export type SessionSummary = Pick<Session, 'id' | 'title' | 'pinned' | 'archived' | 'kind' | 'projectPath' | 'routingMode' | 'route' | 'updatedAt'> & { totalTurns: number; state: 'running' | 'waiting' | 'idle' | 'failed' | 'completed' | 'cancelled'; latestActivity?: string };
export type ActivityEntry = { id: string; kind: 'attempt' | 'activity' | 'tasks' | 'answer' | 'artifacts' | 'decision' | 'steering' | 'side-answer' | 'workflow'; at: string; title: string; text?: string; status?: string; role?: string; attemptId?: string; paths?: string[]; route?: Route; truncated?: boolean };
export type ActivityPage = { items: ActivityEntry[]; offset: number; nextOffset: number | null; total: number };
export type ActivityTextPage = { activityId: string; offset: number; nextOffset: number | null; totalChars: number; text: string };
export type Workflow = { generation: number; shape: string; stage: string; status?: string; taskId?: string };
export type Snapshot = { cursor: string; transcriptRevision: string; activity?: ActivityPage; workflow?: Workflow; session: Session; turnOffset: number; totalTurns: number; operationError?: string; active?: { prompt: string; status: string; activities: string[] }; interactions: PendingInteraction[]; approvalMode: z.infer<typeof approvalModeSchema> };
export type TurnTextPage = { transcriptRevision: string; field: 'prompt' | 'displayPrompt' | 'result'; offset: number; nextOffset: number | null; totalChars: number; text: string };
export type Project = { id: string; path: string; exists: boolean };
export type FileChange = { path: string; undone: boolean; additions: number; deletions: number };
export type TextPage = { path: string; text: string; offset: number; nextOffset: number | null; totalLines: number };
