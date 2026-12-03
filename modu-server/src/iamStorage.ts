/**
 * IAM 存储路由（docs/requirements/iam-dual-source.md §3.1）：**按 project.json 声明二选一**。
 *
 * 这里只做「选哪个落点 + 打开哪个库 + 锁纪律」，读写语义全在 iamWrite（唯一写实现）
 * 与 iamFile/iamDbLoader（唯一读实现）。三个消费方（serve 端点、CLI、check/cockpit 工具）
 * 拿到的都是同一个 `IamStorage` 端口——不允许各自直读 iam.json 或各自拼 SQL。
 *
 * 锁纪律（§3.5）：本地 dataDir 形态下 PGlite 是单写者——serve 持锁时 CLI/工具一律拒绝
 * 直接开库（与 credentialCli 同一条纪律：「先停 serve」）；DSN 形态走外部 PG，无此限制。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  acquireDataLock,
  dataLockHint,
  dataLockPathFor,
  describeHolder,
  findLiveLockHolder,
  type DataLockHandle,
  type DataLockRecord,
  type DataLockDeniedReason,
} from "./dataLock.ts";
import {
  applyIamSet,
  applyIamSetDb,
  appendAdminAudit,
  countSuperAdmins,
  readIam,
  readIamFromDb,
  summarizeIam,
  validateIamAuth,
  type IamFile,
  type IamReadResult,
  type IamSetResult,
} from "./iamWrite.ts";
import { ensureIamStateTable, seedIamStateRow } from "./iamState.ts";
import { readIamSourceConfig, type IamSourceKind } from "./projectConfig.ts";
import { openRawDb, type SqlDatabase } from "./store.ts";

export interface IamStorage {
  readonly kind: IamSourceKind;
  /** 数据源标识（describe / 诊断）：file 模式是相对路径，db 模式是 `db:<...>` */
  readonly source: string;
  read(): Promise<IamReadResult>;
  apply(candidate: unknown, actor: string, options?: { dryRun?: boolean }): Promise<IamSetResult>;
}

/** 数据目录被活着的 serve 占着（PGlite 单写者；DSN 模式不受此限） */
export class IamStorageLockedError extends Error {
  readonly code = "IAM_STORAGE_LOCKED";
}

/** 只读工具（check/cockpit）遇到「库还没初始化」：不是故障，是「未引导」 */
export class IamStorageUnavailableError extends Error {
  readonly code = "IAM_STORAGE_UNAVAILABLE";
}

export function fileIamStorage(projectDir: string): IamStorage {
  const root = path.resolve(projectDir);
  return {
    kind: "file",
    source: path.join(".modu", "iam.json"),
    async read(): Promise<IamReadResult> {
      return readIam(root);
    },
    async apply(candidate, actor, options): Promise<IamSetResult> {
      return applyIamSet({ projectDir: root, candidate, actor, dryRun: options?.dryRun });
    },
  };
}

export interface DbIamStorageOptions {
  projectDir: string;
  db: SqlDatabase;
  /** 数据源标识（`db:<dataDir 或 dsnRef 名>`） */
  source: string;
  /** 同进程加载器的写透失效 */
  invalidate?: () => Promise<void>;
}

export function dbIamStorage(options: DbIamStorageOptions): IamStorage {
  const root = path.resolve(options.projectDir);
  return {
    kind: "db",
    source: options.source,
    async read(): Promise<IamReadResult> {
      const result = await readIamFromDb(options.db);
      return result;
    },
    async apply(candidate, actor, applyOptions): Promise<IamSetResult> {
      await ensureIamStateTable(options.db);
      return applyIamSetDb({
        projectDir: root,
        candidate,
        actor,
        dryRun: applyOptions?.dryRun,
        db: options.db,
        invalidate: options.invalidate,
      });
    },
  };
}

export interface PrepareIamDbResult {
  /** 本次之前表不存在（首次启用 db 模式） */
  created: boolean;
  /** 已从 iam.json 自动导入种子 */
  seeded: boolean;
  rev?: number;
}

/**
 * db 模式的首启准备（§3.6 / §8.5）：
 *   - 表不存在 → 建表；若此时 iam.json 存在，则**校验通过后**导入为种子（rev=1）并打审计
 *     `iam.bootstrap.db`。导入后文件不删除，但运行期不再读它（防漂移靠警告，不靠回写）。
 *   - 表存在（无论空不空）→ **绝不自动导入**：表被清过是「换库换授权」的信号，
 *     必须走显式 `modu admin iam migrate --into db`。
 * iam.json 校验不过 → 抛出（把一份改坏的授权当种子铺进库，比不导更糟）。
 */
export async function prepareIamDbState(options: {
  projectDir: string;
  db: SqlDatabase;
  log?: (message: string) => void;
}): Promise<PrepareIamDbResult> {
  const root = path.resolve(options.projectDir);
  const { created } = await ensureIamStateTable(options.db);
  if (!created) return { created: false, seeded: false };
  const file = path.join(root, ".modu", "iam.json");
  if (!existsSync(file)) return { created: true, seeded: false };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(
      `首启自动导入被拒：${file} 无法解析（${error instanceof Error ? error.message : String(error)}）——先修好文件，或用 modu admin iam migrate --into db 显式导入`,
    );
  }
  const problems = validateIamAuth(raw);
  if (problems.length > 0) {
    throw new Error(
      `首启自动导入被拒：${file} 校验不通过（${problems.slice(0, 5).join("；")}）——先修好文件，或用 modu admin iam migrate --into db 显式导入`,
    );
  }
  if (countSuperAdmins(raw as IamFile) === 0) {
    throw new Error(`首启自动导入被拒：${file} 里没有任何 super_admin 用户（超管兜底）`);
  }
  const rev = await seedIamStateRow(options.db, raw);
  if (rev === null) {
    // 竞态：另一个进程先写了（同一 dataDir 不可能，DSN 形态可能）——按「别人已引导」处理
    return { created: true, seeded: false };
  }
  const summary = summarizeIam(undefined, raw as IamFile);
  await appendAdminAudit(root, {
    ts: new Date().toISOString(),
    action: "iam.bootstrap.db",
    actor: "system",
    project: root,
    summary: `从 iam.json 导入种子：${summary}`,
    bytes: Buffer.byteLength(JSON.stringify(raw)),
    storage: "db",
    rev,
  }, { db: options.db });
  options.log?.(`已从 iam.json 导入 IAM 种子（rev=${rev}）；此后运行期不再读取 iam.json（改授权走 CLI/端点）`);
  return { created: true, seeded: true, rev };
}

