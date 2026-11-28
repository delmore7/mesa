/**
 * 登录限流存储（多实例运行件 P0）：可插拔的内存 / 文件后端。
 *
 * ## 为什么可插拔
 *
 * 限流状态原来只存在进程内存 Map 里——**多实例部署时各算各的**，等于没有限流：
 * 攻击者把 5 次失败分摊到 2 个实例上，每边都只看到 2～3 次。平台项目库是进程内 PGlite，
 * 真正跨主机共享需要外部 PG（不在本轮范围），但**单机多进程 / 多实例共享卷**可以现在就做对：
 * `MODU_RATELIMIT_STORE=file:<path>` 让各进程把同一份状态写到共享路径（原子替换 + 按 mtime 重载）。
 *
 * ## 两个后端
 *
 * | 后端 | 语义 | 何时用 |
 * |---|---|---|
 * | `MemoryRateLimitStore`（缺省） | 单进程内存，进程重启即丢 | 默认；单实例部署行为零变化 |
 * | `FileRateLimitStore` | JSON 文件 + mtime 缓存重载 + 临时文件 rename 原子替换 | 单机多进程 / 共享卷（NFS 等） |
 *
 * ## 边界（写清楚，别过度承诺）
 *
 * - **跨主机不成立**：文件后端只解决「多个进程看同一份文件」。跨主机的共享文件系统
 *   （NFS 的 `rename` 语义）不保证原子，跨主机限流请换 Redis 等共享存储——本仓库不引入依赖，
 *   接口就是这里的 `RateLimitStore`，换实现不改调用方。
 * - **不是精确计费**：限流是安全兜底。多进程并发「读-改-写」整份文件时**最后写赢**，
 *   极端并发下可能少计（多放一次登录）。方向是「宁可少计、不误拒」。
 * - **存储故障不拒登录**：文件读写失败 → 记一行 warn、**降级为进程内内存**继续跑
 *   （安全优先：限流保护不能因为存储坏了把所有人拦在门外）。
 *
 * ## 策略层 vs 容器层
 *
 * 本文件只做**容器**（get/set/delete/entries/size）。窗口衰减、4096 条上界、惰性清理这些
 * **策略**在 `loginGuard.ts` 里，对两种后端同一套逻辑——否则文件后端会悄悄丢掉内存后端的
 * 加固（正是「换个存储就把保护换没了」的典型）。惰性清理由 `loginGuard` 驱动，所以两个后端
 * 都受同一套策略约束。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/** 单条限流状态（键 = `username\0ip`，由 loginGuard 归一） */
export interface RateLimitState {
  /** 窗口内连续失败次数 */
  failures: number;
  /** 锁定到期时刻（毫秒）；null = 未锁定 */
  lockedUntil: number | null;
  /** 最近一次失败时刻（窗口衰减 + LRU 淘汰依据） */
  lastFailureAt: number;
}

/** 限流存储接口（同步：登录路径调用量小，同步实现换来的简单性更值钱） */
export interface RateLimitStore {
  get(key: string): RateLimitState | null;
  set(key: string, state: RateLimitState): void;
  delete(key: string): void;
  /** 插入序（最久未活动在前）：淘汰/清理依赖这个顺序 */
  entries(): Array<[string, RateLimitState]>;
  size(): number;
}

/** 失败计数窗口（毫秒）：相邻失败间隔超过该值即视为新一轮 */
export const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/** 条目数上界（两种后端同一语义）：防轮换 username/IP 的爆破把内存/文件撑爆 */
export const MAX_ENTRIES = 4096;

/** 默认后端：进程内 Map（单实例部署行为零变化） */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly states = new Map<string, RateLimitState>();

  get(key: string): RateLimitState | null {
    return this.states.get(key) ?? null;
  }

  set(key: string, state: RateLimitState): void {
    // 复制一份：调用方（loginGuard）之后不会再改这个对象，但别让两边共享同一引用
    this.states.set(key, { failures: state.failures, lockedUntil: state.lockedUntil, lastFailureAt: state.lastFailureAt });
  }

  delete(key: string): void {
    this.states.delete(key);
  }

  entries(): Array<[string, RateLimitState]> {
    return [...this.states.entries()];
  }

  size(): number {
    return this.states.size;
  }

  /** 清空（测试钩子用；生产路径用不到） */
  clear(): void {
    this.states.clear();
  }
}

/** 文件里的形状（version 便于将来迁移；非法版本按空处理） */
interface FileRateLimitShape {
  version: 1;
  entries: Record<string, RateLimitState>;
}

/**
 * 文件后端：多个进程读写同一份 JSON，跨进程累计。
 *
 * 读写纪律：
 *  - 读：按 `mtimeMs` 缓存——**mtime 变了才重读**（登录路径上不做无谓磁盘 I/O）；
 *  - 写：临时文件 + `rename` **原子替换**——读者永远看不到半个 JSON
 *    （直接 `writeFileSync` 覆盖会出现「读到空文件 = 所有人未锁定」的窗口）；
 *  - 写失败：记一行 warn 并**降级为内存**（保留已读到的计数），不把登录全拒。
 */
export class FileRateLimitStore implements RateLimitStore {
  readonly filePath: string;
  private cache = new Map<string, RateLimitState>();
  /** 缓存对应的 mtime；-1 = 没有有效缓存（下次读强制重载） */
  private cachedMtimeMs = -1;
  /** 文件后端故障后的内存兜底（降级后所有操作走它） */
  private fallback: MemoryRateLimitStore | null = null;
  private degradedWarned = false;
  private corruptWarned = false;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  /** 是否已降级为内存（诊断用） */
  degraded(): boolean {
    return this.fallback !== null;
  }

