/**
 * ConfigSource：配置读写的唯一入口（铁律 1）。
 *
 * 为什么是"内存缓存 + 异步落库"而不是纯异步 API：
 *   React 的 `useSyncExternalStore` 要求 `getSnapshot()` 同步返回。
 *   因此启动时把本地数据库一次性读进内存，之后：
 *     读 = 同步（走内存）
 *     写 = 同步更新内存（立即触发重渲染） + 异步落库（不阻塞 UI）
 *   这样 store 的对外 API 完全不用改，页面层零改动。
 *
 * 降级链：IndexedDB → localStorage → 纯内存（隐私模式/旧浏览器仍可用，只是不持久化）。
 * 迁移：首次启动把旧的无 appId 键（`oct-modu:resources:v1` …）导入当前应用的命名空间，成功后清理旧键。
 */
import { getApp } from "../apps/store.ts";
import { CONFIG_NAMES, configKey, legacyKey, type ConfigName } from "./keys.ts";
import { dbGet, dbGetAll, dbSet, dbDelete, openLocalDb } from "./localDb.ts";

export type ConfigSourceKind = "indexeddb" | "localstorage" | "memory" | "workspace" | "hub";

export interface ConfigSource {
  readonly kind: ConfigSourceKind;
  readonly appId: string;
  /** 同步读（走内存缓存） */
  read<T>(name: ConfigName): T | undefined;
  /** 同步更新内存 + 异步落库 */
  write(name: ConfigName, value: unknown): void;
  remove(name: ConfigName): void;
  /** 当前内存中持有的逻辑键 */
  keys(): string[];
}

const LEGACY_PREFIX = "oct-modu:";

class MemoryConfigSource implements ConfigSource {
  readonly kind: ConfigSourceKind;
  readonly appId: string;
  private cache = new Map<string, unknown>();

  constructor(appId: string, kind: ConfigSourceKind, initial: Record<string, unknown> = {}) {
    this.appId = appId;
    this.kind = kind;
    for (const [key, value] of Object.entries(initial)) this.cache.set(key, value);
  }

  private keyOf(name: ConfigName): string {
    return configKey(this.appId, name);
  }

  read<T>(name: ConfigName): T | undefined {
    return this.cache.get(this.keyOf(name)) as T | undefined;
  }

  write(name: ConfigName, value: unknown): void {
    const key = this.keyOf(name);
    this.cache.set(key, value);
    void this.persist(key, value);
  }

  remove(name: ConfigName): void {
    const key = this.keyOf(name);
    this.cache.delete(key);
    void this.persistDelete(key);
  }

  keys(): string[] {
    return [...this.cache.keys()];
  }

  /** 子类覆写落库方式 */
  protected async persist(_key: string, _value: unknown): Promise<void> {}
  protected async persistDelete(_key: string): Promise<void> {}
}

class IndexedDbConfigSource extends MemoryConfigSource {
  protected async persist(key: string, value: unknown): Promise<void> {
    const ok = await dbSet(key, value);
    if (!ok) console.warn(`[modu] 本地数据库写入失败，配置仅存在于内存：${key}`);
  }
  protected async persistDelete(key: string): Promise<void> {
    await dbDelete(key);
  }
}

class LocalStorageConfigSource extends MemoryConfigSource {
  protected async persist(key: string, value: unknown): Promise<void> {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.warn(`[modu] localStorage 写入失败：${key}`, error);
    }
  }
  protected async persistDelete(key: string): Promise<void> {
    try {
      localStorage.removeItem(key);
    } catch {
      /* 忽略 */
    }
  }
}

let current: ConfigSource | undefined;

/** 由 bootstrap 在打开项目时注入项目配置源（workbench 不注入 → 走本地库） */
export function setConfigSource(next: ConfigSource): void {
  current = next;
}

export function getConfigSource(): ConfigSource {
  if (!current) {
    // 兜底：initConfig() 尚未完成时也能工作（纯内存，不持久化）
    current = new MemoryConfigSource(getApp().id, "memory");
  }
  return current;
}

