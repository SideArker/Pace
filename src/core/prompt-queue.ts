import type { ImageAttachment, QueuedOperation } from "../shared/types.js";
import { operation } from "./operations.js";
export type QueueMutation = { kind: "add"; item: QueuedOperation } | { kind: "remove"; ids: string[] } | { kind: "edit"; id: string; text: string; attachments?: ImageAttachment[] } | { kind: "reorder"; ids: string[] };
export function applyQueueMutation(prompts: readonly (string | QueuedOperation)[], change: QueueMutation): (string | QueuedOperation)[] {
  if (change.kind === "add") return prompts.some(item => typeof item !== "string" && item.id === change.item.id) ? [...prompts] : [...prompts, change.item];
  if (change.kind === "remove") return prompts.filter(item => typeof item === "string" || !change.ids.includes(item.id));
  if (change.kind === "reorder") {
    const byId = new Map<string, QueuedOperation>();
    const extras: (string | QueuedOperation)[] = [];
    for (const item of prompts) {
      if (typeof item !== "string" && change.ids.includes(item.id)) byId.set(item.id, item);
      else extras.push(item);
    }
    const ordered: (string | QueuedOperation)[] = [];
    for (const id of change.ids) {
      const item = byId.get(id);
      if (item) ordered.push(item);
    }
    return [...ordered, ...extras];
  }
  return prompts.map(item => {
    if (typeof item === "string" || item.id !== change.id) return item;
    if (change.attachments === undefined) return { ...item, text: change.text };
    const { attachments: _removed, ...rest } = item;
    return change.attachments.length
      ? { ...rest, text: change.text, attachments: change.attachments.map(att => ({ ...att })) }
      : { ...rest, text: change.text };
  });
}
/** Durable operations waiting for the active turn in each conversation. */
export class PromptQueue {
  private readonly prompts = new Map<string, QueuedOperation[]>();
  constructor(private readonly onChange?: (sessionId: string, prompts: readonly QueuedOperation[], change: QueueMutation) => void) {}
  restore(sessionId: string, prompts: readonly (string | QueuedOperation)[]): void {
    if (prompts.length) this.prompts.set(sessionId, prompts.map(item => operation(item, sessionId)));
    else this.prompts.delete(sessionId);
  }
  private changed(sessionId: string, change: QueueMutation) { this.onChange?.(sessionId, [...this.operations(sessionId)], change); }
  operations(sessionId: string): readonly QueuedOperation[] { return this.prompts.get(sessionId) ?? []; }
  getOperationById(sessionId: string, id: string): QueuedOperation | undefined { return this.prompts.get(sessionId)?.find(item => item.id === id); }
  peekOperation(sessionId: string): QueuedOperation | undefined { return this.operations(sessionId)[0]; }
  acknowledge(sessionId: string, operationId: string): void {
    this.removeById(sessionId, operationId);
  }
  list(sessionId: string): readonly string[] { return this.operations(sessionId).map(item => item.text); }
  add(sessionId: string, prompt: string | QueuedOperation): number {
    const pending = this.prompts.get(sessionId) ?? [];
    const item = operation(prompt, sessionId);
    const existing = pending.findIndex(entry => entry.id === item.id);
    if (existing >= 0) return pending.length;
    pending.push(item); this.prompts.set(sessionId, pending); this.changed(sessionId, { kind: "add", item }); return pending.length;
  }
  requeueHead(sessionId: string, item: QueuedOperation, emit = true): void {
    const pending = this.prompts.get(sessionId) ?? [];
    if (pending.some(entry => entry.id === item.id)) return;
    const copy = { ...item };
    pending.unshift(copy);
    this.prompts.set(sessionId, pending);
    if (emit) this.changed(sessionId, { kind: "reorder", ids: pending.map(entry => entry.id) });
  }
  takeOperation(sessionId: string, emit = true): QueuedOperation | undefined {
    const pending = this.prompts.get(sessionId); const item = pending?.shift();
    if (!pending?.length) this.prompts.delete(sessionId);
    if (item && emit) this.changed(sessionId, { kind: "remove", ids: [item.id] }); return item;
  }
  take(sessionId: string): string | undefined { return this.takeOperation(sessionId)?.text; }
  get(sessionId: string, index: number) { return this.prompts.get(sessionId)?.[index]?.text; }
  editById(sessionId: string, id: string, text: string, attachments?: readonly ImageAttachment[]): boolean {
    const item = this.prompts.get(sessionId)?.find(entry => entry.id === id);
    if (!item) return false;
    item.text = text;
    if (attachments !== undefined) {
      if (attachments.length) item.attachments = attachments.map(att => ({ ...att }));
      else delete item.attachments;
    }
    this.changed(sessionId, {
      kind: "edit",
      id: item.id,
      text,
      // Keep [] distinct from undefined so downstream mutations clear persisted attachments instead of treating it as unchanged.
      ...(attachments !== undefined ? { attachments: attachments.map(att => ({ ...att })) } : {}),
    });
    return true;
  }
  set(sessionId: string, index: number, text: string): boolean {
    const item = this.prompts.get(sessionId)?.[index]; if (!item) return false;
    return this.editById(sessionId, item.id, text);
  }
  moveById(sessionId: string, id: string, delta: -1 | 1): boolean {
    const pending = this.prompts.get(sessionId);
    if (!pending) return false;
    const fromIndex = pending.findIndex(entry => entry.id === id);
    if (fromIndex < 0) return false;
    return this.move(sessionId, fromIndex, fromIndex + delta);
  }
  move(sessionId: string, fromIndex: number, toIndex: number): boolean {
    const pending = this.prompts.get(sessionId);
    if (!pending || fromIndex < 0 || toIndex < 0 || fromIndex >= pending.length || toIndex >= pending.length || fromIndex === toIndex) return false;
    const [moved] = pending.splice(fromIndex, 1);
    if (!moved) return false;
    pending.splice(toIndex, 0, moved);
    this.changed(sessionId, { kind: "reorder", ids: pending.map(item => item.id) });
    return true;
  }
  removeById(sessionId: string, id: string, emit = true): QueuedOperation | undefined {
    const pending = this.prompts.get(sessionId);
    if (!pending) return undefined;
    const index = pending.findIndex(entry => entry.id === id);
    if (index < 0) return undefined;
    const [item] = pending.splice(index, 1);
    if (!pending.length) this.prompts.delete(sessionId);
    if (item && emit) this.changed(sessionId, { kind: "remove", ids: [item.id] });
    return item;
  }
  remove(sessionId: string, index: number): string | undefined {
    const item = this.prompts.get(sessionId)?.[index];
    if (!item) return undefined;
    return this.removeById(sessionId, item.id)?.text;
  }
  pop(sessionId: string): string | undefined { return this.remove(sessionId, this.operations(sessionId).length - 1); }
  clear(sessionId: string): number { const ids = this.operations(sessionId).map(item => item.id); this.prompts.delete(sessionId); if (ids.length) this.changed(sessionId, { kind: "remove", ids }); return ids.length; }
}
