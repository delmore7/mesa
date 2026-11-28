/**
 * IAM 授权库数据源的**快照加载器**（docs/requirements/iam-dual-source.md §3.3）。
 *
 * `IamFileLoader.current()` 是同步的，而库读取是异步的——所以这里用「内存快照 +
 * 节流异步刷新」：
 *   - `current()` 永远同步返回缓存快照；授权判定、登录、超管探针的热路径零改动；
 *   - 每 ≥pollMs 后台读一次 `rev`，**rev 变了才重读 json**（不是每次拉整份授权）；
 *   - 同进程写入（端点 / iamWrite db 分支）写完调 `invalidate()` 立即重读——
 *     「端点保存 → 下一次请求按新授权判定」与文件模式同样即时；
 *   - 跨进程写入（CLI 走 DSN）的生效窗口 = 轮询间隔（秒级）。这是 db 模式的固有代价，
 *     启动日志与 describe() 如实交代。
 *
 * 坏数据语义与 iamFile.ts 逐条对齐：
 *   - 启动首读坏（json 解析失败 / 结构缺五个数组）→ **抛出**，绝不静默降级；
 *   - 运行期变坏 → 保留 last-good + `stale:true` + 同一个坏 rev 只警告一次；
 *   - 行被删除 → 按「没有 IAM」过渡语义（state=null），稍后重新出现照常热读。
 */
import type { IamAuthFileExtended, IamFileLoader, IamFileSnapshot } from "./iamFile.ts";
import { structuralProblem, toState } from "./iamFile.ts";
import { isSuperAdmin as superAdminOf } from "./iamWrite.ts";
import { readIamStateRev, readIamStateRow } from "./iamState.ts";

export interface IamDbLoaderOptions {
  /** 数据源标识（`db:<dataDir 相对路径>` 或 `db:<dsnRef>`），进 describe/日志 */
  source: string;
  /** 轮询间隔（毫秒，缺省 1000，下限 250） */
  pollMs?: number;
  log?: (message: string) => void;
}

export interface IamDbLoader extends IamFileLoader {
  readonly source: string;
  readonly pollMs: number;
  /** 立即刷新（写透失效；也可给运维/测试显式触发） */
  refresh(): Promise<void>;
  close(): void;
}

const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 250;

const ABSENT: IamFileSnapshot = { exists: false, fingerprint: null, extended: null, state: null, stale: false };

type ParsedRow = { extended: IamAuthFileExtended; state: ReturnType<typeof toState> } | { problem: string };

function parseRow(json: unknown): ParsedRow {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { problem: "授权内容不是对象" };
  const problem = structuralProblem(json as Record<string, unknown>);
  if (problem) return { problem };
  const extended = json as IamAuthFileExtended;
  return { extended, state: toState(extended) };
}

/**
 * 装配 db 加载器。**首读是 await 的**：返回时快照已就绪（createAuthorizer 会同步取它）；
 * 首读坏数据在这里抛出（与文件模式「启动首读坏文件必须让人看见」同语义）。
 */
