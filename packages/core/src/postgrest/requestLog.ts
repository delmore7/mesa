/**
 * 出网请求日志（纯 TS store）。
 *
 * 既方便排错，也是"只读"的可视化证据：所有请求都必须是 GET。
 */
export interface LoggedRequest {
  id: number;
  method: string;
  url: string;
  schema: string;
  at: number;
  status?: number;
  durationMs?: number;
  error?: string;
}

class RequestLogStore {
  private entries: LoggedRequest[] = [];
  private listeners = new Set<() => void>();
  private seq = 0;
  private snapshot: LoggedRequest[] = [];

  getSnapshot = (): LoggedRequest[] => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(): void {
    this.snapshot = [...this.entries];
    for (const listener of this.listeners) listener();
  }

  start(input: { method: string; url: string; schema: string }): number {
    this.seq += 1;
    const entry: LoggedRequest = { id: this.seq, at: Date.now(), ...input };
    this.entries = [entry, ...this.entries].slice(0, 200);
    this.publish();
    return entry.id;
  }

  finish(id: number, patch: { status?: number; durationMs?: number; error?: string }): void {
    this.entries = this.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
    this.publish();
  }

  clear(): void {
    this.entries = [];
    this.publish();
  }

  all(): LoggedRequest[] {
    return this.entries;
  }
}

export const requestLog = new RequestLogStore();