/**
 * 迁移旧键：`oct-modu:<name>:v1`（无 appId 时代）→ `oct-modu:<appId>:<name>:v1`。
 *
 * 冲突策略是**合并、绝不覆盖**：
 *  - 数组类配置（resources / menus / schemas）：按 id 合并，**新存储优先**（同名以目标为准）
 *  - 对象类配置（rbac）：浅合并，目标优先
 * 合并成功后才删除旧键；失败则保留旧键，下次启动重试（不丢配置）。
 */
export function mergeConfigValue(name: ConfigName, legacy: unknown, existing: unknown): unknown {
  if (existing === undefined) return legacy;
  if (legacy === undefined) return existing;

  if (name === "rbac") {
    return { ...(legacy as object), ...(existing as object) };
  }

  if (Array.isArray(legacy) && Array.isArray(existing)) {
    const keyOf = (item: unknown): string => {
      if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        return String(record.id ?? record.name ?? JSON.stringify(item));
      }
      return String(item);
    };
    const merged = new Map<string, unknown>();
    for (const item of legacy) merged.set(keyOf(item), item);
    for (const item of existing) merged.set(keyOf(item), item); // 目标优先
    return [...merged.values()];
  }

  // 形状不一致时以目标为准（避免把坏数据带进来）
  return existing;
}

async function migrateLegacyKeys(appId: string): Promise<number> {
  let migrated = 0;
  for (const name of CONFIG_NAMES) {
    const legacy = legacyKey(name);
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(legacy);
    } catch {
      raw = null;
    }
    if (raw === null) continue;

    const target = configKey(appId, name);
    try {
      const parsed = JSON.parse(raw) as unknown;
      const existing = (await dbGet(target)) as unknown;
      await dbSet(target, mergeConfigValue(name, parsed, existing));
      localStorage.removeItem(legacy);
      migrated += 1;
    } catch (error) {
      // 迁移失败：保留旧数据（下次启动可重试），也不做任何删除
      console.warn(`[modu] 旧配置迁移失败，已保留原数据：${legacy}`, error);
    }
  }
  return migrated;
}

export interface InitConfigResult {
  kind: ConfigSourceKind;
  appId: string;
  migrated: number;
  keys: number;
}

/** 启动时初始化配置源（必须在 React 渲染前 await） */
export async function initConfig(): Promise<InitConfigResult> {
  const appId = getApp().id;
  const db = await openLocalDb();

  if (db) {
    const all = await dbGetAll();
    const migrated = await migrateLegacyKeys(appId);
    const all2 = migrated > 0 ? await dbGetAll() : all;
    current = new IndexedDbConfigSource(appId, "indexeddb", all2);
    return { kind: "indexeddb", appId, migrated, keys: current.keys().length };
  }

  // 降级 1：localStorage
  try {
    const probe = "__modu_probe__";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    const initial: Record<string, unknown> = {};
    for (const name of CONFIG_NAMES) {
      const raw = localStorage.getItem(configKey(appId, name)) ?? localStorage.getItem(legacyKey(name));
      if (raw === null) continue;
      try {
        initial[configKey(appId, name)] = JSON.parse(raw) as unknown;
      } catch {
        /* 跳过坏数据 */
      }
    }
    current = new LocalStorageConfigSource(appId, "localstorage", initial);
    const migrated = await migrateLegacyKeys(appId);
    return { kind: "localstorage", appId, migrated, keys: current.keys().length };
  } catch {
    /* 继续降级 */
  }

  // 降级 2：纯内存
  current = new MemoryConfigSource(appId, "memory");
  return { kind: "memory", appId, migrated: 0, keys: 0 };
}

/** 配置导出：便于备份/迁移（README 与 EmbedModal 的导出沿用这个形状） */
export function exportConfig(): Record<string, unknown> {
  const source = getConfigSource();
  const out: Record<string, unknown> = {};
  for (const name of CONFIG_NAMES) out[name] = source.read(name);
  return { appId: source.appId, source: source.kind, config: out };
}

export { LEGACY_PREFIX };
