/**
 * `modu backup` / `modu restore`：项目库与骨架库的备份与恢复。
 *
 * 为什么需要它：`modu_app.*` 业务表和骨架表（审计/参数/outbox）都在 PGlite 的 dataDir 里，
 * 一个目录被误删或写坏，此前**只能重建**——业务数据与审计一起没了（矩阵 O.backup 的 ❌）。
 *
 * 做法（不发明备份格式）：用 PGlite 自己的 `dumpDataDir()` 导出**整个数据目录**的 tar
 * （它保证与运行时一致的文件视图），恢复时用 `loadDataDir` 引导一个新的 PGlite 实例。
 * 因此备份是「库级快照」而不是「表级 SQL 导出」：不挑表、不挑 schema、不丢扩展状态。
 *
 * 三个必须守住的纪律：
 *   ① **备份是只读操作**：不写数据目录，只在目标路径落一个 `.tar.gz` + 一份清单；
 *   ② **恢复是破坏性操作**：默认拒绝覆盖已有库，必须显式 `--force`（并自动先备份现有数据）；
 *   ③ **凭据不进备份**：dataDir 里没有 `.modu/iam.json`（授权在项目文件里，口令摘要在
 *      `modu_auth_credential` 表——它是哈希，不是明文；仍不打印、不进清单）。
 *      例外口径（docs/requirements/iam-dual-source.md §3）：`project.json#iam.source=db` 时
 *      授权**在骨架库里**（`modu_iam_state`），随数据卷/整库备份一起走——它不是凭据，
 *      与文件模式「授权可回溯」的治理目标一致（db 写路径每次都会在
 *      `.modu/.backup/iam-*.json` 留上一版，两种模式的备份格式相同）。
 *
 * 调用面：`modu backup --project <目录> [--out <文件>]`、
 *         `modu restore --project <目录> --from <文件> [--force]`。
 * 两者都支持 `--json`（CI/agent 用）与 `--dry-run`（只报告将要做什么）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";

import { dumpPg, projectDsn, redactDsn, restorePg } from "./backupPg.ts";
import { dataLockPathFor, describeHolder, findLiveLockHolder } from "./dataLock.ts";
import { readIamSourceConfig, readProjectId } from "./projectConfig.ts";

/**
 * 备份载体类型。
 *
 * - `system` / `app`：PGlite 模式的两个 dataDir（骨架库 + 项目库）
 * - `pg`：真 PG 模式的**整库归档**（骨架表在 public、业务表在 modu_app，同库所以只有一份）
 *
 * 四者互斥：一个备份文件里要么是 system+app（dual 双库），要么是单个 pg，
 * 要么是单个 single（B1 单实例整库）——恢复时按载体类型分派；混在一份里说明生成
 * 过程出错了，读取端会报错而不是猜。读取端兼容两代载体（system/app 与 single）。
 */
export type BackupCarrierKind = "system" | "app" | "pg" | "single";

/** 备份清单（与 tar 一起落盘，便于人/CI 判断「这份备份是哪来的、完不完整」） */
export interface BackupManifest {
  version: 1;
  createdAt: string;
  project: string;
  /** 被备份的库（system = 骨架库，app = 项目库，pg = 真 PG 整库） */
  databases: Array<{
    kind: BackupCarrierKind;
    /** dataDir 相对项目根的位置（不写绝对路径：备份要能换机器恢复）；pg 模式写脱敏 DSN */
    source: string;
    bytes: number;
    /** 该库的表清单（只记表名，不记数据） */
    tables: string[];
  }>;
  /** 备份总字节数 */
  bytes: number;
  /**
   * IAM 授权数据源：`file` 时授权在项目文件里（不在这份备份内）；
   * `db` 时在骨架库/整库（随本备份走）。docs/requirements/iam-dual-source.md §3。
   */
  iamSource?: "file" | "db";
  /** 生成环境（排查用；不含任何凭据） */
  runtime: { node: string; platform: string };
}

