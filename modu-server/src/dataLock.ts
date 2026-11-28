/**
 * 数据目录独占锁：防止两个 `serve` 同时初始化同一个 PGlite 数据目录。
 *
 * ## 为什么需要（这是「写坏数据」，不是「多跑一份」）
 *
 * 实测对比（N 卡 §8 坑四，三组对照）：
 *
 * | 场景 | 结果 |
 * |---|---|
 * | 单实例起停三次 | 每次都 READY |
 * | 两实例并发打开**已初始化**的库 | 都 READY，之后单起也 READY |
 * | 两实例并发打开**空目录** | **两个都起不来，之后单起也 `Aborted()`** |
 *
 * 损坏点在 `.data/system` 的 PGlite 集群——只能删掉重建。而「两个进程同时冷启动」
 * 恰恰是运维最常见的错误形态：容器副本数设成 2、滚动发布新旧并存、手滑起两份。
 * 此前的行为是**静默坏库**：没有任何日志、没有报错，下次启动才发现库没了。
 *
 * ## 与 `scheduler.lock` 的区别（别合并成一个锁）
 *
 * | | `scheduler.lock`（`runLock.ts`） | `.data.lock`（本文件） |
 * |---|---|---|
 * | 目的 | 少跑一份：避免重复写库/重复付费探测 | 不写坏库 |
 * | 拿不到时 | **降级**：不跑调度，服务照起（只读信息仍可用） | **拒绝启动** |
 * | 陈旧判据 | 心跳 TTL（30s 租约，`ttl/3` 续租） | **pid 存活探测** |
 *
 * 用 TTL 判启动互斥是不对的：持锁进程活得好好的，凭什么每 30 秒要证明一次？
 * 反过来 `kill -9` 之后重启要白等 30 秒租约才敢起——对启动是死等。启动互斥要的是
 * 「那个 pid 还在不在」，这是同机就能直接问到的事实。
 *
 * ## 跨主机
 *
 * pid 只在同一台主机上有意义。锁记录带 `hostname`：**不同主机一律拒绝**——共享卷上的
 * pid 无法判活，猜错的代价是坏库。跨主机多实例请改用真 PG（`MODU_DSN`），DSN 模式根本
 * 不碰本地数据目录，也就不需要这把锁（`startApps` 里按此跳过）。
 *
 * ## pid 复用的取舍
 *
 * 持锁进程死后，它的 pid 可能被系统复用给无关进程，此时探活为真 → **误拒启动**。
 * 这里刻意选「误拒」而不是「误放」：误放会写坏库，误拒只是要人看一眼日志，而日志里
 * 给了持锁 pid、启动时刻、锁文件路径与三种解除办法。
 *
 * 零依赖：node:fs / node:os / node:crypto / node:path。
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import path from "node:path";

/**
 * 「文件在、但内容还读不懂」的宽限期（毫秒）。
 *
 * 创建是 `open("wx")` + 写内容两步：另一个实例恰好在这两步之间读会看到空文件。
 * 那种情况绝不能当成陈旧锁接管（两个实例都自认持有 = 正好是我们要防的事）。
 */
const INCOMPLETE_GRACE_MS = 5_000;

/** 锁文件后缀：`<dataDir>.lock`（与数据目录同级，删数据目录不会连带删锁） */
export const DATA_LOCK_SUFFIX = ".lock";

/** 锁记录（也是「谁在占着」的唯一依据） */
export interface DataLockRecord {
  /** 每次获取都不同的持有者令牌：释放只认自己的 token，绝不误删别人的锁 */
  token: string;
  pid: number;
  /** 持锁进程所在主机；与当前主机不同时不做 pid 判断 */
  hostname: string;
  startedAt: number;
  /** 应用 id（多应用进程里知道是哪个应用占着；纯命令服务为 undefined） */
  appId?: string;
  /** 项目目录（人看的诊断信息，不参与判定） */
  projectDir?: string;
}

/** 已获取的锁句柄 */
export interface DataLockHandle {
  readonly lockPath: string;
  readonly token: string;
  readonly pid: number;
  /** 该锁是否已不是自己的（被接管 / 文件被删） */
  lost(): boolean;
  /** 释放（只在 token 匹配时删文件）；false = 锁已不是自己的（不误删） */
  release(): Promise<boolean>;
}

