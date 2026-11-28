/**
 * 页面 spec 的持久化（本地数据库，铁律 1）。
 *
 * 与其它 store 一样：内存缓存同步读 + 异步落库；启动时由 bootstrapConfig() 水合。
 * 键：`oct-modu:<appId>:pages:v1`，按应用命名空间化。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import { isPageSpecV2, type PageSpecV2 } from "./types.ts";

interface SpecState {
  specs: PageSpecV2[];
}

class SpecStore {
  private state: SpecState = { specs: [] };
  private listeners = new Set<() => void>();

  private read(): PageSpecV2[] {
    const parsed = getConfigSource().read<unknown>("pages");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPageSpecV2).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 启动水合（在 React 渲染前调用） */
  hydrate(): void {
    this.state = { specs: this.read() };
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("pages", this.state.specs);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): SpecState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  list(): PageSpecV2[] {
    return this.state.specs;
  }

  get(id: string): PageSpecV2 | undefined {
    return this.state.specs.find((spec) => spec.id === id);
  }

  upsert(spec: PageSpecV2): void {
    const next = [...this.state.specs];
    const index = next.findIndex((item) => item.id === spec.id);
    if (index >= 0) next[index] = spec;
    else next.push(spec);
    next.sort((a, b) => a.id.localeCompare(b.id));
    this.state = { specs: next };
    this.persist();
    this.emit();
  }

  remove(id: string): void {
    this.state = { specs: this.state.specs.filter((spec) => spec.id !== id) };
    this.persist();
    this.emit();
  }

  /** 首次接入：把内置预设写入（已存在同 id 则不动，避免覆盖用户的修改） */
  seed(presets: PageSpecV2[]): number {
    const existing = new Set(this.state.specs.map((spec) => spec.id));
    const adding = presets.filter((spec) => !existing.has(spec.id));
    if (adding.length === 0) return 0;
    this.state = { specs: [...this.state.specs, ...adding].sort((a, b) => a.id.localeCompare(b.id)) };
    this.persist();
    this.emit();
    return adding.length;
  }

  /** 重置某个页面为内置预设 */
  resetToPreset(id: string, presets: PageSpecV2[]): boolean {
    const preset = presets.find((spec) => spec.id === id);
    if (!preset) return false;
    this.upsert(preset);
    return true;
  }

  exportJson(): string {
    return JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), pages: this.state.specs }, null, 2);
  }
}

export const specStore = new SpecStore();

export function useSpecs(): PageSpecV2[] {
  return useSyncExternalStore(specStore.subscribe, specStore.getSnapshot, specStore.getSnapshot).specs;
}

export function useSpec(id: string | undefined): PageSpecV2 | undefined {
  const specs = useSpecs();
  if (!id) return undefined;
  return specs.find((spec) => spec.id === id);
}