export interface BackupOptions {
  projectDir: string;
  out?: string;
  dryRun?: boolean;
  /** 显式指定目标库（缺省按 MODU_PG_DSN_TEMPLATE/ MODU_PG_DSN 推导） */
  dsn?: string;
}

export interface BackupResult {
  ok: boolean;
  manifest?: BackupManifest;
  output?: string;
  /** 本次实际处理的库（PGlite 两个目录 / PG 一个 DSN） */
  databases: Array<{ kind: BackupCarrierKind; dir: string; exists: boolean }>;
  problems: string[];
}

/** 项目下一个应用的两个库目录（与 apps.ts 的装配同源：system=骨架，app=业务表） */
export function dataDirsOf(projectDir: string): Array<{ kind: "system" | "app"; dir: string }> {
  const base = path.join(projectDir, ".modu", ".data");
  return [
    { kind: "system", dir: path.join(base, "system") },
    { kind: "app", dir: appDataDirOf(projectDir) },
  ];
}

/** 项目库（`modu_app.*`）的目录：`dataDirsOf` 的 app 项，供装配路径复用同一个缺省 */
export function appDataDirOf(projectDir: string): string {
  return path.join(projectDir, ".modu", ".data", "app");
}

/** B1 single 布局的整库目录（一实例三段逻辑 schema） */
export function singleDataDirOf(projectDir: string): string {
  return path.join(projectDir, ".modu", ".data");
}

/** B1 存储布局开关（缺省 dual = 双 dataDir 行为不变；single = 一实例三段，见 rollout-plan 设计定案） */
export function storageLayoutSingle(): boolean {
  return process.env.MODU_STORAGE_LAYOUT === "single";
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

/** 该目录是不是一个 PGlite dataDir（有 PG_VERSION 即认） */
function isPgliteDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && existsSync(path.join(dir, "PG_VERSION"));
  } catch {
    return false;
  }
}

/** 读一个库的表清单（只读查询；不启动服务、不跑迁移） */
async function tablesOf(dir: string): Promise<string[]> {
  const db = await PGlite.create({ dataDir: dir });
  try {
    const result = await db.query<{ table_schema: string; table_name: string }>(
      `select table_schema, table_name from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog','information_schema')
        order by table_schema, table_name`,
    );
    return result.rows.map((row) => `${row.table_schema}.${row.table_name}`);
  } finally {
    await db.close();
  }
}

/**
 * 备份一个项目的两个库。
 *
 * 输出：`<out>.tar.gz`（系统库+项目库合并的 tar，见下）+ `<out>.json`（清单）。
 *
 * 为什么合成一个 tar：单文件备份才好搬运/上传/记一条路径。内部按
 * `system/…`、`app/…` 两个前缀组织，恢复时按前缀还原到对应目录。
 */