/** 拿不到锁的三种原因（调用方据此给不同提示） */
export type DataLockDeniedReason =
  /** 同机另一个**活着的**进程持有 */
  | "held"
  /** 另一台主机持有：pid 无法判活，只能拒绝 */
  | "other-host"
  /** 文件在但读不懂，且还在宽限期内（别人正在创建） */
  | "initializing";

export type DataLockResult =
  | { ok: true; handle: DataLockHandle }
  | { ok: false; reason: DataLockDeniedReason; holder: DataLockRecord | null };

/**
 * pid 是否存活。
 *
 * `process.kill(pid, 0)` 不发信号，只做存在性与权限检查：
 * - 成功 → 存在；
 * - `EPERM` → 存在但不属于当前用户（**仍然算活着**，不能当成陈旧）；
 * - `ESRCH` → 不存在；
 * - 其它错误 → 保守当成活着（宁可误拒）。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 数据目录对应的锁路径：`<dataDir>.lock`。
 *
 * 刻意由**数据目录**推导而不是项目目录：两个不同项目目录可能配了同一个 `dataDir`
 * （`MODU_APPS` 的 `dataDir` 字段），那才是真的会互相写坏。
 */
export function dataLockPathFor(dataDir: string): string {
  return `${path.resolve(dataDir)}${DATA_LOCK_SUFFIX}`;
}

/**
 * 锁路径解析（`MODU_DATA_LOCK`）：
 *  - `"off"` → null（不加锁；**仅限测试与已知单实例场景**）；
 *  - 其它非空值 → 当作路径；
 *  - 未设置 → `<dataDir>.lock`。
 */
export function resolveDataLockPath(dataDir: string, raw: string | undefined): string | null {
  const value = raw?.trim();
  if (value === "off") return null;
  if (value !== undefined && value !== "") return path.resolve(value);
  return dataLockPathFor(dataDir);
}

/** 人读的持有者描述（拒绝启动的日志里用它，别只说「被占用」） */
export function describeHolder(record: DataLockRecord | null): string {
  if (!record) return "另一个正在启动的进程（锁文件还没写完）";
  const at = new Date(record.startedAt).toISOString().replace("T", " ").slice(0, 19);
  const dir = record.projectDir ? `，项目 ${record.projectDir}` : "";
  return `pid ${record.pid}（主机 ${record.hostname}，启动于 ${at}${dir}）`;
}

/** 读锁文件；坏 JSON / 形状不对 → null（与「不存在」由调用方按 mtime 区分） */
async function readRecord(lockPath: string): Promise<DataLockRecord | null> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Partial<DataLockRecord>;
    if (typeof parsed.token !== "string" || typeof parsed.pid !== "number") return null;
    return {
      token: parsed.token,
      pid: parsed.pid,
      hostname: typeof parsed.hostname === "string" ? parsed.hostname : "",
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      appId: typeof parsed.appId === "string" ? parsed.appId : undefined,
      projectDir: typeof parsed.projectDir === "string" ? parsed.projectDir : undefined,
    };
  } catch {
    return null;
  }
}

/** `open(path, "wx")` 原子创建；已存在返回 false（普通 I/O 错误照抛） */
async function createExclusive(lockPath: string, record: DataLockRecord): Promise<boolean> {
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
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
    throw error;
  }
  await handle.close();
  return true;
}

export interface DataLockOptions {
  /** 主机名注入（测试跨主机分支） */
  hostname?: string;
  /** 时钟注入（测试确定性） */
  now?: () => number;
  /** pid 探活注入（测试「陈旧锁」分支，不必真去杀进程） */
  probe?: (pid: number) => boolean;
  /** 应用 id / 项目目录（只进锁记录，供人排障） */
  appId?: string;
  projectDir?: string;
}

/**
 * 尝试独占数据目录。
 *
 * 成功 → 句柄（务必在关停时 `release()`）；失败 → 原因 + 持有者。
 */
