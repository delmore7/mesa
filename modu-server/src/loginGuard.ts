/**
 * 登录限流（默认单进程内存；多实例可切文件存储，见下）。
 *
 * 同一 username + 来源 IP 连续失败 5 次 → 锁 60 秒；成功登录清零。
 * 状态默认保存在进程内内存（**进程重启即丢失**，多实例各算各的）；设置
 * `MODU_RATELIMIT_STORE=file:<path>` 后改由文件后端承载，**单机多进程 / 共享卷**可跨进程累计
 * （`rateLimitStore.ts`；跨主机仍需 Redis 等共享存储——本仓库不引入依赖）。
 *
 * 两条内存纪律（防「保护机制自己被打爆」，两种后端同一套策略）：
 *  1. **窗口衰减**：相邻失败间隔超过 `FAILURE_WINDOW_MS` 视为新一轮，计数从 0 重算——
 *     几个月前失败 4 次 + 今天失败 1 次不该被当成「连续 5 次」误锁用户。
 *  2. **有界 + 惰性清理**：条目数硬上限 `MAX_ENTRIES`（超限按最久未活动淘汰），
 *     且 `check`/`recordFailure` 时顺手清掉「已解锁且早于窗口」的条目——
 *     攻击者轮换 username/IP 时，Map/文件不会无限增长把进程内存撑爆。
 *
 * 策略（窗口/上界/清理）刻意留在本文件、对两种后端同一套逻辑：否则换成文件后端就会
 * 悄悄丢掉内存后端的加固，变成「换个存储把保护换没了」。
 */
import {
  FAILURE_WINDOW_MS,
  MAX_ENTRIES,
  MemoryRateLimitStore,
  resolveRateLimitStoreFromEnv,
  type RateLimitState,
  type RateLimitStore,
  type RateLimitStoreInfo,
} from "./rateLimitStore.ts";

export { FAILURE_WINDOW_MS, MAX_ENTRIES } from "./rateLimitStore.ts";

export const MAX_FAILURES = 5;
export const LOCK_SECONDS = 60;
/** 惰性清理的最小间隔（毫秒）：登录路径上不做每请求全表扫描 */
const SWEEP_INTERVAL_MS = 30_000;

/**
 * 当前存储（**进程级单例**）：`main.ts` 启动时用 `initRateLimitStoreFromEnv` 装配一次。
 * 多应用进程共享同一个限流面（同一个登录端点，没有必要按应用分账）。
 */
let store: RateLimitStore = new MemoryRateLimitStore();
let clock: () => number = () => Date.now();
let lastSweepAt = 0;

function now(): number {
  return clock();
}

function keyOf(username: string, ip: string): string {
  return `${String(username).trim().toLowerCase()}\u0000${ip}`;
}

/** 惰性清理：已解锁且早于窗口的条目直接删除（限频，避免每次登录都全表扫） */
function sweepExpired(at: number): void {
  if (at - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = at;
  for (const [key, entry] of store.entries()) {
    const locked = entry.lockedUntil !== null && entry.lockedUntil > at;
    if (!locked && at - entry.lastFailureAt > FAILURE_WINDOW_MS) store.delete(key);
  }
}

/** 条目数超上限：按最久未活动淘汰（entries 插入序 = 最近活动序） */
function evictOverflow(): void {
  const overflow = store.size() - MAX_ENTRIES;
  if (overflow <= 0) return;
  const entries = store.entries();
  for (let index = 0; index < overflow && index < entries.length; index += 1) store.delete(entries[index]![0]);
}

/**
 * 检查 username+ip 当前是否被锁定。
 * 返回 { locked, retryAfterSeconds }；locked=false 时 retryAfterSeconds=0。
 */
export function check(username: string, ip: string): { locked: boolean; retryAfterSeconds: number } {
  const key = keyOf(username, ip);
  const at = now();
  sweepExpired(at);
  const entry = store.get(key);
  if (!entry || entry.lockedUntil === null) return { locked: false, retryAfterSeconds: 0 };
  if (entry.lockedUntil <= at) {
    // 锁已过期：清掉旧状态，视为未锁（也避免过期条目长期占内存/文件）
    store.delete(key);
    return { locked: false, retryAfterSeconds: 0 };
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((entry.lockedUntil - at) / 1000));
  return { locked: true, retryAfterSeconds };
}

/** 记录一次失败；窗口内达到阈值即触发 60 秒锁定。 */
export function recordFailure(username: string, ip: string): void {
  const key = keyOf(username, ip);
  const at = now();
  sweepExpired(at);
  const existing = store.get(key);
  // 窗口衰减：距上次失败太久 → 计数从 0 重算（锁状态仍按 lockedUntil 判定）
  const withinWindow = existing !== null && at - existing.lastFailureAt <= FAILURE_WINDOW_MS;
  const previous = withinWindow ? existing : null;
  const failures = (previous?.failures ?? 0) + 1;
  const lockedUntil = failures >= MAX_FAILURES ? at + LOCK_SECONDS * 1000 : (previous?.lockedUntil ?? null);
  // 先删后插：保持「插入序 = 最近活动序」（LRU 淘汰依据）
  store.delete(key);
  store.set(key, { failures, lockedUntil, lastFailureAt: at });
  evictOverflow();
}

/** 登录成功：清零该 username+ip 的失败计数与锁。 */
export function recordSuccess(username: string, ip: string): void {
  store.delete(keyOf(username, ip));
}

// ---------------------------------------------------------------- 存储装配（生产入口）

/**
 * 按环境变量初始化限流存储（`main.ts` 启动时调用**一次**；进程级单例）。
 *
 * `MODU_RATELIMIT_STORE`：未设置 / `memory` = 内存（默认，行为零变化）；
 * `file:<path>` = 文件后端（单机多进程 / 共享卷跨进程累计）。
 */
export function initRateLimitStoreFromEnv(env: NodeJS.ProcessEnv = process.env): RateLimitStoreInfo {
  const resolved = resolveRateLimitStoreFromEnv(env);
  store = resolved.store;
  lastSweepAt = 0;
  return resolved.info;
}

// ---------------------------------------------------------------- 测试专用钩子
// 只给 scripts/verify-ratelimit.mjs / scripts/verify-instance-lock.mjs 用；
// **业务代码（main.ts 等）不得调用**——生产路径只走 `initRateLimitStoreFromEnv`。
// 生产路径不依赖注入时钟——缺省就是 Date.now()。

/** 注入时钟（毫秒时间源）；传 null 恢复真实时钟。 */
export function __setClockForTest(source: (() => number) | null): void {
  clock = source ?? (() => Date.now());
}

/** 清空全部状态并恢复真实时钟与默认内存存储（用例间隔离）。 */
export function __resetForTest(): void {
  store = new MemoryRateLimitStore();
  lastSweepAt = 0;
  clock = () => Date.now();
}

/** 注入存储实现（仅测试：验证文件后端/自定义后端的行为，不碰真实 env）。 */
export function __setStoreForTest(next: RateLimitStore): void {
  store = next;
  lastSweepAt = 0;
}

/** 恢复默认内存存储（仅测试）。 */
export function __resetStoreForTest(): void {
  store = new MemoryRateLimitStore();
  lastSweepAt = 0;
}

/** 当前条目数（断言内存/文件后端有界用）。 */
export function __debugSize(): number {
  return store.size();
}

/**
 * 当前状态的快照（测试断言文件后端跨进程可见性用；键已按 `username\0ip` 归一）。
 * 生产路径不该读它——/health 只需要「有没有被锁」，不需要暴露用户名。
 */
export function __debugEntries(): Array<[string, RateLimitState]> {
  return store.entries();
}
