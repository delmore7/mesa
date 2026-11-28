/**
 * 多实例运行件（P0）：单机/共享卷文件锁 + 调度单活装配。
 *
 * ## 为什么需要
 *
 * 平台默认假设「一个项目目录只有一个 serve 进程」。运维最常见的错误是同一项目被两个
 * `serve` 拉起（手滑起两份、容器副本数设成 2、滚动发布期间新旧并存）——后果是调度**双跑**：
 * 同一条 `trend.judge.day` 被两个进程各跑一遍（重复写库、重复付费探测），而单进程内的
 * 「单飞」标记（Scheduler.running）互相看不见，拦不住。
 *
 * ## 覆盖到什么程度（务必读）
 *
 * - **单机多进程 / 共享卷（NFS 等）**：一个 `open(path, "wx")` 原子创建即可保证同一时刻
 *   只有一个持有者；心跳过期（`ttlMs`）后可接管，进程崩溃不会把调度永久锁死。
 * - **跨主机**：文件锁**不防网络分区**，也不该拿共享卷上的文件锁当分布式锁用（NFS 的
 *   `O_EXCL` 语义依赖服务端实现）。跨主机多实例必须用外部编排保证单活（K8s
 *   `replicas: 1` / leader election），或真分布式锁（Redis / PG advisory lock）——本仓库
 *   不引入依赖，接口留在这里：把 `acquireFileLock` 换成对应的分布式实现，装配层不用改。
 *
 * ## 语义纪律
 *
 * 1. 锁文件内容 `{token, pid, startedAt, heartbeatAt}`：token 每次获取都不同——
 *    **释放/心跳只认自己的 token**，绝不误删别人的锁（进程被杀后重启的经典事故：
 *    新进程拿着旧 pid 去删锁）。
 * 2. 心跳 = 续租。持有者按 `ttl/3` 刷新；续租失败（文件被删 / token 被换）= 已失锁，
 *    调用方必须**立刻停调度**——继续跑就是双跑。
 * 3. 接管用 `rename`（原子的「拿走旧锁」）而不是 `unlink` + `create`：后者有 TOCTOU——
 *    两个实例可能都 unlink、都 create 成功，双双自认 leader。rename 只有一个能成功。
 * 4. 未持有锁的实例**不启动调度**，但 `scheduler.ids` / 状态等只读信息照常可用
 *    （`/health` 仍能回答「这个项目有哪些调度」）。
 *
 * 零依赖：只用 node:fs / node:crypto / node:path。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** 缺省租约（毫秒）：心跳每 ttl/3 一次，连续约 3 次心跳丢失才可能被接管 */
export const DEFAULT_LOCK_TTL_MS = 30_000;

/**
 * 「文件在、但内容还读不懂」的宽限期（毫秒）。
 *
 * 创建是 `open("wx")` + 写内容两步：另一个实例恰好在这两步之间读，会看到空文件。
 * 那种情况**绝不能**当成陈旧锁接管（否则两个实例都自认 leader = 双活）——先当「别人持有」，
 * 等宽限期过了还读不懂（持有者写完前就崩了）才允许接管。
 */
const INCOMPLETE_GRACE_MS = 5_000;

/** 锁文件里的记录（也是接管判定与「是不是我」的唯一依据） */
export interface FileLockRecord {
  /** 每次获取都不同的持有者令牌（释放/续租必须匹配） */
  token: string;
  pid: number;
  startedAt: number;
  heartbeatAt: number;
}

export interface FileLockOptions {
  /** 租约时长（毫秒）；缺省 `MODU_LOCK_TTL_MS` 或 30s */
  ttlMs?: number;
  /** 时钟注入（测试确定性；缺省 Date.now） */
  now?: () => number;
}

/** 已获取的锁句柄 */
export interface LockHandle {
  readonly lockPath: string;
  /** 持有者令牌（诊断用；也是「这锁是不是我的」的凭据） */
  readonly token: string;
  readonly pid: number;
  readonly startedAt: number;
  /** 是否已失锁（续租发现 token 被换/文件被删，或释放时发现已不是自己的） */
  lost(): boolean;
  /** 续租（刷新 heartbeatAt）；false = 已失锁，调用方必须停调度 */
  refresh(): Promise<boolean>;
  /** 释放（只在 token 匹配时删文件）；false = 锁已不是自己的（不误删） */
  release(): Promise<boolean>;
}

/** 正整数环境值（空串/非法 → undefined，绝不把笔误当成 0） */
function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** 租约解析：`MODU_LOCK_TTL_MS` > 缺省 30s（按毫秒） */
export function resolveLockTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.MODU_LOCK_TTL_MS) ?? DEFAULT_LOCK_TTL_MS;
}

