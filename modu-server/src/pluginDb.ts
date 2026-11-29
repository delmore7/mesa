/**
 * 插件的受控项目库句柄（M7，可编程边界 roadmap P2 的受控形态——先例与护栏见
 * docs/requirements/project-model-and-programmability.md §3「脚本项目库访问」）。
 *
 * 给 afterCommit 插槽的 `ctx.db`：项目级派生/对账类逻辑的执行位（典型：trend 持仓重算——
 * 「份额由流水合计」此前只能写成平台代码 logicService 审计钩子，是铁律 5 的活例违反）。
 *
 * 护栏（防事故，不是防攻击者——插件作者就是项目实施者）：
 *  ① **单语句**：`;` 只允许作为结尾（禁止一条调用里串多条 SQL）；
 *  ② **表引用白名单**：所有目标表必须是 `modu_app.<ident>` / `modu_app."<ident>"`
 *     （铁律 2 v2.5：业务表只在项目库 modu_app schema）；
 *  ③ **其它 schema 一律拒绝**：`pg_*` / `information_schema` / 骨架表前缀
 *     （`modu_cmd_`/`modu_sys_`/`modu_param`/`modu_outbox`/`modu_idempotency`）与
 *     B1 运行态段 `modu_rt`（schema 与表前缀都拒）——schema 限定形态（`modu_sys.x`）
 *     与裸前缀同样命中；裸表名（不带 schema）也会命中骨架库的 public schema，同样拒绝；
 *  ④ 标识符白名单（`IDENT`，与 pgliteQuery 同一份）。
 *
 * 事务语义由调用方（executor 的 pluginDb 工厂）保证：只在 afterCommit 注入
 * （事务已提交，插件 SQL 为独立自动提交，失败不回滚、落失败审计可重试）；
 * 事务内插槽拿不到句柄（fail-closed），插件写库不参与命令事务。
 */
import { IDENT } from "./pgliteQuery.ts";

/** 字符串字面量打码（防「表名藏在字面量里」绕过白名单判断） */
function maskLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''");
}

// B1：`modu_sys[._]` 同时覆盖表前缀 `modu_sys_*` 与 schema 限定 `modu_sys.`；`modu_rt[._]` 覆盖运行态段
const FORBIDDEN_PREFIX_RE =
  /\b(pg_|information_schema|modu_cmd_|modu_sys[._]|modu_rt[._]|modu_param|modu_outbox|modu_idempotency)/i;

/** 目标表引用（from/join/update/into 后的第一段）必须 modu_app 限定 */
const TABLE_TARGET_RE = /\b(?:from|join|update|into)\s+([a-zA-Z_"][a-zA-Z0-9_".]*)/gi;

export class PluginDbGuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`PLUGIN_DB_${code}：${message}`);
    this.code = code;
    this.name = "PluginDbGuardError";
  }
}

function guardSql(sql: string): void {
  if (typeof sql !== "string" || sql.trim() === "") {
    throw new PluginDbGuardError("EMPTY", "SQL 不能为空");
  }
  const masked = maskLiterals(sql);
  const body = masked.replace(/;\s*$/, "");
  if (body.includes(";")) {
    throw new PluginDbGuardError("MULTI_STATEMENT", "一次只允许一条 SQL（`;` 串接拒绝）");
  }
  if (FORBIDDEN_PREFIX_RE.test(masked)) {
    throw new PluginDbGuardError("SCHEMA_FORBIDDEN", "只允许 modu_app.* 业务表（骨架/pg_catalog/information_schema 不可触）");
  }
  for (const match of masked.matchAll(TABLE_TARGET_RE)) {
    const target = match[1]!.replace(/"/g, "");
    if (!target.startsWith("modu_app.")) {
      throw new PluginDbGuardError("TABLE_FORBIDDEN", `目标表必须是 modu_app.<表名>（裸表名会落骨架库 public schema）：${target}`);
    }
    const table = target.slice("modu_app.".length);
    if (!IDENT.test(table)) {
      throw new PluginDbGuardError("TABLE_INVALID", `表名非法：modu_app.${table}`);
    }
  }
}

export interface PluginDbHandle {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/** 给 afterCommit 插槽的护栏句柄：所有 query 过 guard 后直查项目库 */
export function createPluginDbHandle(
  projectSql: { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> },
): PluginDbHandle {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> {
      guardSql(sql);
      return projectSql.query<T>(sql, params);
    },
  };
}
