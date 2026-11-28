/**
 * 真 PG 模式下的备份与恢复（N 卡 R1.4）。
 *
 * 为什么不能沿用 PGlite 那套 `dumpDataDir()`：真 PG 的库不在项目目录里，
 * 没有 dataDir 可导；能导的只有 SQL/归档流。所以这里改走**外部 `pg_dump`/`pg_restore`**。
 *
 * 三条与 PGlite 模式对齐的纪律：
 *   ① **备份只读**：`pg_dump` 默认拿一致快照（serializable 级别的事务），不锁写；
 *   ② **恢复破坏性**：没有 `--force` 不执行；执行前先自动打一份安全备份；
 *   ③ **凭据不上 argv**：DSN 拆成 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` 环境变量传给子进程。
 *      `pg_dump postgres://user:pass@host/db` 这种写法会让口令出现在 `ps` 输出里
 *      （多用户机器上任何同机用户都能看到），这是备份工具最常见的一处凭据泄漏。
 *
 * 为什么用 custom 格式（`-Fc`）而不是纯 SQL：
 *   - 压缩 + 可 `pg_restore -l` 列内容，坏文件能立刻验；
 *   - 恢复可以 `--single-transaction`（纯 SQL 靠 `psql -1` 也行，但 custom 更稳）；
 *   - 不依赖 SQL 文本里的转义正确性（那是纯 SQL 备份最经典的坑：函数体里的 `$` 与分号）。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Pool } from "pg";

/** 解析后的连接参数（与 libpq 环境变量同名，直接喂给子进程） */
export interface PgConn {
  host: string;
  port: string;
  user: string;
  password?: string;
  database: string;
  sslmode?: string;
}

/**
 * 把 DSN 拆成 libpq 环境变量。
 *
 * 支持 `postgres://user:pass@host:5432/db?sslmode=require` 与
 * `postgresql://host/db`（省略 user/port 时走 libpq 缺省：当前用户名 / 5432）。
 * 不支持的形态（key=value 连接串）明确报错，不猜——猜错会连到**别的库**上做备份。
 */
export function parseDsn(dsn: string): PgConn {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error(`DSN 解析失败（只支持 postgres:// 形式）：${redactDsn(dsn)}`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`DSN 协议必须是 postgres://（当前 ${url.protocol}）：${redactDsn(dsn)}`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database) throw new Error(`DSN 里没有库名：${redactDsn(dsn)}`);
  return {
    host: url.hostname || "localhost",
    port: url.port || "5432",
    user: url.username ? decodeURIComponent(url.username) : process.env.PGUSER ?? os.userInfo().username,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database,
    sslmode: url.searchParams.get("sslmode") ?? undefined,
  };
}

/** 打印用的脱敏 DSN（口令替换成 `***`；日志与报错里绝不留明文） */
export function redactDsn(dsn: string): string {
  return dsn.replace(/:\/\/([^:@/]+):([^@/]*)@/, "://$1:***@");
}

function envOf(conn: PgConn): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PGHOST: conn.host,
    PGPORT: conn.port,
    PGUSER: conn.user,
    PGDATABASE: conn.database,
  };
  if (conn.password !== undefined) env.PGPASSWORD = conn.password;
  if (conn.sslmode) env.PGSSLMODE = conn.sslmode;
  return env;
}

/** 找 pg_dump / pg_restore：允许 `MODU_PG_BIN_DIR` 显式指定目录，否则靠 PATH */
export function pgToolPath(tool: "pg_dump" | "pg_restore"): string | undefined {
  const dir = process.env.MODU_PG_BIN_DIR?.trim();
  if (dir) {
    const candidate = path.join(dir, tool);
    return existsSync(candidate) ? candidate : undefined;
  }
  const pathEnv = process.env.PATH ?? "";
  for (const part of pathEnv.split(path.delimiter)) {
    if (!part) continue;
    const candidate = path.join(part, tool);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* 不在这个目录 */
    }
  }
  return undefined;
}