/**
 * 读锁文件。
 *
 * **存在但读不懂**（坏 JSON / 上半截空的）一律返回 null：一份无法证明「谁还在续租」的文件
 * 不是有效持有者——接管它是安全的（真正的持有者会在下次心跳时发现失锁并停调度）。
 * 不存在也返回 null；调用方据「是否 EEXIST 过」区分两种 null，见 `acquireFileLock`。
 */
async function readRecord(lockPath: string): Promise<FileLockRecord | null> {
  try {
    const text = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(text) as Partial<FileLockRecord>;
    if (typeof parsed.token !== "string" || typeof parsed.heartbeatAt !== "number") return null;
    return {
      token: parsed.token,
      pid: typeof parsed.pid === "number" ? parsed.pid : -1,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      heartbeatAt: parsed.heartbeatAt,
    };
  } catch {
    return null;
  }
}

/** `open(path, "wx")` 原子创建；已存在返回 false（普通 I/O 错误照抛，不能当成「有人持有」） */
async function createExclusive(lockPath: string, record: FileLockRecord): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify(record));
  } catch (error) {
    // 没写成功就别留一个空锁文件吓人：删掉后照抛
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
  await handle.close();
  return true;
}

/**
 * 获取文件锁：成功 → 句柄；别人持有 → null。
 *
 * 陈旧判定：`now - heartbeatAt > ttlMs`（严格大于）。`heartbeatAt` 对未来（时钟回拨）
 * 时视为「未陈旧」——宁可等一轮心跳超时，也不在时钟异常时抢锁。
 */