export async function acquireDataLock(lockPath: string, options: DataLockOptions = {}): Promise<DataLockResult> {
  const target = path.resolve(lockPath);
  const clock = options.now ?? (() => Date.now());
  const probe = options.probe ?? isPidAlive;
  const self = options.hostname ?? osHostname();
  mkdirSync(path.dirname(target), { recursive: true });

  const at = clock();
  const record: DataLockRecord = {
    token: randomUUID(),
    pid: process.pid,
    hostname: self,
    startedAt: at,
    appId: options.appId,
    projectDir: options.projectDir,
  };
  if (await createExclusive(target, record)) return { ok: true, handle: makeHandle(target, record) };

  const existing = await readRecord(target);
  if (existing === null) {
    // 文件在但读不懂：可能是另一个实例「刚创建、还没写完」——宽限期内一律当别人持有
    const mtimeMs = await stat(target)
      .then((info) => info.mtimeMs)
      .catch(() => null);
    if (mtimeMs !== null && at - mtimeMs <= INCOMPLETE_GRACE_MS) {
      return { ok: false, reason: "initializing", holder: null };
    }
  } else {
    // 跨主机：pid 无意义，一律拒绝（猜错的代价是坏库）
    if (existing.hostname !== "" && existing.hostname !== self) {
      return { ok: false, reason: "other-host", holder: existing };
    }
    if (probe(existing.pid)) return { ok: false, reason: "held", holder: existing };
  }

  // 陈旧锁接管：rename 是原子的「拿走旧锁」，只有一个实例能成功。
  // 拿走失败（ENOENT = 别人先抢走了）就继续尝试创建：createExclusive 的 wx 是最终裁决。
  const stalePath = `${target}.stale-${record.token}`;
  try {
    await rename(target, stalePath);
    await unlink(stalePath).catch(() => {});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const holder = await readRecord(target);
      return { ok: false, reason: holder ? "held" : "initializing", holder };
    }
  }
  if (await createExclusive(target, record)) return { ok: true, handle: makeHandle(target, record) };
  return { ok: false, reason: "held", holder: await readRecord(target) };
}

/**
 * 只读探测：数据目录上是否有**活着的**持锁进程。
 *
 * 给破坏性命令用（`modu backup --restore` 会 `rmSync` 整个数据目录）：不参与获取，
 * 只回答「现在能不能动这个目录」。跨主机持有 → 当作占用（无法判活，宁可拦住）。
 * 文件读不懂 → `null`（那多半是别人正在创建，由 `acquireDataLock` 的宽限期处理）。
 */
export async function findLiveLockHolder(
  lockPath: string,
  options: { hostname?: string; probe?: (pid: number) => boolean } = {},
): Promise<DataLockRecord | null> {
  const record = await readRecord(path.resolve(lockPath));
  if (record === null) return null;
  const self = options.hostname ?? osHostname();
  if (record.hostname !== "" && record.hostname !== self) return record;
  return (options.probe ?? isPidAlive)(record.pid) ? record : null;
}

function makeHandle(lockPath: string, record: DataLockRecord): DataLockHandle {  let lost = false;
  let released = false;
  return {
    lockPath,
    token: record.token,
    pid: record.pid,
    lost: () => lost,
    async release(): Promise<boolean> {
      if (released) return false;
      released = true;
      const current = await readRecord(lockPath);
      if (current === null || current.token !== record.token) {
        // 锁已不是自己的（被接管 / 文件被删）：**绝不删别人的锁**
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

/** 拒绝启动时给人看的下一步（三种原因出路不同，别给一句通用的） */
export function dataLockHint(lockPath: string, reason: DataLockDeniedReason): string {
  const lines = [`锁文件：${lockPath}`];
  if (reason === "initializing") {
    lines.push("另一个进程正在创建这把锁——稍等几秒重试，不要删锁文件（删了正好让它俩同时初始化）。");
    return lines.join("\n");
  }
  if (reason === "other-host") {
    lines.push("持锁进程在另一台主机上，无法判断它是否还活着（pid 只在同机有意义）。");
    lines.push("确认那台主机上的实例已停止后，删掉上面的锁文件再重启。");
  } else {
    lines.push("两个进程同时打开同一个 PGlite 数据目录会把库写坏（冷启动窗口内必坏，坏后只能删掉重建）。");
    lines.push("确认那个进程已经不在了（看日志、ps、端口都行）之后，删掉上面的锁文件再重启。");
  }
  lines.push("要在同一台机器跑多个实例：改用真 PG（MODU_DSN=postgres://…），DSN 模式不占用本地数据目录。");
  return lines.join("\n");
}