export async function backupProject(options: BackupOptions): Promise<BackupResult> {
  const projectDir = path.resolve(options.projectDir);
  const problems: string[] = [];
  if (!existsSync(path.join(projectDir, ".modu"))) {
    return { ok: false, databases: [], problems: [`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`] };
  }

  /*
   * 驱动分派：有 DSN 就走真 PG（一份整库归档），否则走 PGlite 的 dataDir。
   *
   * 判据是**配置**而不是「dataDir 存不存在」：真 PG 模式下项目目录里永远没有
   * `.modu/.data/`，靠「有没有目录」判断会得到「没有任何已初始化的库」这种
   * 完全误导的报错（库明明在 PG 里）。
   */
  const projectId = readProjectId(path.join(projectDir, ".modu"));
  const dsn = options.dsn ?? (projectId ? projectDsn(projectId) : undefined);
  if (dsn) return backupPgProject(projectDir, dsn, options, problems);

  // B1：single 布局整库单载体（一实例三段一起进 dump）；dual 维持 system+app 两载体
  const dirs: Array<{ kind: "system" | "app" | "single"; dir: string }> = storageLayoutSingle()
    ? [{ kind: "single", dir: singleDataDirOf(projectDir) }]
    : dataDirsOf(projectDir);
  const present = dirs.filter((entry) => isPgliteDir(entry.dir));
  const databases = dirs.map((entry) => ({ ...entry, exists: isPgliteDir(entry.dir) }));
  if (present.length === 0) {
    return {
      ok: false,
      databases,
      problems: [storageLayoutSingle()
        ? "没有任何已初始化的库可备份（缺 .modu/.data/PG_VERSION）——服务还没跑过？"
        : "没有任何已初始化的库可备份（既无 .modu/.data/system 也无 .modu/.data/app）——服务还没跑过？"],
    };
  }
  const outBase = path.resolve(options.out ?? path.join(projectDir, ".modu", ".backup", `modu-${stamp()}`));
  if (options.dryRun) {
    return { ok: true, databases, problems, output: `${outBase}.tar.gz`, manifest: undefined };
  }

  mkdirSync(path.dirname(outBase), { recursive: true });
  const entries: BackupManifest["databases"] = [];
  const blobs: Array<{ kind: BackupCarrierKind; bytes: Uint8Array }> = [];
  for (const entry of present) {
    const db = await PGlite.create({ dataDir: entry.dir });
    try {
      const dump = await db.dumpDataDir("gzip");
      const bytes = new Uint8Array(await dump.arrayBuffer());
      blobs.push({ kind: entry.kind, bytes });
      entries.push({
        kind: entry.kind,
        source: path.relative(projectDir, entry.dir).split(path.sep).join("/"),
        bytes: bytes.byteLength,
        tables: await tablesOf(entry.dir),
      });
    } catch (error) {
      problems.push(`${entry.kind} 库导出失败：${error instanceof Error ? error.message : String(error)}`);
      await db.close().catch(() => {});
      return { ok: false, databases, problems };
    }
    await db.close();
  }

  const { output, manifest } = writeBackupFile(outBase, projectDir, blobs, entries);
  return { ok: problems.length === 0, databases, problems, output, manifest };
}

/** 迁移前自动备份的输入（服务启动期不能二次打开 PGlite 目录） */
export interface MigrationBackupInput {
  projectDir: string;
  /** PGlite：用**已打开**的句柄导出（同 dataDir 开第二个实例会互等锁） */
  dumpDataDir?: (compression: "gzip") => Promise<Blob>;
  /** 真 PG：pg_dump 走独立连接，可与运行中的池并存 */
  dsn?: string;
  /** 清单里的表名（只作排查信息，不参与导出） */
  tables?: string[];
}

/**
 * 迁移前自动备份：在结构变更之前落一份可恢复的库快照。
 *
 * 与 `modu backup` 共用同一个容器格式与清单，所以恢复入口不用分叉。
 * 失败返回 `{ ok: false, problem }`，由调用方决定「不做本次结构变更」——
 * 备份失败还继续改库，等于把「可回退」这个承诺作废。
 */