  get(key: string): RateLimitState | null {
    if (this.fallback) return this.fallback.get(key);
    this.reloadIfChanged();
    return this.cache.get(key) ?? null;
  }

  set(key: string, state: RateLimitState): void {
    if (this.fallback) {
      this.fallback.set(key, state);
      return;
    }
    this.reloadIfChanged();
    const next = new Map(this.cache);
    // 先删后插：保持插入序 = 最近活动序（与内存后端同一淘汰语义）
    next.delete(key);
    next.set(key, { failures: state.failures, lockedUntil: state.lockedUntil, lastFailureAt: state.lastFailureAt });
    this.persist(next);
  }

  delete(key: string): void {
    if (this.fallback) {
      this.fallback.delete(key);
      return;
    }
    this.reloadIfChanged();
    if (!this.cache.has(key)) return;
    const next = new Map(this.cache);
    next.delete(key);
    this.persist(next);
  }

  entries(): Array<[string, RateLimitState]> {
    if (this.fallback) return this.fallback.entries();
    this.reloadIfChanged();
    return [...this.cache.entries()];
  }

  size(): number {
    if (this.fallback) return this.fallback.size();
    this.reloadIfChanged();
    return this.cache.size;
  }

  /** 按 mtime 重载（外部进程写过 → mtime 变 → 重读；没变就用缓存） */
  private reloadIfChanged(): void {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.filePath).mtimeMs;
    } catch {
      // 文件还不存在（第一次写入之前）：空状态
      this.cache = new Map();
      this.cachedMtimeMs = -1;
      return;
    }
    if (mtimeMs === this.cachedMtimeMs) return;
    const next = new Map<string, RateLimitState>();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<FileRateLimitShape>;
      const entries = parsed?.version === 1 && parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {};
      for (const [key, value] of Object.entries(entries)) {
        if (typeof value !== "object" || value === null) continue;
        const item = value as Partial<RateLimitState>;
        if (typeof item.failures !== "number" || typeof item.lastFailureAt !== "number") continue;
        const lockedUntil = typeof item.lockedUntil === "number" ? item.lockedUntil : null;
        next.set(key, { failures: item.failures, lockedUntil, lastFailureAt: item.lastFailureAt });
      }
    } catch (error) {
      // 坏文件：按空处理（限流保护降级，但不把登录全拒），只 warn 一次
      if (!this.corruptWarned) {
        this.corruptWarned = true;
        console.warn(
          `[modu-server] 限流文件无法解析，按空状态处理（不影响登录）：${this.filePath} —— ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.cache = next;
    this.cachedMtimeMs = mtimeMs;
  }

  /** 原子写（临时文件 + rename）；失败 → 降级内存并保留已读到的计数 */
  private persist(next: Map<string, RateLimitState>): void {
    const entries: Record<string, RateLimitState> = {};
    for (const [key, value] of next) entries[key] = value;
    const body = JSON.stringify({ version: 1, entries } satisfies FileRateLimitShape);
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, body);
      renameSync(tmp, this.filePath);
      this.cache = next;
      try {
        this.cachedMtimeMs = statSync(this.filePath).mtimeMs;
      } catch {
        this.cachedMtimeMs = -1;
      }
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        /* 临时文件可能压根没建出来 */
      }
      this.degrade(error);
    }
  }

  /**
   * 写故障降级：把已读到的状态搬进内存后端，之后不再碰文件。
   *
   * 为什么是降级而不是抛：登录路径抛错 = 所有登录 500，等于存储故障把整个系统拒绝服务。
   * 降级后限流继续生效（只是本进程内计数），这是明确的取舍。
   */
  private degrade(error: unknown): void {
    if (this.fallback) return;
    const memory = new MemoryRateLimitStore();
    for (const [key, value] of this.cache) memory.set(key, value);
    this.fallback = memory;
    if (!this.degradedWarned) {
      this.degradedWarned = true;
      console.warn(
        `[modu-server] 限流文件存储写入失败，已降级为进程内内存（不拒登录；多进程限流暂时退化为单进程）：${this.filePath} —— ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/** 存储描述（启动日志/诊断用；不含任何凭据） */
export interface RateLimitStoreInfo {
  kind: "memory" | "file";
  /** 文件后端的路径；内存后端为 null */
  path: string | null;
}

/**
 * 按环境变量解析存储（**进程级单例**，由 `main.ts` 启动时调用一次）：
 *  - 未设置 / `memory` → 内存（默认，行为零变化）；
 *  - `file:<path>` → 文件后端（相对路径按进程 cwd 解析）；
 *  - 其他值 → 记一行 warn 并回落内存（写坏了不能变成「安静地不设防」）。
 */
export function resolveRateLimitStoreFromEnv(env: NodeJS.ProcessEnv): { store: RateLimitStore; info: RateLimitStoreInfo } {
  const raw = env.MODU_RATELIMIT_STORE?.trim();
  if (!raw || raw === "memory") return { store: new MemoryRateLimitStore(), info: { kind: "memory", path: null } };
  if (raw.startsWith("file:")) {
    const file = raw.slice("file:".length).trim();
    if (file !== "") return { store: new FileRateLimitStore(file), info: { kind: "file", path: path.resolve(file) } };
    console.warn("[modu-server] MODU_RATELIMIT_STORE=file: 缺少路径，回落内存存储");
    return { store: new MemoryRateLimitStore(), info: { kind: "memory", path: null } };
  }
  console.warn(`[modu-server] 未知的 MODU_RATELIMIT_STORE=${raw}（只支持 memory / file:<path>），回落内存存储`);
  return { store: new MemoryRateLimitStore(), info: { kind: "memory", path: null } };
}
