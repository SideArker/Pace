import type { MemoryConfig } from './config.js';

export type MemoryBackend = {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
  diagnostics?: { provider: string; model: string; reranker: boolean };
};

export type MemoryBackendAdapter = {
  connect(config: MemoryConfig, signal?: AbortSignal, timeoutMs?: number): Promise<MemoryBackend>;
  detect(base?: string, signal?: AbortSignal): Promise<{ executable?: string; uv?: string; python?: string }>;
  install(uv: string, base?: string, signal?: AbortSignal, onOutput?: (text: string) => void): Promise<string>;
  validate(executable: string, signal?: AbortSignal): Promise<void>;
  configure(config: MemoryConfig, signal?: AbortSignal, onOutput?: (text: string) => void): Promise<void>;
};

let activeAdapter: MemoryBackendAdapter | undefined;

export function registerMemoryBackend(adapter: MemoryBackendAdapter): void {
  activeAdapter = adapter;
}

export function requireMemoryBackend(): MemoryBackendAdapter {
  if (!activeAdapter) {
    throw new Error('Memory backend adapter is not registered');
  }
  return activeAdapter;
}