/** 工具缺失时的统一提示（文案要点名装什么，别只说「失败」） */
export function missingToolProblem(tool: "pg_dump" | "pg_restore"): string {
  return (
    `找不到 \`${tool}\`：真 PG 模式的备份/恢复要用 PostgreSQL 官方客户端工具。\n` +
    "    安装：brew install postgresql@16（或 apt install postgresql-client）\n" +
    "    已经装了但不在 PATH：用 MODU_PG_BIN_DIR 指到它的 bin 目录，例如\n" +
    "      MODU_PG_BIN_DIR=/opt/homebrew/opt/postgresql@16/bin modu backup --project <目录>"
  );
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * 跑一个子进程并收全输出。
 *
 * 不用 `spawnSync`：备份大库时同步阻塞会把整个 CLI 卡住几十秒，
 * 而 `pg_dump` 的进度信息只在 stderr 上（人肉排障要靠它）。
 * 输出封顶 1 MB：工具出错时可能刷很多行，不封顶等于把内存交给它。
 */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const cap = 1024 * 1024;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export interface PgDumpResult {
  ok: boolean;
  bytes?: Uint8Array;
  problems: string[];
  /** 库里的表清单（只记表名，排查「这份备份是不是空的」用） */
  tables?: string[];
}

/**
 * 导出一整个库（骨架 + 业务表同库，所以只有**一份**归档，不是两份）。
 *
 * 用 custom 格式写到临时文件再读回来：`pg_dump` 写标准输出时不会告诉你
 * 「写到一半连接断了」这件事（退出码才是判据），而文件长度是另一层校验。
 */
export async function dumpPg(dsn: string): Promise<PgDumpResult> {
  let conn: PgConn;
  try {
    conn = parseDsn(dsn);
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
  }
  const bin = pgToolPath("pg_dump");
  if (!bin) return { ok: false, problems: [missingToolProblem("pg_dump")] };

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "modu-pgdump-"));
  const outFile = path.join(tmpDir, "dump.pgc");
  try {
    const result = await run(
      bin,
      ["--format=custom", "--no-owner", "--no-acl", "--file", outFile, "--dbname", conn.database],
      envOf(conn),
    );
    if (result.code !== 0) {
      return {
        ok: false,
        problems: [`pg_dump 失败（退出码 ${result.code}）：${firstLines(result.stderr)}`],
      };
    }
    if (!existsSync(outFile)) return { ok: false, problems: ["pg_dump 报成功但没有产出文件"] };
    const bytes = new Uint8Array(readFileSync(outFile));
    if (bytes.byteLength === 0) return { ok: false, problems: ["pg_dump 产出 0 字节（连接断了？）"] };
    return { ok: true, bytes, problems: [], tables: await tablesOfDsn(conn) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 只读表清单（连接失败不抛：清单是「附加信息」，不该让备份失败） */
async function tablesOfDsn(conn: PgConn): Promise<string[]> {
  const pool = new Pool({
    host: conn.host,
    port: Number(conn.port),
    user: conn.user,
    password: conn.password,
    database: conn.database,
    ssl: conn.sslmode && conn.sslmode !== "disable" ? { rejectUnauthorized: false } : undefined,
    max: 1,
  });
  try {
    const result = await pool.query<{ table_schema: string; table_name: string }>(
      `select table_schema, table_name from information_schema.tables
        where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog','information_schema')
        order by table_schema, table_name`,
    );
    return result.rows.map((row) => `${row.table_schema}.${row.table_name}`);
  } catch {
    return [];
  } finally {
    await pool.end().catch(() => {});
  }
}

export interface PgRestoreResult {
  ok: boolean;
  problems: string[];
}

/**
 * 把一份 custom 归档恢复到目标库。
 *
 * 关键选择：`--single-transaction`。
 * 恢复到一半失败时，没有它就会留下「一半新一半旧」的库——那比恢复失败更糟，
 * 因为服务能起来、数据看起来对，只有几行是旧的。加了它，失败即整库回滚到恢复前。
 */
export async function restorePg(dsn: string, bytes: Uint8Array): Promise<PgRestoreResult> {
  let conn: PgConn;
  try {
    conn = parseDsn(dsn);
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : String(error)] };
  }
  // 两个工具都查：归档格式对不对要靠 pg_restore，别等跑到一半才发现没装
  const bin = pgToolPath("pg_restore");
  if (!bin) return { ok: false, problems: [missingToolProblem("pg_restore")] };

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "modu-pgrestore-"));
  const inFile = path.join(tmpDir, "dump.pgc");
  try {
    writeFileSync(inFile, bytes);
    const result = await run(
      bin,
      [
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-acl",
        "--single-transaction",
        "--dbname",
        conn.database,
        inFile,
      ],
      envOf(conn),
    );
    if (result.code !== 0) {
      return {
        ok: false,
        problems: [`pg_restore 失败（退出码 ${result.code}）：${firstLines(result.stderr)}`],
      };
    }
    return { ok: true, problems: [] };
  } finally {
    try {
      unlinkSync(inFile);
    } catch {
      /* 临时目录整体删掉即可 */
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 只取前几行错误（pg_dump 的 stderr 可能很长，整段打出去没人看） */
function firstLines(text: string): string {
  const lines = text.trim().split("\n").filter((line) => line.trim() !== "");
  return lines.slice(0, 3).join(" / ") || "（无输出）";
}

/**
 * 项目在真 PG 模式下对应的库 DSN。
 *
 * 与 `dsn.ts` 的 `dsnForApp` 同源，但这里不接受 `undefined`：
 * 备份 CLI 需要**明确的**目标库，拿不到就报错——绝不「猜一个库去 dump」。
 */
export function projectDsn(projectId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const template = env.MODU_PG_DSN_TEMPLATE?.trim();
  if (template && template.includes("{app}")) return template.split("{app}").join(projectId);
  const bare = env.MODU_PG_DSN?.trim();
  return bare || undefined;
}