export async function createIamDbLoader(
  db: import("./store.ts").SqlDatabase,
  options: IamDbLoaderOptions,
): Promise<IamDbLoader> {
  const pollMs = Math.max(MIN_POLL_MS, Math.floor(options.pollMs ?? DEFAULT_POLL_MS));
  const warn = (message: string): void => {
    if (options.log) options.log(message);
    else console.warn(`[modu-server] ${message}`);
  };

  let snapshot: IamFileSnapshot = ABSENT;
  /** 最近一次读到的 rev 指纹（好坏都算；同一个坏 rev 不反复解析/告警） */
  let lastSeen: string | null = null;
  /** 最后一次成功解析的快照（运行期坏数据时继续用它判定） */
  let lastGood: IamFileSnapshot | null = null;
  /** 上一次告警的键（坏 rev 或读库错误文案），同一个键只出声一次 */
  let warned: string | null = null;
  /** 最近一次读库失败（成功读到同 rev 时用它恢复 last-good 的 stale 标记） */
  let lastFailure: string | null = null;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();

  const markDbFailure = (message: string, fatal: boolean): void => {
    if (fatal) throw new Error(`IAM 授权库无法读取：${message}（坏数据必须让人看见，绝不静默降级）`);
    lastFailure = message;
    if (warned !== `error:${message}`) {
      warned = `error:${message}`;
      warn(`⚠ IAM 授权库读取失败：${message} —— ${lastGood?.state ? "继续使用最后一次成功加载的授权数据（快照 stale）" : "当前没有可用的成功快照，按「未提供 IAM」过渡语义处理"}`);
    }
    snapshot = {
      exists: lastGood?.exists ?? snapshot.exists,
      fingerprint: lastGood?.fingerprint ?? snapshot.fingerprint,
      extended: lastGood?.extended ?? null,
      state: lastGood?.state ?? null,
      stale: true,
      problem: message,
    };
  };

  async function refreshOnce(boot: boolean): Promise<void> {
    if (closed) return;
    let rev: number | null;
    try {
      rev = await readIamStateRev(db);
    } catch (error) {
      markDbFailure(error instanceof Error ? error.message : String(error), boot);
      return;
    }
    if (rev === null) {
      // 行不存在（或表还存在但被清空）：授权随数据一起撤下，与文件被删除同口径
      lastSeen = null;
      lastGood = null;
      warned = null;
      lastFailure = null;
      snapshot = ABSENT;
      return;
    }
    const fingerprint = `rev:${rev}`;
    if (fingerprint === lastSeen) {
      // rev 没变：上一轮若是「读库失败」留下的 stale，这次读通了就恢复 last-good
      if (lastFailure && lastGood) {
        snapshot = lastGood;
        lastFailure = null;
        warned = null;
      }
      return;
    }

    let row: Awaited<ReturnType<typeof readIamStateRow>>;
    try {
      row = await readIamStateRow(db);
    } catch (error) {
      markDbFailure(error instanceof Error ? error.message : String(error), boot);
      return;
    }
    if (!row) {
      lastSeen = null;
      lastGood = null;
      warned = null;
      lastFailure = null;
      snapshot = ABSENT;
      return;
    }
    lastSeen = `rev:${row.rev}`;
    const parsed = parseRow(row.json);
    if ("problem" in parsed) {
      if (boot) {
        throw new Error(
          `IAM 授权库行无法解析：modu_iam_state.rev=${row.rev} —— ${parsed.problem}（坏数据必须让人看见，绝不静默降级）`,
        );
      }
      if (warned !== lastSeen) {
        warned = lastSeen;
        warn(
          `⚠ IAM 授权库行解析失败（modu_iam_state rev=${row.rev}）：${parsed.problem} —— ` +
            (lastGood?.state
              ? "继续使用最后一次成功加载的授权数据（快照 stale），请尽快修好该行"
              : "当前没有可用的成功快照，按「未提供 IAM」过渡语义处理，请尽快修好该行"),
        );
      }
      snapshot = {
        exists: true,
        fingerprint: lastSeen,
        extended: lastGood?.extended ?? null,
        state: lastGood?.state ?? null,
        stale: true,
        problem: parsed.problem,
      };
      return;
    }
    lastFailure = null;
    warned = null;
    lastGood = {
      exists: true,
      fingerprint: lastSeen,
      extended: parsed.extended,
      state: parsed.state,
      stale: false,
    };
    snapshot = lastGood;
  }

  const enqueue = (boot: boolean): Promise<void> => {
    chain = chain.then(() => refreshOnce(boot));
    return chain;
  };

  // 启动首读：await + 坏数据抛出（返回即快照就绪）
  await enqueue(true);

  const timer = setInterval(() => {
    // 失败已在 refreshOnce 内处理；这里只兜住意外异常，绝不让轮询把进程带崩
    void enqueue(false).catch((error: unknown) => {
      warn(`IAM 授权库后台刷新异常：${error instanceof Error ? error.message : String(error)}`);
    });
  }, pollMs);
  (timer as { unref?: () => void }).unref?.();

  return {
    file: undefined,
    source: options.source,
    pollMs,
    current(): IamFileSnapshot {
      return snapshot;
    },
    isSuperAdmin(actor: string | undefined): boolean {
      return snapshot.extended ? superAdminOf(snapshot.extended as never, actor) : false;
    },
    async refresh(): Promise<void> {
      await enqueue(false);
    },
    async invalidate(): Promise<void> {
      await enqueue(false);
    },
    close(): void {
      closed = true;
      clearInterval(timer);
    },
  };
}