export async function backupBeforeMigration(
  input: MigrationBackupInput,
): Promise<{ ok: boolean; output?: string; problem?: string }> {
  const outBase = path.resolve(
    path.join(input.projectDir, ".modu", ".backup", `modu-before-migrate-${stamp()}`),
  );
  try {
    if (input.dumpDataDir) {
      const blob = await input.dumpDataDir("gzip");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // B1：single 布局的项目库句柄 dump 的是**整库**（一实例三段），载体记 "single"；
      // dual 维持 "app"（只盖业务段）
      const kind: BackupCarrierKind = storageLayoutSingle() ? "single" : "app";
      const source = storageLayoutSingle() ? ".modu/.data" : ".modu/.data/app";
      const { output } = writeBackupFile(
        outBase,
        input.projectDir,
        [{ kind, bytes }],
        [{ kind, source, bytes: bytes.byteLength, tables: input.tables ?? [] }],
      );
      return { ok: true, output };
    }
    if (input.dsn) {
      const dumped = await dumpPg(input.dsn);
      if (!dumped.ok || !dumped.bytes) {
        return { ok: false, problem: dumped.problems.join("；") || "pg_dump 没有产出" };
      }
      const { output } = writeBackupFile(
        outBase,
        input.projectDir,
        [{ kind: "pg", bytes: dumped.bytes }],
        [{ kind: "pg", source: redactDsn(input.dsn), bytes: dumped.bytes.byteLength, tables: dumped.tables ?? [] }],
      );
      return { ok: true, output };
    }
    return { ok: false, problem: "该库连接不支持迁移前备份（PGlite 句柄没有 dumpDataDir，也没有 DSN）" };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 写「自描述容器」备份文件：单文件 = 魔数 + JSON 头（长度前缀）+ 各载体字节流。
 *
 * 为什么不用 tar：外层再套一层 tar 要引依赖，而这里只需要「一个文件、能立刻识别坏文件」。
 * 魔数 + 版本号足以挡住「把别的文件当备份恢复」这类事故；长度前缀让读取端不需要猜。
 */
function writeBackupFile(
  outBase: string,
  projectDir: string,
  blobs: Array<{ kind: BackupCarrierKind; bytes: Uint8Array }>,
  entries: BackupManifest["databases"],
): { output: string; manifest: BackupManifest } {
  mkdirSync(path.dirname(outBase), { recursive: true });
  const header = JSON.stringify({
    format: "modu-backup",
    version: 1,
    createdAt: new Date().toISOString(),
    carriers: blobs.map((blob) => ({ kind: blob.kind, bytes: blob.bytes.byteLength })),
  });
  const headerBytes = new TextEncoder().encode(header);
  const magic = new TextEncoder().encode("MODUBKP1");
  const total = magic.byteLength + 4 + headerBytes.byteLength + blobs.reduce((sum, blob) => sum + blob.bytes.byteLength, 0);
  const buffer = new Uint8Array(total);
  let offset = 0;
  buffer.set(magic, offset);
  offset += magic.byteLength;
  new DataView(buffer.buffer).setUint32(offset, headerBytes.byteLength, false);
  offset += 4;
  buffer.set(headerBytes, offset);
  offset += headerBytes.byteLength;
  for (const blob of blobs) {
    buffer.set(blob.bytes, offset);
    offset += blob.bytes.byteLength;
  }
  const output = `${outBase}.modubak`;
  writeFileSync(output, buffer);

  const manifest: BackupManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    project: path.basename(projectDir),
    databases: entries,
    bytes: buffer.byteLength,
    iamSource: readIamSourceConfig(path.join(projectDir, ".modu")).source,
    runtime: { node: process.version, platform: process.platform },
  };
  writeFileSync(`${outBase}.json`, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { output, manifest };
}

/**
 * 真 PG 模式的备份：一份整库归档（骨架表与业务表同库）。
 *
 * 与 PGlite 分支共用同一个容器格式与清单，只是载体换成 `pg`。
 * 这样 `modu backup ls` / 清单字段 / 恢复入口都不用分叉。
 */
async function backupPgProject(
  projectDir: string,
  dsn: string,
  options: BackupOptions,
  problems: string[],
): Promise<BackupResult> {
  const redacted = redactDsn(dsn);
  const databases = [{ kind: "pg" as const, dir: redacted, exists: true }];
  const outBase = path.resolve(options.out ?? path.join(projectDir, ".modu", ".backup", `modu-${stamp()}`));
  if (options.dryRun) {
    return { ok: true, databases, problems, output: `${outBase}.modubak` };
  }

  const dumped = await dumpPg(dsn);
  if (!dumped.ok || !dumped.bytes) {
    return { ok: false, databases, problems: [...problems, ...dumped.problems] };
  }
  // 空库也要能备份成功，但要让人看见「这份备份里没有业务表」——
  // 静默通过会让人以为有备份，真出事时才发现是空的。
  if ((dumped.tables ?? []).length === 0) {
    problems.push("警告：目标库里没有任何用户表（备份有效，但恢复出来会是空库）");
  }

  const { output, manifest } = writeBackupFile(
    outBase,
    projectDir,
    [{ kind: "pg", bytes: dumped.bytes }],
    [{
      kind: "pg",
      source: redacted,
      bytes: dumped.bytes.byteLength,
      tables: dumped.tables ?? [],
    }],
  );
  return { ok: true, databases, problems, output, manifest };
}

export interface RestoreOptions {
  projectDir: string;
  from: string;
  /** 覆盖已有库（破坏性；不给则遇到已有库就拒绝） */
  force?: boolean;
  dryRun?: boolean;
  /** 显式指定目标库（真 PG 恢复用；缺省按环境变量推导） */
  dsn?: string;
}

export interface RestoreResult {
  ok: boolean;
  problems: string[];
  /** 恢复前自动打的备份（给了 --force 且原库存在时） */
  safetyBackup?: string;
  restored: Array<{ kind: BackupCarrierKind; dir: string; bytes: number }>;
}

/** 读备份容器：返回清单 + 各库字节 */
function readBackup(file: string): { createdAt: string; carriers: Array<{ kind: BackupCarrierKind; bytes: Uint8Array }> } {
  const raw = new Uint8Array(readFileSync(file));
  const magic = new TextDecoder().decode(raw.subarray(0, 8));
  if (magic !== "MODUBKP1") throw new Error(`不是 modu 备份文件（魔数不符：${magic}）`);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headerLength = view.getUint32(8, false);
  const header = JSON.parse(new TextDecoder().decode(raw.subarray(12, 12 + headerLength))) as {
    format: string;
    version: number;
    createdAt: string;
    carriers: Array<{ kind: BackupCarrierKind; bytes: number }>;
  };
  if (header.format !== "modu-backup" || header.version !== 1) throw new Error(`备份格式不支持：${header.format} v${header.version}`);
  let offset = 12 + headerLength;
  const carriers: Array<{ kind: BackupCarrierKind; bytes: Uint8Array }> = [];
  for (const carrier of header.carriers) {
    /*
     * 载体类型白名单：旧版本读新文件时，未知 kind 必须**立刻报错**。
     * 静默忽略会得到「恢复成功但数据没进来」——比恢复失败难查得多。
     */
    if (carrier.kind !== "system" && carrier.kind !== "app" && carrier.kind !== "pg" && carrier.kind !== "single") {
      throw new Error(`备份里有未知载体类型：${String(carrier.kind)}（文件来自更新的版本？）`);
    }
    carriers.push({ kind: carrier.kind, bytes: raw.subarray(offset, offset + carrier.bytes) });
    offset += carrier.bytes;
  }
  return { createdAt: header.createdAt, carriers };
}

/** 恢复到项目目录。破坏性：默认拒绝覆盖，`--force` 时先自动备份现有库 */
export async function restoreProject(options: RestoreOptions): Promise<RestoreResult> {
  const projectDir = path.resolve(options.projectDir);
  const problems: string[] = [];
  const from = path.resolve(options.from);
  if (!existsSync(from)) return { ok: false, problems: [`备份文件不存在：${from}`], restored: [] };
  if (!existsSync(path.join(projectDir, ".modu"))) {
    return { ok: false, problems: [`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`], restored: [] };
  }

  let parsed: ReturnType<typeof readBackup>;
  try {
    parsed = readBackup(from);
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : String(error)], restored: [] };
  }

  /*
   * 载体与当前配置不匹配时**拒绝**，不做自动降级：
   * 把 PGlite 的备份「恢复」进没有 dataDir 的真 PG 部署，只会得到一个空库；
   * 把 PG 备份恢复进 PGlite 项目同理。让人改配置重来，比悄悄建个空库安全。
   */
  const pgCarriers = parsed.carriers.filter((carrier) => carrier.kind === "pg");
  if (pgCarriers.length > 0) {
    if (pgCarriers.length !== parsed.carriers.length) {
      return {
        ok: false,
        problems: ["备份里同时有 pg 与 system/app 载体，无法判断该恢复到哪里（文件可能被拼接过）"],
        restored: [],
      };
    }
    const projectId = readProjectId(path.join(projectDir, ".modu"));
    const dsn = options.dsn ?? (projectId ? projectDsn(projectId) : undefined);
    if (!dsn) {
      return {
        ok: false,
        problems: [
          "这是一份真 PG 备份，但当前没有配置 MODU_PG_DSN / MODU_PG_DSN_TEMPLATE。",
          "    要么配上目标库后重试，要么用 --dsn 显式指定；不会把 PG 备份恢复进 PGlite 目录。",
        ],
        restored: [],
      };
    }
    return restorePgProject(projectDir, dsn, pgCarriers[0]!.bytes, options, problems);
  }

  // 恢复目标按载体代际分派（见上）：single → 整库根；system/app → dual 两目录
  const targetOf = (kind: "system" | "app" | "single"): string =>
    kind === "single" ? singleDataDirOf(projectDir) : dataDirsOf(projectDir).find((entry) => entry.kind === kind)!.dir;

  /*
   * 纪律③：serve 正在跑就拒绝恢复。
   *
   * 恢复要 `rmSync` 整个数据目录再写回去，而 PGlite 不支持两个进程同时访问同一个目录——
   * 在跑着的实例上恢复，等于把它脚下的库抽走（它的下一次查询会读到半新半旧的页）。
   * 用数据目录锁判活：锁是 serve 启动时拿的（dataLock.ts），这里只读探测，不参与获取。
   */
  const liveHolder = await findLiveLockHolder(dataLockPathFor(path.join(projectDir, ".modu", ".data")));
  if (liveHolder) {
    return {
      ok: false,
      problems: [
        `数据目录正被一个 serve 占用：${describeHolder(liveHolder)}`,
        "    恢复会清空并重写 .modu/.data，在运行中的实例上执行等于把它脚下的库抽走。",
        "    先停掉 serve 后重试；只想验证备份内容可用 --dry-run。",
      ],
      restored: [],
    };
  }

  // pg 载体已在上面分流走了；这里剩下的必然是 dataDir 载体（dual 双库或 B1 single 整库）
  const fsCarriers = parsed.carriers.filter(
    (carrier): carrier is { kind: "system" | "app" | "single"; bytes: Uint8Array } =>
      carrier.kind === "system" || carrier.kind === "app" || carrier.kind === "single",
  );
  // single 载体必须独占：与 system/app 混在一份里 = 生成过程损坏（报错，不猜目标）
  if (fsCarriers.some((carrier) => carrier.kind === "single") && fsCarriers.length !== 1) {
    return {
      ok: false,
      problems: ["备份里 single 载体与 system/app 载体混在一起，无法判断该恢复到哪里（文件可能被拼接过）"],
      restored: [],
    };
  }

  // 纪律②：默认拒绝覆盖已有库（恢复错项目 = 把别人的数据灌进来）
  const existing = fsCarriers.filter((carrier) => existsSync(path.join(targetOf(carrier.kind), "PG_VERSION")));
  if (existing.length > 0 && !options.force) {
    return {
      ok: false,
      problems: [
        `目标已有库：${existing.map((carrier) => carrier.kind).join("、")}。恢复会覆盖现有数据；`,
        "确认要覆盖请加 --force（会自动先备份现有库到 .modu/.backup/）",
      ],
      restored: [],
    };
  }
  if (options.dryRun) {
    return {
      ok: true,
      problems,
      restored: fsCarriers.map((carrier) => ({ kind: carrier.kind, dir: targetOf(carrier.kind), bytes: carrier.bytes.byteLength })),
    };
  }

  // 纪律②续：覆盖前先自动备份（恢复本身也可能是错的，得能退回去）
  let safetyBackup: string | undefined;
  if (existing.length > 0) {
    const safety = await backupProject({ projectDir, out: path.join(projectDir, ".modu", ".backup", `pre-restore-${stamp()}`) });
    if (!safety.ok) {
      return { ok: false, problems: ["恢复前自动备份失败，已中止（不覆盖未备份的数据）", ...safety.problems], restored: [] };
    }
    safetyBackup = safety.output;
  }

  const restored: RestoreResult["restored"] = [];
  for (const carrier of fsCarriers) {
    const target = targetOf(carrier.kind);
    try {
      // 清空目标目录再写入：残留文件会让 PGlite 读到半新半旧的页
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      const blob = new Blob([carrier.bytes as unknown as ArrayBuffer]);
      const db = await PGlite.create({ dataDir: target, loadDataDir: blob });
      await db.close();
      restored.push({ kind: carrier.kind, dir: target, bytes: carrier.bytes.byteLength });
    } catch (error) {
      problems.push(`${carrier.kind} 库恢复失败：${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, problems, restored, safetyBackup };
    }
  }
  return { ok: problems.length === 0, problems, restored, safetyBackup };
}

/**
 * 真 PG 模式的恢复。
 *
 * 与 PGlite 分支的差别只有一处：**「目标已有数据」要连库才知道**。
 * 判据用「有没有用户表」而不是「库存不存在」——空库是新建部署的正常状态，
 * 拿它当「已有数据」会让首次恢复也必须 --force（多一道没人理解的确认）。
 */
async function restorePgProject(
  projectDir: string,
  dsn: string,
  bytes: Uint8Array,
  options: RestoreOptions,
  problems: string[],
): Promise<RestoreResult> {
  const redacted = redactDsn(dsn);
  const target = { kind: "pg" as const, dir: redacted, bytes: bytes.byteLength };
  if (options.dryRun) return { ok: true, problems, restored: [target] };

  const current = await dumpPg(dsn);
  if (!current.ok) {
    // 连不上目标库就不要假装能恢复：pg_restore 的报错远不如这里点得清
    return { ok: false, problems: [...problems, "连不上目标库，恢复已中止：", ...current.problems], restored: [] };
  }
  const hasData = (current.tables ?? []).length > 0;
  if (hasData && !options.force) {
    return {
      ok: false,
      problems: [
        `目标库 ${redacted} 已有 ${(current.tables ?? []).length} 张表。恢复会覆盖现有数据；`,
        "确认要覆盖请加 --force（会自动先备份现有库到 .modu/.backup/）",
      ],
      restored: [],
    };
  }

  // 纪律②续：覆盖前先自动备份。这里的「备份」本身就是刚才那次 dump，直接用，不重导一遍。
  let safetyBackup: string | undefined;
  if (hasData && current.bytes) {
    const saved = writeBackupFile(
      path.join(projectDir, ".modu", ".backup", `pre-restore-${stamp()}`),
      projectDir,
      [{ kind: "pg", bytes: current.bytes }],
      [{ kind: "pg", source: redacted, bytes: current.bytes.byteLength, tables: current.tables ?? [] }],
    );
    safetyBackup = saved.output;
  }

  const result = await restorePg(dsn, bytes);
  if (!result.ok) return { ok: false, problems: [...problems, ...result.problems], restored: [], safetyBackup };
  return { ok: true, problems, restored: [target], safetyBackup };
}

/** 备份目录里已有的备份文件（`modu backup ls` 用） */
export function listBackups(projectDir: string): Array<{ file: string; bytes: number; at: string }> {
  const dir = path.join(projectDir, ".modu", ".backup");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".modubak"))
    .map((name) => {
      const file = path.join(dir, name);
      const stat = statSync(file);
      return { file, bytes: stat.size, at: stat.mtime.toISOString() };
    })
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** 原子替换用（restore 完成后的收尾；目前保留给将来的「恢复后校验」） */
export function moveInto(a: string, b: string): void {
  renameSync(a, b);
}