export interface OpenIamStorageOptions {
  /** 显式走 db 落点（`migrate --into db` / `--from db`），不受 project.json 的 source 影响 */
  forceDb?: boolean;
  /** 显式 DSN（CLI `--dsn` 逃生口；仅 db 落点有意义） */
  dsn?: string;
  env?: NodeJS.ProcessEnv;
  /** 只读工具（check/cockpit）：本地 dataDir 不存在时报「不可用」而不是创建一个空库 */
  readOnly?: boolean;
  log?: (message: string) => void;
}

export interface OpenedIamStorage {
  storage: IamStorage;
  kind: IamSourceKind;
  source: string;
  close(): Promise<void>;
}

/**
 * 为 CLI / 工具打开一个项目的 IAM 存储。
 *
 * 失败语义：
 *   - 配置非法 → 抛普通 Error（文案带 project.json 键路径）；
 *   - 本地 dataDir 被活着的 serve 占着 → 抛 `IamStorageLockedError`（「先停 serve」或 --dsn）；
 *   - 只读工具遇到 dataDir 不存在 → 抛 `IamStorageUnavailableError`（按「未引导」处理）。
 */
export async function openIamStorage(
  projectDir: string,
  options: OpenIamStorageOptions = {},
): Promise<OpenedIamStorage> {
  const root = path.resolve(projectDir);
  const config = readIamSourceConfig(path.join(root, ".modu"), options.env);
  if (config.problem) throw new Error(`IAM 数据源配置无效：${config.problem}`);
  const kind: IamSourceKind = options.forceDb ? "db" : config.source;
  if (kind === "file") {
    if (options.dsn) {
      throw new Error("--dsn 只在 iam.source=db 时有效（当前 source=file）——先改 project.json#iam.source，或去掉 --dsn");
    }
    const storage = fileIamStorage(root);
    return { storage, kind, source: storage.source, close: async () => {} };
  }

  let dsn = options.dsn?.trim() || undefined;
  let label = "db:dsn";
  if (!dsn && config.dsnRef) {
    const value = (options.env ?? process.env)[config.dsnRef]?.trim();
    if (!value) {
      throw new Error(
        `project.json 声明 iam.dsnRef=${config.dsnRef}，但环境变量 ${config.dsnRef} 未设置/为空——DSN 只写引用名，值从环境注入`,
      );
    }
    dsn = value;
    label = `db:${config.dsnRef}`;
  }

  const dataDir = path.join(root, ".modu", ".data", "system");
  let lockHandle: DataLockHandle | undefined;
  if (!dsn) {
    label = `db:${path.relative(root, dataDir) || ".modu/.data/system"}`;
    if (options.readOnly && !existsSync(dataDir)) {
      throw new IamStorageUnavailableError(`IAM 授权库尚未初始化（${dataDir} 不存在）`);
    }
    /*
     * PGlite 单写者：serve 还在跑就拒绝直接开库。
     * 锁按数据目录的**父级**取（`.modu/.data.lock`）——与 serve（apps.ts 的 dataDirOf）
     * 和 credentialCli 同一条纪律；按 `system` 子目录取会永远找不到 serve 的锁。
     *
     * 写路径（CLI set / migrate）**真的持锁**（§3.5「停服态持锁写库」），
     * 只读工具（check / cockpit）只探测、不抢锁。
     */
    const lockPath = dataLockPathFor(path.join(root, ".modu", ".data"));
    if (options.readOnly) {
      const holder = await findLiveLockHolder(lockPath);
      if (holder) throw lockedError(lockPath, holder, "held");
    } else {
      const acquired = await acquireDataLock(lockPath, { projectDir: root });
      if (!acquired.ok) throw lockedError(lockPath, acquired.holder, acquired.reason);
      lockHandle = acquired.handle;
    }
  }

  let db: SqlDatabase;
  try {
    db = await openRawDb(dsn ? { dsn } : { dataDir, ignoreEnvDsn: true });
  } catch (error) {
    if (lockHandle) await lockHandle.release();
    throw error;
  }
  const storage = dbIamStorage({
    projectDir: root,
    db,
    source: label,
    invalidate: undefined,
  });
  return {
    storage,
    kind,
    source: label,
    close: async () => {
      await db.close();
      if (lockHandle) await lockHandle.release();
    },
  };
}

/** 拒绝直开库的统一文案（只读探测与 acquire 失败共用） */
function lockedError(lockPath: string, holder: DataLockRecord | null, reason: DataLockDeniedReason): IamStorageLockedError {
  return new IamStorageLockedError(
    `数据目录被占用（${lockPath}，${describeHolder(holder)}）——db 模式下 CLI 改授权需先停 serve，或用 --dsn 指向外部库\n${dataLockHint(lockPath, reason)}`,
  );
}