export async function acquireFileLock(lockPath: string, options: FileLockOptions = {}): Promise<LockHandle | null> {
  const target = path.resolve(lockPath);
  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const clock = options.now ?? (() => Date.now());
  // 锁目录不存在就建（项目首次启动时 `.modu/` 可能还没有）
  mkdirSync(path.dirname(target), { recursive: true });

  const at = clock();
  const record: FileLockRecord = { token: randomUUID(), pid: process.pid, startedAt: at, heartbeatAt: at };
  if (await createExclusive(target, record)) return makeHandle(target, record, clock);

  const existing = await readRecord(target);
  if (existing === null) {
    // 文件在但读不懂：可能是另一个实例「刚创建、还没写完」——宽限期内一律当别人持有
    const mtimeMs = await stat(target)
      .then((info) => info.mtimeMs)
      .catch(() => null);
    if (mtimeMs !== null && at - mtimeMs <= INCOMPLETE_GRACE_MS) return null;
  } else if (at - existing.heartbeatAt <= ttlMs) {
    return null;
  }

  // 陈旧锁接管：rename 是原子的「拿走旧锁」，只有一个实例能成功。
  // 拿走失败（ENOENT = 别人先抢走了）就继续尝试创建：createExclusive 的 wx 是最终裁决。
  const stalePath = `${target}.stale-${record.token}`;
  try {
    await rename(target, stalePath);
    await unlink(stalePath).catch(() => {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return (await createExclusive(target, record)) ? makeHandle(target, record, clock) : null;
}

function makeHandle(lockPath: string, record: FileLockRecord, clock: () => number): LockHandle {
  let lost = false;
  let released = false;
  return {
    lockPath,
    token: record.token,
    pid: record.pid,
    startedAt: record.startedAt,
    lost: () => lost,
    async refresh(): Promise<boolean> {
      if (lost || released) return false;
      const current = await readRecord(lockPath);
      if (current === null || current.token !== record.token) {
        lost = true;
        return false;
      }
      const at = clock();
      const next: FileLockRecord = {
        token: record.token,
        pid: record.pid,
        startedAt: record.startedAt,
        heartbeatAt: at,
      };
      // 临时文件 + rename：读者永远看不到半个 JSON（否则并发接管者会把「半截文件」当陈旧）
      const tmp = `${lockPath}.hb-${record.token}-${at}`;
      try {
        await writeFile(tmp, JSON.stringify(next));
        await rename(tmp, lockPath);
      } catch {
        await unlink(tmp).catch(() => {});
        lost = true;
        return false;
      }
      return true;
    },
    async release(): Promise<boolean> {
      if (released) return false;
      released = true;
      const current = await readRecord(lockPath);
      if (current === null || current.token !== record.token) {
        // 锁已不是自己的（被别人接管 / 文件被删）：**绝不删别人的锁**
        lost = true;
        return false;
      }
      try {
        await unlink(lockPath);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ---------------------------------------------------------------- 调度单活装配

/** 装配层只需要这两个方法（不把 Scheduler 类塞进锁逻辑：Scheduler 保持纯调度） */
export interface SchedulerLike {
  start(): void;
  stop(): void;
}

export interface SchedulerLeaderOptions {
  /** 锁文件路径；null = 显式关闭（`MODU_SCHEDULER_LOCK=off`，仅限确认单实例部署） */
  lockPath: string | null;
  /** 租约（毫秒）；缺省 `MODU_LOCK_TTL_MS` 或 30s */
  ttlMs?: number;
  /** 时钟注入（测试用） */
  now?: () => number;
  /** 自动心跳间隔；缺省 ttl/3（且不小于 1s）。**显式传 0 = 关闭自动心跳**（测试手动触发） */
  heartbeatIntervalMs?: number;
  /** 日志出口（缺省静默） */
  log?: (message: string) => void;
  /** 失锁回调（缺省只记日志） */
  onLost?: () => void;
}

/** 装配结果：`leader` 是**动态**的（失锁后变 false），不只是启动时那一刻的快照 */
export interface SchedulerLeaderHandle {
  /** 当前实例是否持有调度单活锁（`off` 模式恒 true） */
  readonly leader: boolean;
  /** 锁文件路径（`off` 模式 null） */
  readonly lockPath: string | null;
  /** 手动续租（自动心跳也走这里）；false = 已失锁 */
  refresh(): Promise<boolean>;
  /** 停心跳 + 释放锁（幂等） */
  release(): Promise<void>;
}

/**
 * 调度锁路径解析（`MODU_SCHEDULER_LOCK`）：
 *  - `"off"` → null（不加锁，行为与多实例运行件之前一致）；
 *  - 其他非空值 → 当作路径（相对路径按进程 cwd 解析）；
 *  - 未设置 → `<projectDir>/.modu/scheduler.lock`（运行态，随 `.modu` 运行态忽略）；
 *  - 无 projectDir（纯命令服务，没有调度条目）→ null。
 */
export function resolveSchedulerLockPath(projectDir: string | undefined, raw: string | undefined): string | null {
  const value = raw?.trim();
  if (value === "off") return null;
  if (value !== undefined && value !== "") return path.resolve(value);
  if (!projectDir) return null;
  return path.resolve(projectDir, ".modu", "scheduler.lock");
}

/**
 * 拿到调度锁才 `scheduler.start()`；拿不到 → 不启动、只留只读信息。
 *
 * 心跳失败（失锁）→ 立即 `scheduler.stop()` + 醒目日志 + `onLost`。
 * 返回句柄由 service 装配层在 `close()` 时 `release()`（停调度在前、释放锁在后：
 * 先放锁会让下一个实例立刻接管，而我们自己还在跑最后几轮）。
 */
export async function startSchedulerWithLock(
  scheduler: SchedulerLike,
  options: SchedulerLeaderOptions,
): Promise<SchedulerLeaderHandle> {
  const log = options.log ?? (() => {});
  const lockPath = options.lockPath;

  if (lockPath === null) {
    scheduler.start();
    log("调度单活锁已关闭（MODU_SCHEDULER_LOCK=off）：本实例直接跑调度（仅限确认只有一个实例）");
    return { leader: true, lockPath: null, refresh: async () => true, release: async () => {} };
  }

  const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS;
  const handle = await acquireFileLock(lockPath, { ttlMs, now: options.now });
  if (!handle) {
    log(`其它实例持有调度单活锁（${lockPath}），本实例不跑调度；调度清单/状态等只读信息仍可用`);
    return { leader: false, lockPath, refresh: async () => false, release: async () => {} };
  }

  scheduler.start();
  log(`调度单活锁已获取（${lockPath}，pid ${handle.pid}，ttl ${ttlMs}ms）：本实例为调度 leader`);

  let current = true;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lostAnnounced = false;

  const loseLock = (): void => {
    if (lostAnnounced) return;
    lostAnnounced = true;
    current = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    // 先停调度再喊：继续跑就是双跑，停得越早越安全
    scheduler.stop();
    log(`⚠ 调度单活锁已丢失（${lockPath}）：本实例停止调度，避免与接管者双跑`);
    options.onLost?.();
  };

  const refresh = async (): Promise<boolean> => {
    if (!current) return false;
    const ok = await handle.refresh();
    if (!ok) loseLock();
    return ok;
  };

  const intervalMs = options.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(ttlMs / 3));
  if (intervalMs > 0) {
    timer = setInterval(() => {
      void refresh();
    }, intervalMs);
    // 不阻塞进程退出（命令行/测试场景）
    timer.unref?.();
  }

  return {
    get leader() {
      return current;
    },
    lockPath,
    refresh,
    release: async () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (current) {
        await handle.release();
        current = false;
      }
    },
  };
}
